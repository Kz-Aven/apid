import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

interface PgQueryResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

interface PgClientLike {
  query(sql: string, params?: unknown[]): Promise<PgQueryResult>;
  release(): void;
}

interface PgPoolLike {
  query(sql: string, params?: unknown[]): Promise<PgQueryResult>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(THIS_DIR, "../../../migrations");

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function toIsoOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return toIso(v);
}

export class PostgresFederationStore implements FederationStore {
  private readonly databaseUrl: string;
  private pool: PgPoolLike | null = null;

  constructor(databaseUrl: string) {
    this.databaseUrl = databaseUrl;
  }

  private getPool(): PgPoolLike {
    if (!this.pool) {
      throw new Error("PostgresFederationStore not initialized. Call init() first.");
    }
    return this.pool;
  }

  async init(): Promise<void> {
    const pgMod = (await import("pg")) as { default?: { Pool: new (cfg: { connectionString: string }) => PgPoolLike }; Pool?: new (cfg: { connectionString: string }) => PgPoolLike };
    const PoolCtor = pgMod.Pool ?? pgMod.default?.Pool;
    if (!PoolCtor) {
      throw new Error("Failed to load pg.Pool constructor.");
    }
    this.pool = new PoolCtor({ connectionString: this.databaseUrl });
    await this.runMigrations();
  }

