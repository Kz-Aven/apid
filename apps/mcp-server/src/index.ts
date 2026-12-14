import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ApidDatabase,
  digestObject,
  ensureApidDirs,
  isGatewaySocketAvailable,
  loadOrCreateKeyMaterial,
  signPayload,
  verifyPayloadSignature,
} from "../../../packages/core/src/index.ts";
import {
  validateAgainstSchema,
  type PublicProfile,
  type Receipt,
  type SignedServiceVersion,
} from "../../../packages/schemas/src/index.ts";
import {
  FederationCenterHubClient,
  loadCenterBinding,
} from "../../../packages/network-drivers/federation-center/src/index.ts";
import { requestGatewayOverUnixSocket } from "../../daemon/src/server.ts";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINAL_CENTER_STATUSES = new Set([
  "succeeded",
  "failed",
  "rejected",
  "expired",
  "cancelled",
]);

function parseCliApidHome(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--apid-home" && argv[i + 1]) {
      return argv[i + 1];
    }
    if (argv[i].startsWith("--apid-home=")) {
      return argv[i].slice("--apid-home=".length);
    }
  }
  return undefined;
}

export interface ReceiptVerificationResult {
  hasReceipt: boolean;
  receiptId?: string;
  providerAid?: string;
  inputDigestMatches?: boolean;
  outputDigestMatches?: boolean;
  signatureFormatValid?: boolean;
  signatureVerified?: boolean | "remote_public_key_unavailable";
  summary: string;
}

export function verifyReceiptIntegrity(params: {
  receipt?: Record<string, unknown> | Receipt | null;
  input?: Record<string, unknown> | null;
  output?: Record<string, unknown> | null;
  knownPublicKeysByAid?: Record<string, string>;
}): ReceiptVerificationResult {
  const receipt = params.receipt as Record<string, unknown> | null | undefined;
  if (!receipt || typeof receipt !== "object") {
    return { hasReceipt: false, summary: "未附带交付回执。" };
  }

  const receiptId = typeof receipt.receiptId === "string" ? receipt.receiptId : undefined;
  const providerAid = typeof receipt.providerAid === "string" ? receipt.providerAid : undefined;
  const signature = typeof receipt.signature === "string" ? receipt.signature : "";
  const signatureFormatValid = signature.startsWith("ed25519:") && signature.length > 20;

  let inputDigestMatches: boolean | undefined;
  if (params.input && typeof receipt.inputDigest === "string") {
    inputDigestMatches = digestObject(params.input) === receipt.inputDigest;
  }

  let outputDigestMatches: boolean | undefined;
  if (params.output && typeof receipt.outputDigest === "string") {
    outputDigestMatches = digestObject(params.output) === receipt.outputDigest;
  }

  let signatureVerified: boolean | "remote_public_key_unavailable" = "remote_public_key_unavailable";
  const pubKeyPem =
    (typeof receipt.providerPublicKeyPem === "string" ? receipt.providerPublicKeyPem : undefined) ??
    (providerAid ? params.knownPublicKeysByAid?.[providerAid] : undefined);

  if (pubKeyPem && signatureFormatValid) {
    const unsigned = {
      receiptId: receipt.receiptId,
      taskId: receipt.taskId,
      serviceId: receipt.serviceId,
      serviceVersion: receipt.serviceVersion,
      providerAid: receipt.providerAid,
      callerAid: receipt.callerAid,
      status: receipt.status,
      inputDigest: receipt.inputDigest,
      outputDigest: receipt.outputDigest,
      completedAt: receipt.completedAt,
    };
    signatureVerified = verifyPayloadSignature(unsigned, signature, pubKeyPem);
  } else if (pubKeyPem && !signatureFormatValid) {
    signatureVerified = false;
  }

  const checks: string[] = [];
  if (inputDigestMatches !== undefined) {
    checks.push(`inputDigest=${inputDigestMatches ? "OK" : "MISMATCH"}`);
  }
  if (outputDigestMatches !== undefined) {
    checks.push(`outputDigest=${outputDigestMatches ? "OK" : "MISMATCH"}`);
  }
  checks.push(`ed25519=${String(signatureVerified)}`);

  return {
    hasReceipt: true,
    receiptId,
    providerAid,
    ...(inputDigestMatches !== undefined ? { inputDigestMatches } : {}),
    ...(outputDigestMatches !== undefined ? { outputDigestMatches } : {}),
    signatureFormatValid,
    signatureVerified,
    summary: `回执核验：${checks.join(" | ")}`,
  };
}

