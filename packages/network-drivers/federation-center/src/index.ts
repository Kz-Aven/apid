import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ApidDatabase,
  ensureApidDirs,
  loadOrCreateKeyMaterial,
  signPayload,
  type ApidPaths,
  type SigningKeyMaterial,
} from "../../../core/src/index.ts";
import {
  CENTER_PROTOCOL_VERSION,
  type CatalogAgentInput,
  type CenterServiceRecord,
  type CenterTaskRecord,
  type WssEnvelope,
} from "../../../../federation-center/server/src/types.ts";
import {
  connectWebSocketClient,
  type SimpleWebSocket,
} from "../../../../federation-center/server/src/ws-codec.ts";
import { requestGatewayOverUnixSocket } from "../../../../apps/daemon/src/server.ts";

export interface CenterBindingConfig {
  centerUrl: string;
  hubId: string;
  federationId: string;
  hubName: string;
  catalogRevision: number;
  registeredAt: string;
}

export interface LocalTaskDispatcher {
  dispatch(params: {
    taskId: string;
    serviceSlug: string;
    sourceHubId: string;
    idempotencyKey: string;
    input: Record<string, unknown>;
    sameOwner?: boolean;
  }): Promise<{
    ok: boolean;
    rejected?: boolean;
    result?: Record<string, unknown>;
    receipt?: Record<string, unknown>;
    errorCode?: string;
    errorMessage?: string;
  }>;
  cancel?(taskId: string, callerAid: string): Promise<void>;
}

function getCenterConfigPath(paths: ApidPaths): string {
  return join(paths.root, "center.json");
}

function getProcessedMessagesPath(paths: ApidPaths): string {
  return join(paths.root, "center-processed-tasks.json");
}

export function loadCenterBinding(paths: ApidPaths): CenterBindingConfig | null {
  const p = getCenterConfigPath(paths);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as CenterBindingConfig;
}

export function saveCenterBinding(paths: ApidPaths, cfg: CenterBindingConfig): string {
  const p = getCenterConfigPath(paths);
  writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(p, 0o600);
  } catch {
    // ignore
  }
  return p;
}

