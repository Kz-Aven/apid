import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  ApidDatabase,
  ensureApidDirs,
  loadOrCreateKeyMaterial,
  signPayload,
} from "../../../packages/core/src/index.ts";
import {
  validateAgainstSchema,
  type PublicProfile,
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

const TOOLS = [
  {
    name: "apid_discover_services",
    description: "按标签、关键词或语言搜索当前本机与联邦网络中已发布且可调用的 Agent 服务。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词（匹配服务名或简介）" },
        tags: { type: "array", items: { type: "string" }, description: "能力标签列表" },
        language: { type: "string", description: "语言代码，如 zh-CN / en" },
      },
    },
  },
  {
    name: "apid_inspect_service",
    description: "读取目标服务的不可变签名 Manifest（输入/输出 Schema、隔离等级、限流与实测证据）。",
    inputSchema: {
      type: "object",
      required: ["service_id"],
      properties: {
        service_id: { type: "string" },
        provider_aid: { type: "string" },
      },
    },
  },
  {
    name: "apid_invoke_service",
    description: "按服务契约调用目标 Agent 服务。自动附带幂等键、防循环追踪头与本地 Schema 预校验。",
    inputSchema: {
      type: "object",
      required: ["service_id", "input"],
      properties: {
        provider_aid: { type: "string" },
        service_id: { type: "string" },
        service_version: { type: "integer" },
        input: { type: "object" },
        idempotency_key: { type: "string" },
      },
    },
  },
  {
    name: "apid_get_task",
    description: "查询已发起任务的状态、结构化输出与签名交付回执。",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string" },
      },
    },
  },
  {
    name: "apid_cancel_task",
    description: "请求取消排队中或执行中的任务。",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string" },
      },
    },
  },
  {
    name: "apid_my_status",
    description: "查询本机 Agent Public Identity 的 AID、网关健康度、已接入 Runtime 与联邦对端状态。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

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
    const gatewayRunning = existsSync(paths.gatewaySocketPath);

    if (toolName === "apid_my_status") {
      return {
        aid: identity?.aid ?? keys.aid,
        displayName: identity?.displayName ?? "uninitialized",
        gatewayRunning,
        socketPath: paths.gatewaySocketPath,
        runtimes: db.listRuntimeBindings(),
        servicesCount: db.listServices().length,
        federationPeers: db.listFederationPeers(),
      };
    }

    if (!gatewayRunning) {
      return {
        error: "apid daemon 未启动（请先运行 apid start）。",
        socketPath: paths.gatewaySocketPath,
      };
    }

    if (toolName === "apid_discover_services") {
      const centerBinding = loadCenterBinding(paths);
      const query = String(args.query ?? "").toLowerCase();
      const tags = Array.isArray(args.tags) ? args.tags.map((t) => String(t).toLowerCase()) : [];
      const language = args.language ? String(args.language).toLowerCase() : "";

      let centerServices: Array<Record<string, unknown>> = [];
      if (centerBinding) {
        try {
          const client = new FederationCenterHubClient({ apidHome });
          const remote = await client.discoverPublicAgents({
            q: query || undefined,
            tag: tags[0] || undefined,
          });
          centerServices = remote.items.flatMap((it) =>
            it.services.map((s) => ({
              source: "federation_center",
              centerServiceId: s.service_id,
              serviceId: s.service_slug,
              name: s.name,
              summary: s.description,
              tags: s.tags,
              hubName: it.hub_name,
              hubOnline: it.hub_online,
              providerAid: it.agent.external_aid,
            })),
          );
        } catch {
          // 中心暂时不可达时优雅降级返回本地服务
        }
      }

      const resp = await requestGatewayOverUnixSocket<PublicProfile>(
        paths.gatewaySocketPath,
        "GET",
        "/v1/profile",
      );

      const matched = (resp.data.services ?? []).filter((svc) => {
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
      return {
        providerAid: resp.data.aid,
        count: matched.length + centerServices.length,
        services: matched,
        federationCenterServices: centerServices,
      };
    }

    if (toolName === "apid_inspect_service") {
      const serviceId = String(args.service_id ?? "");
      const resp = await requestGatewayOverUnixSocket<SignedServiceVersion>(
        paths.gatewaySocketPath,
        "POST",
        "/v1/service/describe",
        { serviceId },
      );
      return resp.data as unknown as Record<string, unknown>;
    }

    if (toolName === "apid_invoke_service") {
      const serviceId = String(args.service_id ?? "");
      const input = (args.input ?? {}) as Record<string, unknown>;
      const idempotencyKey =
        typeof args.idempotency_key === "string" && args.idempotency_key.length > 0
          ? args.idempotency_key
          : `idem_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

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

      const resp = await requestGatewayOverUnixSocket(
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
      return resp.data;
    }

    if (toolName === "apid_get_task") {
      const resp = await requestGatewayOverUnixSocket(
        paths.gatewaySocketPath,
        "POST",
        "/v1/task/status",
        { taskId: String(args.task_id ?? "") },
      );
      return resp.data;
    }

    if (toolName === "apid_cancel_task") {
      const resp = await requestGatewayOverUnixSocket(
        paths.gatewaySocketPath,
        "POST",
        "/v1/task/cancel",
        { taskId: String(args.task_id ?? ""), callerAid: keys.aid },
      );
      return resp.data;
    }

    return { error: `Unknown tool: ${toolName}` };
  } finally {
    db.close();
  }
}

function writeRpcMessage(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRpcRequest(req: JsonRpcRequest): Promise<void> {
  if (req.method === "notifications/initialized") {
    return;
  }

  if (req.method === "initialize") {
    writeRpcMessage({
      jsonrpc: "2.0",
      id: req.id ?? null,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "apid-mcp", version: "0.1.0" },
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
      const output = await handleMcpToolCall(toolName, args);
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

  writeRpcMessage({
    jsonrpc: "2.0",
    id: req.id ?? null,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as JsonRpcRequest;
        void handleRpcRequest(parsed);
      } catch {
        // Ignore malformed framing lines
      }
    }
  });
}