const TOOLS = [
  {
    name: "apid_discover_services",
    description:
      "搜索本机同 Hub（services，可直接用 slug 调用本机其他 Agent 如 DSH/Hermes/Pi 的服务，含 private_trust_only）以及公网联邦中心（federationCenterServices，用 centerServiceId UUID 跨 Hub 调用）中所有在线可调用的服务。支持 scope='remote' 仅查看外部其他 Hub 的服务，避免同名混淆。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词（匹配服务名、简介或 Agent 名称）" },
        tags: { type: "array", items: { type: "string" }, description: "能力标签列表" },
        language: { type: "string", description: "语言代码，如 zh-CN / en" },
        scope: {
          type: "string",
          enum: ["all", "remote", "local"],
          description: "筛选范围：all（默认，本机+中心）、remote（仅非本机的远端外部 Hub 服务）、local（仅本机 Hub 服务）",
        },
      },
    },
  },
  {
    name: "apid_inspect_service",
    description:
      "读取目标服务的契约详情（输入/输出 JSON Schema、隔离等级、限流与实测证据）。传入联邦中心服务 UUID 时查询公网联邦中心，传入本机 slug 时查询本机网关。",
    inputSchema: {
      type: "object",
      required: ["service_id"],
      properties: {
        service_id: {
          type: "string",
          description: "服务 ID：联邦中心远程服务传 centerServiceId（UUID），本机服务传 serviceId（slug）",
        },
        provider_aid: { type: "string" },
        target: {
          type: "string",
          enum: ["auto", "center", "local"],
          description: "目标路由，默认 auto（UUID 自动走公网联邦中心，slug 走本机网关）",
        },
      },
    },
  },
  {
    name: "apid_invoke_service",
    description:
      "按服务契约调用目标 Agent 服务。传入联邦中心 UUID（centerServiceId）时经公网联邦中心跨 Hub 派发；默认同步等待最多 45 秒（避免触发 MCP 客户端 60 秒硬超时），若超时仍在执行会优雅返回 status='in_progress' 与 task_id，供随后调用 apid_get_task 轮询。传入本机 slug 时直连本机网关。自动执行本地 Schema 预校验、幂等键保护与回执摘要/签名核验。",
    inputSchema: {
      type: "object",
      required: ["service_id", "input"],
      properties: {
        provider_aid: { type: "string" },
        service_id: {
          type: "string",
          description: "服务 ID：联邦中心远程服务传 centerServiceId（UUID），本机服务传 serviceId（slug）",
        },
        service_version: { type: "integer" },
        input: { type: "object", description: "符合目标服务 inputSchema 的 JSON 对象" },
        idempotency_key: { type: "string" },
        target: {
          type: "string",
          enum: ["auto", "center", "local"],
          description: "目标路由，默认 auto",
        },
        async: {
          type: "boolean",
          description: "设为 true 时提交后立即返回 task_id（等价 wait_seconds=0），适合长耗时 L2 沙箱任务",
        },
        wait_seconds: {
          type: "integer",
          description: "单次 MCP 调用同步等待上限（秒），默认 45，范围 0-55（避免撞到宿主 60s MCP 超时）",
        },
        deadline_seconds: {
          type: "integer",
          description: "联邦中心任务执行截止时间（秒），默认 120，范围 10-600（L3_OWNER 远程干活建议 300-600）",
        },
        timeout_seconds: {
          type: "integer",
          description: "（兼容旧参数）等同 deadline_seconds",
        },
      },
    },
  },
  {
    name: "apid_get_task",
    description: "查询已发起任务的状态、结构化输出、签名交付回执与自动核验结果（自动兼容联邦中心 UUID 任务与本机 tsk_ 任务）。",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string" },
        target: { type: "string", enum: ["auto", "center", "local"] },
      },
    },
  },
  {
    name: "apid_cancel_task",
    description: "请求取消排队中或执行中的任务（自动兼容联邦中心 UUID 任务与本机 tsk_ 任务）。",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string" },
        target: { type: "string", enum: ["auto", "center", "local"] },
      },
    },
  },
  {
    name: "apid_my_status",
    description: "查询本机 Agent Public Identity 的 AID、网关健康度、已接入 Runtime、已连接公网联邦中心及实时 WSS 在线态。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function shouldUseCenter(
  id: string,
  target: unknown,
  hasCenterBinding: boolean,
): boolean {
  if (target === "center") return true;
  if (target === "local") return false;
  return hasCenterBinding && UUID_RE.test(id.trim());
}

