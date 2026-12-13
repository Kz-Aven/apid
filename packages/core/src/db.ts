import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type {
  AgentIdentity,
  EvidenceRecord,
  FederationPeer,
  LocalExecutionPolicy,
  Receipt,
  RuntimeBinding,
  ServiceLifecycleState,
  ServiceManifest,
  ServiceRecord,
  SignedServiceVersion,
  TaskRecord,
  UsageVoucher,
} from "../../schemas/src/index.ts";

export interface AuditEventInput {
  actor: string;
  correlationId: string;
  entityType: string;
  entityId: string;
  prevState?: string;
  nextState: string;
  reason?: string;
}

export interface AuditEventRecord extends AuditEventInput {
  eventId: string;
  createdAt: string;
}

export class ApidDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS identities (
        aid TEXT PRIMARY KEY,
        public_key_pem TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        display_name TEXT NOT NULL,
        headline TEXT NOT NULL DEFAULT '',
        bio TEXT NOT NULL DEFAULT '',
        domains_json TEXT NOT NULL DEFAULT '[]',
        languages_json TEXT NOT NULL DEFAULT '["zh-CN"]',
        owner_display TEXT,
        status TEXT NOT NULL,
        key_source TEXT NOT NULL,
        anet_home TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runtime_bindings (
        binding_id TEXT PRIMARY KEY,
        aid TEXT NOT NULL,
        runtime_type TEXT NOT NULL,
        max_isolation_tier TEXT NOT NULL,
        profile_dir TEXT NOT NULL,
        socket_path TEXT,
        executable_path TEXT,
        version TEXT,
        health_status TEXT NOT NULL,
        last_checked_at TEXT,
        metadata_json TEXT,
        FOREIGN KEY (aid) REFERENCES identities(aid)
      );

      CREATE TABLE IF NOT EXISTS services (
        service_id TEXT PRIMARY KEY,
        aid TEXT NOT NULL,
        lifecycle_state TEXT NOT NULL,
        accepting_tasks INTEGER NOT NULL DEFAULT 0,
        active_version INTEGER NOT NULL DEFAULT 1,
        manifest_json TEXT NOT NULL,
        local_policy_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (aid) REFERENCES identities(aid)
      );

      CREATE TABLE IF NOT EXISTS service_versions (
        service_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        manifest_json TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        signature TEXT NOT NULL,
        published_at TEXT NOT NULL,
        PRIMARY KEY (service_id, version),
        FOREIGN KEY (service_id) REFERENCES services(service_id)
      );

      CREATE TABLE IF NOT EXISTS evidence_records (
        evidence_id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL,
        service_version INTEGER NOT NULL,
        evidence_type TEXT NOT NULL,
        sample_count INTEGER NOT NULL,
        pass_rate REAL NOT NULL,
        avg_latency_ms REAL NOT NULL,
        summary TEXT NOT NULL,
        digest TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS federation_peers (
        hub_aid TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        mode TEXT NOT NULL,
        label TEXT,
        transport TEXT NOT NULL,
        last_verified_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        anet_tx_id TEXT,
        direction TEXT NOT NULL,
        service_id TEXT NOT NULL,
        service_version INTEGER NOT NULL,
        peer_aid TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        hop_count INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        output_digest TEXT,
        output_json TEXT,
        error_code TEXT,
        error_message TEXT,
        estimated_model_cost_minor INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idempotency
        ON tasks(direction, peer_aid, service_id, service_version, idempotency_key);

      CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
      CREATE INDEX IF NOT EXISTS idx_tasks_service_date ON tasks(service_id, created_at);

      CREATE TABLE IF NOT EXISTS receipts (
        receipt_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE,
        service_id TEXT NOT NULL,
        service_version INTEGER NOT NULL,
        provider_aid TEXT NOT NULL,
        caller_aid TEXT NOT NULL,
        status TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        output_digest TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        signature TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_vouchers (
        voucher_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE,
        pricing_mode TEXT NOT NULL,
        estimated_model_cost_minor INTEGER NOT NULL DEFAULT 0,
        currency TEXT NOT NULL,
        settlement_state TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        event_id TEXT PRIMARY KEY,
        actor TEXT NOT NULL,
        correlation_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        prev_state TEXT,
        next_state TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_task_payloads (
        task_id TEXT PRIMARY KEY,
        input_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  // --- Identities ---

  upsertIdentity(identity: AgentIdentity): void {
    const stmt = this.db.prepare(`
      INSERT INTO identities (
        aid, public_key_pem, fingerprint, display_name, headline, bio,
        domains_json, languages_json, owner_display, status, key_source,
        anet_home, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(aid) DO UPDATE SET
        public_key_pem = excluded.public_key_pem,
        fingerprint = excluded.fingerprint,
        display_name = excluded.display_name,
        headline = excluded.headline,
        bio = excluded.bio,
        domains_json = excluded.domains_json,
        languages_json = excluded.languages_json,
        owner_display = excluded.owner_display,
        status = excluded.status,
        key_source = excluded.key_source,
        anet_home = excluded.anet_home,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      identity.aid,
      identity.publicKeyPem,
      identity.fingerprint,
      identity.displayName,
      identity.headline,
      identity.bio,
      JSON.stringify(identity.domains),
      JSON.stringify(identity.languages),
      identity.ownerDisplay ?? null,
      identity.status,
      identity.keySource,
      identity.anetHome ?? null,
      identity.createdAt,
      identity.updatedAt,
    );
  }

  getPrimaryIdentity(): AgentIdentity | null {
    const row = this.db
      .prepare("SELECT * FROM identities ORDER BY created_at ASC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      aid: String(row.aid),
      publicKeyPem: String(row.public_key_pem),
      fingerprint: String(row.fingerprint),
      displayName: String(row.display_name),
      headline: String(row.headline),
      bio: String(row.bio),
      domains: JSON.parse(String(row.domains_json)) as string[],
      languages: JSON.parse(String(row.languages_json)) as string[],
      ownerDisplay: row.owner_display ? String(row.owner_display) : undefined,
      status: String(row.status) as AgentIdentity["status"],
      keySource: String(row.key_source) as AgentIdentity["keySource"],
      anetHome: row.anet_home ? String(row.anet_home) : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  updateIdentityStatus(aid: string, status: AgentIdentity["status"]): void {
    this.db
      .prepare("UPDATE identities SET status = ?, updated_at = ? WHERE aid = ?")
      .run(status, new Date().toISOString(), aid);
  }

  savePendingTaskPayload(taskId: string, input: Record<string, unknown>): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO pending_task_payloads (task_id, input_json, created_at) VALUES (?, ?, ?)",
      )
      .run(taskId, JSON.stringify(input), new Date().toISOString());
  }

  consumePendingTaskPayload(taskId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT input_json FROM pending_task_payloads WHERE task_id = ?")
      .get(taskId) as Record<string, unknown> | undefined;
    this.db.prepare("DELETE FROM pending_task_payloads WHERE task_id = ?").run(taskId);
    if (!row) return null;
    return JSON.parse(String(row.input_json)) as Record<string, unknown>;
  }

  deletePendingTaskPayload(taskId: string): void {
    this.db.prepare("DELETE FROM pending_task_payloads WHERE task_id = ?").run(taskId);
  }

  getTotalCostSummary(isoDayPrefix: string): {
    todayTasks: number;
    todayCostMinor: number;
    allTasks: number;
    allCostMinor: number;
    pendingApprovalCount: number;
  } {
    const today = this.db
      .prepare(
        "SELECT COUNT(*) as cnt, COALESCE(SUM(estimated_model_cost_minor), 0) as cost FROM tasks WHERE created_at LIKE ? AND state NOT IN ('rejected')",
      )
      .get(`${isoDayPrefix}%`) as Record<string, unknown>;
    const all = this.db
      .prepare(
        "SELECT COUNT(*) as cnt, COALESCE(SUM(estimated_model_cost_minor), 0) as cost FROM tasks WHERE state NOT IN ('rejected')",
      )
      .get() as Record<string, unknown>;
    const pending = this.db
      .prepare("SELECT COUNT(*) as cnt FROM tasks WHERE state = 'pending_approval'")
      .get() as Record<string, unknown>;
    return {
      todayTasks: Number(today.cnt ?? 0),
      todayCostMinor: Number(today.cost ?? 0),
      allTasks: Number(all.cnt ?? 0),
      allCostMinor: Number(all.cost ?? 0),
      pendingApprovalCount: Number(pending.cnt ?? 0),
    };
  }

  // --- Runtime Bindings ---

  upsertRuntimeBinding(binding: RuntimeBinding): void {
    this.db
      .prepare(`
        INSERT INTO runtime_bindings (
          binding_id, aid, runtime_type, max_isolation_tier, profile_dir,
          socket_path, executable_path, version, health_status, last_checked_at, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(binding_id) DO UPDATE SET
          max_isolation_tier = excluded.max_isolation_tier,
          profile_dir = excluded.profile_dir,
          socket_path = excluded.socket_path,
          executable_path = excluded.executable_path,
          version = excluded.version,
          health_status = excluded.health_status,
          last_checked_at = excluded.last_checked_at,
          metadata_json = excluded.metadata_json
      `)
      .run(
        binding.bindingId,
        binding.aid,
        binding.runtimeType,
        binding.maxIsolationTier,
        binding.profileDir,
        binding.socketPath ?? null,
        binding.executablePath ?? null,
        binding.version ?? null,
        binding.healthStatus,
        binding.lastCheckedAt ?? null,
        binding.metadata ? JSON.stringify(binding.metadata) : null,
      );
  }

  getRuntimeBinding(bindingId: string): RuntimeBinding | null {
    const row = this.db
      .prepare("SELECT * FROM runtime_bindings WHERE binding_id = ?")
      .get(bindingId) as Record<string, unknown> | undefined;
    return row ? this.mapRuntimeBinding(row) : null;
  }

  listRuntimeBindings(): RuntimeBinding[] {
    const rows = this.db
      .prepare("SELECT * FROM runtime_bindings ORDER BY binding_id ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapRuntimeBinding(r));
  }

  private mapRuntimeBinding(row: Record<string, unknown>): RuntimeBinding {
    return {
      bindingId: String(row.binding_id),
      aid: String(row.aid),
      runtimeType: String(row.runtime_type) as RuntimeBinding["runtimeType"],
      maxIsolationTier: String(row.max_isolation_tier) as RuntimeBinding["maxIsolationTier"],
      profileDir: String(row.profile_dir),
      socketPath: row.socket_path ? String(row.socket_path) : undefined,
      executablePath: row.executable_path ? String(row.executable_path) : undefined,
      version: row.version ? String(row.version) : undefined,
      healthStatus: String(row.health_status) as RuntimeBinding["healthStatus"],
      lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : undefined,
      metadata: row.metadata_json ? (JSON.parse(String(row.metadata_json)) as Record<string, unknown>) : undefined,
    };
  }

  // --- Services & Versions ---

  upsertService(service: ServiceRecord): void {
    this.db
      .prepare(`
        INSERT INTO services (
          service_id, aid, lifecycle_state, accepting_tasks, active_version,
          manifest_json, local_policy_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(service_id) DO UPDATE SET
          lifecycle_state = excluded.lifecycle_state,
          accepting_tasks = excluded.accepting_tasks,
          active_version = excluded.active_version,
          manifest_json = excluded.manifest_json,
          local_policy_json = excluded.local_policy_json,
          updated_at = excluded.updated_at
      `)
      .run(
        service.serviceId,
        service.aid,
        service.lifecycleState,
        service.acceptingTasks ? 1 : 0,
        service.activeVersion,
        JSON.stringify(service.manifest),
        JSON.stringify(service.localPolicy),
        service.createdAt,
        service.updatedAt,
      );
  }

  getService(serviceId: string): ServiceRecord | null {
    const row = this.db
      .prepare("SELECT * FROM services WHERE service_id = ?")
      .get(serviceId) as Record<string, unknown> | undefined;
    return row ? this.mapService(row) : null;
  }

  listServices(): ServiceRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM services ORDER BY service_id ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapService(r));
  }

  updateServiceState(
    serviceId: string,
    lifecycleState: ServiceLifecycleState,
    acceptingTasks: boolean,
  ): void {
    this.db
      .prepare(`
        UPDATE services
        SET lifecycle_state = ?, accepting_tasks = ?, updated_at = ?
        WHERE service_id = ?
      `)
      .run(lifecycleState, acceptingTasks ? 1 : 0, new Date().toISOString(), serviceId);
  }

  saveSignedServiceVersion(signed: SignedServiceVersion): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO service_versions (
          service_id, version, manifest_json, manifest_hash, signature, published_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        signed.manifest.serviceId,
        signed.manifest.version,
        JSON.stringify(signed.manifest),
        signed.manifestHash,
        signed.signature,
        signed.publishedAt,
      );
  }

  getSignedServiceVersion(serviceId: string, version: number): SignedServiceVersion | null {
    const row = this.db
      .prepare("SELECT * FROM service_versions WHERE service_id = ? AND version = ?")
      .get(serviceId, version) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      manifest: JSON.parse(String(row.manifest_json)) as ServiceManifest,
      manifestHash: String(row.manifest_hash),
      signature: String(row.signature),
      publishedAt: String(row.published_at),
    };
  }

  private mapService(row: Record<string, unknown>): ServiceRecord {
    return {
      serviceId: String(row.service_id),
      aid: String(row.aid),
      lifecycleState: String(row.lifecycle_state) as ServiceLifecycleState,
      acceptingTasks: Number(row.accepting_tasks) === 1,
      activeVersion: Number(row.active_version),
      manifest: JSON.parse(String(row.manifest_json)) as ServiceManifest,
      localPolicy: JSON.parse(String(row.local_policy_json)) as LocalExecutionPolicy,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  // --- Evidence ---

  addEvidence(record: EvidenceRecord): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO evidence_records (
          evidence_id, service_id, service_version, evidence_type,
          sample_count, pass_rate, avg_latency_ms, summary, digest, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.evidenceId,
        record.serviceId,
        record.serviceVersion,
        record.evidenceType,
        record.sampleCount,
        record.passRate,
        record.avgLatencyMs,
        record.summary,
        record.digest,
        record.createdAt,
      );
  }

  listEvidenceForService(serviceId: string, serviceVersion?: number): EvidenceRecord[] {
    const rows = (
      serviceVersion !== undefined
        ? this.db
            .prepare(
              "SELECT * FROM evidence_records WHERE service_id = ? AND service_version = ? ORDER BY created_at DESC",
            )
            .all(serviceId, serviceVersion)
        : this.db
            .prepare("SELECT * FROM evidence_records WHERE service_id = ? ORDER BY created_at DESC")
            .all(serviceId)
    ) as Record<string, unknown>[];

    return rows.map((row) => ({
      evidenceId: String(row.evidence_id),
      serviceId: String(row.service_id),
      serviceVersion: Number(row.service_version),
      evidenceType: String(row.evidence_type) as EvidenceRecord["evidenceType"],
      sampleCount: Number(row.sample_count),
      passRate: Number(row.pass_rate),
      avgLatencyMs: Number(row.avg_latency_ms),
      summary: String(row.summary),
      digest: String(row.digest),
      createdAt: String(row.created_at),
    }));
  }

  // --- Federation Peers ---

  upsertFederationPeer(peer: FederationPeer): void {
    this.db
      .prepare(`
        INSERT INTO federation_peers (
          hub_aid, url, mode, label, transport, last_verified_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(hub_aid) DO UPDATE SET
          url = excluded.url,
          mode = excluded.mode,
          label = excluded.label,
          transport = excluded.transport,
          last_verified_at = excluded.last_verified_at
      `)
      .run(
        peer.hubAid,
        peer.url,
        peer.mode,
        peer.label ?? null,
        peer.transport,
        peer.lastVerifiedAt ?? null,
        peer.createdAt,
      );
  }

  listFederationPeers(): FederationPeer[] {
    const rows = this.db
      .prepare("SELECT * FROM federation_peers ORDER BY created_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      hubAid: String(row.hub_aid),
      url: String(row.url),
      mode: String(row.mode) as FederationPeer["mode"],
      label: row.label ? String(row.label) : undefined,
      transport: String(row.transport) as FederationPeer["transport"],
      lastVerifiedAt: row.last_verified_at ? String(row.last_verified_at) : undefined,
      createdAt: String(row.created_at),
    }));
  }

  // --- Tasks, Receipts, Vouchers ---

  insertTask(task: TaskRecord): void {
    this.db
      .prepare(`
        INSERT INTO tasks (
          task_id, anet_tx_id, direction, service_id, service_version, peer_aid,
          idempotency_key, trace_id, hop_count, state, input_digest, output_digest,
          output_json, error_code, error_message, estimated_model_cost_minor,
          latency_ms, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        task.taskId,
        task.anetTxId ?? null,
        task.direction,
        task.serviceId,
        task.serviceVersion,
        task.peerAid,
        task.idempotencyKey,
        task.traceId,
        task.hopCount,
        task.state,
        task.inputDigest,
        task.outputDigest ?? null,
        task.output ? JSON.stringify(task.output) : null,
        task.errorCode ?? null,
        task.errorMessage ?? null,
        task.estimatedModelCostMinor,
        task.latencyMs ?? null,
        task.createdAt,
        task.updatedAt,
        task.completedAt ?? null,
      );
  }

  updateTask(task: TaskRecord): void {
    this.db
      .prepare(`
        UPDATE tasks SET
          anet_tx_id = ?, state = ?, output_digest = ?, output_json = ?,
          error_code = ?, error_message = ?, estimated_model_cost_minor = ?,
          latency_ms = ?, updated_at = ?, completed_at = ?
        WHERE task_id = ?
      `)
      .run(
        task.anetTxId ?? null,
        task.state,
        task.outputDigest ?? null,
        task.output ? JSON.stringify(task.output) : null,
        task.errorCode ?? null,
        task.errorMessage ?? null,
        task.estimatedModelCostMinor,
        task.latencyMs ?? null,
        task.updatedAt,
        task.completedAt ?? null,
        task.taskId,
      );
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE task_id = ?")
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  findTaskByIdempotency(
    direction: TaskRecord["direction"],
    peerAid: string,
    serviceId: string,
    serviceVersion: number,
    idempotencyKey: string,
  ): TaskRecord | null {
    const row = this.db
      .prepare(`
        SELECT * FROM tasks
        WHERE direction = ? AND peer_aid = ? AND service_id = ? AND service_version = ? AND idempotency_key = ?
      `)
      .get(direction, peerAid, serviceId, serviceVersion, idempotencyKey) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTask(row) : null;
  }

  listTasksByState(state: TaskRecord["state"]): TaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE state = ? ORDER BY created_at DESC")
      .all(state) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  listRecentTasks(limit = 50): TaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapTask(r));
  }

  getDailyServiceStats(serviceId: string, isoDayPrefix: string): {
    taskCount: number;
    totalModelCostMinor: number;
  } {
    const row = this.db
      .prepare(`
        SELECT COUNT(*) as cnt, COALESCE(SUM(estimated_model_cost_minor), 0) as cost
        FROM tasks
        WHERE direction = 'inbound'
          AND service_id = ?
          AND created_at LIKE ?
          AND state NOT IN ('rejected')
      `)
      .get(serviceId, `${isoDayPrefix}%`) as Record<string, unknown>;
    return {
      taskCount: Number(row.cnt ?? 0),
      totalModelCostMinor: Number(row.cost ?? 0),
    };
  }

  getObservedReceiptStats(serviceId: string, serviceVersion: number): {
    total: number;
    delivered: number;
    avgLatencyMs: number;
  } {
    const row = this.db
      .prepare(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN state = 'delivered' THEN 1 ELSE 0 END) as delivered,
          COALESCE(AVG(latency_ms), 0) as avg_latency
        FROM tasks
        WHERE direction = 'inbound'
          AND service_id = ?
          AND service_version = ?
          AND state IN ('delivered', 'failed')
      `)
      .get(serviceId, serviceVersion) as Record<string, unknown>;
    return {
      total: Number(row.total ?? 0),
      delivered: Number(row.delivered ?? 0),
      avgLatencyMs: Math.round(Number(row.avg_latency ?? 0)),
    };
  }

  saveReceipt(receipt: Receipt): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO receipts (
          receipt_id, task_id, service_id, service_version, provider_aid,
          caller_aid, status, input_digest, output_digest, completed_at, signature
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        receipt.receiptId,
        receipt.taskId,
        receipt.serviceId,
        receipt.serviceVersion,
        receipt.providerAid,
        receipt.callerAid,
        receipt.status,
        receipt.inputDigest,
        receipt.outputDigest,
        receipt.completedAt,
        receipt.signature,
      );
  }

  getReceiptByTaskId(taskId: string): Receipt | null {
    const row = this.db
      .prepare("SELECT * FROM receipts WHERE task_id = ?")
      .get(taskId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      receiptId: String(row.receipt_id),
      taskId: String(row.task_id),
      serviceId: String(row.service_id),
      serviceVersion: Number(row.service_version),
      providerAid: String(row.provider_aid),
      callerAid: String(row.caller_aid),
      status: String(row.status) as Receipt["status"],
      inputDigest: String(row.input_digest),
      outputDigest: String(row.output_digest),
      completedAt: String(row.completed_at),
      signature: String(row.signature),
    };
  }

  saveUsageVoucher(voucher: UsageVoucher): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO usage_vouchers (
          voucher_id, task_id, pricing_mode, estimated_model_cost_minor,
          currency, settlement_state, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        voucher.voucherId,
        voucher.taskId,
        voucher.pricingMode,
        voucher.estimatedModelCostMinor,
        voucher.currency,
        voucher.settlementState,
        voucher.createdAt,
      );
  }

  getUsageVoucherByTaskId(taskId: string): UsageVoucher | null {
    const row = this.db
      .prepare("SELECT * FROM usage_vouchers WHERE task_id = ?")
      .get(taskId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      voucherId: String(row.voucher_id),
      taskId: String(row.task_id),
      pricingMode: String(row.pricing_mode) as UsageVoucher["pricingMode"],
      estimatedModelCostMinor: Number(row.estimated_model_cost_minor),
      currency: String(row.currency),
      settlementState: String(row.settlement_state) as UsageVoucher["settlementState"],
      createdAt: String(row.created_at),
    };
  }

  // --- Audit Events ---

  appendAuditEvent(input: AuditEventInput): AuditEventRecord {
    const record: AuditEventRecord = {
      eventId: `evt_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      ...input,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare(`
        INSERT INTO audit_events (
          event_id, actor, correlation_id, entity_type, entity_id,
          prev_state, next_state, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.eventId,
        record.actor,
        record.correlationId,
        record.entityType,
        record.entityId,
        record.prevState ?? null,
        record.nextState,
        record.reason ?? null,
        record.createdAt,
      );
    return record;
  }

  listAuditEvents(limit = 100): AuditEventRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM audit_events ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      eventId: String(row.event_id),
      actor: String(row.actor),
      correlationId: String(row.correlation_id),
      entityType: String(row.entity_type),
      entityId: String(row.entity_id),
      prevState: row.prev_state ? String(row.prev_state) : undefined,
      nextState: String(row.next_state),
      reason: row.reason ? String(row.reason) : undefined,
      createdAt: String(row.created_at),
    }));
  }

  private mapTask(row: Record<string, unknown>): TaskRecord {
    return {
      taskId: String(row.task_id),
      anetTxId: row.anet_tx_id ? String(row.anet_tx_id) : undefined,
      direction: String(row.direction) as TaskRecord["direction"],
      serviceId: String(row.service_id),
      serviceVersion: Number(row.service_version),
      peerAid: String(row.peer_aid),
      idempotencyKey: String(row.idempotency_key),
      traceId: String(row.trace_id),
      hopCount: Number(row.hop_count),
      state: String(row.state) as TaskRecord["state"],
      inputDigest: String(row.input_digest),
      outputDigest: row.output_digest ? String(row.output_digest) : undefined,
      output: row.output_json
        ? (JSON.parse(String(row.output_json)) as Record<string, unknown>)
        : undefined,
      errorCode: row.error_code ? String(row.error_code) : undefined,
      errorMessage: row.error_message ? String(row.error_message) : undefined,
      estimatedModelCostMinor: Number(row.estimated_model_cost_minor ?? 0),
      latencyMs: row.latency_ms !== null && row.latency_ms !== undefined ? Number(row.latency_ms) : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : undefined,
    };
  }
}
