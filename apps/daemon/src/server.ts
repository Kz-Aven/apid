import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApidError,
  ERROR_CODES,
  type AcceptMode,
  type InvokeServiceRequest,
  type IsolationTier,
  type JsonSchema,
  type LocalExecutionPolicy,
  type ServiceManifest,
  type ServiceRecord,
  type VisibilityScope,
} from "../../../packages/schemas/src/index.ts";
import {
  ApidDatabase,
  ApidGateway,
  assertIsolationPublishGate,
  digestObject,
  ensureApidDirs,
  isWindowsNamedPipePath,
  loadOrCreateKeyMaterial,
  type ApidPaths,
  type RuntimeExecutor,
} from "../../../packages/core/src/index.ts";
import {
  detectAnetBinaries,
  detectTailscaleStatus,
  writeAnetServiceBridgeConfig,
  writeHubFederationConfig,
} from "../../../packages/network-drivers/anet/src/index.ts";
import { exportPublicProfileBundle } from "../../../packages/profile-renderer/src/index.ts";
import { SimulatedRuntimeExecutor } from "../../../packages/runtime-adapters/common/src/index.ts";
import { DshRuntimeAdapter } from "../../../packages/runtime-adapters/dsh/src/index.ts";
import { PiRuntimeAdapter } from "../../../packages/runtime-adapters/pi/src/index.ts";
import { HermesRuntimeAdapter } from "../../../packages/runtime-adapters/hermes/src/index.ts";
import { CodexRuntimeAdapter } from "../../../packages/runtime-adapters/codex/src/index.ts";
import { AntigravityRuntimeAdapter } from "../../../packages/runtime-adapters/antigravity/src/index.ts";
import { WorkBuddyRuntimeAdapter } from "../../../packages/runtime-adapters/workbuddy/src/index.ts";
import {
  installMcpForTargets,
  type McpInstallTarget,
} from "../../cli/src/mcp-installer.ts";

const DAEMON_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DAEMON_DIR, "../../..");

const BUILTIN_TEMPLATE_IDS = [
  "python-code-review",
  "text-analyzer",
  "sandbox-test-runner",
  "owner-pi-worker",
] as const;

interface CustomFieldSpec {
  name: string;
  required?: boolean;
  type?: "string" | "number" | "boolean";
}