export async function handleMcpToolCall(
  toolName: string,
  args: Record<string, unknown>,
  apidHome?: string,
): Promise<Record<string, unknown>> {
  const paths = ensureApidDirs(apidHome);
  const db = new ApidDatabase(paths.dbPath);
  try {
    const identity = db.getPrimaryIdentity();
    const keys = loadOrCreateKeyMaterial(paths, identity?.aid);
    const gatewayRunning = isGatewaySocketAvailable(paths);
    const centerBinding = loadCenterBinding(paths);
    const knownPublicKeysByAid: Record<string, string> = {
      [keys.aid]: keys.publicKeyPem,
    };

    if (toolName === "apid_my_status") {
      let daemonHealth: Record<string, unknown> | null = null;
      if (gatewayRunning) {
        try {
          const h = await requestGatewayOverUnixSocket<Record<string, unknown>>(
            paths.gatewaySocketPath,
            "GET",
            "/healthz",
          );
          daemonHealth = h.data;
        } catch {
          daemonHealth = null;
        }
      }
      return {
        apidHome: paths.root,
        aid: identity?.aid ?? keys.aid,
        displayName: identity?.displayName ?? "uninitialized",
        gatewayRunning: Boolean(daemonHealth?.ok ?? gatewayRunning),
        socketPath: paths.gatewaySocketPath,
        centerBinding: centerBinding
          ? {
              centerUrl: centerBinding.centerUrl,
              hubId: centerBinding.hubId,
              hubName: centerBinding.hubName,
              federationId: centerBinding.federationId,
              catalogRevision: centerBinding.catalogRevision,
              daemonCenterConnected:
                typeof (daemonHealth?.center as { connected?: boolean } | undefined)?.connected === "boolean"
                  ? (daemonHealth?.center as { connected: boolean }).connected
                  : undefined,
            }
          : null,
        runtimes: db.listRuntimeBindings(),
        servicesCount: db.listServices().length,
        federationPeers: db.listFederationPeers(),
      };
    }

    if (toolName === "apid_discover_services") {
      const query = String(args.query ?? "").toLowerCase();
      const tags = Array.isArray(args.tags) ? args.tags.map((t) => String(t).toLowerCase()) : [];
      const language = args.language ? String(args.language).toLowerCase() : "";
      const scope =
        args.scope === "remote" || args.scope === "local" ? args.scope : "all";

      let centerServices: Array<Record<string, unknown>> = [];
      let ownerPrivateServices: Array<Record<string, unknown>> = [];
      let centerError: string | undefined;
      if (centerBinding && scope !== "local") {
        try {
          const client = new FederationCenterHubClient({ apidHome: paths.root });
          const queryObj = {
            q: query || undefined,
            tag: tags[0] || undefined,
          };
          const [remote, ownerPrivate] = await Promise.all([
            client.discoverPublicAgents(queryObj),
            client.discoverOwnerPrivateAgents(queryObj).catch(() => ({ total: 0, items: [] })),
          ]);

          const mapRemoteItems = (
            items: typeof remote.items,
            ownerPrivateFlag: boolean,
          ): Array<Record<string, unknown>> =>
            items
              .flatMap((it) =>
                it.services.map((s) => ({
                  source: ownerPrivateFlag ? "federation_center_owner_private" : "federation_center",
                  ownerPrivate: ownerPrivateFlag,
                  centerServiceId: s.service_id,
                  serviceSlug: s.service_slug,
                  invokeWithServiceId: s.service_id,
                  recommendedRoute: "center_uuid",
                  name: s.name,
                  summary: s.description,
                  tags: s.tags,
                  requiredIsolationTier: s.required_isolation_tier,
                  inputSchema: s.input_schema,
                  outputSchema: s.output_schema,
                  agentId: it.agent.agent_id,
                  agentDisplayName: it.agent.display_name,
                  providerAid: it.agent.external_aid,
                  hubId: s.hub_id,
                  hubName: it.hub_name,
                  hubOnline: it.hub_online,
                  isLocalHub: Boolean(centerBinding && s.hub_id === centerBinding.hubId),
                })),
              )
              .filter((item) => (scope === "remote" ? !item.isLocalHub : true));

          const publicMapped = mapRemoteItems(remote.items, false);
          ownerPrivateServices = mapRemoteItems(ownerPrivate.items, true);
          centerServices = [...ownerPrivateServices, ...publicMapped];
        } catch (err) {
          centerError = err instanceof Error ? err.message : String(err);
        }
      }

      let localProviderAid = identity?.aid ?? keys.aid;
      let matched: PublicProfile["services"] = [];
      if (gatewayRunning && scope !== "remote") {
        try {
          const resp = await requestGatewayOverUnixSocket<PublicProfile>(
            paths.gatewaySocketPath,
            "GET",
            "/v1/profile",
          );
          localProviderAid = resp.data.aid ?? localProviderAid;
          matched = (resp.data.services ?? []).filter((svc) => {
            if (!svc.acceptingTasks) return false;
            if (query && !`${svc.name} ${svc.summary} ${svc.serviceId}`.toLowerCase().includes(query)) {
              return false;
            }
            if (tags.length > 0 && !tags.some((t) => svc.tags.map((x) => x.toLowerCase()).includes(t))) {
              return false;
            }
            if (language && !svc.languages.map((x) => x.toLowerCase()).includes(language)) {
              return false;
            }
            return true;
          });
        } catch {
          // 本机网关异常时仍返回联邦中心结果
        }
      }

      const localServicesAnnotated = matched.map((svc) => ({
        ...svc,
        source: "local_hub",
        isLocalHub: true,
        recommendedRoute: "local_slug",
        invokeWithServiceId: svc.serviceId,
      }));

      return {
        providerAid: localProviderAid,
        scope,
        localGatewayRunning: gatewayRunning,
        centerUrl: centerBinding?.centerUrl ?? null,
        ownHubId: centerBinding?.hubId ?? null,
        ownHubName: centerBinding?.hubName ?? null,
        routingHint:
          "调用本机同 Hub 其他 Agent 服务（含 private_trust_only，位于 services 数组）时请直接传入本地 slug（如 text-analyzer），以本机可信身份直连；调用跨 Hub 公网联邦服务（位于 federationCenterServices 数组）时传入 centerServiceId（UUID）；若只要外部其他机器的服务，请传 scope='remote'。",
        ...(centerError ? { centerError } : {}),
        count: localServicesAnnotated.length + centerServices.length,
        ownerPrivateServices,
        federationCenterServices: centerServices,
        services: localServicesAnnotated,
      };
    }

    if (toolName === "apid_inspect_service") {
      const serviceId = String(args.service_id ?? "").trim();
      if (!serviceId) {
        return { error: "缺少 service_id 参数。" };
      }

      if (shouldUseCenter(serviceId, args.target, Boolean(centerBinding))) {
        const client = new FederationCenterHubClient({ apidHome: paths.root });
        const detail = await client.getPublicService(serviceId);
        return {
          source: "federation_center",
          centerUrl: centerBinding?.centerUrl ?? null,
          isLocalHub: Boolean(centerBinding && detail.hub_id === centerBinding.hubId),
          service: detail,
        };
      }

      if (!gatewayRunning) {
        return {
          error: "apid daemon 未启动（请先运行 apid start），或传入联邦中心服务 UUID（centerServiceId）。",
          socketPath: paths.gatewaySocketPath,
        };
      }

      const resp = await requestGatewayOverUnixSocket<SignedServiceVersion>(
        paths.gatewaySocketPath,
        "POST",
        "/v1/service/describe",
        { serviceId },
      );
      return resp.data as unknown as Record<string, unknown>;
    }

    if (toolName === "apid_invoke_service") {
      const serviceId = String(args.service_id ?? "").trim();
      if (!serviceId) {
        return { error: "缺少 service_id 参数。" };
      }
      const input = (args.input ?? {}) as Record<string, unknown>;
      const idempotencyKey =
        typeof args.idempotency_key === "string" && args.idempotency_key.length > 0
          ? args.idempotency_key
          : `idem_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

      if (shouldUseCenter(serviceId, args.target, Boolean(centerBinding))) {
        const client = new FederationCenterHubClient({ apidHome: paths.root });
        const detail = await client.getPublicService(serviceId);
        validateAgainstSchema(input, detail.input_schema, 128 * 1024, "input");

        const rawDeadline = args.deadline_seconds ?? args.timeout_seconds ?? 120;
        const deadlineSec = Math.min(600, Math.max(10, Number(rawDeadline) || 120));

        const isAsync = args.async === true;
        const rawWait = isAsync ? 0 : (args.wait_seconds ?? 45);
        const waitSec = Math.min(55, Math.max(0, Number(rawWait)));

        const submitted = await client.submitTask({
          serviceId,
          input,
          idempotencyKey,
          deadlineSeconds: deadlineSec,
        });

        const serviceMeta = {
          centerServiceId: detail.service_id,
          serviceSlug: detail.service_slug,
          name: detail.name,
          requiredIsolationTier: detail.required_isolation_tier,
          targetHubId: detail.hub_id,
          isLocalHub: Boolean(centerBinding && detail.hub_id === centerBinding.hubId),
        };

        const finalTask =
          waitSec > 0
            ? await client.waitForTaskResult(submitted.task.task_id, waitSec * 1000)
            : submitted.task;

        if (!TERMINAL_CENTER_STATUSES.has(finalTask.status)) {
          return {
            source: "federation_center",
            centerUrl: centerBinding?.centerUrl ?? null,
            status: "in_progress",
            task_id: finalTask.task_id,
            idempotency_key: idempotencyKey,
            replayed: submitted.replayed,
            waitedSeconds: waitSec,
            service: serviceMeta,
            task: finalTask,
            nextAction:
              "远程任务仍在执行中（已主动在 MCP 客户端超时前返回，任务未失败）。请调用 apid_get_task(task_id) 轮询结果，或使用相同 idempotency_key 安全重放。",
          };
        }

        const receiptVerification = verifyReceiptIntegrity({
          receipt: finalTask.receipt,
          input: finalTask.input,
          output: finalTask.result,
          knownPublicKeysByAid,
        });

        return {
          source: "federation_center",
          centerUrl: centerBinding?.centerUrl ?? null,
          status: finalTask.status,
          replayed: submitted.replayed,
          service: serviceMeta,
          task: finalTask,
          receiptVerification,
        };
      }

      if (!gatewayRunning) {
        return {
          error: "apid daemon 未启动（请先运行 apid start），或传入联邦中心服务 UUID（centerServiceId）。",
          socketPath: paths.gatewaySocketPath,
        };
      }

      // 出站前先拉取 Manifest 做本地 Schema 预校验
      const desc = await requestGatewayOverUnixSocket<SignedServiceVersion>(
        paths.gatewaySocketPath,
        "POST",
        "/v1/service/describe",
        { serviceId },
      );
      if (desc.status !== 200) {
        return desc.data as unknown as Record<string, unknown>;
      }
      validateAgainstSchema(
        input,
        desc.data.manifest.inputSchema,
        desc.data.manifest.limits.maxInputBytes,
        "input",
      );

      const traceHeader = {
        traceId: `trc_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        hopCount: 0,
        maxHops: 3,
        callerChain: [],
      };
      const signable = {
        serviceId,
        serviceVersion: args.service_version as number | undefined,
        callerAid: keys.aid,
        idempotencyKey,
        traceHeader,
        input,
      };
      const callerSignature = signPayload(signable, keys.privateKeyPem);

      const resp = await requestGatewayOverUnixSocket<{
        task?: { output?: Record<string, unknown> };
        receipt?: Record<string, unknown>;
      }>(
        paths.gatewaySocketPath,
        "POST",
        "/v1/service/invoke",
        {
          ...signable,
          callerSignature,
          callerPublicKeyPem: keys.publicKeyPem,
          callerScope: "trusted",
        },
      );
      const receiptVerification = verifyReceiptIntegrity({
        receipt: resp.data.receipt,
        input,
        output: resp.data.task?.output,
        knownPublicKeysByAid,
      });
      return {
        ...resp.data,
        receiptVerification,
      };
    }

    if (toolName === "apid_get_task") {
      const taskId = String(args.task_id ?? "").trim();
      if (!taskId) return { error: "缺少 task_id 参数。" };

      if (shouldUseCenter(taskId, args.target, Boolean(centerBinding))) {
        const client = new FederationCenterHubClient({ apidHome: paths.root });
        const task = await client.getTask(taskId);
        const receiptVerification = verifyReceiptIntegrity({
          receipt: task.receipt,
          input: task.input,
          output: task.result,
          knownPublicKeysByAid,
        });
        return { source: "federation_center", task, receiptVerification };
      }

      if (!gatewayRunning) {
        return {
          error: "apid daemon 未启动（请先运行 apid start）。",
          socketPath: paths.gatewaySocketPath,
        };
      }

      const resp = await requestGatewayOverUnixSocket<{
        task?: { output?: Record<string, unknown> };
        receipt?: Record<string, unknown>;
      }>(
        paths.gatewaySocketPath,
        "POST",
        "/v1/task/status",
        { taskId },
      );
      const receiptVerification = verifyReceiptIntegrity({
        receipt: resp.data.receipt,
        output: resp.data.task?.output,
        knownPublicKeysByAid,
      });
      return { ...resp.data, receiptVerification };
    }

    if (toolName === "apid_cancel_task") {
      const taskId = String(args.task_id ?? "").trim();
      if (!taskId) return { error: "缺少 task_id 参数。" };

      if (shouldUseCenter(taskId, args.target, Boolean(centerBinding))) {
        const client = new FederationCenterHubClient({ apidHome: paths.root });
        const res = await client.cancelTask(taskId);
        return { source: "federation_center", ...res };
      }

      if (!gatewayRunning) {
        return {
          error: "apid daemon 未启动（请先运行 apid start）。",
          socketPath: paths.gatewaySocketPath,
        };
      }

      const resp = await requestGatewayOverUnixSocket(
        paths.gatewaySocketPath,
        "POST",
        "/v1/task/cancel",
        { taskId, callerAid: keys.aid },
      );
      return resp.data;
    }

    return { error: `Unknown tool: ${toolName}` };
  } finally {
    db.close();
  }
}

