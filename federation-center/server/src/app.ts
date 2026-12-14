import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateAgainstSchema } from "../../../packages/schemas/src/index.ts";
import { renderPortalHtml } from "../../web/portal.ts";
import {
  buildSessionCookie,
  FixedWindowLimiter,
  generateOpaqueToken,
  hashSecretToken,
  parseCookies,
  verifyAdminPassword,
  verifyHubChallengeSignature,
} from "./auth.ts";
import { HubConnectionManager } from "./hub-manager.ts";
import type { FederationStore } from "./storage/interface.ts";
import {
  CENTER_PROTOCOL_VERSION,
  CenterHttpError,
  MAX_WSS_MESSAGE_BYTES,
  type AdminSessionRecord,
  type CatalogAgentInput,
  type HubRecord,
} from "./types.ts";
import { acceptWebSocketUpgrade } from "./ws-codec.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const OPENAPI_PATH = resolve(THIS_DIR, "../../docs/openapi.json");
const ADMIN_COOKIE_NAME = "apid_admin_session";

export interface CenterServerConfig {
  host?: string;
  port?: number;
  domain: string;
  baseUrl: string;
  federationId: string;
  federationName?: string;
  secureCookies?: boolean;
  maxConcurrentTasksPerHub?: number;
  maxPendingQueuePerHub?: number;
  defaultTaskDeadlineSec?: number;
  heartbeatTimeoutMs?: number;
}

export interface CenterServerHandle {
  server: Server;
  host: string;
  port: number;
  baseUrl: string;
  federationId: string;
  store: FederationStore;
  hubs: HubConnectionManager;
  close(): Promise<void>;
}

function readJsonBody(req: IncomingMessage, maxBytes = MAX_WSS_MESSAGE_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new CenterHttpError(413, "ERR_PAYLOAD_TOO_LARGE", `请求体超过 ${maxBytes} 字节上限。`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new CenterHttpError(400, "ERR_INVALID_JSON", "请求体必须是 JSON 对象。"));
          return;
        }
        resolvePromise(parsed as Record<string, unknown>);
      } catch {
        reject(new CenterHttpError(400, "ERR_INVALID_JSON", "请求体不是合法 JSON。"));
      }
    });
    req.on("error", reject);
  });
}

function extractBearer(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return null;
  const tok = auth.slice("Bearer ".length).trim();
  return tok || null;
}

