import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  CenterHttpError,
  TERMINAL_TASK_STATUSES,
  type AdminRecord,
  type AdminSessionRecord,
  type AuditRecord,
  type CatalogAgentInput,
  type CenterAgentRecord,
  type CenterServiceRecord,
  type CenterTaskRecord,
  type CenterTaskStatus,
  type EnrollmentRecord,
  type FederationRecord,
  type HubChallengeRecord,
  type HubRecord,
  type PendingMessageRecord,
  type WssMessageType,
} from "../types.ts";
import type { FederationStore, PublicAgentView } from "./interface.ts";

export class SqliteFederationStore implements FederationStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS federations (
        federation_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        protocol_version TEXT NOT NULL DEFAULT '1',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admins (
        admin_id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_sessions (
        session_id TEXT PRIMARY KEY,
        admin_id TEXT NOT NULL REFERENCES admins(admin_id) ON DELETE CASCADE,
        session_token_hash TEXT NOT NULL UNIQUE,
        csrf_token TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS enrollments (
        enrollment_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        owner_id TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        expires_at TEXT NOT NULL,
        used_at TEXT,
        used_by_hub_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hubs (
        hub_id TEXT PRIMARY KEY,
        federation_id TEXT NOT NULL REFERENCES federations(federation_id),
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL UNIQUE,
        protocol_version TEXT NOT NULL DEFAULT '1',
        catalog_revision INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'offline',
        last_seen_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hub_challenges (
        challenge_id TEXT PRIMARY KEY,
        hub_id TEXT NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
        nonce TEXT NOT NULL,
        purpose TEXT NOT NULL,
        domain TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hub_tokens (
        token_id TEXT PRIMARY KEY,
        hub_id TEXT NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        token_type TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY,
        hub_id TEXT NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
        external_aid TEXT NOT NULL,
        display_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        languages_json TEXT NOT NULL DEFAULT '["zh-CN"]',
        visibility TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        UNIQUE (hub_id, external_aid)
      );

      CREATE TABLE IF NOT EXISTS services (
        service_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
        hub_id TEXT NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
        service_slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        input_schema_json TEXT NOT NULL,
        output_schema_json TEXT NOT NULL,
        required_isolation_tier TEXT NOT NULL DEFAULT 'L0',
        enabled INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_id, service_slug)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        source_hub_id TEXT NOT NULL REFERENCES hubs(hub_id),
        target_hub_id TEXT NOT NULL REFERENCES hubs(hub_id),
        service_id TEXT NOT NULL REFERENCES services(service_id),
        service_slug TEXT NOT NULL,
        status TEXT NOT NULL,
        input_json TEXT NOT NULL,
        result_json TEXT,
        receipt_json TEXT,
        error_code TEXT,
        error_message TEXT,
        deadline_at TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        UNIQUE (source_hub_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
        recipient_hub_id TEXT NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        acked_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audits (
        event_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        result TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  async close(): Promise<void> {
    this.db.close();
  }

  async readyCheck(): Promise<boolean> {
    try {
      this.db.prepare("SELECT 1").get();
      return true;
    } catch {
      return false;
    }
  }

  async ensureFederation(params: {
    federationId: string;
    name: string;
    baseUrl: string;
    protocolVersion: string;
  }): Promise<FederationRecord> {
    const existing = await this.getFederation();
    const now = new Date().toISOString();
    if (existing) {
      this.db
        .prepare("UPDATE federations SET name = ?, base_url = ?, protocol_version = ?, updated_at = ? WHERE federation_id = ?")
        .run(params.name, params.baseUrl, params.protocolVersion, now, existing.federation_id);
      return (await this.getFederation())!;
    }
    this.db
      .prepare(
        "INSERT INTO federations (federation_id, name, base_url, protocol_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(params.federationId, params.name, params.baseUrl, params.protocolVersion, now, now);
    return (await this.getFederation())!;
  }

  async getFederation(): Promise<FederationRecord | null> {
    const row = this.db.prepare("SELECT * FROM federations LIMIT 1").get() as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      federation_id: String(row.federation_id),
      name: String(row.name),
      base_url: String(row.base_url),
      protocol_version: String(row.protocol_version),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  async upsertAdmin(email: string, passwordHash: string): Promise<AdminRecord> {
    const normalized = email.trim().toLowerCase();
    const now = new Date().toISOString();
    const existing = await this.getAdminByEmail(normalized);
    if (existing) {
      this.db
        .prepare("UPDATE admins SET password_hash = ?, updated_at = ? WHERE admin_id = ?")
        .run(passwordHash, now, existing.admin_id);
      return (await this.getAdminByEmail(normalized))!;
    }
    const adminId = randomUUID();
    this.db
      .prepare("INSERT INTO admins (admin_id, email, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(adminId, normalized, passwordHash, now, now);
    return (await this.getAdminByEmail(normalized))!;
  }

  async getAdminByEmail(email: string): Promise<AdminRecord | null> {
    const row = this.db
      .prepare("SELECT * FROM admins WHERE email = ?")
      .get(email.trim().toLowerCase()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      admin_id: String(row.admin_id),
      email: String(row.email),
      password_hash: String(row.password_hash),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  async createAdminSession(params: {
    adminId: string;
    sessionTokenHash: string;
    csrfToken: string;
    expiresAt: string;
  }): Promise<AdminSessionRecord> {
    const sessionId = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO admin_sessions (session_id, admin_id, session_token_hash, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(sessionId, params.adminId, params.sessionTokenHash, params.csrfToken, params.expiresAt, now);
    return (await this.getAdminSessionByTokenHash(params.sessionTokenHash))!;
  }

  async getAdminSessionByTokenHash(tokenHash: string): Promise<AdminSessionRecord | null> {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(`
        SELECT s.session_id, s.admin_id, a.email, s.csrf_token, s.expires_at
        FROM admin_sessions s
        JOIN admins a ON a.admin_id = s.admin_id
        WHERE s.session_token_hash = ? AND s.expires_at > ?
      `)
      .get(tokenHash, now) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      session_id: String(row.session_id),
      admin_id: String(row.admin_id),
      email: String(row.email),
      csrf_token: String(row.csrf_token),
      expires_at: String(row.expires_at),
    };
  }

  async deleteAdminSession(sessionId: string): Promise<void> {
    this.db.prepare("DELETE FROM admin_sessions WHERE session_id = ?").run(sessionId);
  }

  async createEnrollment(params: {
    tokenHash: string;
    ownerId: string;
    note?: string;
    expiresAt: string;
  }): Promise<EnrollmentRecord> {
    const enrollmentId = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO enrollments (enrollment_id, token_hash, owner_id, note, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(enrollmentId, params.tokenHash, params.ownerId, params.note ?? "", params.expiresAt, now);
    return {
      enrollment_id: enrollmentId,
      owner_id: params.ownerId,
      note: params.note ?? "",
      expires_at: params.expiresAt,
      used_at: null,
      used_by_hub_id: null,
      created_at: now,
    };
  }

  async listEnrollments(limit = 50): Promise<EnrollmentRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM enrollments ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      enrollment_id: String(r.enrollment_id),
      owner_id: String(r.owner_id),
      note: String(r.note),
      expires_at: String(r.expires_at),
      used_at: r.used_at ? String(r.used_at) : null,
      used_by_hub_id: r.used_by_hub_id ? String(r.used_by_hub_id) : null,
      created_at: String(r.created_at),
    }));
  }

  async registerHubWithEnrollment(params: {
    tokenHash: string;
    federationId: string;
    name: string;
    publicKey: string;
    protocolVersion: string;
  }): Promise<HubRecord> {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const enr = this.db
        .prepare("SELECT * FROM enrollments WHERE token_hash = ?")
        .get(params.tokenHash) as Record<string, unknown> | undefined;
      if (!enr) {
        throw new CenterHttpError(401, "ERR_INVALID_ENROLLMENT", "注册令牌无效。");
      }
      if (enr.used_at) {
        throw new CenterHttpError(409, "ERR_ENROLLMENT_USED", "注册令牌已被使用。");
      }
      if (String(enr.expires_at) <= now) {
        throw new CenterHttpError(401, "ERR_ENROLLMENT_EXPIRED", "注册令牌已过期。");
      }

      const dupKey = this.db
        .prepare("SELECT hub_id FROM hubs WHERE public_key = ?")
        .get(params.publicKey) as Record<string, unknown> | undefined;
      if (dupKey) {
        throw new CenterHttpError(409, "ERR_DUPLICATE_PUBLIC_KEY", "该公钥已注册其他 Hub。");
      }

      const hubId = randomUUID();
      // 优先采用管理员签发令牌时填写的备注作为 Hub 正式名称；未填写时才回退到客户端传入名
      const finalHubName = String(enr.note ?? "").trim() || params.name.trim() || "apid-hub";
      this.db
        .prepare(`
          INSERT INTO hubs (
            hub_id, federation_id, owner_id, name, public_key, protocol_version,
            catalog_revision, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, 'offline', ?, ?)
        `)
        .run(hubId, params.federationId, String(enr.owner_id), finalHubName, params.publicKey, params.protocolVersion, now, now);

      this.db
        .prepare("UPDATE enrollments SET used_at = ?, used_by_hub_id = ? WHERE enrollment_id = ?")
        .run(now, hubId, String(enr.enrollment_id));

      this.db.exec("COMMIT");
      return (await this.getHubById(hubId))!;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async getHubById(hubId: string): Promise<HubRecord | null> {
    const row = this.db.prepare("SELECT * FROM hubs WHERE hub_id = ?").get(hubId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapHub(row) : null;
  }

  async listHubs(): Promise<HubRecord[]> {
    const rows = this.db.prepare("SELECT * FROM hubs ORDER BY created_at DESC").all() as Record<
      string,
      unknown
    >[];
    return rows.map((r) => this.mapHub(r));
  }

  async updateHubHeartbeat(
    hubId: string,
    status: "online" | "offline",
    lastSeenAt?: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE hubs SET status = CASE WHEN revoked_at IS NOT NULL THEN 'revoked' ELSE ? END, last_seen_at = COALESCE(?, last_seen_at), updated_at = ? WHERE hub_id = ?",
      )
      .run(status, lastSeenAt ?? null, now, hubId);
  }

  async resetAllHubsOffline(): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE hubs SET status = 'offline', updated_at = ? WHERE revoked_at IS NULL")
      .run(now);
  }

  async revokeHub(hubId: string): Promise<HubRecord | null> {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE hubs SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE hub_id = ?")
      .run(now, now, hubId);
    this.db.prepare("DELETE FROM hub_tokens WHERE hub_id = ?").run(hubId);
    return this.getHubById(hubId);
  }

  async createHubChallenge(params: {
    hubId: string;
    nonce: string;
    purpose: string;
    domain: string;
    expiresAt: string;
  }): Promise<HubChallengeRecord> {
    const challengeId = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO hub_challenges (challenge_id, hub_id, nonce, purpose, domain, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(challengeId, params.hubId, params.nonce, params.purpose, params.domain, params.expiresAt, now);
    return {
      challenge_id: challengeId,
      hub_id: params.hubId,
      nonce: params.nonce,
      purpose: params.purpose,
      domain: params.domain,
      expires_at: params.expiresAt,
      used_at: null,
    };
  }

  async consumeHubChallenge(challengeId: string, hubId: string): Promise<HubChallengeRecord | null> {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT * FROM hub_challenges WHERE challenge_id = ? AND hub_id = ?")
        .get(challengeId, hubId) as Record<string, unknown> | undefined;
      if (!row || row.used_at || String(row.expires_at) <= now) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db
        .prepare("UPDATE hub_challenges SET used_at = ? WHERE challenge_id = ?")
        .run(now, challengeId);
      this.db.exec("COMMIT");
      return {
        challenge_id: String(row.challenge_id),
        hub_id: String(row.hub_id),
        nonce: String(row.nonce),
        purpose: String(row.purpose),
        domain: String(row.domain),
        expires_at: String(row.expires_at),
        used_at: now,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async issueHubToken(params: {
    hubId: string;
    tokenHash: string;
    tokenType: "api" | "wss_ticket";
    expiresAt: string;
  }): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO hub_tokens (token_id, hub_id, token_hash, token_type, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), params.hubId, params.tokenHash, params.tokenType, params.expiresAt, now);
  }

  async verifyApiToken(tokenHash: string): Promise<HubRecord | null> {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(`
        SELECT h.* FROM hub_tokens t
        JOIN hubs h ON h.hub_id = t.hub_id
        WHERE t.token_hash = ? AND t.token_type = 'api' AND t.expires_at > ? AND h.revoked_at IS NULL
      `)
      .get(tokenHash, now) as Record<string, unknown> | undefined;
    return row ? this.mapHub(row) : null;
  }

  async consumeWssTicket(tokenHash: string): Promise<HubRecord | null> {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(`
          SELECT t.token_id, h.* FROM hub_tokens t
          JOIN hubs h ON h.hub_id = t.hub_id
          WHERE t.token_hash = ? AND t.token_type = 'wss_ticket' AND t.used_at IS NULL AND t.expires_at > ? AND h.revoked_at IS NULL
        `)
        .get(tokenHash, now) as Record<string, unknown> | undefined;
      if (!row) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db
        .prepare("UPDATE hub_tokens SET used_at = ? WHERE token_id = ?")
        .run(now, String(row.token_id));
      this.db.exec("COMMIT");
      return this.mapHub(row);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async syncHubCatalog(params: {
    hubId: string;
    revision: number;
    agents: CatalogAgentInput[];
  }): Promise<{ revision: number; agentCount: number; serviceCount: number }> {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const hub = this.db.prepare("SELECT catalog_revision, revoked_at FROM hubs WHERE hub_id = ?").get(params.hubId) as
        | Record<string, unknown>
        | undefined;
      if (!hub || hub.revoked_at) {
        throw new CenterHttpError(403, "ERR_HUB_REVOKED", "Hub 不存在或已撤销。");
      }
      const currentRev = Number(hub.catalog_revision);
      if (params.revision <= currentRev) {
        throw new CenterHttpError(
          409,
          "ERR_STALE_REVISION",
          `目录 revision 过旧（收到 ${params.revision}，当前 ${currentRev}）。`,
        );
      }

      const keptAgentIds: string[] = [];
      const keptServiceIds: string[] = [];

      for (const a of params.agents) {
        const existingAgent = this.db
          .prepare("SELECT agent_id FROM agents WHERE hub_id = ? AND external_aid = ?")
          .get(params.hubId, a.external_aid) as Record<string, unknown> | undefined;
        const agentId = existingAgent ? String(existingAgent.agent_id) : randomUUID();
        keptAgentIds.push(agentId);

        if (existingAgent) {
          this.db
            .prepare(`
              UPDATE agents SET
                display_name = ?, description = ?, tags_json = ?, languages_json = ?,
                visibility = ?, revision = ?, updated_at = ?
              WHERE agent_id = ?
            `)
            .run(
              a.display_name,
              a.description ?? "",
              JSON.stringify(a.tags ?? []),
              JSON.stringify(a.languages ?? ["zh-CN"]),
              a.visibility,
              params.revision,
              now,
              agentId,
            );
        } else {
          this.db
            .prepare(`
              INSERT INTO agents (
                agent_id, hub_id, external_aid, display_name, description,
                tags_json, languages_json, visibility, revision, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `)
            .run(
              agentId,
              params.hubId,
              a.external_aid,
              a.display_name,
              a.description ?? "",
              JSON.stringify(a.tags ?? []),
              JSON.stringify(a.languages ?? ["zh-CN"]),
              a.visibility,
              params.revision,
              now,
            );
        }

        for (const s of a.services) {
          const existingSvc = this.db
            .prepare("SELECT service_id FROM services WHERE agent_id = ? AND service_slug = ?")
            .get(agentId, s.service_slug) as Record<string, unknown> | undefined;
          const serviceId = existingSvc ? String(existingSvc.service_id) : randomUUID();
          keptServiceIds.push(serviceId);

          if (existingSvc) {
            this.db
              .prepare(`
                UPDATE services SET
                  name = ?, description = ?, tags_json = ?, input_schema_json = ?,
                  output_schema_json = ?, required_isolation_tier = ?, enabled = ?,
                  revision = ?, updated_at = ?
                WHERE service_id = ?
              `)
              .run(
                s.name,
                s.description ?? "",
                JSON.stringify(s.tags ?? []),
                JSON.stringify(s.input_schema),
                JSON.stringify(s.output_schema),
                s.required_isolation_tier ?? "L0",
                s.enabled === false ? 0 : 1,
                params.revision,
                now,
                serviceId,
              );
          } else {
            this.db
              .prepare(`
                INSERT INTO services (
                  service_id, agent_id, hub_id, service_slug, name, description,
                  tags_json, input_schema_json, output_schema_json, required_isolation_tier,
                  enabled, revision, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `)
              .run(
                serviceId,
                agentId,
                params.hubId,
                s.service_slug,
                s.name,
                s.description ?? "",
                JSON.stringify(s.tags ?? []),
                JSON.stringify(s.input_schema),
                JSON.stringify(s.output_schema),
                s.required_isolation_tier ?? "L0",
                s.enabled === false ? 0 : 1,
                params.revision,
                now,
              );
          }
        }
      }

      // 将未出现在本次目录中的旧服务标记为 disabled，保留历史任务外键完整
      const allHubSvcs = this.db
        .prepare("SELECT service_id FROM services WHERE hub_id = ?")
        .all(params.hubId) as Record<string, unknown>[];
      const keptSvcSet = new Set(keptServiceIds);
      for (const row of allHubSvcs) {
        const sid = String(row.service_id);
        if (!keptSvcSet.has(sid)) {
          this.db.prepare("UPDATE services SET enabled = 0, updated_at = ? WHERE service_id = ?").run(now, sid);
        }
      }

      // 将未出现在本次目录中的旧 Agent 降为 private
      const allHubAgents = this.db
        .prepare("SELECT agent_id FROM agents WHERE hub_id = ?")
        .all(params.hubId) as Record<string, unknown>[];
      const keptAgentSet = new Set(keptAgentIds);
      for (const row of allHubAgents) {
        const aid = String(row.agent_id);
        if (!keptAgentSet.has(aid)) {
          this.db
            .prepare("UPDATE agents SET visibility = 'private', updated_at = ? WHERE agent_id = ?")
            .run(now, aid);
        }
      }

      this.db
        .prepare("UPDATE hubs SET catalog_revision = ?, updated_at = ? WHERE hub_id = ?")
        .run(params.revision, now, params.hubId);

      this.db.exec("COMMIT");
      return {
        revision: params.revision,
        agentCount: keptAgentIds.length,
        serviceCount: keptServiceIds.length,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async searchPublicAgents(params: {
    query?: string;
    tag?: string;
    page: number;
    pageSize: number;
    onlineHubIds: ReadonlySet<string>;
  }): Promise<{ total: number; items: PublicAgentView[] }> {
    const rows = this.db
      .prepare(`
        SELECT a.*, h.name as hub_name
        FROM agents a
        JOIN hubs h ON h.hub_id = a.hub_id
        WHERE a.visibility = 'public' AND h.revoked_at IS NULL
        ORDER BY a.updated_at DESC
      `)
      .all() as Record<string, unknown>[];

    const q = (params.query ?? "").trim().toLowerCase();
    const tag = (params.tag ?? "").trim().toLowerCase();

    const views: PublicAgentView[] = [];
    for (const row of rows) {
      const agent = this.mapAgent(row);
      const svcRows = this.db
        .prepare("SELECT * FROM services WHERE agent_id = ? AND enabled = 1 ORDER BY name ASC")
        .all(agent.agent_id) as Record<string, unknown>[];
      const services = svcRows.map((s) => this.mapService(s));

      if (q) {
        const hay = [
          agent.display_name,
          agent.description,
          ...agent.tags,
          ...services.flatMap((s) => [s.name, s.description, s.service_slug, ...s.tags]),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      if (tag) {
        const allTags = new Set([
          ...agent.tags.map((t) => t.toLowerCase()),
          ...services.flatMap((s) => s.tags.map((t) => t.toLowerCase())),
        ]);
        if (!allTags.has(tag)) continue;
      }

      views.push({
        agent,
        hub_name: String(row.hub_name),
        hub_online: params.onlineHubIds.has(agent.hub_id),
        services,
      });
    }

    const total = views.length;
    const offset = Math.max(0, (params.page - 1) * params.pageSize);
    return {
      total,
      items: views.slice(offset, offset + params.pageSize),
    };
  }

  async searchOwnerPrivateAgents(params: {
    ownerId: string;
    query?: string;
    tag?: string;
    onlineHubIds: ReadonlySet<string>;
  }): Promise<{ total: number; items: PublicAgentView[] }> {
    const rows = this.db
      .prepare(`
        SELECT a.*, h.name as hub_name
        FROM agents a
        JOIN hubs h ON h.hub_id = a.hub_id
        WHERE a.visibility = 'private' AND h.owner_id = ? AND h.revoked_at IS NULL
        ORDER BY a.updated_at DESC
      `)
      .all(params.ownerId) as Record<string, unknown>[];

    const q = (params.query ?? "").trim().toLowerCase();
    const tag = (params.tag ?? "").trim().toLowerCase();
    const views: PublicAgentView[] = [];
    for (const row of rows) {
      const agent = this.mapAgent(row);
      const svcRows = this.db
        .prepare("SELECT * FROM services WHERE agent_id = ? AND enabled = 1 ORDER BY name ASC")
        .all(agent.agent_id) as Record<string, unknown>[];
      const services = svcRows.map((s) => this.mapService(s));
      if (services.length === 0) continue;

      if (q) {
        const hay = [
          agent.display_name,
          agent.description,
          ...agent.tags,
          ...services.flatMap((s) => [s.name, s.description, s.service_slug, ...s.tags]),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      if (tag) {
        const allTags = new Set([
          ...agent.tags.map((t) => t.toLowerCase()),
          ...services.flatMap((s) => s.tags.map((t) => t.toLowerCase())),
        ]);
        if (!allTags.has(tag)) continue;
      }
      views.push({
        agent,
        hub_name: String(row.hub_name),
        hub_online: params.onlineHubIds.has(agent.hub_id),
        services,
      });
    }
    return { total: views.length, items: views };
  }

  async getPublicAgentById(
    agentId: string,
    onlineHubIds: ReadonlySet<string>,
  ): Promise<PublicAgentView | null> {
    const row = this.db
      .prepare(`
        SELECT a.*, h.name as hub_name
        FROM agents a
        JOIN hubs h ON h.hub_id = a.hub_id
        WHERE a.agent_id = ? AND a.visibility = 'public' AND h.revoked_at IS NULL
      `)
      .get(agentId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const agent = this.mapAgent(row);
    const svcRows = this.db
      .prepare("SELECT * FROM services WHERE agent_id = ? AND enabled = 1 ORDER BY name ASC")
      .all(agent.agent_id) as Record<string, unknown>[];
    return {
      agent,
      hub_name: String(row.hub_name),
      hub_online: onlineHubIds.has(agent.hub_id),
      services: svcRows.map((s) => this.mapService(s)),
    };
  }

  async getServiceById(
    serviceId: string,
  ): Promise<(CenterServiceRecord & { agent_visibility: string; hub_owner_id: string }) | null> {
    const row = this.db
      .prepare(`
        SELECT s.*, a.visibility as agent_visibility, h.owner_id as hub_owner_id
        FROM services s
        JOIN agents a ON a.agent_id = s.agent_id
        JOIN hubs h ON h.hub_id = s.hub_id
        WHERE s.service_id = ? AND h.revoked_at IS NULL
      `)
      .get(serviceId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      ...this.mapService(row),
      agent_visibility: String(row.agent_visibility),
      hub_owner_id: String(row.hub_owner_id),
    };
  }

  async createTaskWithDispatchMessage(params: {
    sourceHubId: string;
    targetHubId: string;
    serviceId: string;
    serviceSlug: string;
    input: Record<string, unknown>;
    deadlineAt: string;
    idempotencyKey: string;
    sameOwner?: boolean;
  }): Promise<{ task: CenterTaskRecord; dispatchMessage: PendingMessageRecord; replayed: boolean }> {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT * FROM tasks WHERE source_hub_id = ? AND idempotency_key = ?")
        .get(params.sourceHubId, params.idempotencyKey) as Record<string, unknown> | undefined;

      if (existing) {
        const existingTask = this.mapTask(existing);
        if (
          existingTask.service_id !== params.serviceId ||
          JSON.stringify(existingTask.input) !== JSON.stringify(params.input)
        ) {
          throw new CenterHttpError(
            409,
            "ERR_IDEMPOTENCY_CONFLICT",
            "同一 idempotency_key 已绑定不同服务或不同输入。",
          );
        }
        const msgRow = this.db
          .prepare("SELECT * FROM messages WHERE task_id = ? AND type = 'task.dispatch' LIMIT 1")
          .get(existingTask.task_id) as Record<string, unknown>;
        this.db.exec("COMMIT");
        return {
          task: existingTask,
          dispatchMessage: this.mapMessage(msgRow),
          replayed: true,
        };
      }

      const taskId = randomUUID();
      const messageId = randomUUID();
      this.db
        .prepare(`
          INSERT INTO tasks (
            task_id, source_hub_id, target_hub_id, service_id, service_slug, status,
            input_json, deadline_at, idempotency_key, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
        `)
        .run(
          taskId,
          params.sourceHubId,
          params.targetHubId,
          params.serviceId,
          params.serviceSlug,
          JSON.stringify(params.input),
          params.deadlineAt,
          params.idempotencyKey,
          now,
          now,
        );

      const dispatchPayload = {
        service_id: params.serviceId,
        service_slug: params.serviceSlug,
        source_hub_id: params.sourceHubId,
        idempotency_key: params.idempotencyKey,
        deadline_at: params.deadlineAt,
        input: params.input,
        ...(params.sameOwner ? { same_owner: true } : {}),
      };
      this.db
        .prepare(`
          INSERT INTO messages (
            message_id, task_id, recipient_hub_id, type, payload_json, attempts, expires_at, created_at
          ) VALUES (?, ?, ?, 'task.dispatch', ?, 0, ?, ?)
        `)
        .run(messageId, taskId, params.targetHubId, JSON.stringify(dispatchPayload), params.deadlineAt, now);

      this.db.exec("COMMIT");
      const taskRow = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as Record<string, unknown>;
      const msgRow = this.db.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId) as Record<string, unknown>;
      return {
        task: this.mapTask(taskRow),
        dispatchMessage: this.mapMessage(msgRow),
        replayed: false,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async getTaskById(taskId: string): Promise<CenterTaskRecord | null> {
    const row = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTask(row) : null;
  }

  async listTasks(limit = 50): Promise<CenterTaskRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  async countActiveTasksForHub(hubId: string): Promise<number> {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) as cnt FROM tasks WHERE target_hub_id = ? AND status IN ('queued', 'dispatched', 'accepted', 'running')",
      )
      .get(hubId) as Record<string, unknown>;
    return Number(row.cnt ?? 0);
  }

  async countPendingMessagesForHub(hubId: string): Promise<number> {
    const now = new Date().toISOString();
    const row = this.db
      .prepare("SELECT COUNT(*) as cnt FROM messages WHERE recipient_hub_id = ? AND acked_at IS NULL AND expires_at > ?")
      .get(hubId, now) as Record<string, unknown>;
    return Number(row.cnt ?? 0);
  }

  async expireOverdueTasks(nowIso: string): Promise<number> {
    const res = this.db
      .prepare(`
        UPDATE tasks
        SET status = 'expired', error_code = 'ERR_TASK_EXPIRED', error_message = '任务超过 deadline 未能完成投递或执行。',
            updated_at = ?, completed_at = ?
        WHERE status IN ('queued', 'dispatched') AND deadline_at <= ?
      `)
      .run(nowIso, nowIso, nowIso);
    this.db
      .prepare(`
        UPDATE messages
        SET acked_at = ?
        WHERE acked_at IS NULL
          AND type = 'task.dispatch'
          AND task_id IN (SELECT task_id FROM tasks WHERE status IN ('expired', 'cancelled', 'succeeded', 'failed', 'rejected'))
      `)
      .run(nowIso);
    return Number(res.changes ?? 0);
  }

  async transitionTaskAndEnqueueNotification(params: {
    taskId: string;
    actorHubId: string;
    nextStatus: CenterTaskStatus;
    result?: Record<string, unknown> | null;
    receipt?: Record<string, unknown> | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    notifyHubId?: string;
    notifyType?: WssMessageType;
    notifyPayload?: Record<string, unknown>;
    notifyExpiresAt?: string;
  }): Promise<{ task: CenterTaskRecord; updated: boolean; notifyMessage?: PendingMessageRecord }> {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(params.taskId) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        throw new CenterHttpError(404, "ERR_TASK_NOT_FOUND", `任务不存在：${params.taskId}`);
      }
      const current = this.mapTask(row);
      // 终态不可被迟到消息覆盖（Spec 8.3）
      if (TERMINAL_TASK_STATUSES.has(current.status)) {
        this.db.exec("COMMIT");
        return { task: current, updated: false };
      }

      const isTerminal = TERMINAL_TASK_STATUSES.has(params.nextStatus);
      this.db
        .prepare(`
          UPDATE tasks SET
            status = ?,
            result_json = COALESCE(?, result_json),
            receipt_json = COALESCE(?, receipt_json),
            error_code = COALESCE(?, error_code),
            error_message = COALESCE(?, error_message),
            updated_at = ?,
            completed_at = CASE WHEN ? = 1 THEN ? ELSE completed_at END
          WHERE task_id = ?
        `)
        .run(
          params.nextStatus,
          params.result !== undefined && params.result !== null ? JSON.stringify(params.result) : null,
          params.receipt !== undefined && params.receipt !== null ? JSON.stringify(params.receipt) : null,
          params.errorCode ?? null,
          params.errorMessage ?? null,
          now,
          isTerminal ? 1 : 0,
          now,
          params.taskId,
        );

      let notifyMessage: PendingMessageRecord | undefined;
      if (params.notifyHubId && params.notifyType && params.notifyPayload) {
        const messageId = randomUUID();
        const expiresAt = params.notifyExpiresAt ?? new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        this.db
          .prepare(`
            INSERT INTO messages (
              message_id, task_id, recipient_hub_id, type, payload_json, attempts, expires_at, created_at
            ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
          `)
          .run(
            messageId,
            params.taskId,
            params.notifyHubId,
            params.notifyType,
            JSON.stringify(params.notifyPayload),
            expiresAt,
            now,
          );
        const msgRow = this.db
          .prepare("SELECT * FROM messages WHERE message_id = ?")
          .get(messageId) as Record<string, unknown>;
        notifyMessage = this.mapMessage(msgRow);
      }

      this.db.exec("COMMIT");
      const updatedRow = this.db
        .prepare("SELECT * FROM tasks WHERE task_id = ?")
        .get(params.taskId) as Record<string, unknown>;
      return {
        task: this.mapTask(updatedRow),
        updated: true,
        notifyMessage,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async listPendingMessagesForHub(
    hubId: string,
    nowIso: string,
    limit = 100,
  ): Promise<PendingMessageRecord[]> {
    const rows = this.db
      .prepare(`
        SELECT m.* FROM messages m
        LEFT JOIN tasks t ON t.task_id = m.task_id
        WHERE m.recipient_hub_id = ?
          AND m.acked_at IS NULL
          AND m.expires_at > ?
          AND NOT (m.type = 'task.dispatch' AND t.status IN ('expired', 'cancelled', 'succeeded', 'failed', 'rejected'))
        ORDER BY m.created_at ASC LIMIT ?
      `)
      .all(hubId, nowIso, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapMessage(r));
  }

  async incrementMessageAttempt(messageId: string): Promise<void> {
    this.db.prepare("UPDATE messages SET attempts = attempts + 1 WHERE message_id = ?").run(messageId);
  }

  async ackMessage(messageId: string, recipientHubId: string): Promise<boolean> {
    const now = new Date().toISOString();
    const res = this.db
      .prepare("UPDATE messages SET acked_at = ? WHERE message_id = ? AND recipient_hub_id = ? AND acked_at IS NULL")
      .run(now, messageId, recipientHubId);
    return Number(res.changes ?? 0) > 0;
  }

  async appendAudit(params: {
    actorId: string;
    action: string;
    resourceId: string;
    result: string;
  }): Promise<AuditRecord> {
    const eventId = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare("INSERT INTO audits (event_id, actor_id, action, resource_id, result, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(eventId, params.actorId, params.action, params.resourceId, params.result, now);
    return {
      event_id: eventId,
      actor_id: params.actorId,
      action: params.action,
      resource_id: params.resourceId,
      result: params.result,
      created_at: now,
    };
  }

  async listAudits(limit = 50): Promise<AuditRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM audits ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      event_id: String(r.event_id),
      actor_id: String(r.actor_id),
      action: String(r.action),
      resource_id: String(r.resource_id),
      result: String(r.result),
      created_at: String(r.created_at),
    }));
  }

  async cleanupRetention(params: {
    taskRetentionDays: number;
    auditRetentionDays: number;
  }): Promise<{ cleanedTasks: number; cleanedAudits: number }> {
    const taskCutoff = new Date(Date.now() - params.taskRetentionDays * 86400 * 1000).toISOString();
    const auditCutoff = new Date(Date.now() - params.auditRetentionDays * 86400 * 1000).toISOString();
    const t = this.db
      .prepare("DELETE FROM tasks WHERE completed_at IS NOT NULL AND completed_at < ?")
      .run(taskCutoff);
    const a = this.db.prepare("DELETE FROM audits WHERE created_at < ?").run(auditCutoff);
    return { cleanedTasks: Number(t.changes ?? 0), cleanedAudits: Number(a.changes ?? 0) };
  }

  async getSystemCounts(): Promise<{
    hubsTotal: number;
    publicAgentsTotal: number;
    enabledServicesTotal: number;
    tasksTotal: number;
    pendingMessagesTotal: number;
  }> {
    const now = new Date().toISOString();
    const hubs = this.db.prepare("SELECT COUNT(*) as c FROM hubs WHERE revoked_at IS NULL").get() as Record<string, unknown>;
    const agents = this.db
      .prepare("SELECT COUNT(*) as c FROM agents a JOIN hubs h ON h.hub_id = a.hub_id WHERE a.visibility = 'public' AND h.revoked_at IS NULL")
      .get() as Record<string, unknown>;
    const svcs = this.db
      .prepare("SELECT COUNT(*) as c FROM services s JOIN agents a ON a.agent_id = s.agent_id JOIN hubs h ON h.hub_id = s.hub_id WHERE s.enabled = 1 AND a.visibility = 'public' AND h.revoked_at IS NULL")
      .get() as Record<string, unknown>;
    const tasks = this.db.prepare("SELECT COUNT(*) as c FROM tasks").get() as Record<string, unknown>;
    const msgs = this.db
      .prepare("SELECT COUNT(*) as c FROM messages WHERE acked_at IS NULL AND expires_at > ?")
      .get(now) as Record<string, unknown>;
    return {
      hubsTotal: Number(hubs.c ?? 0),
      publicAgentsTotal: Number(agents.c ?? 0),
      enabledServicesTotal: Number(svcs.c ?? 0),
      tasksTotal: Number(tasks.c ?? 0),
      pendingMessagesTotal: Number(msgs.c ?? 0),
    };
  }

  private mapHub(r: Record<string, unknown>): HubRecord {
    return {
      hub_id: String(r.hub_id),
      federation_id: String(r.federation_id),
      owner_id: String(r.owner_id),
      name: String(r.name),
      public_key: String(r.public_key),
      protocol_version: String(r.protocol_version),
      catalog_revision: Number(r.catalog_revision ?? 0),
      status: String(r.status) as HubRecord["status"],
      last_seen_at: r.last_seen_at ? String(r.last_seen_at) : null,
      revoked_at: r.revoked_at ? String(r.revoked_at) : null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    };
  }

  private mapAgent(r: Record<string, unknown>): CenterAgentRecord {
    return {
      agent_id: String(r.agent_id),
      hub_id: String(r.hub_id),
      external_aid: String(r.external_aid),
      display_name: String(r.display_name),
      description: String(r.description),
      tags: JSON.parse(String(r.tags_json)) as string[],
      languages: JSON.parse(String(r.languages_json)) as string[],
      visibility: String(r.visibility) as CenterAgentRecord["visibility"],
      revision: Number(r.revision),
      updated_at: String(r.updated_at),
    };
  }

  private mapService(r: Record<string, unknown>): CenterServiceRecord {
    return {
      service_id: String(r.service_id),
      agent_id: String(r.agent_id),
      hub_id: String(r.hub_id),
      service_slug: String(r.service_slug),
      name: String(r.name),
      description: String(r.description),
      tags: JSON.parse(String(r.tags_json)) as string[],
      input_schema: JSON.parse(String(r.input_schema_json)),
      output_schema: JSON.parse(String(r.output_schema_json)),
      required_isolation_tier: String(r.required_isolation_tier),
      enabled: Number(r.enabled) === 1,
      revision: Number(r.revision),
      updated_at: String(r.updated_at),
    };
  }

  private mapTask(r: Record<string, unknown>): CenterTaskRecord {
    return {
      task_id: String(r.task_id),
      source_hub_id: String(r.source_hub_id),
      target_hub_id: String(r.target_hub_id),
      service_id: String(r.service_id),
      service_slug: String(r.service_slug),
      status: String(r.status) as CenterTaskStatus,
      input: JSON.parse(String(r.input_json)) as Record<string, unknown>,
      result: r.result_json ? (JSON.parse(String(r.result_json)) as Record<string, unknown>) : null,
      receipt: r.receipt_json ? (JSON.parse(String(r.receipt_json)) as Record<string, unknown>) : null,
      error_code: r.error_code ? String(r.error_code) : null,
      error_message: r.error_message ? String(r.error_message) : null,
      deadline_at: String(r.deadline_at),
      idempotency_key: String(r.idempotency_key),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
      completed_at: r.completed_at ? String(r.completed_at) : null,
    };
  }

  private mapMessage(r: Record<string, unknown>): PendingMessageRecord {
    return {
      message_id: String(r.message_id),
      task_id: r.task_id ? String(r.task_id) : null,
      recipient_hub_id: String(r.recipient_hub_id),
      type: String(r.type) as WssMessageType,
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
      attempts: Number(r.attempts ?? 0),
      acked_at: r.acked_at ? String(r.acked_at) : null,
      expires_at: String(r.expires_at),
      created_at: String(r.created_at),
    };
  }
}