  async runMigrations(): Promise<void> {
    const pool = this.getPool();
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    const applied = await pool.query("SELECT version FROM schema_migrations");
    const appliedSet = new Set(applied.rows.map((r) => String(r.version)));
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql") && !f.startsWith("."))
      .sort();

    for (const file of files) {
      if (appliedSet.has(file)) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  async readyCheck(): Promise<boolean> {
    try {
      const pool = this.getPool();
      const res = await pool.query("SELECT COUNT(*) as c FROM schema_migrations");
      return Number(res.rows[0]?.c ?? 0) > 0;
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
    const pool = this.getPool();
    const existing = await this.getFederation();
    if (existing) {
      await pool.query(
        "UPDATE federations SET name = $1, base_url = $2, protocol_version = $3, updated_at = NOW() WHERE federation_id = $4",
        [params.name, params.baseUrl, params.protocolVersion, existing.federation_id],
      );
      return (await this.getFederation())!;
    }
    await pool.query(
      "INSERT INTO federations (federation_id, name, base_url, protocol_version) VALUES ($1, $2, $3, $4)",
      [params.federationId, params.name, params.baseUrl, params.protocolVersion],
    );
    return (await this.getFederation())!;
  }

  async getFederation(): Promise<FederationRecord | null> {
    const res = await this.getPool().query("SELECT * FROM federations LIMIT 1");
    const r = res.rows[0];
    if (!r) return null;
    return {
      federation_id: String(r.federation_id),
      name: String(r.name),
      base_url: String(r.base_url),
      protocol_version: String(r.protocol_version),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  async upsertAdmin(email: string, passwordHash: string): Promise<AdminRecord> {
    const normalized = email.trim().toLowerCase();
    const res = await this.getPool().query(
      `INSERT INTO admins (admin_id, email, password_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, updated_at = NOW()
       RETURNING *`,
      [randomUUID(), normalized, passwordHash],
    );
    const r = res.rows[0];
    return {
      admin_id: String(r.admin_id),
      email: String(r.email),
      password_hash: String(r.password_hash),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  async getAdminByEmail(email: string): Promise<AdminRecord | null> {
    const res = await this.getPool().query("SELECT * FROM admins WHERE email = $1", [
      email.trim().toLowerCase(),
    ]);
    const r = res.rows[0];
    if (!r) return null;
    return {
      admin_id: String(r.admin_id),
      email: String(r.email),
      password_hash: String(r.password_hash),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  async createAdminSession(params: {
    adminId: string;
    sessionTokenHash: string;
    csrfToken: string;
    expiresAt: string;
  }): Promise<AdminSessionRecord> {
    await this.getPool().query(
      "INSERT INTO admin_sessions (session_id, admin_id, session_token_hash, csrf_token, expires_at) VALUES ($1, $2, $3, $4, $5)",
      [randomUUID(), params.adminId, params.sessionTokenHash, params.csrfToken, params.expiresAt],
    );
    return (await this.getAdminSessionByTokenHash(params.sessionTokenHash))!;
  }

  async getAdminSessionByTokenHash(tokenHash: string): Promise<AdminSessionRecord | null> {
    const res = await this.getPool().query(
      `SELECT s.session_id, s.admin_id, a.email, s.csrf_token, s.expires_at
       FROM admin_sessions s
       JOIN admins a ON a.admin_id = s.admin_id
       WHERE s.session_token_hash = $1 AND s.expires_at > NOW()`,
      [tokenHash],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      session_id: String(r.session_id),
      admin_id: String(r.admin_id),
      email: String(r.email),
      csrf_token: String(r.csrf_token),
      expires_at: toIso(r.expires_at),
    };
  }

  async deleteAdminSession(sessionId: string): Promise<void> {
    await this.getPool().query("DELETE FROM admin_sessions WHERE session_id = $1", [sessionId]);
  }

  async createEnrollment(params: {
    tokenHash: string;
    ownerId: string;
    note?: string;
    expiresAt: string;
  }): Promise<EnrollmentRecord> {
    const res = await this.getPool().query(
      `INSERT INTO enrollments (enrollment_id, token_hash, owner_id, note, expires_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [randomUUID(), params.tokenHash, params.ownerId, params.note ?? "", params.expiresAt],
    );
    const r = res.rows[0];
    return {
      enrollment_id: String(r.enrollment_id),
      owner_id: String(r.owner_id),
      note: String(r.note),
      expires_at: toIso(r.expires_at),
      used_at: toIsoOrNull(r.used_at),
      used_by_hub_id: r.used_by_hub_id ? String(r.used_by_hub_id) : null,
      created_at: toIso(r.created_at),
    };
  }

  async listEnrollments(limit = 50): Promise<EnrollmentRecord[]> {
    const res = await this.getPool().query(
      "SELECT * FROM enrollments ORDER BY created_at DESC LIMIT $1",
      [limit],
    );
    return res.rows.map((r) => ({
      enrollment_id: String(r.enrollment_id),
      owner_id: String(r.owner_id),
      note: String(r.note),
      expires_at: toIso(r.expires_at),
      used_at: toIsoOrNull(r.used_at),
      used_by_hub_id: r.used_by_hub_id ? String(r.used_by_hub_id) : null,
      created_at: toIso(r.created_at),
    }));
  }

  async registerHubWithEnrollment(params: {
    tokenHash: string;
    federationId: string;
    name: string;
    publicKey: string;
    protocolVersion: string;
  }): Promise<HubRecord> {
    const client = await this.getPool().connect();
    try {
      await client.query("BEGIN");
      const enrRes = await client.query(
        "SELECT * FROM enrollments WHERE token_hash = $1 FOR UPDATE",
        [params.tokenHash],
      );
      const enr = enrRes.rows[0];
      if (!enr) throw new CenterHttpError(401, "ERR_INVALID_ENROLLMENT", "注册令牌无效。");
      if (enr.used_at) throw new CenterHttpError(409, "ERR_ENROLLMENT_USED", "注册令牌已被使用。");
      if (new Date(toIso(enr.expires_at)).getTime() <= Date.now()) {
        throw new CenterHttpError(401, "ERR_ENROLLMENT_EXPIRED", "注册令牌已过期。");
      }

      const dupRes = await client.query("SELECT hub_id FROM hubs WHERE public_key = $1", [params.publicKey]);
      if (dupRes.rows.length > 0) {
        throw new CenterHttpError(409, "ERR_DUPLICATE_PUBLIC_KEY", "该公钥已注册其他 Hub。");
      }

      const hubId = randomUUID();
      // 优先采用管理员签发令牌时填写的备注作为 Hub 正式名称；未填写时才回退到客户端传入名
      const finalHubName = String(enr.note ?? "").trim() || params.name.trim() || "apid-hub";
      const hubRes = await client.query(
        `INSERT INTO hubs (hub_id, federation_id, owner_id, name, public_key, protocol_version, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'offline') RETURNING *`,
        [hubId, params.federationId, String(enr.owner_id), finalHubName, params.publicKey, params.protocolVersion],
      );
      await client.query(
        "UPDATE enrollments SET used_at = NOW(), used_by_hub_id = $1 WHERE enrollment_id = $2",
        [hubId, String(enr.enrollment_id)],
      );
      await client.query("COMMIT");
      return this.mapHub(hubRes.rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getHubById(hubId: string): Promise<HubRecord | null> {
    const res = await this.getPool().query("SELECT * FROM hubs WHERE hub_id = $1", [hubId]);
    return res.rows[0] ? this.mapHub(res.rows[0]) : null;
  }

  async listHubs(): Promise<HubRecord[]> {
    const res = await this.getPool().query("SELECT * FROM hubs ORDER BY created_at DESC");
    return res.rows.map((r) => this.mapHub(r));
  }

  async updateHubHeartbeat(
    hubId: string,
    status: "online" | "offline",
    lastSeenAt?: string,
  ): Promise<void> {
    await this.getPool().query(
      `UPDATE hubs
       SET status = CASE WHEN revoked_at IS NOT NULL THEN 'revoked' ELSE $1 END,
           last_seen_at = COALESCE($2::timestamptz, last_seen_at),
           updated_at = NOW()
       WHERE hub_id = $3`,
      [status, lastSeenAt ?? null, hubId],
    );
  }

  async resetAllHubsOffline(): Promise<void> {
    await this.getPool().query(
      "UPDATE hubs SET status = 'offline', updated_at = NOW() WHERE revoked_at IS NULL",
    );
  }

  async revokeHub(hubId: string): Promise<HubRecord | null> {
    const pool = this.getPool();
    await pool.query(
      "UPDATE hubs SET status = 'revoked', revoked_at = NOW(), updated_at = NOW() WHERE hub_id = $1",
      [hubId],
    );
    await pool.query("DELETE FROM hub_tokens WHERE hub_id = $1", [hubId]);
    return this.getHubById(hubId);
  }

  async createHubChallenge(params: {
    hubId: string;
    nonce: string;
    purpose: string;
    domain: string;
    expiresAt: string;
  }): Promise<HubChallengeRecord> {
    const res = await this.getPool().query(
      `INSERT INTO hub_challenges (challenge_id, hub_id, nonce, purpose, domain, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [randomUUID(), params.hubId, params.nonce, params.purpose, params.domain, params.expiresAt],
    );
    const r = res.rows[0];
    return {
      challenge_id: String(r.challenge_id),
      hub_id: String(r.hub_id),
      nonce: String(r.nonce),
      purpose: String(r.purpose),
      domain: String(r.domain),
      expires_at: toIso(r.expires_at),
      used_at: toIsoOrNull(r.used_at),
    };
  }

  async consumeHubChallenge(challengeId: string, hubId: string): Promise<HubChallengeRecord | null> {
    const res = await this.getPool().query(
      `UPDATE hub_challenges
       SET used_at = NOW()
       WHERE challenge_id = $1 AND hub_id = $2 AND used_at IS NULL AND expires_at > NOW()
       RETURNING *`,
      [challengeId, hubId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      challenge_id: String(r.challenge_id),
      hub_id: String(r.hub_id),
      nonce: String(r.nonce),
      purpose: String(r.purpose),
      domain: String(r.domain),
      expires_at: toIso(r.expires_at),
      used_at: toIsoOrNull(r.used_at),
    };
  }

  async issueHubToken(params: {
    hubId: string;
    tokenHash: string;
    tokenType: "api" | "wss_ticket";
    expiresAt: string;
  }): Promise<void> {
    await this.getPool().query(
      "INSERT INTO hub_tokens (token_id, hub_id, token_hash, token_type, expires_at) VALUES ($1, $2, $3, $4, $5)",
      [randomUUID(), params.hubId, params.tokenHash, params.tokenType, params.expiresAt],
    );
  }

  async verifyApiToken(tokenHash: string): Promise<HubRecord | null> {
    const res = await this.getPool().query(
      `SELECT h.* FROM hub_tokens t
       JOIN hubs h ON h.hub_id = t.hub_id
       WHERE t.token_hash = $1 AND t.token_type = 'api' AND t.expires_at > NOW() AND h.revoked_at IS NULL`,
      [tokenHash],
    );
    return res.rows[0] ? this.mapHub(res.rows[0]) : null;
  }

  async consumeWssTicket(tokenHash: string): Promise<HubRecord | null> {
    const client = await this.getPool().connect();
    try {
      await client.query("BEGIN");
      const res = await client.query(
        `SELECT t.token_id, h.* FROM hub_tokens t
         JOIN hubs h ON h.hub_id = t.hub_id
         WHERE t.token_hash = $1 AND t.token_type = 'wss_ticket' AND t.used_at IS NULL AND t.expires_at > NOW() AND h.revoked_at IS NULL
         FOR UPDATE`,
        [tokenHash],
      );
      const r = res.rows[0];
      if (!r) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query("UPDATE hub_tokens SET used_at = NOW() WHERE token_id = $1", [String(r.token_id)]);
      await client.query("COMMIT");
      return this.mapHub(r);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async syncHubCatalog(params: {
    hubId: string;
    revision: number;
    agents: CatalogAgentInput[];
  }): Promise<{ revision: number; agentCount: number; serviceCount: number }> {
    const client = await this.getPool().connect();
    try {
      await client.query("BEGIN");
      const hubRes = await client.query(
        "SELECT catalog_revision, revoked_at FROM hubs WHERE hub_id = $1 FOR UPDATE",
        [params.hubId],
      );
      const hub = hubRes.rows[0];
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
        const agRes = await client.query(
          `INSERT INTO agents (
             agent_id, hub_id, external_aid, display_name, description,
             tags_json, languages_json, visibility, revision, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, NOW())
           ON CONFLICT (hub_id, external_aid) DO UPDATE SET
             display_name = EXCLUDED.display_name,
             description = EXCLUDED.description,
             tags_json = EXCLUDED.tags_json,
             languages_json = EXCLUDED.languages_json,
             visibility = EXCLUDED.visibility,
             revision = EXCLUDED.revision,
             updated_at = NOW()
           RETURNING agent_id`,
          [
            randomUUID(),
            params.hubId,
            a.external_aid,
            a.display_name,
            a.description ?? "",
            JSON.stringify(a.tags ?? []),
            JSON.stringify(a.languages ?? ["zh-CN"]),
            a.visibility,
            params.revision,
          ],
        );
        const agentId = String(agRes.rows[0].agent_id);
        keptAgentIds.push(agentId);

        for (const s of a.services) {
          const svcRes = await client.query(
            `INSERT INTO services (
               service_id, agent_id, hub_id, service_slug, name, description,
               tags_json, input_schema_json, output_schema_json, required_isolation_tier,
               enabled, revision, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12, NOW())
             ON CONFLICT (agent_id, service_slug) DO UPDATE SET
               name = EXCLUDED.name,
               description = EXCLUDED.description,
               tags_json = EXCLUDED.tags_json,
               input_schema_json = EXCLUDED.input_schema_json,
               output_schema_json = EXCLUDED.output_schema_json,
               required_isolation_tier = EXCLUDED.required_isolation_tier,
               enabled = EXCLUDED.enabled,
               revision = EXCLUDED.revision,
               updated_at = NOW()
             RETURNING service_id`,
            [
              randomUUID(),
              agentId,
              params.hubId,
              s.service_slug,
              s.name,
              s.description ?? "",
              JSON.stringify(s.tags ?? []),
              JSON.stringify(s.input_schema),
              JSON.stringify(s.output_schema),
              s.required_isolation_tier ?? "L0",
              s.enabled !== false,
              params.revision,
            ],
          );
          keptServiceIds.push(String(svcRes.rows[0].service_id));
        }
      }

      if (keptServiceIds.length > 0) {
        await client.query(
          "UPDATE services SET enabled = FALSE, updated_at = NOW() WHERE hub_id = $1 AND NOT (service_id = ANY($2::uuid[]))",
          [params.hubId, keptServiceIds],
        );
      } else {
        await client.query("UPDATE services SET enabled = FALSE, updated_at = NOW() WHERE hub_id = $1", [params.hubId]);
      }

      if (keptAgentIds.length > 0) {
        await client.query(
          "UPDATE agents SET visibility = 'private', updated_at = NOW() WHERE hub_id = $1 AND NOT (agent_id = ANY($2::uuid[]))",
          [params.hubId, keptAgentIds],
        );
      } else {
        await client.query("UPDATE agents SET visibility = 'private', updated_at = NOW() WHERE hub_id = $1", [params.hubId]);
      }

      await client.query("UPDATE hubs SET catalog_revision = $1, updated_at = NOW() WHERE hub_id = $2", [
        params.revision,
        params.hubId,
      ]);
      await client.query("COMMIT");
      return {
        revision: params.revision,
        agentCount: keptAgentIds.length,
        serviceCount: keptServiceIds.length,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async searchPublicAgents(params: {
    query?: string;
    tag?: string;
    page: number;
    pageSize: number;
    onlineHubIds: ReadonlySet<string>;
  }): Promise<{ total: number; items: PublicAgentView[] }> {
    const pool = this.getPool();
    const res = await pool.query(`
      SELECT a.*, h.name as hub_name
      FROM agents a
      JOIN hubs h ON h.hub_id = a.hub_id
      WHERE a.visibility = 'public' AND h.revoked_at IS NULL
      ORDER BY a.updated_at DESC
    `);

    const q = (params.query ?? "").trim().toLowerCase();
    const tag = (params.tag ?? "").trim().toLowerCase();
    const views: PublicAgentView[] = [];

    for (const row of res.rows) {
      const agent = this.mapAgent(row);
      const svcRes = await pool.query(
        "SELECT * FROM services WHERE agent_id = $1 AND enabled = TRUE ORDER BY name ASC",
        [agent.agent_id],
      );
      const services = svcRes.rows.map((s) => this.mapService(s));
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
    return { total, items: views.slice(offset, offset + params.pageSize) };
  }

  async searchOwnerPrivateAgents(params: {
    ownerId: string;
    query?: string;
    tag?: string;
    onlineHubIds: ReadonlySet<string>;
  }): Promise<{ total: number; items: PublicAgentView[] }> {
    const pool = this.getPool();
    const res = await pool.query(
      `SELECT a.*, h.name as hub_name
       FROM agents a
       JOIN hubs h ON h.hub_id = a.hub_id
       WHERE a.visibility = 'private' AND h.owner_id = $1 AND h.revoked_at IS NULL
       ORDER BY a.updated_at DESC`,
      [params.ownerId],
    );

    const q = (params.query ?? "").trim().toLowerCase();
    const tag = (params.tag ?? "").trim().toLowerCase();
    const views: PublicAgentView[] = [];
    for (const row of res.rows) {
      const agent = this.mapAgent(row);
      const svcRes = await pool.query(
        "SELECT * FROM services WHERE agent_id = $1 AND enabled = TRUE ORDER BY name ASC",
        [agent.agent_id],
      );
      const services = svcRes.rows.map((s) => this.mapService(s));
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
    const pool = this.getPool();
    const res = await pool.query(
      `SELECT a.*, h.name as hub_name
       FROM agents a
       JOIN hubs h ON h.hub_id = a.hub_id
       WHERE a.agent_id = $1 AND a.visibility = 'public' AND h.revoked_at IS NULL`,
      [agentId],
    );
    const row = res.rows[0];
    if (!row) return null;
    const agent = this.mapAgent(row);
    const svcRes = await pool.query(
      "SELECT * FROM services WHERE agent_id = $1 AND enabled = TRUE ORDER BY name ASC",
      [agent.agent_id],
    );
    return {
      agent,
      hub_name: String(row.hub_name),
      hub_online: onlineHubIds.has(agent.hub_id),
      services: svcRes.rows.map((s) => this.mapService(s)),
    };
  }

  async getServiceById(
    serviceId: string,
  ): Promise<(CenterServiceRecord & { agent_visibility: string; hub_owner_id: string }) | null> {
    const res = await this.getPool().query(
      `SELECT s.*, a.visibility as agent_visibility, h.owner_id as hub_owner_id
       FROM services s
       JOIN agents a ON a.agent_id = s.agent_id
       JOIN hubs h ON h.hub_id = s.hub_id
       WHERE s.service_id = $1 AND h.revoked_at IS NULL`,
      [serviceId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      ...this.mapService(r),
      agent_visibility: String(r.agent_visibility),
      hub_owner_id: String(r.hub_owner_id),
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
    const client = await this.getPool().connect();
    try {
      await client.query("BEGIN");
      const existingRes = await client.query(
        "SELECT * FROM tasks WHERE source_hub_id = $1 AND idempotency_key = $2 FOR UPDATE",
        [params.sourceHubId, params.idempotencyKey],
      );
      if (existingRes.rows[0]) {
        const existingTask = this.mapTask(existingRes.rows[0]);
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
        const msgRes = await client.query(
          "SELECT * FROM messages WHERE task_id = $1 AND type = 'task.dispatch' LIMIT 1",
          [existingTask.task_id],
        );
        await client.query("COMMIT");
        return {
          task: existingTask,
          dispatchMessage: this.mapMessage(msgRes.rows[0]),
          replayed: true,
        };
      }

      const taskId = randomUUID();
      const messageId = randomUUID();
      const taskRes = await client.query(
        `INSERT INTO tasks (
           task_id, source_hub_id, target_hub_id, service_id, service_slug, status,
           input_json, deadline_at, idempotency_key
         ) VALUES ($1, $2, $3, $4, $5, 'queued', $6::jsonb, $7, $8) RETURNING *`,
        [
          taskId,
          params.sourceHubId,
          params.targetHubId,
          params.serviceId,
          params.serviceSlug,
          JSON.stringify(params.input),
          params.deadlineAt,
          params.idempotencyKey,
        ],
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
      const msgRes = await client.query(
        `INSERT INTO messages (
           message_id, task_id, recipient_hub_id, type, payload_json, attempts, expires_at
         ) VALUES ($1, $2, $3, 'task.dispatch', $4::jsonb, 0, $5) RETURNING *`,
        [messageId, taskId, params.targetHubId, JSON.stringify(dispatchPayload), params.deadlineAt],
      );
      await client.query("COMMIT");
      return {
        task: this.mapTask(taskRes.rows[0]),
        dispatchMessage: this.mapMessage(msgRes.rows[0]),
        replayed: false,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getTaskById(taskId: string): Promise<CenterTaskRecord | null> {
    const res = await this.getPool().query("SELECT * FROM tasks WHERE task_id = $1", [taskId]);
    return res.rows[0] ? this.mapTask(res.rows[0]) : null;
  }

  async listTasks(limit = 50): Promise<CenterTaskRecord[]> {
    const res = await this.getPool().query("SELECT * FROM tasks ORDER BY created_at DESC LIMIT $1", [limit]);
    return res.rows.map((r) => this.mapTask(r));
  }

  async countActiveTasksForHub(hubId: string): Promise<number> {
    const res = await this.getPool().query(
      "SELECT COUNT(*) as cnt FROM tasks WHERE target_hub_id = $1 AND status IN ('queued', 'dispatched', 'accepted', 'running')",
      [hubId],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async countPendingMessagesForHub(hubId: string): Promise<number> {
    const res = await this.getPool().query(
      "SELECT COUNT(*) as cnt FROM messages WHERE recipient_hub_id = $1 AND acked_at IS NULL AND expires_at > NOW()",
      [hubId],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async expireOverdueTasks(nowIso: string): Promise<number> {
    const pool = this.getPool();
    const res = await pool.query(
      `UPDATE tasks
       SET status = 'expired', error_code = 'ERR_TASK_EXPIRED', error_message = '任务超过 deadline 未能完成投递或执行。',
           updated_at = $1::timestamptz, completed_at = $1::timestamptz
       WHERE status IN ('queued', 'dispatched') AND deadline_at <= $1::timestamptz`,
      [nowIso],
    );
    await pool.query(
      `UPDATE messages
       SET acked_at = $1::timestamptz
       WHERE acked_at IS NULL
         AND type = 'task.dispatch'
         AND task_id IN (SELECT task_id FROM tasks WHERE status IN ('expired', 'cancelled', 'succeeded', 'failed', 'rejected'))`,
      [nowIso],
    );
    return Number(res.rowCount ?? 0);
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
    const client = await this.getPool().connect();
    try {
      await client.query("BEGIN");
      const curRes = await client.query("SELECT * FROM tasks WHERE task_id = $1 FOR UPDATE", [params.taskId]);
      if (!curRes.rows[0]) {
        throw new CenterHttpError(404, "ERR_TASK_NOT_FOUND", `任务不存在：${params.taskId}`);
      }
      const current = this.mapTask(curRes.rows[0]);
      if (TERMINAL_TASK_STATUSES.has(current.status)) {
        await client.query("COMMIT");
        return { task: current, updated: false };
      }
      const isTerminal = TERMINAL_TASK_STATUSES.has(params.nextStatus);
      const updRes = await client.query(
        `UPDATE tasks SET
           status = $1,
           result_json = COALESCE($2::jsonb, result_json),
           receipt_json = COALESCE($3::jsonb, receipt_json),
           error_code = COALESCE($4, error_code),
           error_message = COALESCE($5, error_message),
           updated_at = NOW(),
           completed_at = CASE WHEN $6 THEN NOW() ELSE completed_at END
         WHERE task_id = $7 RETURNING *`,
        [
          params.nextStatus,
          params.result !== undefined && params.result !== null ? JSON.stringify(params.result) : null,
          params.receipt !== undefined && params.receipt !== null ? JSON.stringify(params.receipt) : null,
          params.errorCode ?? null,
          params.errorMessage ?? null,
          isTerminal,
          params.taskId,
        ],
      );

      let notifyMessage: PendingMessageRecord | undefined;
      if (params.notifyHubId && params.notifyType && params.notifyPayload) {
        const expiresAt = params.notifyExpiresAt ?? new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        const msgRes = await client.query(
          `INSERT INTO messages (message_id, task_id, recipient_hub_id, type, payload_json, attempts, expires_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, 0, $6) RETURNING *`,
          [randomUUID(), params.taskId, params.notifyHubId, params.notifyType, JSON.stringify(params.notifyPayload), expiresAt],
        );
        notifyMessage = this.mapMessage(msgRes.rows[0]);
      }

      await client.query("COMMIT");
      return { task: this.mapTask(updRes.rows[0]), updated: true, notifyMessage };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listPendingMessagesForHub(
    hubId: string,
    nowIso: string,
    limit = 100,
  ): Promise<PendingMessageRecord[]> {
    const res = await this.getPool().query(
      `SELECT m.* FROM messages m
       LEFT JOIN tasks t ON t.task_id = m.task_id
       WHERE m.recipient_hub_id = $1
         AND m.acked_at IS NULL
         AND m.expires_at > $2::timestamptz
         AND NOT (m.type = 'task.dispatch' AND t.status IN ('expired', 'cancelled', 'succeeded', 'failed', 'rejected'))
       ORDER BY m.created_at ASC LIMIT $3`,
      [hubId, nowIso, limit],
    );
    return res.rows.map((r) => this.mapMessage(r));
  }

  async incrementMessageAttempt(messageId: string): Promise<void> {
    await this.getPool().query("UPDATE messages SET attempts = attempts + 1 WHERE message_id = $1", [messageId]);
  }

  async ackMessage(messageId: string, recipientHubId: string): Promise<boolean> {
    const res = await this.getPool().query(
      "UPDATE messages SET acked_at = NOW() WHERE message_id = $1 AND recipient_hub_id = $2 AND acked_at IS NULL",
      [messageId, recipientHubId],
    );
    return Number(res.rowCount ?? 0) > 0;
  }

  async appendAudit(params: {
    actorId: string;
    action: string;
    resourceId: string;
    result: string;
  }): Promise<AuditRecord> {
    const res = await this.getPool().query(
      "INSERT INTO audits (event_id, actor_id, action, resource_id, result) VALUES ($1, $2, $3, $4, $5) RETURNING *",
      [randomUUID(), params.actorId, params.action, params.resourceId, params.result],
    );
    const r = res.rows[0];
    return {
      event_id: String(r.event_id),
      actor_id: String(r.actor_id),
      action: String(r.action),
      resource_id: String(r.resource_id),
      result: String(r.result),
      created_at: toIso(r.created_at),
    };
  }

  async listAudits(limit = 50): Promise<AuditRecord[]> {
    const res = await this.getPool().query("SELECT * FROM audits ORDER BY created_at DESC LIMIT $1", [limit]);
    return res.rows.map((r) => ({
      event_id: String(r.event_id),
      actor_id: String(r.actor_id),
      action: String(r.action),
      resource_id: String(r.resource_id),
      result: String(r.result),
      created_at: toIso(r.created_at),
    }));
  }

  async cleanupRetention(params: {
    taskRetentionDays: number;
    auditRetentionDays: number;
  }): Promise<{ cleanedTasks: number; cleanedAudits: number }> {
    const pool = this.getPool();
    const taskCutoff = new Date(Date.now() - params.taskRetentionDays * 86400 * 1000).toISOString();
    const auditCutoff = new Date(Date.now() - params.auditRetentionDays * 86400 * 1000).toISOString();
    const t = await pool.query(
      "DELETE FROM tasks WHERE completed_at IS NOT NULL AND completed_at < $1::timestamptz",
      [taskCutoff],
    );
    const a = await pool.query("DELETE FROM audits WHERE created_at < $1::timestamptz", [auditCutoff]);
    return { cleanedTasks: Number(t.rowCount ?? 0), cleanedAudits: Number(a.rowCount ?? 0) };
  }

  async getSystemCounts(): Promise<{
    hubsTotal: number;
    publicAgentsTotal: number;
    enabledServicesTotal: number;
    tasksTotal: number;
    pendingMessagesTotal: number;
  }> {
    const pool = this.getPool();
    const [hubs, agents, svcs, tasks, msgs] = await Promise.all([
      pool.query("SELECT COUNT(*) as c FROM hubs WHERE revoked_at IS NULL"),
      pool.query(
        "SELECT COUNT(*) as c FROM agents a JOIN hubs h ON h.hub_id = a.hub_id WHERE a.visibility = 'public' AND h.revoked_at IS NULL",
      ),
      pool.query(
        "SELECT COUNT(*) as c FROM services s JOIN agents a ON a.agent_id = s.agent_id JOIN hubs h ON h.hub_id = s.hub_id WHERE s.enabled = TRUE AND a.visibility = 'public' AND h.revoked_at IS NULL",
      ),
      pool.query("SELECT COUNT(*) as c FROM tasks"),
      pool.query("SELECT COUNT(*) as c FROM messages WHERE acked_at IS NULL AND expires_at > NOW()"),
    ]);
    return {
      hubsTotal: Number(hubs.rows[0]?.c ?? 0),
      publicAgentsTotal: Number(agents.rows[0]?.c ?? 0),
      enabledServicesTotal: Number(svcs.rows[0]?.c ?? 0),
      tasksTotal: Number(tasks.rows[0]?.c ?? 0),
      pendingMessagesTotal: Number(msgs.rows[0]?.c ?? 0),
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
      last_seen_at: toIsoOrNull(r.last_seen_at),
      revoked_at: toIsoOrNull(r.revoked_at),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    };
  }

  private mapAgent(r: Record<string, unknown>): CenterAgentRecord {
    return {
      agent_id: String(r.agent_id),
      hub_id: String(r.hub_id),
      external_aid: String(r.external_aid),
      display_name: String(r.display_name),
      description: String(r.description),
      tags: (typeof r.tags_json === "string" ? JSON.parse(r.tags_json) : r.tags_json) as string[],
      languages: (typeof r.languages_json === "string" ? JSON.parse(r.languages_json) : r.languages_json) as string[],
      visibility: String(r.visibility) as CenterAgentRecord["visibility"],
      revision: Number(r.revision),
      updated_at: toIso(r.updated_at),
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
      tags: (typeof r.tags_json === "string" ? JSON.parse(r.tags_json) : r.tags_json) as string[],
      input_schema: typeof r.input_schema_json === "string" ? JSON.parse(r.input_schema_json) : r.input_schema_json,
      output_schema: typeof r.output_schema_json === "string" ? JSON.parse(r.output_schema_json) : r.output_schema_json,
      required_isolation_tier: String(r.required_isolation_tier),
      enabled: Boolean(r.enabled),
      revision: Number(r.revision),
      updated_at: toIso(r.updated_at),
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
      input: (typeof r.input_json === "string" ? JSON.parse(r.input_json) : r.input_json) as Record<string, unknown>,
      result: r.result_json
        ? ((typeof r.result_json === "string" ? JSON.parse(r.result_json) : r.result_json) as Record<string, unknown>)
        : null,
      receipt: r.receipt_json
        ? ((typeof r.receipt_json === "string" ? JSON.parse(r.receipt_json) : r.receipt_json) as Record<string, unknown>)
        : null,
      error_code: r.error_code ? String(r.error_code) : null,
      error_message: r.error_message ? String(r.error_message) : null,
      deadline_at: toIso(r.deadline_at),
      idempotency_key: String(r.idempotency_key),
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
      completed_at: toIsoOrNull(r.completed_at),
    };
  }

  private mapMessage(r: Record<string, unknown>): PendingMessageRecord {
    return {
      message_id: String(r.message_id),
      task_id: r.task_id ? String(r.task_id) : null,
      recipient_hub_id: String(r.recipient_hub_id),
      type: String(r.type) as WssMessageType,
      payload: (typeof r.payload_json === "string" ? JSON.parse(r.payload_json) : r.payload_json) as Record<string, unknown>,
      attempts: Number(r.attempts ?? 0),
      acked_at: toIsoOrNull(r.acked_at),
      expires_at: toIso(r.expires_at),
      created_at: toIso(r.created_at),
    };
  }
}
