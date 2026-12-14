import { chmodSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import {
  ApidError,
  ERROR_CODES,
  type AcceptMode,
  type InvokeServiceRequest,
} from "../../../packages/schemas/src/index.ts";
import {
  ApidDatabase,
  ApidGateway,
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

export async function startGatewayDaemon(options?: {
  apidHome?: string;
  simulatedRuntimes?: boolean;
  customExecutors?: Record<string, RuntimeExecutor>;
  getCenterStatus?: () => Record<string, unknown> | null;
}): Promise<GatewayDaemonHandle> {
  const paths = ensureApidDirs(options?.apidHome);
  const db = new ApidDatabase(paths.dbPath);
  const existingIdentity = db.getPrimaryIdentity();
  const keys = loadOrCreateKeyMaterial(paths, existingIdentity?.aid);
  const gateway = new ApidGateway({ db, keys, paths });
  const recoveredTasks = gateway.recoverInterruptedTasks();

  const useSimulated = options?.simulatedRuntimes ?? process.env.APID_SIMULATED_RUNTIMES === "1";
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
      const mode = binding.maxIsolationTier === "L3_OWNER" ? "owner_full" : "isolated";
      gateway.registerExecutor(binding.bindingId, new PiRuntimeAdapter(binding.profileDir, mode));
    } else if (binding.runtimeType === "hermes") {
      gateway.registerExecutor(binding.bindingId, new HermesRuntimeAdapter(binding.profileDir));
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
        sendJson(200, {
          ok: true,
          aid: identity?.aid ?? keys.aid,
          socketPath: paths.gatewaySocketPath,
          recoveredTasks,
          servicesCount: db.listServices().length,
          runtimesCount: db.listRuntimeBindings().length,
          ...(options?.getCenterStatus ? { center: options.getCenterStatus() } : {}),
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
        const tasks = db.listRecentTasks(60).map((t) => ({
          ...t,
          receipt: db.getReceiptByTaskId(t.taskId),
          voucher: db.getUsageVoucherByTaskId(t.taskId),
        }));
        const services = db.listServices().map((svc) => ({
          ...svc,
          dailyStats: db.getDailyServiceStats(svc.serviceId, todayPrefix),
          evidence: db.listEvidenceForService(svc.serviceId, svc.activeVersion),
        }));
        sendJson(200, {
          identity,
          costSummary: db.getTotalCostSummary(todayPrefix),
          runtimes: db.listRuntimeBindings(),
          services,
          knowledgePacks: gateway.listKnowledgePacks(),
          federationPeers: db.listFederationPeers(),
          tasks,
          audits: db.listAuditEvents(50),
          anet: detectAnetBinaries(),
          tailscale: detectTailscaleStatus(),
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
          sendJson(200, { ok: true, signed });
          return;
        }
        if (action === "pause") {
          db.updateServiceState(serviceId, "paused", false);
          sendJson(200, { ok: true, serviceId, state: "paused" });
          return;
        }
        if (action === "resume") {
          db.updateServiceState(serviceId, "published", true);
          sendJson(200, { ok: true, serviceId, state: "published" });
          return;
        }
        if (action === "retire") {
          db.updateServiceState(serviceId, "retired", false);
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