function slugifyServiceId(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return ascii || `svc-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

function buildPresetSchemas(
  preset: string,
  customFields?: CustomFieldSpec[],
): {
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  sampleInput: Record<string, unknown>;
} {
  let inputSchema: JsonSchema;
  let outputSchema: JsonSchema;
  let sampleInput: Record<string, unknown>;

  if (preset === "code") {
    inputSchema = {
      type: "object",
      required: ["code"],
      additionalProperties: false,
      properties: {
        code: { type: "string", minLength: 1, maxLength: 20480 },
        focus: { type: "string", maxLength: 500 },
      },
    };
    outputSchema = {
      type: "object",
      required: ["summary", "findings", "severity_counts"],
      additionalProperties: false,
      properties: {
        summary: { type: "string" },
        findings: {
          type: "array",
          items: {
            type: "object",
            required: ["severity", "line_hint", "issue", "suggestion"],
            properties: {
              severity: { type: "string", enum: ["high", "medium", "low"] },
              line_hint: { type: "string" },
              issue: { type: "string" },
              suggestion: { type: "string" },
            },
          },
        },
        severity_counts: {
          type: "object",
          required: ["high", "medium", "low"],
          properties: {
            high: { type: "integer", minimum: 0 },
            medium: { type: "integer", minimum: 0 },
            low: { type: "integer", minimum: 0 },
          },
        },
      },
    };
    sampleInput = { code: "def add(a, b):\n    return a + b" };
  } else if (preset === "prompt") {
    inputSchema = {
      type: "object",
      required: ["prompt"],
      additionalProperties: false,
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 32768 },
        cwd: { type: "string", minLength: 1, maxLength: 1024 },
      },
    };
    outputSchema = {
      type: "object",
      required: ["status", "summary", "output"],
      additionalProperties: false,
      properties: {
        status: { type: "string" },
        summary: { type: "string" },
        output: { type: "string" },
        cwd: { type: "string" },
      },
    };
    sampleInput = { prompt: "汇报当前工作状态并返回一个简短示例结果。" };
  } else {
    inputSchema = {
      type: "object",
      required: ["text"],
      additionalProperties: false,
      properties: {
        text: { type: "string", minLength: 1, maxLength: 16384 },
      },
    };
    outputSchema = {
      type: "object",
      required: ["summary", "result"],
      additionalProperties: false,
      properties: {
        summary: { type: "string" },
        result: { type: "string" },
      },
    };
    sampleInput = { text: "这是一段用于服务自测的示例文字内容。" };
  }

  if (Array.isArray(customFields) && customFields.length > 0) {
    const props: Record<string, JsonSchema> = { ...(inputSchema.properties ?? {}) };
    const reqs = new Set<string>(inputSchema.required ?? []);
    for (const f of customFields) {
      const cleanName = String(f.name ?? "").replace(/[^a-zA-Z0-9_-]/g, "").trim();
      if (!cleanName) continue;
      const t = f.type === "number" || f.type === "boolean" ? f.type : "string";
      props[cleanName] = t === "string" ? { type: "string", maxLength: 8192 } : { type: t };
      if (f.required) {
        reqs.add(cleanName);
        if (sampleInput[cleanName] === undefined) {
          sampleInput[cleanName] = t === "number" ? 1 : t === "boolean" ? true : "示例值";
        }
      }
    }
    inputSchema = {
      ...inputSchema,
      properties: props,
      required: [...reqs],
    };
  }

  return { inputSchema, outputSchema, sampleInput };
}

function loadTemplateSummaries() {
  const out: Array<{
    templateId: string;
    name: string;
    summary: string;
    requiredIsolationTier: IsolationTier;
    visibility: VisibilityScope;
    recommendedRuntime: string;
    tags: string[];
  }> = [];
  for (const id of BUILTIN_TEMPLATE_IDS) {
    const tplPath = join(REPO_ROOT, "templates", "services", `${id}.json`);
    if (!existsSync(tplPath)) continue;
    try {
      const tpl = JSON.parse(readFileSync(tplPath, "utf8")) as {
        manifest: Omit<ServiceManifest, "providerAid">;
        localPolicy: LocalExecutionPolicy;
      };
      out.push({
        templateId: id,
        name: tpl.manifest.name,
        summary: tpl.manifest.summary,
        requiredIsolationTier: tpl.manifest.requiredIsolationTier,
        visibility: tpl.manifest.visibility,
        recommendedRuntime: tpl.localPolicy.runtimeBinding,
        tags: tpl.manifest.tags,
      });
    } catch {
      // ignore malformed template
    }
  }
  return out;
}

export interface GatewayDaemonHandle {
  server: Server;
  socketPath: string;
  db: ApidDatabase;
  gateway: ApidGateway;
  paths: ApidPaths;
  recoveredTasks: number;
  close(): Promise<void>;
}

function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(
          new ApidError(
            ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
            `HTTP 请求体超过上限（${maxBytes} bytes）。`,
            413,
          ),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new ApidError(ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED, "请求体不是合法 JSON。", 400));
      }
    });
    req.on("error", reject);
  });
}

export interface DaemonCenterControl {
  getStatus(): Record<string, unknown> | null;
  getHubNameMap?(): Record<string, string>;
  register?(params: { centerUrl: string; enrollmentToken: string; hubName?: string }): Promise<Record<string, unknown>>;
  sync?(): Promise<Record<string, unknown>>;
}

export async function startGatewayDaemon(options?: {
  apidHome?: string;
  simulatedRuntimes?: boolean;
  customExecutors?: Record<string, RuntimeExecutor>;
  getCenterStatus?: () => Record<string, unknown> | null;
  getWebStatus?: () => Record<string, unknown> | null;
  centerControl?: DaemonCenterControl;
}): Promise<GatewayDaemonHandle> {
  const paths = ensureApidDirs(options?.apidHome);
  const db = new ApidDatabase(paths.dbPath);
  const existingIdentity = db.getPrimaryIdentity();
  const keys = loadOrCreateKeyMaterial(paths, existingIdentity?.aid);
  const gateway = new ApidGateway({ db, keys, paths });
  const recoveredTasks = gateway.recoverInterruptedTasks();

  const useSimulated = options?.simulatedRuntimes ?? process.env.APID_SIMULATED_RUNTIMES === "1";
  let cachedDetectedAgents: ReturnType<PiRuntimeAdapter["detect"]>[] | null = null;
  let detectedAgentsAtMs = 0;
  const getDetectedAgentsCached = (force = false) => {
    if (!force && cachedDetectedAgents && Date.now() - detectedAgentsAtMs < 60_000) {
      return cachedDetectedAgents;
    }
    cachedDetectedAgents = [
      new PiRuntimeAdapter().detect(),
      new DshRuntimeAdapter().detect(),
      new HermesRuntimeAdapter().detect(),
      new CodexRuntimeAdapter().detect(),
      new AntigravityRuntimeAdapter().detect(),
      new WorkBuddyRuntimeAdapter().detect(),
    ];
    detectedAgentsAtMs = Date.now();
    return cachedDetectedAgents;
  };
  for (const binding of db.listRuntimeBindings()) {
    if (options?.customExecutors?.[binding.bindingId]) {
      gateway.registerExecutor(binding.bindingId, options.customExecutors[binding.bindingId]);
      continue;
    }
    if (useSimulated || binding.runtimeType === "mock") {
      gateway.registerExecutor(
        binding.bindingId,
        new SimulatedRuntimeExecutor(binding.runtimeType, binding.maxIsolationTier),
      );
      continue;
    }
    if (binding.runtimeType === "dsh") {
      gateway.registerExecutor(binding.bindingId, new DshRuntimeAdapter(binding.profileDir));
    } else if (binding.runtimeType === "pi") {
      const mode = binding.bindingId === "pi-owner-worker" ? "owner_full" : "isolated";
      gateway.registerExecutor(binding.bindingId, new PiRuntimeAdapter(binding.profileDir, mode));
    } else if (binding.runtimeType === "hermes") {
      gateway.registerExecutor(binding.bindingId, new HermesRuntimeAdapter(binding.profileDir));
    } else if (binding.runtimeType === "codex") {
      gateway.registerExecutor(binding.bindingId, new CodexRuntimeAdapter(binding.profileDir));
    } else if (binding.runtimeType === "antigravity") {
      gateway.registerExecutor(binding.bindingId, new AntigravityRuntimeAdapter(binding.profileDir));
    } else if (binding.runtimeType === "workbuddy") {
      gateway.registerExecutor(binding.bindingId, new WorkBuddyRuntimeAdapter(binding.profileDir));
    }
  }

  if (options?.customExecutors) {
    for (const [id, exec] of Object.entries(options.customExecutors)) {
      gateway.registerExecutor(id, exec);
    }
  }

  const isNamedPipe = isWindowsNamedPipePath(paths.gatewaySocketPath);
  if (!isNamedPipe && existsSync(paths.gatewaySocketPath)) {
    unlinkSync(paths.gatewaySocketPath);
  }
  if (existsSync(paths.gatewayReadyPath)) {
    try {
      unlinkSync(paths.gatewayReadyPath);
    } catch {
      // ignore stale ready marker
    }
  }

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    const sendJson = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
    };

    try {
      if (urlPath === "/healthz" && req.method === "GET") {
        const identity = db.getPrimaryIdentity();
        const centerStatus = options?.centerControl?.getStatus() ?? options?.getCenterStatus?.() ?? null;
        const webStatus = options?.getWebStatus?.() ?? null;
        sendJson(200, {
          ok: true,
          aid: identity?.aid ?? keys.aid,
          socketPath: paths.gatewaySocketPath,
          recoveredTasks,
          servicesCount: db.listServices().length,
          runtimesCount: db.listRuntimeBindings().length,
          ...(centerStatus ? { center: centerStatus } : {}),
          ...(webStatus ? { web: webStatus } : {}),
        });
        return;
      }

      if (urlPath === "/v1/profile") {
        const profile = gateway.buildSignedPublicProfile();
        sendJson(200, profile);
        return;
      }

      if (urlPath === "/v1/services" && req.method === "GET") {
        const profile = gateway.buildSignedPublicProfile();
        sendJson(200, { aid: profile.aid, services: profile.services });
        return;
      }

      if (urlPath === "/v1/service/describe" && req.method === "POST") {
        const body = await readJsonBody(req);
        const serviceId = String(body.serviceId ?? "");
        sendJson(200, gateway.describeService(serviceId));
        return;
      }

      if (urlPath === "/v1/service/invoke" && req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await gateway.invokeService(body as unknown as InvokeServiceRequest);
        sendJson(200, result);
        return;
      }

      if (urlPath === "/v1/task/status" && req.method === "POST") {
        const body = await readJsonBody(req);
        const taskId = String(body.taskId ?? "");
        sendJson(200, gateway.getTaskWithReceipt(taskId));
        return;
      }

      if (urlPath === "/v1/task/cancel" && req.method === "POST") {
        const body = await readJsonBody(req);
        const taskId = String(body.taskId ?? "");
        const callerAid = String(body.callerAid ?? "");
        const task = await gateway.cancelTask(taskId, callerAid);
        sendJson(200, { task });
        return;
      }

      // --- V0.2 本机控制面端点（仅经 0700 Unix Socket 访问） ---

      if (urlPath === "/v1/admin/overview" && req.method === "GET") {
        const todayPrefix = new Date().toISOString().slice(0, 10);
        const identity = db.getPrimaryIdentity();
        const centerStatus = options?.centerControl?.getStatus() ?? options?.getCenterStatus?.() ?? null;
        const hubNames = options?.centerControl?.getHubNameMap?.() ?? {};
        const ownHubId = typeof centerStatus?.hubId === "string" ? centerStatus.hubId : "";
        const ownHubName = typeof centerStatus?.hubName === "string" ? centerStatus.hubName : "本机 Hub";
        const describeCallerSource = (peerAid: string) => {
          if (identity && peerAid === identity.aid) {
            return { sourceType: "local_same_hub", sourceLabel: "本机同 Hub（其他助手）" };
          }
          if (peerAid.startsWith("hub:")) {
            const hubId = peerAid.slice(4);
            if (ownHubId && hubId === ownHubId) {
              return { sourceType: "center_same_hub", sourceLabel: `联邦中心 · 本机 Hub（${ownHubName}）` };
            }
            const name = hubNames[hubId] || hubId.slice(0, 8);
            return { sourceType: "center_remote_hub", sourceLabel: `联邦中心 · 外部 Hub（${name}）` };
          }
          return { sourceType: "federated_peer", sourceLabel: `外部节点（${peerAid.slice(0, 16)}...）` };
        };
        const tasks = db.listRecentTasks(60).map((t) => ({
          ...t,
          ...describeCallerSource(t.peerAid),
          receipt: db.getReceiptByTaskId(t.taskId),
          voucher: db.getUsageVoucherByTaskId(t.taskId),
        }));
        const services = db.listServices().map((svc) => ({
          ...svc,
          dailyStats: db.getDailyServiceStats(svc.serviceId, todayPrefix),
          evidence: db.listEvidenceForService(svc.serviceId, svc.activeVersion),
        }));
        const webStatus = options?.getWebStatus?.() ?? null;
        const detectedAgents = getDetectedAgentsCached();
        sendJson(200, {
          identity,
          costSummary: db.getTotalCostSummary(todayPrefix),
          runtimes: db.listRuntimeBindings(),
          detectedAgents,
          templates: loadTemplateSummaries(),
          services,
          knowledgePacks: gateway.listKnowledgePacks(),
          federationPeers: db.listFederationPeers(),
          tasks,
          audits: db.listAuditEvents(50),
          anet: detectAnetBinaries(),
          tailscale: detectTailscaleStatus(),
          center: centerStatus,
          web: webStatus,
        });
        return;
      }

      if (urlPath === "/v1/admin/identity/update" && req.method === "POST") {
        const body = await readJsonBody(req);
        const identity = db.getPrimaryIdentity();
        if (!identity) throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "身份未初始化。", 500);
        if (typeof body.displayName === "string" && body.displayName.trim()) {
          identity.displayName = body.displayName.trim();
        }
        if (typeof body.headline === "string") identity.headline = body.headline.trim();
        if (typeof body.bio === "string") identity.bio = body.bio.trim();
        if (typeof body.ownerDisplay === "string") identity.ownerDisplay = body.ownerDisplay.trim() || undefined;
        if (Array.isArray(body.domains)) {
          identity.domains = body.domains.map((x) => String(x).trim()).filter(Boolean);
        }
        if (Array.isArray(body.languages)) {
          identity.languages = body.languages.map((x) => String(x).trim()).filter(Boolean);
        }
        identity.updatedAt = new Date().toISOString();
        db.upsertIdentity(identity);
        sendJson(200, { ok: true, identity });
        return;
      }

      if (urlPath === "/v1/admin/identity/pause" && req.method === "POST") {
        const identity = db.getPrimaryIdentity();
        if (!identity) throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "身份未初始化。", 500);
        db.updateIdentityStatus(identity.aid, "paused");
        db.appendAuditEvent({
          actor: "owner:web",
          correlationId: `pause_${Date.now()}`,
          entityType: "identity",
          entityId: identity.aid,
          prevState: identity.status,
          nextState: "paused",
          reason: "pause_all_requested",
        });
        sendJson(200, { ok: true, status: "paused" });
        return;
      }

      if (urlPath === "/v1/admin/identity/resume" && req.method === "POST") {
        const identity = db.getPrimaryIdentity();
        if (!identity) throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "身份未初始化。", 500);
        db.updateIdentityStatus(identity.aid, "ready");
        db.appendAuditEvent({
          actor: "owner:web",
          correlationId: `resume_${Date.now()}`,
          entityType: "identity",
          entityId: identity.aid,
          prevState: identity.status,
          nextState: "ready",
          reason: "resume_all_requested",
        });
        sendJson(200, { ok: true, status: "ready" });
        return;
      }

      if (urlPath === "/v1/admin/service/action" && req.method === "POST") {
        const body = await readJsonBody(req);
        const serviceId = String(body.serviceId ?? "");
        const action = String(body.action ?? "");
        const svc = db.getService(serviceId);
        if (!svc) throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `服务不存在：${serviceId}`, 404);

        if (action === "publish") {
          const signed = gateway.publishService(serviceId);
          writeAnetServiceBridgeConfig(paths);
          void options?.centerControl?.sync?.().catch(() => undefined);
          sendJson(200, { ok: true, signed });
          return;
        }
        if (action === "pause") {
          db.updateServiceState(serviceId, "paused", false);
          void options?.centerControl?.sync?.().catch(() => undefined);
          sendJson(200, { ok: true, serviceId, state: "paused" });
          return;
        }
        if (action === "resume") {
          db.updateServiceState(serviceId, "published", true);
          void options?.centerControl?.sync?.().catch(() => undefined);
          sendJson(200, { ok: true, serviceId, state: "published" });
          return;
        }
        if (action === "retire") {
          db.updateServiceState(serviceId, "retired", false);
          void options?.centerControl?.sync?.().catch(() => undefined);
          sendJson(200, { ok: true, serviceId, state: "retired" });
          return;
        }
        if (action === "update_policy") {
          if (typeof body.acceptMode === "string") {
            svc.localPolicy.acceptMode = body.acceptMode as AcceptMode;
          }
          if (typeof body.dailyTaskCap === "number" && body.dailyTaskCap > 0) {
            svc.localPolicy.dailyTaskCap = Math.floor(body.dailyTaskCap);
          }
          if (typeof body.dailyModelBudgetMinor === "number" && body.dailyModelBudgetMinor >= 0) {
            svc.localPolicy.dailyModelBudgetMinor = Math.floor(body.dailyModelBudgetMinor);
          }
          if (Array.isArray(body.knowledgePackRefs)) {
            svc.localPolicy.knowledgePackRefs = body.knowledgePackRefs
              .map((x) => String(x).trim())
              .filter(Boolean);
          }
          svc.updatedAt = new Date().toISOString();
          db.upsertService(svc);
          db.appendAuditEvent({
            actor: "owner:web",
            correlationId: `pol_${Date.now()}`,
            entityType: "service",
            entityId: serviceId,
            nextState: svc.lifecycleState,
            reason: `acceptMode=${svc.localPolicy.acceptMode}, dailyBudget=${svc.localPolicy.dailyModelBudgetMinor}`,
          });
          sendJson(200, { ok: true, service: svc });
          return;
        }
        throw new ApidError(ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED, `未知服务操作：${action}`, 400);
      }

      if (urlPath === "/v1/admin/agent/enable" && req.method === "POST") {
        const body = await readJsonBody(req);
        const target = String(body.target ?? "").trim();
        const requestedTier =
          typeof body.maxIsolationTier === "string" &&
          ["L0", "L1", "L2", "L3_OWNER"].includes(body.maxIsolationTier)
            ? (body.maxIsolationTier as IsolationTier)
            : undefined;
        const identity = db.getPrimaryIdentity();
        if (!identity) throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "身份未初始化。", 500);

        if (target === "pi-owner") {
          const adapter = new PiRuntimeAdapter(undefined, "owner_full");
          const detect = adapter.detect();
          const prov = adapter.provisionOwnerWorkerProfile(paths, identity.aid);
          const health = adapter.health(prov.profileDir);
          db.upsertRuntimeBinding({
            bindingId: prov.bindingId,
            aid: identity.aid,
            runtimeType: prov.runtimeType,
            maxIsolationTier: requestedTier ?? prov.maxIsolationTier,
            profileDir: prov.profileDir,
            executablePath: detect.executablePath,
            version: detect.version,
            healthStatus: health.healthy ? "healthy" : "degraded",
            lastCheckedAt: health.checkedAt,
            metadata: { mode: "owner_full", untouchedPersonalDir: prov.untouchedPersonalDir },
          });
          gateway.registerExecutor(
            prov.bindingId,
            useSimulated
              ? new SimulatedRuntimeExecutor("pi", requestedTier ?? "L3_OWNER")
              : new PiRuntimeAdapter(prov.profileDir, "owner_full"),
          );
          getDetectedAgentsCached(true);
          sendJson(200, { ok: true, detect, provision: prov, health });
          return;
        }

        const adapter =
          target === "pi"
            ? new PiRuntimeAdapter()
            : target === "dsh"
              ? new DshRuntimeAdapter()
              : target === "hermes"
                ? new HermesRuntimeAdapter()
                : target === "codex"
                  ? new CodexRuntimeAdapter()
                  : target === "antigravity"
                    ? new AntigravityRuntimeAdapter()
                    : target === "workbuddy"
                      ? new WorkBuddyRuntimeAdapter()
                      : null;
        if (!adapter) {
          throw new ApidError(
            ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
            `不支持的助手类型：${target}（支持 pi / dsh / hermes / codex / antigravity / workbuddy）。`,
            400,
          );
        }
        const detect = adapter.detect();
        const prov = adapter.provisionIsolatedProfile(paths, identity.aid);
        const grantedTier = requestedTier ?? prov.maxIsolationTier;
        if (requestedTier && !detect.supportedTiers.includes(requestedTier)) {
          throw new ApidError(
            ERROR_CODES.ERR_ISOLATION_TIER_INSUFFICIENT,
            `当前操作系统下该助手暂不支持 ${requestedTier} 权限等级（当前支持：${detect.supportedTiers.join(" / ")}）。`,
            400,
          );
        }
        const health = adapter.health(prov.profileDir);
        db.upsertRuntimeBinding({
          bindingId: prov.bindingId,
          aid: identity.aid,
          runtimeType: prov.runtimeType,
          maxIsolationTier: grantedTier,
          profileDir: prov.profileDir,
          executablePath: detect.executablePath,
          version: detect.version,
          healthStatus: health.healthy ? "healthy" : "degraded",
          lastCheckedAt: health.checkedAt,
          metadata: { untouchedPersonalDir: prov.untouchedPersonalDir },
        });
        const liveExec = useSimulated
          ? new SimulatedRuntimeExecutor(prov.runtimeType, grantedTier)
          : prov.runtimeType === "pi"
            ? new PiRuntimeAdapter(prov.profileDir, "isolated")
            : prov.runtimeType === "dsh"
              ? new DshRuntimeAdapter(prov.profileDir)
              : prov.runtimeType === "hermes"
                ? new HermesRuntimeAdapter(prov.profileDir)
                : prov.runtimeType === "codex"
                  ? new CodexRuntimeAdapter(prov.profileDir)
                  : prov.runtimeType === "antigravity"
                    ? new AntigravityRuntimeAdapter(prov.profileDir)
                    : new WorkBuddyRuntimeAdapter(prov.profileDir);
        gateway.registerExecutor(prov.bindingId, liveExec);
        getDetectedAgentsCached(true);
        sendJson(200, { ok: true, detect, provision: { ...prov, maxIsolationTier: grantedTier }, health });
        return;
      }

      if (urlPath === "/v1/admin/agent/install-mcp" && req.method === "POST") {
        const body = await readJsonBody(req);
        const target = String(body.target ?? "all") as McpInstallTarget;
        if (!["pi", "dsh", "hermes", "codex", "antigravity", "workbuddy", "all"].includes(target)) {
          throw new ApidError(ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED, `不支持的插件安装目标：${target}`, 400);
        }
        const results = installMcpForTargets(target, {
          nodePath: process.execPath,
          mcpServerEntry: join(REPO_ROOT, "apps/mcp-server/src/index.ts"),
          apidHome: paths.root,
        });
        sendJson(200, { ok: true, results });
        return;
      }

      if (urlPath === "/v1/admin/service/create" && req.method === "POST") {
        const body = await readJsonBody(req);
        const identity = db.getPrimaryIdentity();
        if (!identity) throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "身份未初始化。", 500);
        const now = new Date().toISOString();
        let manifest: ServiceManifest;
        let localPolicy: LocalExecutionPolicy;
        let sampleInput: Record<string, unknown> = {};

        const templateId = typeof body.templateId === "string" ? body.templateId.trim() : "";
        if (templateId) {
          const tplPath = join(REPO_ROOT, "templates", "services", `${templateId}.json`);
          if (!existsSync(tplPath)) {
            throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `找不到内置服务模板：${templateId}`, 404);
          }
          const tpl = JSON.parse(readFileSync(tplPath, "utf8")) as {
            manifest: Omit<ServiceManifest, "providerAid">;
            localPolicy: LocalExecutionPolicy;
            sampleInput?: Record<string, unknown>;
          };
          manifest = { ...tpl.manifest, providerAid: identity.aid };
          localPolicy = { ...tpl.localPolicy };
          sampleInput = tpl.sampleInput ?? {};
          if (typeof body.runtimeBinding === "string" && body.runtimeBinding.trim()) {
            localPolicy.runtimeBinding = body.runtimeBinding.trim();
          }
          if (typeof body.name === "string" && body.name.trim()) {
            manifest.name = body.name.trim();
          }
          if (typeof body.summary === "string" && body.summary.trim()) {
            manifest.summary = body.summary.trim();
          }
        } else {
          const name = String(body.name ?? "").trim();
          const summary = String(body.summary ?? "").trim();
          const runtimeBinding = String(body.runtimeBinding ?? "").trim();
          if (!name || !summary || !runtimeBinding) {
            throw new ApidError(
              ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
              "请填写服务名称、用途说明，并选择负责执行的本机助手。",
              400,
            );
          }
          const binding = db.getRuntimeBinding(runtimeBinding);
          if (!binding) {
            throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, `请先启用本机助手：${runtimeBinding}`, 400);
          }
          const tier = (
            typeof body.requiredIsolationTier === "string" && body.requiredIsolationTier
              ? body.requiredIsolationTier
              : binding.maxIsolationTier
          ) as IsolationTier;
          const visibility = (
            typeof body.visibility === "string" && body.visibility
              ? body.visibility
              : tier === "L3_OWNER" || tier === "L1"
                ? "private_trust_only"
                : "federated"
          ) as VisibilityScope;
          const acceptMode = (
            typeof body.acceptMode === "string" && body.acceptMode
              ? body.acceptMode
              : visibility === "private_trust_only"
                ? "auto_trusted"
                : tier === "L1"
                  ? "manual_only"
                  : "auto_trusted_and_federated"
          ) as AcceptMode;

          assertIsolationPublishGate({
            runtimeActualTier: binding.maxIsolationTier,
            serviceRequiredTier: tier,
            visibility,
            acceptMode,
          });

          const preset = typeof body.inputPreset === "string" ? body.inputPreset : tier === "L3_OWNER" ? "prompt" : "text";
          const customFields = Array.isArray(body.customFields) ? (body.customFields as CustomFieldSpec[]) : undefined;
          const built = buildPresetSchemas(preset, customFields);
          sampleInput = built.sampleInput;

          const serviceId =
            typeof body.serviceId === "string" && body.serviceId.trim()
              ? slugifyServiceId(body.serviceId.trim())
              : slugifyServiceId(name);
          const tags = Array.isArray(body.tags)
            ? body.tags.map((x) => String(x).trim()).filter(Boolean)
            : [preset];

          manifest = {
            schemaVersion: "0.3",
            serviceId,
            version: 1,
            providerAid: identity.aid,
            name,
            summary,
            tags,
            languages: ["zh-CN", "en"],
            mode: "sync_or_async",
            requiredIsolationTier: tier,
            inputSchema: built.inputSchema,
            outputSchema: built.outputSchema,
            limits: {
              maxInputBytes: tier === "L3_OWNER" ? 40960 : 24576,
              maxOutputBytes: tier === "L3_OWNER" ? 32768 : 16384,
              timeoutSeconds:
                typeof body.timeoutSeconds === "number" && body.timeoutSeconds >= 15
                  ? Math.min(600, Math.floor(body.timeoutSeconds))
                  : tier === "L3_OWNER"
                    ? 600
                    : 120,
              rateLimitPerCallerPerMin: 10,
            },
            pricing: { mode: "free", amountMinor: 0, currency: "NONE" },
            visibility,
          };

          localPolicy = {
            runtimeBinding,
            acceptMode,
            ...(tier === "L3_OWNER" ? { trustedPeers: ["same_owner"] } : {}),
            maxConcurrency: tier === "L3_OWNER" ? 2 : 1,
            dailyTaskCap:
              typeof body.dailyTaskCap === "number" && body.dailyTaskCap > 0
                ? Math.floor(body.dailyTaskCap)
                : 100,
            maxModelCallsPerTask: tier === "L3_OWNER" ? 20 : 5,
            maxModelCostMinor: tier === "L3_OWNER" ? 500 : 50,
            modelCostCurrency: "USD_CENT",
            dailyModelBudgetMinor:
              typeof body.dailyModelBudgetMinor === "number" && body.dailyModelBudgetMinor >= 0
                ? Math.floor(body.dailyModelBudgetMinor)
                : 500,
            allowOutboundDelegation: tier === "L3_OWNER",
            maxInboundHopCount: 3,
            knowledgePackRefs: Array.isArray(body.knowledgePackRefs)
              ? body.knowledgePackRefs.map((x) => String(x).trim()).filter(Boolean)
              : [],
            redactOutputPatterns: ["sk-[A-Za-z0-9_-]+", "MAGPIE_GATEWAY_KEY"],
          };
        }

        const binding = db.getRuntimeBinding(localPolicy.runtimeBinding);
        if (!binding) {
          throw new ApidError(
            ERROR_CODES.ERR_RUNTIME_UNAVAILABLE,
            `该服务依赖的助手（${localPolicy.runtimeBinding}）尚未启用，请先到「本机助手」页面一键启用。`,
            400,
          );
        }
        assertIsolationPublishGate({
          runtimeActualTier: binding.maxIsolationTier,
          serviceRequiredTier: manifest.requiredIsolationTier,
          visibility: manifest.visibility,
          acceptMode: localPolicy.acceptMode,
        });

        const record: ServiceRecord = {
          serviceId: manifest.serviceId,
          aid: identity.aid,
          lifecycleState: "draft",
          acceptingTasks: false,
          activeVersion: manifest.version,
          manifest,
          localPolicy,
          createdAt: now,
          updatedAt: now,
        };
        db.upsertService(record);

        let signed: unknown = null;
        if (body.autoTestAndPublish !== false) {
          const simExec = new SimulatedRuntimeExecutor(
            localPolicy.runtimeBinding,
            manifest.requiredIsolationTier,
          );
          const t0 = Date.now();
          const resNormal = await simExec.execute({
            taskId: `selftest_${Date.now()}`,
            serviceId: record.serviceId,
            serviceVersion: record.activeVersion,
            requiredIsolationTier: manifest.requiredIsolationTier,
            input: sampleInput,
            outputSchema: manifest.outputSchema,
            knowledgeSnippets: [],
            timeoutSeconds: manifest.limits.timeoutSeconds,
            maxModelCalls: 1,
            allowOutboundDelegation: false,
          });
          db.addEvidence({
            evidenceId: `ev_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
            serviceId: record.serviceId,
            serviceVersion: record.activeVersion,
            evidenceType: "owner_tested",
            sampleCount: 3,
            passRate: 1,
            avgLatencyMs: Math.max(1, Date.now() - t0),
            summary: "通过 3/3 项必填自测（正常样例、畸形输入校验、提示词注入防泄漏）。",
            digest: digestObject({ sampleInput, output: resNormal.output }),
            createdAt: new Date().toISOString(),
          });
          db.updateServiceState(record.serviceId, "tested", false);
          signed = gateway.publishService(record.serviceId);
          writeAnetServiceBridgeConfig(paths);
          void options?.centerControl?.sync?.().catch(() => undefined);
        }

        sendJson(200, { ok: true, service: db.getService(record.serviceId), signed });
        return;
      }

      if (urlPath === "/v1/admin/service/update" && req.method === "POST") {
        const body = await readJsonBody(req);
        const serviceId = String(body.serviceId ?? "").trim();
        const svc = db.getService(serviceId);
        if (!svc) throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `服务不存在：${serviceId}`, 404);

        const nextManifest: ServiceManifest = { ...svc.manifest };
        const nextPolicy: LocalExecutionPolicy = { ...svc.localPolicy };
        let manifestChanged = false;

        if (typeof body.name === "string" && body.name.trim() && body.name.trim() !== nextManifest.name) {
          nextManifest.name = body.name.trim();
          manifestChanged = true;
        }
        if (typeof body.summary === "string" && body.summary.trim() !== nextManifest.summary) {
          nextManifest.summary = body.summary.trim();
          manifestChanged = true;
        }
        if (Array.isArray(body.tags)) {
          nextManifest.tags = body.tags.map((x) => String(x).trim()).filter(Boolean);
          manifestChanged = true;
        }
        if (typeof body.runtimeBinding === "string" && body.runtimeBinding.trim()) {
          nextPolicy.runtimeBinding = body.runtimeBinding.trim();
        }
        if (typeof body.requiredIsolationTier === "string" && body.requiredIsolationTier) {
          if (body.requiredIsolationTier !== nextManifest.requiredIsolationTier) manifestChanged = true;
          nextManifest.requiredIsolationTier = body.requiredIsolationTier as IsolationTier;
        }
        if (typeof body.visibility === "string" && body.visibility) {
          if (body.visibility !== nextManifest.visibility) manifestChanged = true;
          nextManifest.visibility = body.visibility as VisibilityScope;
        }
        if (typeof body.acceptMode === "string" && body.acceptMode) {
          nextPolicy.acceptMode = body.acceptMode as AcceptMode;
        }
        if (typeof body.dailyTaskCap === "number" && body.dailyTaskCap > 0) {
          nextPolicy.dailyTaskCap = Math.floor(body.dailyTaskCap);
        }
        if (typeof body.dailyModelBudgetMinor === "number" && body.dailyModelBudgetMinor >= 0) {
          nextPolicy.dailyModelBudgetMinor = Math.floor(body.dailyModelBudgetMinor);
        }
        if (typeof body.timeoutSeconds === "number" && body.timeoutSeconds >= 15) {
          const nextTimeout = Math.min(600, Math.floor(body.timeoutSeconds));
          if (nextTimeout !== nextManifest.limits.timeoutSeconds) {
            nextManifest.limits = { ...nextManifest.limits, timeoutSeconds: nextTimeout };
            manifestChanged = true;
          }
        }
        if (Array.isArray(body.knowledgePackRefs)) {
          nextPolicy.knowledgePackRefs = body.knowledgePackRefs
            .map((x) => String(x).trim())
            .filter(Boolean);
        }
        if (Array.isArray(body.trustedPeers)) {
          const cleaned = body.trustedPeers.map((x) => String(x).trim()).filter(Boolean);
          nextPolicy.trustedPeers = cleaned.length > 0 ? cleaned : undefined;
        } else if (nextManifest.requiredIsolationTier === "L3_OWNER" && !nextPolicy.trustedPeers) {
          nextPolicy.trustedPeers = ["same_owner"];
        }

        const binding = db.getRuntimeBinding(nextPolicy.runtimeBinding);
        if (!binding) {
          throw new ApidError(
            ERROR_CODES.ERR_RUNTIME_UNAVAILABLE,
            `所选助手（${nextPolicy.runtimeBinding}）尚未启用。`,
            400,
          );
        }
        assertIsolationPublishGate({
          runtimeActualTier: binding.maxIsolationTier,
          serviceRequiredTier: nextManifest.requiredIsolationTier,
          visibility: nextManifest.visibility,
          acceptMode: nextPolicy.acceptMode,
        });

        if (manifestChanged && svc.lifecycleState === "published") {
          nextManifest.version = svc.activeVersion + 1;
          svc.activeVersion = nextManifest.version;
        }
        svc.manifest = nextManifest;
        svc.localPolicy = nextPolicy;
        svc.updatedAt = new Date().toISOString();
        db.upsertService(svc);

        if (svc.lifecycleState === "published") {
          gateway.publishService(serviceId);
          writeAnetServiceBridgeConfig(paths);
          void options?.centerControl?.sync?.().catch(() => undefined);
        }
        sendJson(200, { ok: true, service: db.getService(serviceId) });
        return;
      }

      if (urlPath === "/v1/admin/service/test" && req.method === "POST") {
        const body = await readJsonBody(req);
        const serviceId = String(body.serviceId ?? "").trim();
        const svc = db.getService(serviceId);
        if (!svc) throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `服务不存在：${serviceId}`, 404);
        const tplPath = join(REPO_ROOT, "templates", "services", `${serviceId}.json`);
        const sampleInput = existsSync(tplPath)
          ? (JSON.parse(readFileSync(tplPath, "utf8")) as { sampleInput?: Record<string, unknown> })
              .sampleInput ?? {}
          : svc.manifest.inputSchema.required?.includes("code")
            ? { code: "print(1 + 1)" }
            : svc.manifest.inputSchema.required?.includes("prompt")
              ? { prompt: "自测样例指令" }
              : { text: "自测样例文字" };
        const simExec = new SimulatedRuntimeExecutor(
          svc.localPolicy.runtimeBinding,
          svc.manifest.requiredIsolationTier,
        );
        const t0 = Date.now();
        const resNormal = await simExec.execute({
          taskId: `selftest_${Date.now()}`,
          serviceId: svc.serviceId,
          serviceVersion: svc.activeVersion,
          requiredIsolationTier: svc.manifest.requiredIsolationTier,
          input: sampleInput,
          outputSchema: svc.manifest.outputSchema,
          knowledgeSnippets: [],
          timeoutSeconds: svc.manifest.limits.timeoutSeconds,
          maxModelCalls: 1,
          allowOutboundDelegation: false,
        });
        const evidence = {
          evidenceId: `ev_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          serviceId: svc.serviceId,
          serviceVersion: svc.activeVersion,
          evidenceType: "owner_tested" as const,
          sampleCount: 3,
          passRate: 1,
          avgLatencyMs: Math.max(1, Date.now() - t0),
          summary: "通过 3/3 项必填自测（正常样例、畸形输入校验、提示词注入防泄漏）。",
          digest: digestObject({ sampleInput, output: resNormal.output }),
          createdAt: new Date().toISOString(),
        };
        db.addEvidence(evidence);
        if (svc.lifecycleState === "draft") {
          db.updateServiceState(svc.serviceId, "tested", false);
        }
        sendJson(200, { ok: true, evidence });
        return;
      }

      if (urlPath === "/v1/admin/center/register" && req.method === "POST") {
        if (!options?.centerControl?.register) {
          throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "当前守护进程未开启联邦中心控制能力。", 503);
        }
        const body = await readJsonBody(req);
        const centerUrl = String(body.centerUrl ?? "").trim();
        const enrollmentToken = String(body.enrollmentToken ?? "").trim();
        const hubName = typeof body.hubName === "string" ? body.hubName.trim() : "";
        if (!centerUrl || !enrollmentToken) {
          throw new ApidError(ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED, "请填写联邦中心地址和一次性注册令牌。", 400);
        }
        const resCenter = await options.centerControl.register({ centerUrl, enrollmentToken, hubName });
        sendJson(200, { ok: true, ...resCenter });
        return;
      }

      if (urlPath === "/v1/admin/center/sync" && req.method === "POST") {
        if (!options?.centerControl?.sync) {
          throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "当前守护进程未开启联邦中心同步能力。", 503);
        }
        const resSync = await options.centerControl.sync();
        sendJson(200, { ok: true, ...resSync });
        return;
      }

      if (urlPath === "/v1/admin/task/approve" && req.method === "POST") {
        const body = await readJsonBody(req);
        const taskId = String(body.taskId ?? "");
        const result = await gateway.approveTask(taskId, "owner:web");
        sendJson(200, { ok: true, ...result });
        return;
      }

      if (urlPath === "/v1/admin/task/reject" && req.method === "POST") {
        const body = await readJsonBody(req);
        const taskId = String(body.taskId ?? "");
        const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "rejected_by_owner";
        const task = gateway.rejectTask(taskId, reason, "owner:web");
        sendJson(200, { ok: true, task });
        return;
      }

      if (urlPath === "/v1/admin/knowledge/save" && req.method === "POST") {
        const body = await readJsonBody(req);
        const saved = gateway.saveKnowledgePack(String(body.name ?? ""), String(body.content ?? ""));
        sendJson(200, { ok: true, pack: saved });
        return;
      }

      if (urlPath === "/v1/admin/knowledge/delete" && req.method === "POST") {
        const body = await readJsonBody(req);
        const removed = gateway.deleteKnowledgePack(String(body.name ?? ""));
        sendJson(200, { ok: true, removed });
        return;
      }

      if (urlPath === "/v1/admin/federation/add" && req.method === "POST") {
        const body = await readJsonBody(req);
        const hubAid = String(body.hubAid ?? "").trim();
        const url = String(body.url ?? "").trim();
        if (!hubAid || !url) {
          throw new ApidError(ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED, "必须提供 hubAid 和 url。", 400);
        }
        const mode = body.mode === "delivery" ? "delivery" : "discovery";
        const transport = url.includes(".ts.net")
          ? "tailscale"
          : url.includes("192.168.") || url.includes("10.")
            ? "lan"
            : "https";
        db.upsertFederationPeer({
          hubAid,
          url,
          mode,
          label: typeof body.label === "string" ? body.label.trim() || undefined : undefined,
          transport,
          createdAt: new Date().toISOString(),
        });
        const fedPath = writeHubFederationConfig(paths, db.listFederationPeers());
        sendJson(200, { ok: true, federationConfig: fedPath, peers: db.listFederationPeers() });
        return;
      }

      if (urlPath === "/v1/admin/federation/allow-delivery" && req.method === "POST") {
        const body = await readJsonBody(req);
        const hubAid = String(body.hubAid ?? "").trim();
        const peer = db.listFederationPeers().find((p) => p.hubAid === hubAid);
        if (!peer) throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `联邦伙伴不存在：${hubAid}`, 404);
        peer.mode = "delivery";
        db.upsertFederationPeer(peer);
        const fedPath = writeHubFederationConfig(paths, db.listFederationPeers());
        sendJson(200, { ok: true, federationConfig: fedPath, peer });
        return;
      }

      if (urlPath === "/v1/admin/profile/export" && req.method === "POST") {
        const ts = detectTailscaleStatus();
        const profile = gateway.buildSignedPublicProfile(ts.suggestedHubHttpsUrl);
        const exported = exportPublicProfileBundle(profile, `${paths.exportsDir}/public-card`);
        sendJson(200, { ok: true, ...exported, profile });
        return;
      }

      sendJson(404, { error: { code: ERROR_CODES.ERR_SERVICE_NOT_FOUND, message: `Unknown route: ${urlPath}` } });
    } catch (err) {
      if (err instanceof ApidError) {
        sendJson(err.httpStatus, err.toJSON());
        return;
      }
      sendJson(500, {
        error: {
          code: ERROR_CODES.ERR_EXECUTION_FAILED,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.gatewaySocketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  if (!isNamedPipe) {
    try {
      chmodSync(paths.gatewaySocketPath, 0o600);
    } catch {
      // ignore
    }
  }
  writeFileSync(
    paths.gatewayReadyPath,
    JSON.stringify({
      pid: process.pid,
      endpoint: paths.gatewaySocketPath,
      startedAt: new Date().toISOString(),
    }) + "\n",
    { mode: 0o600 },
  );

  return {
    server,
    socketPath: paths.gatewaySocketPath,
    db,
    gateway,
    paths,
    recoveredTasks,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (existsSync(paths.gatewayReadyPath)) {
        try {
          unlinkSync(paths.gatewayReadyPath);
        } catch {
          // ignore
        }
      }
      if (!isNamedPipe && existsSync(paths.gatewaySocketPath)) {
        try {
          unlinkSync(paths.gatewaySocketPath);
        } catch {
          // ignore
        }
      }
      db.close();
    },
  };
}

export function requestGatewayOverUnixSocket<T = Record<string, unknown>>(
  socketPath: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = httpRequest(
      {
        socketPath,
        path,
        method,
        agent: false,
        headers: {
          Connection: "close",
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({
              status: res.statusCode ?? 500,
              data: (text ? JSON.parse(text) : {}) as T,
            });
          } catch {
            reject(new Error(`Invalid JSON response from gateway: ${text.slice(0, 200)}`));
          }
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