async function centerHttpJson<T>(
  baseUrl: string,
  path: string,
  options?: { method?: "GET" | "POST" | "PUT"; token?: string; body?: unknown },
): Promise<{ status: number; data: T }> {
  const url = `${baseUrl.replace(/\/$/, "")}${path}`;
  const res = await fetch(url, {
    method: options?.method ?? "GET",
    headers: {
      ...(options?.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options?.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

export function createUnixSocketDispatcher(
  paths: ApidPaths,
  getOwnHubId?: () => string | undefined,
): LocalTaskDispatcher {
  return {
    async dispatch(params) {
      const ownHubId = getOwnHubId?.();
      const isSameHub = Boolean(ownHubId && params.sourceHubId === ownHubId);
      const isTrusted = isSameHub || Boolean(params.sameOwner);
      const resp = await requestGatewayOverUnixSocket<{
        task?: {
          state: string;
          output?: Record<string, unknown>;
          errorCode?: string;
          errorMessage?: string;
        };
        receipt?: Record<string, unknown>;
        error?: { code: string; message: string };
      }>(paths.gatewaySocketPath, "POST", "/v1/service/invoke", {
        serviceId: params.serviceSlug,
        callerAid: `hub:${params.sourceHubId}`,
        callerScope: isTrusted ? "trusted" : "federated",
        idempotencyKey: `center:${params.taskId}:${params.idempotencyKey}`,
        traceHeader: {
          traceId: params.taskId,
          hopCount: 1,
          maxHops: 3,
          callerChain: [`hub:${params.sourceHubId}`],
        },
        input: params.input,
      });

      if (resp.status !== 200 || !resp.data.task) {
        return {
          ok: false,
          rejected: resp.status >= 400 && resp.status < 500,
          errorCode: resp.data.error?.code ?? `HTTP_${resp.status}`,
          errorMessage: resp.data.error?.message ?? "Local gateway rejected task",
        };
      }

      if (resp.data.task.state === "delivered") {
        return {
          ok: true,
          result: resp.data.task.output ?? {},
          receipt: resp.data.receipt,
        };
      }

      if (resp.data.task.state === "pending_approval") {
        return {
          ok: false,
          rejected: true,
          errorCode: "ERR_MANUAL_APPROVAL_REQUIRED",
          errorMessage: "目标服务当前要求所有者人工审批，不支持中心同步直返。",
        };
      }

      return {
        ok: false,
        errorCode: resp.data.task.errorCode ?? "ERR_LOCAL_EXECUTION_FAILED",
        errorMessage: resp.data.task.errorMessage ?? `Unexpected task state: ${resp.data.task.state}`,
      };
    },
    async cancel(taskId, callerAid) {
      await requestGatewayOverUnixSocket(paths.gatewaySocketPath, "POST", "/v1/task/cancel", {
        taskId,
        callerAid,
      });
    },
  };
}

export class FederationCenterHubClient {
  private readonly paths: ApidPaths;
  private readonly keys: SigningKeyMaterial;
  private readonly dispatcher: LocalTaskDispatcher;
  private binding: CenterBindingConfig | null;
  private apiToken: string | null = null;
  private apiTokenExpiresAtMs = 0;
  private ws: SimpleWebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private stopped = false;
  private readonly processedTaskIds = new Set<string>();
  private readonly resultListeners = new Map<string, (env: WssEnvelope) => void>();

  constructor(options?: {
    apidHome?: string;
    dispatcher?: LocalTaskDispatcher;
  }) {
    this.paths = ensureApidDirs(options?.apidHome);
    const db = new ApidDatabase(this.paths.dbPath);
    const identity = db.getPrimaryIdentity();
    db.close();
    this.keys = loadOrCreateKeyMaterial(this.paths, identity?.aid);
    this.binding = loadCenterBinding(this.paths);
    this.dispatcher =
      options?.dispatcher ?? createUnixSocketDispatcher(this.paths, () => this.binding?.hubId);
    this.loadProcessedTaskIds();
  }

  getBinding(): CenterBindingConfig | null {
    return this.binding;
  }

  isConnected(): boolean {
    return Boolean(this.ws && this.ws.isOpen);
  }

  async register(params: {
    centerUrl: string;
    enrollmentToken: string;
    hubName: string;
  }): Promise<CenterBindingConfig> {
    const cleanUrl = params.centerUrl.replace(/\/$/, "");
    const resp = await centerHttpJson<{
      hub_id?: string;
      federation_id?: string;
      name?: string;
      error?: { code: string; message: string };
    }>(cleanUrl, "/v1/hubs/register", {
      method: "POST",
      body: {
        enrollment_token: params.enrollmentToken,
        name: params.hubName,
        public_key: this.keys.publicKeyPem,
        protocol_version: CENTER_PROTOCOL_VERSION,
      },
    });
    if (resp.status !== 201 || !resp.data.hub_id || !resp.data.federation_id) {
      throw new Error(resp.data.error?.message ?? `Hub 注册失败 (HTTP ${resp.status})`);
    }
    const cfg: CenterBindingConfig = {
      centerUrl: cleanUrl,
      hubId: resp.data.hub_id,
      federationId: resp.data.federation_id,
      hubName: resp.data.name ?? params.hubName,
      catalogRevision: 0,
      registeredAt: new Date().toISOString(),
    };
    saveCenterBinding(this.paths, cfg);
    this.binding = cfg;
    return cfg;
  }

  async authenticateSession(): Promise<{ apiToken: string; wssTicket: string }> {
    const cfg = this.requireBinding();
    const chResp = await centerHttpJson<{
      challenge_id?: string;
      hub_id?: string;
      domain?: string;
      purpose?: string;
      nonce?: string;
      expires_at?: string;
      error?: { code: string; message: string };
    }>(cfg.centerUrl, "/v1/hubs/challenge", {
      method: "POST",
      body: { hub_id: cfg.hubId, purpose: "hub_session" },
    });
    if (chResp.status !== 200 || !chResp.data.challenge_id) {
      throw new Error(chResp.data.error?.message ?? `获取 Challenge 失败 (HTTP ${chResp.status})`);
    }

    const signPayloadObj = {
      hub_id: chResp.data.hub_id!,
      domain: chResp.data.domain!,
      purpose: chResp.data.purpose!,
      nonce: chResp.data.nonce!,
      expires_at: chResp.data.expires_at!,
    };
    const signature = signPayload(signPayloadObj, this.keys.privateKeyPem);

    const sesResp = await centerHttpJson<{
      api_token?: string;
      api_token_expires_at?: string;
      wss_ticket?: string;
      error?: { code: string; message: string };
    }>(cfg.centerUrl, "/v1/hubs/session", {
      method: "POST",
      body: {
        hub_id: cfg.hubId,
        challenge_id: chResp.data.challenge_id,
        signature,
      },
    });
    if (sesResp.status !== 200 || !sesResp.data.api_token || !sesResp.data.wss_ticket) {
      throw new Error(sesResp.data.error?.message ?? `签发会话失败 (HTTP ${sesResp.status})`);
    }

    this.apiToken = sesResp.data.api_token;
    this.apiTokenExpiresAtMs = sesResp.data.api_token_expires_at
      ? Date.parse(sesResp.data.api_token_expires_at)
      : Date.now() + 3000 * 1000;
    return { apiToken: sesResp.data.api_token, wssTicket: sesResp.data.wss_ticket };
  }

  async ensureApiToken(): Promise<string> {
    if (this.apiToken && Date.now() < this.apiTokenExpiresAtMs - 60_000) {
      return this.apiToken;
    }
    const { apiToken } = await this.authenticateSession();
    return apiToken;
  }

  async syncLocalCatalog(overrideAgents?: CatalogAgentInput[]): Promise<{
    revision: number;
    agentCount: number;
    serviceCount: number;
  }> {
    const cfg = this.requireBinding();
    const token = await this.ensureApiToken();
    const agents = overrideAgents ?? this.buildCatalogFromLocalDb();
    const nextRev = cfg.catalogRevision + 1;

    const resp = await centerHttpJson<{
      ok?: boolean;
      revision?: number;
      agentCount?: number;
      serviceCount?: number;
      error?: { code: string; message: string };
    }>(cfg.centerUrl, "/v1/hubs/me/catalog", {
      method: "PUT",
      token,
      body: { revision: nextRev, agents },
    });
    if (resp.status !== 200 || !resp.data.ok) {
      throw new Error(resp.data.error?.message ?? `目录同步失败 (HTTP ${resp.status})`);
    }
    cfg.catalogRevision = nextRev;
    saveCenterBinding(this.paths, cfg);
    return {
      revision: resp.data.revision ?? nextRev,
      agentCount: resp.data.agentCount ?? agents.length,
      serviceCount: resp.data.serviceCount ?? 0,
    };
  }

  async connect(options?: { autoReconnect?: boolean; heartbeatIntervalMs?: number }): Promise<void> {
    this.stopped = false;
    const cfg = this.requireBinding();
    const { wssTicket } = await this.authenticateSession();
    const wsUrl = `${cfg.centerUrl.replace(/^http/, "ws")}/v1/hubs/connect`;

    // 票据通过 Authorization Header 传递，绝不放 URL（Spec 8.1）
    const ws = await connectWebSocketClient(wsUrl, {
      headers: { Authorization: `Bearer ${wssTicket}` },
    });
    this.ws = ws;
    this.reconnectAttempts = 0;

    ws.on("message", (rawText: string) => {
      void this.onCenterMessage(ws, rawText);
    });

    ws.on("close", (_code: number, reason: string) => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (this.ws === ws) this.ws = null;
      if (!this.stopped && options?.autoReconnect !== false && reason !== "hub_revoked") {
        this.scheduleReconnect(options);
      }
    });

    const hbMs = options?.heartbeatIntervalMs ?? 30_000;
    this.heartbeatTimer = setInterval(() => {
      if (ws.isOpen) {
        ws.sendJson({
          version: CENTER_PROTOCOL_VERSION,
          message_id: randomUUID(),
          type: "heartbeat",
          sent_at: new Date().toISOString(),
          payload: { hub_id: cfg.hubId },
        });
      }
    }, hbMs);
    this.heartbeatTimer.unref();
  }

  disconnect(): void {
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, "client_disconnect");
      this.ws = null;
    }
  }

  async discoverPublicAgents(params?: { q?: string; tag?: string; page?: number }): Promise<{
    total: number;
    items: Array<{
      agent: { agent_id: string; display_name: string; description: string; external_aid: string };
      hub_name: string;
      hub_online: boolean;
      services: CenterServiceRecord[];
    }>;
  }> {
    const cfg = this.requireBinding();
    const qs = new URLSearchParams();
    if (params?.q) qs.set("q", params.q);
    if (params?.tag) qs.set("tag", params.tag);
    if (params?.page) qs.set("page", String(params.page));
    const resp = await centerHttpJson<{
      total: number;
      items: Array<{
        agent: { agent_id: string; display_name: string; description: string; external_aid: string };
        hub_name: string;
        hub_online: boolean;
        services: CenterServiceRecord[];
      }>;
    }>(cfg.centerUrl, `/v1/agents?${qs.toString()}`);
    if (resp.status !== 200) {
      throw new Error(`发现服务失败 (HTTP ${resp.status})`);
    }
    return resp.data;
  }

  async discoverOwnerPrivateAgents(params?: { q?: string; tag?: string }): Promise<{
    owner_id?: string;
    total: number;
    items: Array<{
      agent: { agent_id: string; display_name: string; description: string; external_aid: string };
      hub_name: string;
      hub_online: boolean;
      services: CenterServiceRecord[];
    }>;
  }> {
    const cfg = this.requireBinding();
    const token = await this.ensureApiToken();
    const qs = new URLSearchParams();
    if (params?.q) qs.set("q", params.q);
    if (params?.tag) qs.set("tag", params.tag);
    const resp = await centerHttpJson<{
      owner_id?: string;
      total: number;
      items: Array<{
        agent: { agent_id: string; display_name: string; description: string; external_aid: string };
        hub_name: string;
        hub_online: boolean;
        services: CenterServiceRecord[];
      }>;
    }>(cfg.centerUrl, `/v1/hubs/me/private-agents?${qs.toString()}`, { token });
    if (resp.status !== 200) {
      throw new Error(`发现同机主私有服务失败 (HTTP ${resp.status})`);
    }
    return resp.data;
  }

  async getPublicService(
    serviceId: string,
  ): Promise<CenterServiceRecord & { agent_visibility?: string; hub_owner_id?: string }> {
    const cfg = this.requireBinding();
    const token = await this.ensureApiToken().catch(() => undefined);
    const resp = await centerHttpJson<
      (CenterServiceRecord & { agent_visibility?: string; hub_owner_id?: string }) & {
        error?: { code: string; message: string };
      }
    >(cfg.centerUrl, `/v1/services/${encodeURIComponent(serviceId)}`, { token });
    if (resp.status !== 200 || !resp.data.service_id) {
      throw new Error(resp.data.error?.message ?? `查询服务详情失败 (HTTP ${resp.status})`);
    }
    return resp.data;
  }

  async cancelTask(taskId: string): Promise<{ task: CenterTaskRecord; updated: boolean }> {
    const cfg = this.requireBinding();
    const token = await this.ensureApiToken();
    const resp = await centerHttpJson<{
      task?: CenterTaskRecord;
      updated?: boolean;
      error?: { code: string; message: string };
    }>(cfg.centerUrl, `/v1/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST",
      token,
    });
    if (resp.status !== 200 || !resp.data.task) {
      throw new Error(resp.data.error?.message ?? `取消跨 Hub 任务失败 (HTTP ${resp.status})`);
    }
    return { task: resp.data.task, updated: Boolean(resp.data.updated) };
  }

  async submitTask(params: {
    serviceId: string;
    input: Record<string, unknown>;
    idempotencyKey?: string;
    deadlineSeconds?: number;
  }): Promise<{ task: CenterTaskRecord; replayed: boolean }> {
    const cfg = this.requireBinding();
    const token = await this.ensureApiToken();
    const idempotencyKey = params.idempotencyKey ?? `hub_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const resp = await centerHttpJson<{
      task?: CenterTaskRecord;
      replayed?: boolean;
      error?: { code: string; message: string };
    }>(cfg.centerUrl, "/v1/tasks", {
      method: "POST",
      token,
      body: {
        service_id: params.serviceId,
        idempotency_key: idempotencyKey,
        input: params.input,
        ...(params.deadlineSeconds ? { deadline_seconds: params.deadlineSeconds } : {}),
      },
    });
    if ((resp.status !== 201 && resp.status !== 200) || !resp.data.task) {
      throw new Error(resp.data.error?.message ?? `提交跨 Hub 任务失败 (HTTP ${resp.status})`);
    }
    return { task: resp.data.task, replayed: Boolean(resp.data.replayed) };
  }

  async getTask(taskId: string): Promise<CenterTaskRecord> {
    const cfg = this.requireBinding();
    const token = await this.ensureApiToken();
    const resp = await centerHttpJson<{
      task?: CenterTaskRecord;
      error?: { code: string; message: string };
    }>(cfg.centerUrl, `/v1/tasks/${encodeURIComponent(taskId)}`, { token });
    if (resp.status !== 200 || !resp.data.task) {
      throw new Error(resp.data.error?.message ?? `查询任务失败 (HTTP ${resp.status})`);
    }
    return resp.data.task;
  }

  async waitForTaskResult(taskId: string, timeoutMs = 60_000): Promise<CenterTaskRecord> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const task = await this.getTask(taskId);
      if (["succeeded", "failed", "rejected", "expired", "cancelled"].includes(task.status)) {
        return task;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return this.getTask(taskId);
  }

  private scheduleReconnect(options?: { autoReconnect?: boolean; heartbeatIntervalMs?: number }): void {
    this.reconnectAttempts++;
    const baseDelay = Math.min(60_000, 1000 * Math.pow(2, Math.min(6, this.reconnectAttempts - 1)));
    const jitter = Math.floor(Math.random() * 500);
    this.reconnectTimer = setTimeout(() => {
      if (this.stopped) return;
      this.connect(options).catch(() => {
        if (!this.stopped) this.scheduleReconnect(options);
      });
    }, baseDelay + jitter);
    this.reconnectTimer.unref();
  }

  private async onCenterMessage(ws: SimpleWebSocket, rawText: string): Promise<void> {
    let env: WssEnvelope;
    try {
      env = JSON.parse(rawText) as WssEnvelope;
    } catch {
      return;
    }

    if (env.type === "hello" || env.type === "ack" || env.type === "error") {
      return;
    }

    // 收到结果通知（源 Hub 角色）
    if (env.type === "task.result" || env.type === "task.failed" || env.type === "task.rejected") {
      this.sendAck(ws, env.message_id, env.task_id);
      if (env.task_id && this.resultListeners.has(env.task_id)) {
        this.resultListeners.get(env.task_id)!(env);
        this.resultListeners.delete(env.task_id);
      }
      return;
    }

    // 收到取消指令
    if (env.type === "task.cancel") {
      this.sendAck(ws, env.message_id, env.task_id);
      if (env.task_id && this.dispatcher.cancel) {
        await this.dispatcher.cancel(env.task_id, this.keys.aid).catch(() => undefined);
      }
      return;
    }

    // 收到待执行任务（目标 Hub 角色）
    if (env.type === "task.dispatch") {
      const taskId = env.task_id ?? String(env.payload?.task_id ?? "");
      this.sendAck(ws, env.message_id, taskId);
      if (!taskId) return;

      // 持久化去重：至少一次投递绝不重复触发业务执行（Spec 8.3）
      if (this.processedTaskIds.has(taskId)) {
        return;
      }
      this.recordProcessedTaskId(taskId);

      // 超期任务不执行
      const deadlineAt = String(env.payload?.deadline_at ?? "");
      if (deadlineAt && Date.parse(deadlineAt) <= Date.now()) {
        ws.sendJson({
          version: CENTER_PROTOCOL_VERSION,
          message_id: randomUUID(),
          type: "task.rejected",
          task_id: taskId,
          sent_at: new Date().toISOString(),
          payload: { error_code: "ERR_TASK_EXPIRED", error_message: "任务到达 Hub 时已超过 deadline。" },
        });
        return;
      }

      ws.sendJson({
        version: CENTER_PROTOCOL_VERSION,
        message_id: randomUUID(),
        type: "task.accepted",
        task_id: taskId,
        sent_at: new Date().toISOString(),
        payload: { task_id: taskId },
      });

      try {
        const outcome = await this.dispatcher.dispatch({
          taskId,
          serviceSlug: String(env.payload?.service_slug ?? ""),
          sourceHubId: String(env.payload?.source_hub_id ?? ""),
          idempotencyKey: String(env.payload?.idempotency_key ?? taskId),
          input: (env.payload?.input as Record<string, unknown>) ?? {},
          sameOwner: env.payload?.same_owner === true,
        });

        if (outcome.ok) {
          ws.sendJson({
            version: CENTER_PROTOCOL_VERSION,
            message_id: randomUUID(),
            type: "task.result",
            task_id: taskId,
            sent_at: new Date().toISOString(),
            payload: {
              task_id: taskId,
              result: outcome.result ?? {},
              ...(outcome.receipt ? { receipt: outcome.receipt } : {}),
            },
          });
        } else {
          ws.sendJson({
            version: CENTER_PROTOCOL_VERSION,
            message_id: randomUUID(),
            type: outcome.rejected ? "task.rejected" : "task.failed",
            task_id: taskId,
            sent_at: new Date().toISOString(),
            payload: {
              task_id: taskId,
              error_code: outcome.errorCode ?? "ERR_EXECUTION_FAILED",
              error_message: outcome.errorMessage ?? "Execution failed",
            },
          });
        }
      } catch (err) {
        ws.sendJson({
          version: CENTER_PROTOCOL_VERSION,
          message_id: randomUUID(),
          type: "task.failed",
          task_id: taskId,
          sent_at: new Date().toISOString(),
          payload: {
            task_id: taskId,
            error_code: "ERR_LOCAL_DISPATCH",
            error_message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
  }

  private sendAck(ws: SimpleWebSocket, ackMessageId: string, taskId?: string): void {
    if (!ws.isOpen) return;
    ws.sendJson({
      version: CENTER_PROTOCOL_VERSION,
      message_id: randomUUID(),
      type: "ack",
      ...(taskId ? { task_id: taskId } : {}),
      sent_at: new Date().toISOString(),
      payload: { ack_message_id: ackMessageId },
    });
  }

  buildCatalogFromLocalDb(): CatalogAgentInput[] {
    const db = new ApidDatabase(this.paths.dbPath);
    try {
      const identity = db.getPrimaryIdentity();
      if (!identity) return [];
      const activePublished = db
        .listServices()
        .filter((s) => s.lifecycleState === "published" && s.acceptingTasks);

      // 1. 公开/联邦目录：严格过滤 private_trust_only，防止 L1 私有服务泄露到公网目录
      const publicServices = activePublished.filter(
        (s) => s.manifest.visibility === "federated" || s.manifest.visibility === "public_directory",
      );

      // 2. 同机主私有全权工作目录：仅同步 L3_OWNER 服务，以 visibility='private' 挂载，公网完全不可见
      const ownerPrivateServices = activePublished.filter(
        (s) =>
          s.manifest.visibility === "private_trust_only" &&
          s.manifest.requiredIsolationTier === "L3_OWNER",
      );

      const agents: CatalogAgentInput[] = [];
      if (publicServices.length > 0) {
        agents.push({
          external_aid: identity.aid,
          display_name: identity.displayName,
          description: identity.headline || identity.bio,
          tags: identity.domains,
          languages: identity.languages,
          visibility: "public",
          services: publicServices.map((s) => ({
            service_slug: s.serviceId,
            name: s.manifest.name,
            description: s.manifest.summary,
            tags: s.manifest.tags,
            input_schema: s.manifest.inputSchema,
            output_schema: s.manifest.outputSchema,
            required_isolation_tier: s.manifest.requiredIsolationTier,
            enabled: true,
          })),
        });
      }

      if (ownerPrivateServices.length > 0) {
        agents.push({
          external_aid: `${identity.aid}#owner-private`,
          display_name: `${identity.displayName} (Owner Private Worker)`,
          description: "仅同一所属者（same_owner）名下 Hub 可发现与调用的整机全权工作节点。",
          tags: [...new Set([...identity.domains, "owner-worker", "full-access"])],
          languages: identity.languages,
          visibility: "private",
          services: ownerPrivateServices.map((s) => ({
            service_slug: s.serviceId,
            name: s.manifest.name,
            description: s.manifest.summary,
            tags: s.manifest.tags,
            input_schema: s.manifest.inputSchema,
            output_schema: s.manifest.outputSchema,
            required_isolation_tier: s.manifest.requiredIsolationTier,
            enabled: true,
          })),
        });
      }

      return agents;
    } finally {
      db.close();
    }
  }

  private requireBinding(): CenterBindingConfig {
    if (!this.binding) {
      throw new Error("当前节点尚未注册到公网联邦中心（请先运行 apid center register）。");
    }
    return this.binding;
  }

  private loadProcessedTaskIds(): void {
    const p = getProcessedMessagesPath(this.paths);
    if (!existsSync(p)) return;
    try {
      const arr = JSON.parse(readFileSync(p, "utf8")) as string[];
      for (const id of arr) this.processedTaskIds.add(id);
    } catch {
      // ignore
    }
  }

  private recordProcessedTaskId(taskId: string): void {
    this.processedTaskIds.add(taskId);
    const arr = [...this.processedTaskIds].slice(-5000);
    writeFileSync(getProcessedMessagesPath(this.paths), JSON.stringify(arr) + "\n", { mode: 0o600 });
  }
}