export async function startFederationCenterServer(
  store: FederationStore,
  config: CenterServerConfig,
): Promise<CenterServerHandle> {
  await store.init();
  // 重启后不能沿用旧在线状态（Spec 7）
  await store.resetAllHubsOffline();

  const federation = await store.ensureFederation({
    federationId: config.federationId,
    name: config.federationName ?? "APID Federation Center",
    baseUrl: config.baseUrl,
    protocolVersion: CENTER_PROTOCOL_VERSION,
  });

  const hubs = new HubConnectionManager(store, {
    heartbeatTimeoutMs: config.heartbeatTimeoutMs ?? 90_000,
    maxMessageBytes: MAX_WSS_MESSAGE_BYTES,
  });
  hubs.startSweepLoop();

  const limiter = new FixedWindowLimiter();
  const maxConc = config.maxConcurrentTasksPerHub ?? 5;
  const maxQueue = config.maxPendingQueuePerHub ?? 100;
  const defaultDeadlineSec = config.defaultTaskDeadlineSec ?? 600;
  const secureCookies = config.secureCookies ?? config.baseUrl.startsWith("https://");
  const openApiRaw = existsSync(OPENAPI_PATH) ? readFileSync(OPENAPI_PATH, "utf8") : "{}";

  async function requireAdmin(req: IncomingMessage, checkCsrf: boolean): Promise<AdminSessionRecord> {
    const cookies = parseCookies(req.headers.cookie);
    const rawCookie = cookies[ADMIN_COOKIE_NAME];
    if (!rawCookie) {
      throw new CenterHttpError(401, "ERR_ADMIN_UNAUTHORIZED", "需要管理员登录。");
    }
    const session = await store.getAdminSessionByTokenHash(hashSecretToken(rawCookie));
    if (!session) {
      throw new CenterHttpError(401, "ERR_ADMIN_SESSION_EXPIRED", "管理员会话已失效，请重新登录。");
    }
    if (checkCsrf) {
      const csrf = String(req.headers["x-csrf-token"] ?? "");
      if (!csrf || csrf !== session.csrf_token) {
        throw new CenterHttpError(403, "ERR_CSRF_MISMATCH", "CSRF 校验失败。");
      }
    }
    return session;
  }

  async function requireHubApiAuth(req: IncomingMessage): Promise<HubRecord> {
    const token = extractBearer(req);
    if (!token) {
      throw new CenterHttpError(401, "ERR_HUB_UNAUTHORIZED", "缺少 Hub API Bearer Token。");
    }
    const hub = await store.verifyApiToken(hashSecretToken(token));
    if (!hub) {
      throw new CenterHttpError(401, "ERR_HUB_TOKEN_INVALID", "Hub API Token 无效、已过期或 Hub 已撤销。");
    }
    return hub;
  }

  function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string | string[]>): void {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      ...(extraHeaders ?? {}),
    });
    res.end(JSON.stringify(body));
  }

  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", config.baseUrl || "http://localhost");
    const pathname = parsedUrl.pathname;
    const clientIp = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "unknown")
      .split(",")[0]
      .trim();

    try {
      // --- Health & Readiness ---
      if (pathname === "/healthz" && method === "GET") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/readyz" && method === "GET") {
        const ready = await store.readyCheck();
        sendJson(res, ready ? 200 : 503, { ready });
        return;
      }

      // --- Web Portal & OpenAPI ---
      if ((pathname === "/" || pathname === "/index.html") && method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderPortalHtml(federation.name, config.baseUrl));
        return;
      }

      if (pathname === "/openapi.json" && method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(openApiRaw);
        return;
      }

      if (pathname === "/v1/public/summary" && method === "GET") {
        const counts = await store.getSystemCounts();
        sendJson(res, 200, {
          federation_id: federation.federation_id,
          name: federation.name,
          base_url: federation.base_url,
          protocol_version: federation.protocol_version,
          registered_hubs: counts.hubsTotal,
          online_hubs: hubs.getOnlineCount(),
          public_agents: counts.publicAgentsTotal,
          enabled_services: counts.enabledServicesTotal,
        });
        return;
      }

      // --- Public Directory ---
      if (pathname === "/v1/agents" && method === "GET") {
        const q = parsedUrl.searchParams.get("q") ?? undefined;
        const tag = parsedUrl.searchParams.get("tag") ?? undefined;
        const page = Math.max(1, Number(parsedUrl.searchParams.get("page") ?? 1) || 1);
        const pageSize = Math.min(50, Math.max(1, Number(parsedUrl.searchParams.get("page_size") ?? 20) || 20));
        const result = await store.searchPublicAgents({
          query: q,
          tag,
          page,
          pageSize,
          onlineHubIds: hubs.getOnlineHubIds(),
        });
        sendJson(res, 200, { page, page_size: pageSize, ...result });
        return;
      }

      const agentDetailMatch = pathname.match(/^\/v1\/agents\/([^/]+)$/);
      if (agentDetailMatch && method === "GET") {
        const agent = await store.getPublicAgentById(decodeURIComponent(agentDetailMatch[1]), hubs.getOnlineHubIds());
        if (!agent) throw new CenterHttpError(404, "ERR_AGENT_NOT_FOUND", "公开 Agent 不存在。");
        sendJson(res, 200, agent);
        return;
      }

      const serviceDetailMatch = pathname.match(/^\/v1\/services\/([^/]+)$/);
      if (serviceDetailMatch && method === "GET") {
        const svc = await store.getServiceById(decodeURIComponent(serviceDetailMatch[1]));
        if (!svc || !svc.enabled) {
          throw new CenterHttpError(404, "ERR_SERVICE_NOT_FOUND", "服务不存在或已停用。");
        }
        if (svc.agent_visibility !== "public") {
          const bearer = extractBearer(req);
          const callerHub = bearer ? await store.verifyApiToken(hashSecretToken(bearer)) : null;
          const allowed =
            callerHub &&
            (callerHub.hub_id === svc.hub_id || callerHub.owner_id === svc.hub_owner_id);
          if (!allowed) {
            throw new CenterHttpError(404, "ERR_SERVICE_NOT_FOUND", "公开服务不存在或已停用。");
          }
        }
        sendJson(res, 200, svc);
        return;
      }

      // --- Admin Auth & Management ---
      if (pathname === "/v1/admin/login" && method === "POST") {
        limiter.consume(`admin_login:${clientIp}`, 15, 60_000);
        const body = await readJsonBody(req);
        const email = String(body.email ?? "").trim().toLowerCase();
        const password = String(body.password ?? "");
        const admin = await store.getAdminByEmail(email);
        if (!admin || !verifyAdminPassword(password, admin.password_hash)) {
          await store.appendAudit({ actorId: email || clientIp, action: "admin.login", resourceId: "session", result: "denied" });
          throw new CenterHttpError(401, "ERR_INVALID_CREDENTIALS", "管理员邮箱或密码错误。");
        }
        const rawSessionToken = generateOpaqueToken("adm", 32);
        const csrfToken = generateOpaqueToken("csrf", 20);
        const expiresAt = new Date(Date.now() + 12 * 3600 * 1000).toISOString();
        const session = await store.createAdminSession({
          adminId: admin.admin_id,
          sessionTokenHash: hashSecretToken(rawSessionToken),
          csrfToken,
          expiresAt,
        });
        await store.appendAudit({ actorId: admin.email, action: "admin.login", resourceId: session.session_id, result: "ok" });
        sendJson(
          res,
          200,
          { admin: { admin_id: admin.admin_id, email: admin.email, csrf_token: csrfToken } },
          {
            "Set-Cookie": buildSessionCookie(ADMIN_COOKIE_NAME, rawSessionToken, {
              maxAgeSeconds: 12 * 3600,
              secure: secureCookies,
            }),
          },
        );
        return;
      }

      if (pathname === "/v1/admin/me" && method === "GET") {
        const session = await requireAdmin(req, false);
        sendJson(res, 200, { admin: session });
        return;
      }

      if (pathname === "/v1/admin/logout" && method === "POST") {
        const session = await requireAdmin(req, true);
        await store.deleteAdminSession(session.session_id);
        sendJson(
          res,
          200,
          { ok: true },
          {
            "Set-Cookie": buildSessionCookie(ADMIN_COOKIE_NAME, "", {
              maxAgeSeconds: 0,
              secure: secureCookies,
            }),
          },
        );
        return;
      }

      if (pathname === "/v1/admin/enrollments" && method === "POST") {
        const admin = await requireAdmin(req, true);
        const body = await readJsonBody(req);
        const ownerId = String(body.owner_id ?? admin.email).trim();
        const note = String(body.note ?? "").trim();
        const ttlMinutes = Math.min(60, Math.max(1, Number(body.ttl_minutes ?? 10) || 10));
        const rawToken = generateOpaqueToken("enr", 24);
        const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
        const enrollment = await store.createEnrollment({
          tokenHash: hashSecretToken(rawToken),
          ownerId,
          note,
          expiresAt,
        });
        await store.appendAudit({
          actorId: admin.email,
          action: "admin.enrollment.create",
          resourceId: enrollment.enrollment_id,
          result: "ok",
        });
        sendJson(res, 201, {
          enrollment_id: enrollment.enrollment_id,
          enrollment_token: rawToken,
          owner_id: enrollment.owner_id,
          expires_at: enrollment.expires_at,
        });
        return;
      }

      if (pathname === "/v1/admin/hubs" && method === "GET") {
        await requireAdmin(req, false);
        const onlineIds = hubs.getOnlineHubIds();
        const list = (await store.listHubs()).map((h) => ({
          ...h,
          online: onlineIds.has(h.hub_id),
        }));
        sendJson(res, 200, { hubs: list });
        return;
      }

      const revokeMatch = pathname.match(/^\/v1\/admin\/hubs\/([^/]+)\/revoke$/);
      if (revokeMatch && method === "POST") {
        const admin = await requireAdmin(req, true);
        const hubId = decodeURIComponent(revokeMatch[1]);
        const revoked = await store.revokeHub(hubId);
        if (!revoked) throw new CenterHttpError(404, "ERR_HUB_NOT_FOUND", `Hub 不存在：${hubId}`);
        hubs.disconnectHub(hubId, "hub_revoked");
        await store.appendAudit({
          actorId: admin.email,
          action: "admin.hub.revoke",
          resourceId: hubId,
          result: "ok",
        });
        sendJson(res, 200, { ok: true, hub: revoked });
        return;
      }

      if (pathname === "/v1/admin/tasks" && method === "GET") {
        await requireAdmin(req, false);
        // 管理员默认仅返回元数据，不暴露任务正文与结果正文（Spec 9 / 10）
        const tasks = (await store.listTasks(100)).map((t) => ({
          task_id: t.task_id,
          source_hub_id: t.source_hub_id,
          target_hub_id: t.target_hub_id,
          service_id: t.service_id,
          service_slug: t.service_slug,
          status: t.status,
          error_code: t.error_code,
          deadline_at: t.deadline_at,
          created_at: t.created_at,
          completed_at: t.completed_at,
        }));
        sendJson(res, 200, { tasks });
        return;
      }

      if (pathname === "/v1/admin/system" && method === "GET") {
        await requireAdmin(req, false);
        const counts = await store.getSystemCounts();
        const audits = await store.listAudits(25);
        sendJson(res, 200, {
          version: "1.0.0",
          federation_id: federation.federation_id,
          domain: config.domain,
          db_ready: await store.readyCheck(),
          online_connections: hubs.getOnlineCount(),
          counts,
          audits,
        });
        return;
      }

      // --- Hub Registration & Challenge/Session ---
      if (pathname === "/v1/hubs/register" && method === "POST") {
        limiter.consume(`hub_register:${clientIp}`, 10, 60_000);
        const body = await readJsonBody(req);
        const enrollmentToken = String(body.enrollment_token ?? "").trim();
        const name = String(body.name ?? "").trim();
        const publicKey = String(body.public_key ?? "").trim();
        const protocolVersion = String(body.protocol_version ?? CENTER_PROTOCOL_VERSION).trim();
        if (!enrollmentToken || !name || !publicKey) {
          throw new CenterHttpError(422, "ERR_VALIDATION", "enrollment_token、name 与 public_key 均为必填。");
        }
        const hub = await store.registerHubWithEnrollment({
          tokenHash: hashSecretToken(enrollmentToken),
          federationId: federation.federation_id,
          name,
          publicKey,
          protocolVersion,
        });
        await store.appendAudit({ actorId: hub.owner_id, action: "hub.register", resourceId: hub.hub_id, result: "ok" });
        sendJson(res, 201, {
          hub_id: hub.hub_id,
          federation_id: hub.federation_id,
          name: hub.name,
          protocol_version: hub.protocol_version,
        });
        return;
      }

      if (pathname === "/v1/hubs/challenge" && method === "POST") {
        limiter.consume(`hub_challenge:${clientIp}`, 30, 60_000);
        const body = await readJsonBody(req);
        const hubId = String(body.hub_id ?? "").trim();
        const purpose = String(body.purpose ?? "hub_session").trim();
        if (!hubId) throw new CenterHttpError(422, "ERR_VALIDATION", "缺少 hub_id。");
        const hub = await store.getHubById(hubId);
        if (!hub) throw new CenterHttpError(404, "ERR_HUB_NOT_FOUND", "Hub 不存在。");
        if (hub.revoked_at) throw new CenterHttpError(403, "ERR_HUB_REVOKED", "Hub 已被撤销。");

        const nonce = generateOpaqueToken("nce", 18);
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        const challenge = await store.createHubChallenge({
          hubId,
          nonce,
          purpose,
          domain: config.domain,
          expiresAt,
        });
        sendJson(res, 200, {
          challenge_id: challenge.challenge_id,
          hub_id: hubId,
          domain: config.domain,
          purpose,
          nonce,
          expires_at: expiresAt,
        });
        return;
      }

      if (pathname === "/v1/hubs/session" && method === "POST") {
        limiter.consume(`hub_session:${clientIp}`, 30, 60_000);
        const body = await readJsonBody(req);
        const hubId = String(body.hub_id ?? "").trim();
        const challengeId = String(body.challenge_id ?? "").trim();
        const signature = String(body.signature ?? "").trim();
        if (!hubId || !challengeId || !signature) {
          throw new CenterHttpError(422, "ERR_VALIDATION", "hub_id、challenge_id 与 signature 均为必填。");
        }
        const hub = await store.getHubById(hubId);
        if (!hub) throw new CenterHttpError(404, "ERR_HUB_NOT_FOUND", "Hub 不存在。");
        if (hub.revoked_at) throw new CenterHttpError(403, "ERR_HUB_REVOKED", "Hub 已被撤销。");

        const challenge = await store.consumeHubChallenge(challengeId, hubId);
        if (!challenge) {
          throw new CenterHttpError(401, "ERR_CHALLENGE_INVALID", "Challenge 不存在、已过期或已消费。");
        }

        const ok = verifyHubChallengeSignature(
          {
            hub_id: challenge.hub_id,
            domain: challenge.domain,
            purpose: challenge.purpose,
            nonce: challenge.nonce,
            expires_at: challenge.expires_at,
          },
          signature,
          hub.public_key,
        );
        if (!ok) {
          await store.appendAudit({ actorId: hubId, action: "hub.session", resourceId: challengeId, result: "invalid_signature" });
          throw new CenterHttpError(401, "ERR_INVALID_SIGNATURE", "Ed25519 Challenge 验签失败。");
        }

        const apiToken = generateOpaqueToken("hapi", 28);
        const wssTicket = generateOpaqueToken("hwss", 28);
        const apiExpiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
        const wssExpiresAt = new Date(Date.now() + 60 * 1000).toISOString();
        await store.issueHubToken({
          hubId,
          tokenHash: hashSecretToken(apiToken),
          tokenType: "api",
          expiresAt: apiExpiresAt,
        });
        await store.issueHubToken({
          hubId,
          tokenHash: hashSecretToken(wssTicket),
          tokenType: "wss_ticket",
          expiresAt: wssExpiresAt,
        });
        await store.appendAudit({ actorId: hubId, action: "hub.session", resourceId: hubId, result: "ok" });
        sendJson(res, 200, {
          hub_id: hubId,
          api_token: apiToken,
          api_token_expires_at: apiExpiresAt,
          wss_ticket: wssTicket,
          wss_ticket_expires_at: wssExpiresAt,
        });
        return;
      }

      // --- Hub Authenticated Catalog & Tasks ---
      if (pathname === "/v1/hubs/me/private-agents" && method === "GET") {
        const hub = await requireHubApiAuth(req);
        const q = parsedUrl.searchParams.get("q") ?? undefined;
        const tag = parsedUrl.searchParams.get("tag") ?? undefined;
        const result = await store.searchOwnerPrivateAgents({
          ownerId: hub.owner_id,
          query: q,
          tag,
          onlineHubIds: hubs.getOnlineHubIds(),
        });
        sendJson(res, 200, { owner_id: hub.owner_id, ...result });
        return;
      }

      if (pathname === "/v1/hubs/me/catalog" && method === "PUT") {
        const hub = await requireHubApiAuth(req);
        const body = await readJsonBody(req);
        const revision = Number(body.revision ?? 0);
        if (!Number.isInteger(revision) || revision <= 0) {
          throw new CenterHttpError(422, "ERR_VALIDATION", "revision 必须为正整数。");
        }
        const agents = Array.isArray(body.agents) ? (body.agents as CatalogAgentInput[]) : [];
        const synced = await store.syncHubCatalog({ hubId: hub.hub_id, revision, agents });
        await store.appendAudit({
          actorId: hub.hub_id,
          action: "hub.catalog.sync",
          resourceId: `rev:${revision}`,
          result: "ok",
        });
        sendJson(res, 200, { ok: true, ...synced });
        return;
      }

      if (pathname === "/v1/tasks" && method === "POST") {
        const sourceHub = await requireHubApiAuth(req);
        const body = await readJsonBody(req);
        const serviceId = String(body.service_id ?? "").trim();
        const idempotencyKey = String(body.idempotency_key ?? "").trim();
        const input = body.input;
        if (!serviceId || !idempotencyKey || !input || typeof input !== "object" || Array.isArray(input)) {
          throw new CenterHttpError(422, "ERR_VALIDATION", "service_id、idempotency_key 与 object 类型的 input 均为必填。");
        }

        const svc = await store.getServiceById(serviceId);
        if (!svc || !svc.enabled) {
          throw new CenterHttpError(404, "ERR_SERVICE_NOT_FOUND", "目标服务不存在或未启用。");
        }
        const sameOwner =
          svc.hub_id === sourceHub.hub_id || svc.hub_owner_id === sourceHub.owner_id;
        if (svc.agent_visibility === "private" && !sameOwner) {
          throw new CenterHttpError(403, "ERR_FORBIDDEN", "无权调用其他所属者的私有 Agent 服务。");
        }

        // 输入 Schema 校验（复用 packages/schemas/validator.ts）
        try {
          validateAgainstSchema(input, svc.input_schema, 128 * 1024, "input");
        } catch (err) {
          throw new CenterHttpError(
            422,
            "ERR_SCHEMA_VALIDATION_FAILED",
            err instanceof Error ? err.message : "输入校验失败。",
          );
        }

        // 并发与待投递队列限制（Spec 12）
        const activeCount = await store.countActiveTasksForHub(svc.hub_id);
        if (activeCount >= maxConc) {
          throw new CenterHttpError(429, "ERR_HUB_CONCURRENCY_LIMIT", `目标 Hub 活跃任务数已达上限（${maxConc}）。`);
        }
        const pendingQueue = await store.countPendingMessagesForHub(svc.hub_id);
        if (pendingQueue >= maxQueue) {
          throw new CenterHttpError(429, "ERR_HUB_QUEUE_FULL", `目标 Hub 待投递队列已满（${maxQueue}）。`);
        }

        const deadlineSec = Math.min(
          3600,
          Math.max(5, Number(body.deadline_seconds ?? defaultDeadlineSec) || defaultDeadlineSec),
        );
        const deadlineAt = new Date(Date.now() + deadlineSec * 1000).toISOString();

        const created = await store.createTaskWithDispatchMessage({
          sourceHubId: sourceHub.hub_id,
          targetHubId: svc.hub_id,
          serviceId: svc.service_id,
          serviceSlug: svc.service_slug,
          input: input as Record<string, unknown>,
          deadlineAt,
          idempotencyKey,
          sameOwner,
        });

        if (!created.replayed) {
          await hubs.pushMessageIfOnline(created.dispatchMessage);
          await store.appendAudit({
            actorId: sourceHub.hub_id,
            action: "task.submit",
            resourceId: created.task.task_id,
            result: hubs.isHubOnline(svc.hub_id) ? "dispatched" : "queued_offline",
          });
        }

        const latest = (await store.getTaskById(created.task.task_id)) ?? created.task;
        sendJson(res, created.replayed ? 200 : 201, {
          task: latest,
          replayed: created.replayed,
        });
        return;
      }

      const taskCancelMatch = pathname.match(/^\/v1\/tasks\/([^/]+)\/cancel$/);
      if (taskCancelMatch && method === "POST") {
        const sourceHub = await requireHubApiAuth(req);
        const taskId = decodeURIComponent(taskCancelMatch[1]);
        const task = await store.getTaskById(taskId);
        if (!task) throw new CenterHttpError(404, "ERR_TASK_NOT_FOUND", "任务不存在。");
        if (task.source_hub_id !== sourceHub.hub_id) {
          throw new CenterHttpError(403, "ERR_FORBIDDEN", "仅任务发起方 Hub 可申请取消。");
        }
        const transition = await store.transitionTaskAndEnqueueNotification({
          taskId,
          actorHubId: sourceHub.hub_id,
          nextStatus: "cancelled",
          errorCode: "ERR_TASK_CANCELLED",
          errorMessage: "Cancelled by source hub",
          notifyHubId: task.target_hub_id,
          notifyType: "task.cancel",
          notifyPayload: { task_id: taskId, reason: "cancelled_by_source_hub" },
        });
        if (transition.notifyMessage) {
          await hubs.pushMessageIfOnline(transition.notifyMessage);
        }
        sendJson(res, 200, { task: transition.task, updated: transition.updated });
        return;
      }

      const taskGetMatch = pathname.match(/^\/v1\/tasks\/([^/]+)$/);
      if (taskGetMatch && method === "GET") {
        const taskId = decodeURIComponent(taskGetMatch[1]);
        const task = await store.getTaskById(taskId);
        if (!task) throw new CenterHttpError(404, "ERR_TASK_NOT_FOUND", "任务不存在。");

        // 支持参与方 Hub 查询完整结果，或已登录管理员查询元数据
        const bearer = extractBearer(req);
        if (bearer) {
          const callerHub = await store.verifyApiToken(hashSecretToken(bearer));
          if (!callerHub) {
            throw new CenterHttpError(401, "ERR_HUB_TOKEN_INVALID", "Hub Token 无效。");
          }
          if (callerHub.hub_id !== task.source_hub_id && callerHub.hub_id !== task.target_hub_id) {
            throw new CenterHttpError(403, "ERR_FORBIDDEN", "无权查看其他 Hub 之间的任务。");
          }
          sendJson(res, 200, { task });
          return;
        }

        await requireAdmin(req, false);
        sendJson(res, 200, {
          task: {
            task_id: task.task_id,
            source_hub_id: task.source_hub_id,
            target_hub_id: task.target_hub_id,
            service_id: task.service_id,
            service_slug: task.service_slug,
            status: task.status,
            error_code: task.error_code,
            deadline_at: task.deadline_at,
            created_at: task.created_at,
            completed_at: task.completed_at,
          },
        });
        return;
      }

      throw new CenterHttpError(404, "ERR_NOT_FOUND", `Route not found: ${method} ${pathname}`);
    } catch (err) {
      if (err instanceof CenterHttpError) {
        sendJson(res, err.status, {
          error: { code: err.code, message: err.message, request_id: requestId },
        });
        return;
      }
      sendJson(res, 500, {
        error: {
          code: "ERR_INTERNAL",
          message: err instanceof Error ? err.message : "Internal server error",
          request_id: requestId,
        },
      });
    }
  });

  // --- WSS Upgrade: GET /v1/hubs/connect (Authorization: Bearer <wss_ticket>) ---
  server.on("upgrade", async (req, socket, head) => {
    const parsedUrl = new URL(req.url ?? "/", config.baseUrl || "http://localhost");
    if (parsedUrl.pathname !== "/v1/hubs/connect") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    // 禁止通过 URL query 传递票据，必须通过 Authorization header（Spec 8.1）
    if (parsedUrl.searchParams.has("ticket") || parsedUrl.searchParams.has("token")) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nTicket must be sent in Authorization header.");
      socket.destroy();
      return;
    }

    const ticket = extractBearer(req);
    if (!ticket) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\nMissing Authorization Bearer wss_ticket.");
      socket.destroy();
      return;
    }

    try {
      const hub = await store.consumeWssTicket(hashSecretToken(ticket));
      if (!hub) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\nInvalid, expired or already-used WSS ticket.");
        socket.destroy();
        return;
      }
      const ws = acceptWebSocketUpgrade(req, socket, head, MAX_WSS_MESSAGE_BYTES);
      await hubs.attachSession(hub.hub_id, ws);
    } catch {
      socket.write("HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  });

  const host = config.host ?? "0.0.0.0";
  const requestedPort = config.port ?? 8080;

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;

  return {
    server,
    host,
    port: actualPort,
    baseUrl: config.baseUrl,
    federationId: federation.federation_id,
    store,
    hubs,
    async close() {
      hubs.stop();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await store.close();
    },
  };
}
