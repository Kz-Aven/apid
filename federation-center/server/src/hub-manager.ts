import { randomUUID } from "node:crypto";
import {
  CENTER_PROTOCOL_VERSION,
  MAX_WSS_MESSAGE_BYTES,
  type CenterTaskStatus,
  type PendingMessageRecord,
  type WssEnvelope,
} from "./types.ts";
import type { FederationStore } from "./storage/interface.ts";
import type { SimpleWebSocket } from "./ws-codec.ts";

interface HubSession {
  sessionId: string;
  hubId: string;
  ws: SimpleWebSocket;
  connectedAtMs: number;
  lastHeartbeatMs: number;
}

export interface HubConnectionManagerOptions {
  heartbeatTimeoutMs?: number;
  maxMessageBytes?: number;
}

export class HubConnectionManager {
  private readonly store: FederationStore;
  private readonly sessions = new Map<string, HubSession>();
  private readonly heartbeatTimeoutMs: number;
  private readonly maxMessageBytes: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(store: FederationStore, options?: HubConnectionManagerOptions) {
    this.store = store;
    this.heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? 90_000;
    this.maxMessageBytes = options?.maxMessageBytes ?? MAX_WSS_MESSAGE_BYTES;
  }

  startSweepLoop(intervalMs = 15_000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepTimeouts();
    }, intervalMs);
    this.sweepTimer.unref();
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const session of this.sessions.values()) {
      session.ws.close(1001, "center_shutdown");
    }
    this.sessions.clear();
  }

  getOnlineHubIds(): Set<string> {
    return new Set(this.sessions.keys());
  }

  isHubOnline(hubId: string): boolean {
    return this.sessions.has(hubId);
  }

  getOnlineCount(): number {
    return this.sessions.size;
  }

  /**
   * 登记新连接：同 Hub 单会话策略，新连接替换旧连接，旧连接 close 事件不得误删新会话（Spec 8.2）。
   */
  async attachSession(hubId: string, ws: SimpleWebSocket): Promise<string> {
    const sessionId = randomUUID();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const prev = this.sessions.get(hubId);
    const session: HubSession = {
      sessionId,
      hubId,
      ws,
      connectedAtMs: nowMs,
      lastHeartbeatMs: nowMs,
    };
    this.sessions.set(hubId, session);

    if (prev) {
      prev.ws.close(4001, "replaced_by_new_session");
    }

    await this.store.updateHubHeartbeat(hubId, "online", nowIso);

    ws.on("message", (rawText: string) => {
      void this.handleIncomingMessage(session, rawText);
    });

    ws.on("oversize", () => {
      this.sendEnvelope(ws, {
        version: CENTER_PROTOCOL_VERSION,
        message_id: randomUUID(),
        type: "error",
        sent_at: new Date().toISOString(),
        payload: {
          code: "ERR_MESSAGE_TOO_LARGE",
          message: `单条消息超过 ${this.maxMessageBytes} 字节限制。`,
        },
      });
    });

    ws.on("close", () => {
      // 关键竞态保护：仅当当前活跃会话仍是本 sessionId 时才清理
      const active = this.sessions.get(hubId);
      if (active && active.sessionId === sessionId) {
        this.sessions.delete(hubId);
        void this.store.updateHubHeartbeat(hubId, "offline");
      }
    });

    // 发送服务端 hello 握手确认
    const hub = await this.store.getHubById(hubId);
    this.sendEnvelope(ws, {
      version: CENTER_PROTOCOL_VERSION,
      message_id: randomUUID(),
      type: "hello",
      sent_at: nowIso,
      payload: {
        hub_id: hubId,
        session_id: sessionId,
        catalog_revision: hub?.catalog_revision ?? 0,
        heartbeat_interval_sec: 30,
        heartbeat_timeout_sec: Math.round(this.heartbeatTimeoutMs / 1000),
      },
    });

    // 投递该 Hub 离线期间积压的未过期消息
    await this.flushPendingMessages(hubId);
    return sessionId;
  }

  disconnectHub(hubId: string, reason = "hub_revoked"): void {
    const session = this.sessions.get(hubId);
    if (!session) return;
    this.sessions.delete(hubId);
    session.ws.close(4003, reason);
  }

  async flushPendingMessages(hubId: string): Promise<number> {
    const session = this.sessions.get(hubId);
    if (!session || !session.ws.isOpen) return 0;

    const nowIso = new Date().toISOString();
    await this.store.expireOverdueTasks(nowIso);
    const pending = await this.store.listPendingMessagesForHub(hubId, nowIso, 100);
    let sent = 0;
    for (const msg of pending) {
      if (!session.ws.isOpen) break;
      await this.deliverMessageToSession(session, msg);
      sent++;
    }
    return sent;
  }

  async pushMessageIfOnline(msg: PendingMessageRecord): Promise<boolean> {
    const session = this.sessions.get(msg.recipient_hub_id);
    if (!session || !session.ws.isOpen) return false;
    await this.deliverMessageToSession(session, msg);
    return true;
  }

  private async deliverMessageToSession(
    session: HubSession,
    msg: PendingMessageRecord,
  ): Promise<void> {
    await this.store.incrementMessageAttempt(msg.message_id);
    if (msg.type === "task.dispatch" && msg.task_id) {
      // 将 queued 更新为 dispatched（若尚未进入后续状态）
      const task = await this.store.getTaskById(msg.task_id);
      if (task && task.status === "queued") {
        await this.store.transitionTaskAndEnqueueNotification({
          taskId: msg.task_id,
          actorHubId: session.hubId,
          nextStatus: "dispatched",
        });
      }
    }
    this.sendEnvelope(session.ws, {
      version: CENTER_PROTOCOL_VERSION,
      message_id: msg.message_id,
      type: msg.type,
      ...(msg.task_id ? { task_id: msg.task_id } : {}),
      sent_at: new Date().toISOString(),
      payload: msg.payload,
    });
  }

  private async handleIncomingMessage(session: HubSession, rawText: string): Promise<void> {
    if (Buffer.byteLength(rawText, "utf8") > this.maxMessageBytes) {
      this.sendError(session.ws, "ERR_MESSAGE_TOO_LARGE", "消息超过 256 KiB 上限。");
      session.ws.close(1009, "message_too_big");
      return;
    }

    let env: WssEnvelope;
    try {
      env = JSON.parse(rawText) as WssEnvelope;
    } catch {
      this.sendError(session.ws, "ERR_INVALID_JSON", "WSS 消息不是合法 JSON。");
      return;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    session.lastHeartbeatMs = nowMs;

    if (env.type === "heartbeat" || env.type === "hello") {
      await this.store.updateHubHeartbeat(session.hubId, "online", nowIso);
      this.sendAck(session.ws, env.message_id, env.task_id);
      return;
    }

    if (env.type === "ack") {
      const ackedId = String(env.payload?.ack_message_id ?? env.message_id ?? "");
      if (ackedId) {
        await this.store.ackMessage(ackedId, session.hubId);
      }
      return;
    }

    if (env.type === "catalog.sync") {
      try {
        const rev = Number(env.payload?.revision ?? 0);
        const agents = Array.isArray(env.payload?.agents) ? env.payload.agents : [];
        const synced = await this.store.syncHubCatalog({
          hubId: session.hubId,
          revision: rev,
          agents,
        });
        this.sendAck(session.ws, env.message_id, undefined, { synced });
      } catch (err) {
        this.sendError(
          session.ws,
          (err as { code?: string }).code ?? "ERR_CATALOG_SYNC",
          err instanceof Error ? err.message : String(err),
        );
      }
      return;
    }

    // 以下任务回传消息必须以已认证的 session.hubId 校验是否等于 task.target_hub_id（Spec 8.2 / 12）
    const taskEventTypes: Record<string, CenterTaskStatus> = {
      "task.accepted": "accepted",
      "task.rejected": "rejected",
      "task.progress": "running",
      "task.result": "succeeded",
      "task.failed": "failed",
    };

    const nextStatus = taskEventTypes[env.type];
    if (nextStatus) {
      const taskId = env.task_id ?? String(env.payload?.task_id ?? "");
      if (!taskId) {
        this.sendError(session.ws, "ERR_MISSING_TASK_ID", "缺少 task_id。");
        return;
      }
      const task = await this.store.getTaskById(taskId);
      if (!task) {
        this.sendError(session.ws, "ERR_TASK_NOT_FOUND", `任务不存在：${taskId}`);
        return;
      }
      if (task.target_hub_id !== session.hubId) {
        await this.store.appendAudit({
          actorId: session.hubId,
          action: `wss.${env.type}`,
          resourceId: taskId,
          result: "denied_not_target_hub",
        });
        this.sendError(session.ws, "ERR_FORBIDDEN", "无权更新其他 Hub 的任务状态。");
        return;
      }

      const isTerminal =
        nextStatus === "succeeded" || nextStatus === "failed" || nextStatus === "rejected";
      const transition = await this.store.transitionTaskAndEnqueueNotification({
        taskId,
        actorHubId: session.hubId,
        nextStatus,
        result:
          env.type === "task.result"
            ? ((env.payload?.result as Record<string, unknown>) ?? {})
            : undefined,
        receipt:
          env.payload?.receipt && typeof env.payload.receipt === "object"
            ? (env.payload.receipt as Record<string, unknown>)
            : undefined,
        errorCode:
          typeof env.payload?.error_code === "string" ? env.payload.error_code : undefined,
        errorMessage:
          typeof env.payload?.error_message === "string" ? env.payload.error_message : undefined,
        notifyHubId: isTerminal ? task.source_hub_id : undefined,
        notifyType: isTerminal ? env.type : undefined,
        notifyPayload: isTerminal
          ? {
              task_id: taskId,
              status: nextStatus,
              result: env.payload?.result ?? null,
              receipt: env.payload?.receipt ?? null,
              error_code: env.payload?.error_code ?? null,
              error_message: env.payload?.error_message ?? null,
            }
          : undefined,
      });

      this.sendAck(session.ws, env.message_id, taskId, { updated: transition.updated });
      if (transition.notifyMessage) {
        await this.pushMessageIfOnline(transition.notifyMessage);
      }
      return;
    }

    this.sendError(session.ws, "ERR_UNSUPPORTED_MESSAGE_TYPE", `不支持的消息类型：${String(env.type)}`);
  }

  async sweepTimeouts(): Promise<void> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    await this.store.expireOverdueTasks(nowIso);

    for (const [hubId, session] of this.sessions.entries()) {
      if (nowMs - session.lastHeartbeatMs > this.heartbeatTimeoutMs) {
        this.sessions.delete(hubId);
        session.ws.close(4000, "heartbeat_timeout");
        await this.store.updateHubHeartbeat(hubId, "offline");
      }
    }
  }

  private sendAck(
    ws: SimpleWebSocket,
    ackMessageId: string,
    taskId?: string,
    extra?: Record<string, unknown>,
  ): void {
    this.sendEnvelope(ws, {
      version: CENTER_PROTOCOL_VERSION,
      message_id: randomUUID(),
      type: "ack",
      ...(taskId ? { task_id: taskId } : {}),
      sent_at: new Date().toISOString(),
      payload: { ack_message_id: ackMessageId, ...(extra ?? {}) },
    });
  }

  private sendError(ws: SimpleWebSocket, code: string, message: string): void {
    this.sendEnvelope(ws, {
      version: CENTER_PROTOCOL_VERSION,
      message_id: randomUUID(),
      type: "error",
      sent_at: new Date().toISOString(),
      payload: { code, message },
    });
  }

  private sendEnvelope(ws: SimpleWebSocket, env: WssEnvelope): void {
    try {
      ws.sendJson(env);
    } catch {
      // ignore broken pipe; close event cleans up
    }
  }
}