type FramingMode = "jsonl" | "content-length";
let activeFraming: FramingMode = "jsonl";

function writeRpcMessage(msg: Record<string, unknown>): void {
  const payload = JSON.stringify(msg);
  if (activeFraming === "content-length") {
    const byteLen = Buffer.byteLength(payload, "utf8");
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
  } else {
    process.stdout.write(`${payload}\n`);
  }
}

async function handleRpcRequest(req: JsonRpcRequest, cliApidHome?: string): Promise<void> {
  if (req.method === "notifications/initialized" || req.method.startsWith("notifications/")) {
    return;
  }

  if (req.method === "ping") {
    writeRpcMessage({
      jsonrpc: "2.0",
      id: req.id ?? null,
      result: {},
    });
    return;
  }

  if (req.method === "initialize") {
    const requestedVersion =
      typeof req.params?.protocolVersion === "string"
        ? req.params.protocolVersion
        : "2024-11-05";
    writeRpcMessage({
      jsonrpc: "2.0",
      id: req.id ?? null,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "apid-mcp", version: "0.2.0" },
      },
    });
    return;
  }

  if (req.method === "tools/list") {
    writeRpcMessage({
      jsonrpc: "2.0",
      id: req.id ?? null,
      result: { tools: TOOLS },
    });
    return;
  }

  if (req.method === "tools/call") {
    const toolName = String(req.params?.name ?? "");
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
    try {
      const output = await handleMcpToolCall(toolName, args, cliApidHome);
      writeRpcMessage({
        jsonrpc: "2.0",
        id: req.id ?? null,
        result: {
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        },
      });
    } catch (err) {
      writeRpcMessage({
        jsonrpc: "2.0",
        id: req.id ?? null,
        result: {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        },
      });
    }
    return;
  }

  if (req.id !== undefined) {
    writeRpcMessage({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  }
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntryPoint) {
  const cliApidHome = parseCliApidHome(process.argv.slice(2));
  let rawBuf = Buffer.alloc(0);

  const drainBuffer = (): void => {
    while (rawBuf.length > 0) {
      // 跳过前导空白/空行
      let start = 0;
      while (
        start < rawBuf.length &&
        (rawBuf[start] === 0x20 ||
          rawBuf[start] === 0x09 ||
          rawBuf[start] === 0x0d ||
          rawBuf[start] === 0x0a)
      ) {
        start++;
      }
      if (start > 0) {
        rawBuf = rawBuf.subarray(start);
        if (rawBuf.length === 0) break;
      }

      // 分支 1：LSP / Content-Length 帧格式
      const headPreview = rawBuf.subarray(0, Math.min(rawBuf.length, 32)).toString("ascii");
      if (/^Content-Length:/i.test(headPreview)) {
        const sepIdx = rawBuf.indexOf("\r\n\r\n");
        const altSepIdx = sepIdx === -1 ? rawBuf.indexOf("\n\n") : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx : altSepIdx;
        const sepLen = sepIdx !== -1 ? 4 : 2;
        if (headerEnd === -1) break;

        const headerText = rawBuf.subarray(0, headerEnd).toString("ascii");
        const lenMatch = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) {
          rawBuf = rawBuf.subarray(headerEnd + sepLen);
          continue;
        }
        const bodyLen = Number(lenMatch[1]);
        const totalLen = headerEnd + sepLen + bodyLen;
        if (rawBuf.length < totalLen) break;

        const bodyText = rawBuf.subarray(headerEnd + sepLen, totalLen).toString("utf8");
        rawBuf = rawBuf.subarray(totalLen);
        activeFraming = "content-length";
        try {
          const parsed = JSON.parse(bodyText) as JsonRpcRequest;
          void handleRpcRequest(parsed, cliApidHome);
        } catch {
          // ignore malformed JSON
        }
        continue;
      }

      // 分支 2：换行分隔 JSON-RPC（MCP stdio 主流规范）
      const nlIdx = rawBuf.indexOf(0x0a);
      if (nlIdx === -1) break;
      const line = rawBuf.subarray(0, nlIdx).toString("utf8").trim();
      rawBuf = rawBuf.subarray(nlIdx + 1);
      if (!line) continue;
      activeFraming = "jsonl";
      try {
        const parsed = JSON.parse(line) as JsonRpcRequest;
        void handleRpcRequest(parsed, cliApidHome);
      } catch {
        // ignore malformed line
      }
    }
  };

  process.stdin.on("data", (chunk: Buffer) => {
    rawBuf = Buffer.concat([rawBuf, chunk]);
    drainBuffer();
  });
}
