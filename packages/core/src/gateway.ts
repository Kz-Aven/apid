import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ApidError,
  ERROR_CODES,
  validateAgainstSchema,
  type InvokeServiceRequest,
  type IsolationTier,
  type PublicProfile,
  type PublicProfileServiceSummary,
  type Receipt,
  type ServiceRecord,
  type SignedServiceVersion,
  type TaskRecord,
  type UsageVoucher,
} from "../../schemas/src/index.ts";
import {
  digestObject,
  signPayload,
  verifyPayloadSignature,
  type SigningKeyMaterial,
} from "./crypto.ts";
import type { ApidDatabase } from "./db.ts";
import {
  assertIsolationPublishGate,
  assertNoDelegationLoop,
  redactSensitiveValue,
  SlidingWindowRateLimiter,
} from "./policy.ts";
import type { ApidPaths } from "./state-dir.ts";

export interface RuntimeExecuteRequest {
  taskId: string;
  serviceId: string;
  serviceVersion: number;
  requiredIsolationTier: IsolationTier;
  input: Record<string, unknown>;
  outputSchema: ServiceRecord["manifest"]["outputSchema"];
  knowledgeSnippets: string[];
  timeoutSeconds: number;
  maxModelCalls: number;
  allowOutboundDelegation: boolean;
}

export interface RuntimeExecuteResult {
  output: Record<string, unknown>;
  estimatedModelCostMinor: number;
  simulated?: boolean;
}

export interface RuntimeExecutor {
  readonly runtimeType: string;
  execute(req: RuntimeExecuteRequest): Promise<RuntimeExecuteResult>;
  cancel?(taskId: string): Promise<void>;
}

export interface InvokeServiceResponse {
  task: TaskRecord;
  receipt?: Receipt;
  voucher?: UsageVoucher;
  replayed: boolean;
}

export class ApidGateway {
  private readonly db: ApidDatabase;
  private readonly keys: SigningKeyMaterial;
  private readonly paths: ApidPaths;
  private readonly executors = new Map<string, RuntimeExecutor>();
  private readonly rateLimiter = new SlidingWindowRateLimiter();
  private readonly activeConcurrency = new Map<string, number>();

  constructor(params: {
    db: ApidDatabase;
    keys: SigningKeyMaterial;
    paths: ApidPaths;
  }) {
    this.db = params.db;
    this.keys = params.keys;
    this.paths = params.paths;
  }

  registerExecutor(bindingId: string, executor: RuntimeExecutor): void {
    this.executors.set(bindingId, executor);
  }

  /**
   * 异常重启恢复：所有处于 running 的入站任务不盲目重跑，标记 ERR_NODE_RESTARTED。
   */
  recoverInterruptedTasks(): number {
    const running = this.db.listTasksByState("running");
    const now = new Date().toISOString();
    for (const task of running) {
      task.state = "failed";
      task.errorCode = ERROR_CODES.ERR_NODE_RESTARTED;
      task.errorMessage = "守护进程重启，未完成的执行任务已标记失败以防重复扣费或副作用。";
      task.updatedAt = now;
      task.completedAt = now;
      this.db.updateTask(task);
      this.db.appendAuditEvent({
        actor: "system:recovery",
        correlationId: task.traceId,
        entityType: "task",
        entityId: task.taskId,
        prevState: "running",
        nextState: "failed",
        reason: ERROR_CODES.ERR_NODE_RESTARTED,
      });
    }
    return running.length;
  }

  /**
   * 发布服务前执行强制 Isolation Tier 门禁并签发不可变 ServiceVersion。
   */
  publishService(serviceId: string): SignedServiceVersion {
    const service = this.db.getService(serviceId);
    if (!service) {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `服务不存在：${serviceId}`, 404);
    }
    const binding = this.db.getRuntimeBinding(service.localPolicy.runtimeBinding);
    if (!binding) {
      throw new ApidError(
        ERROR_CODES.ERR_RUNTIME_UNAVAILABLE,
        `绑定的 Runtime 不存在：${service.localPolicy.runtimeBinding}`,
        400,
      );
    }

    assertIsolationPublishGate({
      runtimeActualTier: binding.maxIsolationTier,
      serviceRequiredTier: service.manifest.requiredIsolationTier,
      visibility: service.manifest.visibility,
      acceptMode: service.localPolicy.acceptMode,
    });

    const prevState = service.lifecycleState;
    const manifestHash = digestObject(service.manifest);
    const signature = signPayload(service.manifest, this.keys.privateKeyPem);
    const publishedAt = new Date().toISOString();
    const signed: SignedServiceVersion = {
      manifest: service.manifest,
      manifestHash,
      signature,
      publishedAt,
    };

    this.db.saveSignedServiceVersion(signed);
    this.db.updateServiceState(serviceId, "published", true);
    this.db.appendAuditEvent({
      actor: "owner",
      correlationId: `pub_${serviceId}_v${service.manifest.version}`,
      entityType: "service",
      entityId: serviceId,
      prevState,
      nextState: "published",
      reason: `v${service.manifest.version} published (tier=${service.manifest.requiredIsolationTier}, visibility=${service.manifest.visibility})`,
    });

    return signed;
  }

  /**
   * 单一事实来源（SSOT）：从 Identity + 已发布 Services + Evidence 自动聚合签名 PublicProfile。
   */
  buildSignedPublicProfile(hubEndpoint?: string): PublicProfile {
    const identity = this.db.getPrimaryIdentity();
    if (!identity) {
      throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "尚未初始化本地身份（请运行 apid init）。", 500);
    }

    const publishedServices = this.db
      .listServices()
      .filter((s) => s.lifecycleState === "published" || s.lifecycleState === "paused");

    let ownerTestedTotal = 0;
    let receiptObservedTotal = 0;
    let weightedPassSum = 0;
    let totalSamples = 0;

    const servicesSummary: PublicProfileServiceSummary[] = publishedServices.map((svc) => {
      const evidence = this.db.listEvidenceForService(svc.serviceId, svc.activeVersion);
      for (const ev of evidence) {
        if (ev.evidenceType === "owner_tested") ownerTestedTotal += ev.sampleCount;
        if (ev.evidenceType === "receipt_observed") receiptObservedTotal += ev.sampleCount;
        weightedPassSum += ev.passRate * ev.sampleCount;
        totalSamples += ev.sampleCount;
      }
      return {
        serviceId: svc.serviceId,
        version: svc.activeVersion,
        name: svc.manifest.name,
        summary: svc.manifest.summary,
        tags: svc.manifest.tags,
        languages: svc.manifest.languages,
        requiredIsolationTier: svc.manifest.requiredIsolationTier,
        visibility: svc.manifest.visibility,
        acceptingTasks: svc.lifecycleState === "published" && svc.acceptingTasks,
        pricing: svc.manifest.pricing,
        limits: svc.manifest.limits,
        inputSchema: svc.manifest.inputSchema,
        outputSchema: svc.manifest.outputSchema,
        evidence,
      };
    });

    const anyAccepting = servicesSummary.some((s) => s.acceptingTasks);
    const availability =
      identity.status === "paused" || identity.status === "revoked"
        ? "paused"
        : anyAccepting
          ? "accepting"
          : "paused";

    const unsignedProfile = {
      schemaVersion: "0.3" as const,
      aid: identity.aid,
      fingerprint: identity.fingerprint,
      publicKeyPem: identity.publicKeyPem,
      name: identity.displayName,
      headline: identity.headline,
      bio: identity.bio,
      domains: identity.domains,
      languages: identity.languages,
      ...(identity.ownerDisplay ? { ownerDisplay: identity.ownerDisplay } : {}),
      availability,
      services: servicesSummary,
      evidenceSummary: {
        ownerTestedTotal,
        receiptObservedTotal,
        avgPassRate: totalSamples > 0 ? Number((weightedPassSum / totalSamples).toFixed(4)) : null,
      },
      ...(hubEndpoint ? { hubEndpoint } : {}),
      updatedAt: new Date().toISOString(),
    };

    const signature = signPayload(unsignedProfile, this.keys.privateKeyPem);
    return {
      ...unsignedProfile,
      signature,
    };
  }

  describeService(serviceId: string): SignedServiceVersion {
    const service = this.db.getService(serviceId);
    if (!service || service.lifecycleState === "draft") {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `服务未找到或未发布：${serviceId}`, 404);
    }
    if (service.lifecycleState === "retired") {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_RETIRED, `服务已下架：${serviceId}`, 410);
    }
    const signed = this.db.getSignedServiceVersion(serviceId, service.activeVersion);
    if (!signed) {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `服务签名快照缺失：${serviceId}`, 404);
    }
    return signed;
  }

  /**
   * 入站唯一安检门（5 道确定性校验 + 隔离执行 + 签名回执）
   */
  async invokeService(req: InvokeServiceRequest): Promise<InvokeServiceResponse> {
    const identity = this.db.getPrimaryIdentity();
    if (!identity) {
      throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "身份未初始化。", 500);
    }
    if (identity.status === "revoked" || identity.status === "paused") {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_PAUSED, `当前身份处于 ${identity.status} 状态，暂停接单。`, 503);
    }

    // 0) 签名校验（若调用方携带签名和公钥，必须验签通过；显式传错误签名立即拒绝）
    if (req.callerSignature !== undefined) {
      if (!req.callerPublicKeyPem) {
        throw new ApidError(ERROR_CODES.ERR_INVALID_SIGNATURE, "提供签名时必须附带 callerPublicKeyPem。", 401);
      }
      const signableReq = {
        serviceId: req.serviceId,
        serviceVersion: req.serviceVersion,
        callerAid: req.callerAid,
        idempotencyKey: req.idempotencyKey,
        traceHeader: req.traceHeader,
        input: req.input,
      };
      const ok = verifyPayloadSignature(signableReq, req.callerSignature, req.callerPublicKeyPem);
      if (!ok) {
        this.db.appendAuditEvent({
          actor: req.callerAid,
          correlationId: req.traceHeader?.traceId ?? "unknown",
          entityType: "invoke",
          entityId: req.serviceId,
          nextState: "rejected",
          reason: ERROR_CODES.ERR_INVALID_SIGNATURE,
        });
        throw new ApidError(ERROR_CODES.ERR_INVALID_SIGNATURE, "请求签名校验失败，已拒绝执行。", 401);
      }
    }

    // 1) 营业牌检查
    const service = this.db.getService(req.serviceId);
    if (!service || service.lifecycleState === "draft") {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `服务不存在或未发布：${req.serviceId}`, 404);
    }
    if (service.lifecycleState === "retired") {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_RETIRED, `服务已永久下架：${req.serviceId}`, 410);
    }
    if (service.lifecycleState === "paused" || !service.acceptingTasks) {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_PAUSED, `服务当前已暂停接单：${req.serviceId}`, 503);
    }

    const version = req.serviceVersion ?? service.activeVersion;
    const signedVersion = this.db.getSignedServiceVersion(req.serviceId, version);
    if (!signedVersion) {
      throw new ApidError(
        ERROR_CODES.ERR_SERVICE_NOT_FOUND,
        `找不到服务 ${req.serviceId} 的版本 v${version}。`,
        404,
      );
    }
    const manifest = signedVersion.manifest;
    const policy = service.localPolicy;

    // 2) 准入与名单检查
    const callerScope = req.callerScope ?? "trusted";
    if (manifest.visibility === "private_trust_only" && callerScope !== "trusted") {
      throw new ApidError(
        ERROR_CODES.ERR_UNAUTHORIZED_PEER,
        `服务 ${req.serviceId} 仅对可信白名单开放。`,
        403,
      );
    }
    if (manifest.visibility === "federated" && callerScope === "public") {
      throw new ApidError(
        ERROR_CODES.ERR_UNAUTHORIZED_PEER,
        `服务 ${req.serviceId} 仅对可信与联邦伙伴开放。`,
        403,
      );
    }
    if (policy.trustedPeers && policy.trustedPeers.length > 0 && callerScope === "trusted") {
      const allowSameOwner = policy.trustedPeers.includes("same_owner");
      if (
        !allowSameOwner &&
        !policy.trustedPeers.includes(req.callerAid) &&
        req.callerAid !== identity.aid
      ) {
        throw new ApidError(
          ERROR_CODES.ERR_UNAUTHORIZED_PEER,
          `调用方 ${req.callerAid} 不在服务白名单内。`,
          403,
        );
      }
    }

    // 3) 防环检查 + 幂等检查
    assertNoDelegationLoop(identity.aid, req.traceHeader, policy.maxInboundHopCount);

    const inputDigest = digestObject(req.input);
    const existing = this.db.findTaskByIdempotency(
      "inbound",
      req.callerAid,
      req.serviceId,
      version,
      req.idempotencyKey,
    );
    if (existing) {
      if (existing.inputDigest !== inputDigest) {
        throw new ApidError(
          ERROR_CODES.ERR_IDEMPOTENCY_CONFLICT,
          `幂等键 ${req.idempotencyKey} 已被其他不同输入占用。`,
          409,
          { existingTaskId: existing.taskId },
        );
      }
      return {
        task: existing,
        receipt: this.db.getReceiptByTaskId(existing.taskId) ?? undefined,
        voucher: this.db.getUsageVoucherByTaskId(existing.taskId) ?? undefined,
        replayed: true,
      };
    }

    // 4) 限流、日次数上限、模型日预算熔断
    this.rateLimiter.checkAndRecord(
      `${req.serviceId}:${req.callerAid}`,
      manifest.limits.rateLimitPerCallerPerMin,
    );

    const todayPrefix = new Date().toISOString().slice(0, 10);
    const dailyStats = this.db.getDailyServiceStats(req.serviceId, todayPrefix);
    if (dailyStats.taskCount >= policy.dailyTaskCap) {
      throw new ApidError(
        ERROR_CODES.ERR_BUDGET_EXCEEDED,
        `服务 ${req.serviceId} 今日调用次数已达上限（${policy.dailyTaskCap}）。`,
        429,
      );
    }
    if (
      policy.dailyModelBudgetMinor > 0 &&
      dailyStats.totalModelCostMinor >= policy.dailyModelBudgetMinor
    ) {
      throw new ApidError(
        ERROR_CODES.ERR_BUDGET_EXCEEDED,
        `服务 ${req.serviceId} 今日模型预算已耗尽（${dailyStats.totalModelCostMinor}/${policy.dailyModelBudgetMinor} ${policy.modelCostCurrency}）。`,
        429,
      );
    }

    // 5) 入参 Schema 与字节上限强校验 + 安全屋门禁复核
    validateAgainstSchema(
      req.input,
      manifest.inputSchema,
      manifest.limits.maxInputBytes,
      "input",
    );

    const binding = this.db.getRuntimeBinding(policy.runtimeBinding);
    if (!binding) {
      throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, `Runtime 绑定缺失：${policy.runtimeBinding}`, 503);
    }
    assertIsolationPublishGate({
      runtimeActualTier: binding.maxIsolationTier,
      serviceRequiredTier: manifest.requiredIsolationTier,
      visibility: manifest.visibility,
      acceptMode: policy.acceptMode,
    });

    const executor = this.executors.get(policy.runtimeBinding);
    if (!executor) {
      throw new ApidError(
        ERROR_CODES.ERR_RUNTIME_UNAVAILABLE,
        `Runtime 执行器未挂载：${policy.runtimeBinding}`,
        503,
      );
    }

    // 并发槽检查
    const currentConc = this.activeConcurrency.get(req.serviceId) ?? 0;
    if (currentConc >= policy.maxConcurrency) {
      throw new ApidError(
        ERROR_CODES.ERR_RATE_LIMITED,
        `服务并发已满（${currentConc}/${policy.maxConcurrency}），请稍后重试。`,
        429,
      );
    }

    // 创建任务记录（received -> pending_approval | queued）
    const now = new Date().toISOString();
    const taskId = `tsk_${randomUUID().replace(/-/g, "").slice(0, 18)}`;
    const task: TaskRecord = {
      taskId,
      direction: "inbound",
      serviceId: req.serviceId,
      serviceVersion: version,
      peerAid: req.callerAid,
      idempotencyKey: req.idempotencyKey,
      traceId: req.traceHeader.traceId,
      hopCount: req.traceHeader.hopCount,
      state: policy.acceptMode === "manual_only" ? "pending_approval" : "queued",
      inputDigest,
      estimatedModelCostMinor: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insertTask(task);
    this.db.appendAuditEvent({
      actor: req.callerAid,
      correlationId: req.traceHeader.traceId,
      entityType: "task",
      entityId: taskId,
      prevState: "received",
      nextState: task.state,
      reason: `service=${req.serviceId}@v${version}`,
    });

    if (task.state === "pending_approval") {
      this.db.savePendingTaskPayload(task.taskId, req.input);
      return { task, replayed: false };
    }

    return await this.executeQueuedTask(task, service, manifest, executor, req.input);
  }

  /**
   * V0.2 人工审批队列：所有者批准 pending_approval 任务，立即消费临时载荷并启动隔离执行。
   */
  async approveTask(taskId: string, actor = "owner"): Promise<InvokeServiceResponse> {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `任务不存在：${taskId}`, 404);
    }
    if (task.state !== "pending_approval") {
      throw new ApidError(
        ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
        `任务 ${taskId} 当前状态为 ${task.state}，无法审批。`,
        409,
      );
    }
    const service = this.db.getService(task.serviceId);
    if (!service) {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `服务不存在：${task.serviceId}`, 404);
    }
    const signedVersion = this.db.getSignedServiceVersion(task.serviceId, task.serviceVersion);
    if (!signedVersion) {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, "找不到任务对应的已签名服务版本。", 404);
    }
    const executor = this.executors.get(service.localPolicy.runtimeBinding);
    if (!executor) {
      throw new ApidError(
        ERROR_CODES.ERR_RUNTIME_UNAVAILABLE,
        `Runtime 执行器未挂载：${service.localPolicy.runtimeBinding}`,
        503,
      );
    }

    const input = this.db.consumePendingTaskPayload(taskId);
    if (!input) {
      throw new ApidError(
        ERROR_CODES.ERR_EXECUTION_FAILED,
        `待审批任务 ${taskId} 的输入载荷已过期或缺失。`,
        410,
      );
    }

    task.state = "queued";
    task.updatedAt = new Date().toISOString();
    this.db.updateTask(task);
    this.db.appendAuditEvent({
      actor,
      correlationId: task.traceId,
      entityType: "task",
      entityId: taskId,
      prevState: "pending_approval",
      nextState: "queued",
      reason: "approved_by_owner",
    });

    return await this.executeQueuedTask(task, service, signedVersion.manifest, executor, input);
  }

  /**
   * V0.2 人工审批队列：所有者拒绝 pending_approval 任务，立即销毁临时输入载荷。
   */
  rejectTask(taskId: string, reason = "rejected_by_owner", actor = "owner"): TaskRecord {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `任务不存在：${taskId}`, 404);
    }
    if (task.state !== "pending_approval") {
      throw new ApidError(
        ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
        `任务 ${taskId} 当前状态为 ${task.state}，无法拒绝。`,
        409,
      );
    }
    this.db.deletePendingTaskPayload(taskId);
    const now = new Date().toISOString();
    task.state = "rejected";
    task.errorCode = ERROR_CODES.ERR_UNAUTHORIZED_PEER;
    task.errorMessage = reason;
    task.updatedAt = now;
    task.completedAt = now;
    this.db.updateTask(task);
    this.db.appendAuditEvent({
      actor,
      correlationId: task.traceId,
      entityType: "task",
      entityId: taskId,
      prevState: "pending_approval",
      nextState: "rejected",
      reason,
    });
    return task;
  }

  // --- V0.2 受控知识包（Knowledge Pack）管理 ---

  listKnowledgePacks(): Array<{ name: string; bytes: number; preview: string }> {
    if (!existsSync(this.paths.knowledgeDir)) return [];
    return readdirSync(this.paths.knowledgeDir)
      .filter((f) => f.endsWith(".md") || f.endsWith(".txt"))
      .sort()
      .map((filename) => {
        const content = readFileSync(join(this.paths.knowledgeDir, filename), "utf8");
        return {
          name: filename.replace(/\.(md|txt)$/, ""),
          bytes: Buffer.byteLength(content, "utf8"),
          preview: content.slice(0, 180),
        };
      });
  }

  saveKnowledgePack(name: string, content: string): { name: string; path: string; bytes: number } {
    const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "");
    if (!safeName) {
      throw new ApidError(ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED, "知识包名称仅支持字母、数字、点、下划线和连字符。", 400);
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes === 0 || bytes > 8192) {
      throw new ApidError(
        ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
        `受控知识包大小必须在 1 ~ 8192 字节之间（当前 ${bytes} 字节），防止挂载大体积私密资料。`,
        400,
      );
    }
    const filePath = join(this.paths.knowledgeDir, `${safeName}.md`);
    writeFileSync(filePath, content, { mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // ignore
    }
    this.db.appendAuditEvent({
      actor: "owner",
      correlationId: `kp_${Date.now()}`,
      entityType: "knowledge_pack",
      entityId: safeName,
      nextState: "saved",
      reason: `bytes=${bytes}`,
    });
    return { name: safeName, path: filePath, bytes };
  }

  deleteKnowledgePack(name: string): boolean {
    const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "");
    if (!safeName) return false;
    let removed = false;
    for (const ext of [".md", ".txt"]) {
      const target = join(this.paths.knowledgeDir, `${safeName}${ext}`);
      if (existsSync(target)) {
        rmSync(target, { force: true });
        removed = true;
      }
    }
    if (removed) {
      this.db.appendAuditEvent({
        actor: "owner",
        correlationId: `kp_del_${Date.now()}`,
        entityType: "knowledge_pack",
        entityId: safeName,
        nextState: "deleted",
      });
    }
    return removed;
  }

  private async executeQueuedTask(
    task: TaskRecord,
    service: ServiceRecord,
    manifest: ServiceRecord["manifest"],
    executor: RuntimeExecutor,
    input: Record<string, unknown>,
  ): Promise<InvokeServiceResponse> {
    const policy = service.localPolicy;
    const prevConc = this.activeConcurrency.get(service.serviceId) ?? 0;
    this.activeConcurrency.set(service.serviceId, prevConc + 1);
    const startedMs = Date.now();

    try {
      task.state = "running";
      task.updatedAt = new Date().toISOString();
      this.db.updateTask(task);
      this.db.appendAuditEvent({
        actor: "gateway",
        correlationId: task.traceId,
        entityType: "task",
        entityId: task.taskId,
        prevState: "queued",
        nextState: "running",
      });

      const knowledgeSnippets = this.loadKnowledgeSnippets(policy.knowledgePackRefs);
      const execResult = await this.runWithTimeout(
        executor.execute({
          taskId: task.taskId,
          serviceId: service.serviceId,
          serviceVersion: task.serviceVersion,
          requiredIsolationTier: manifest.requiredIsolationTier,
          input,
          outputSchema: manifest.outputSchema,
          knowledgeSnippets,
          timeoutSeconds: manifest.limits.timeoutSeconds,
          maxModelCalls: policy.maxModelCallsPerTask,
          allowOutboundDelegation: policy.allowOutboundDelegation,
        }),
        manifest.limits.timeoutSeconds * 1000,
      );

      const redactedOutput = redactSensitiveValue(
        execResult.output,
        policy.redactOutputPatterns,
      ) as Record<string, unknown>;

      validateAgainstSchema(
        redactedOutput,
        manifest.outputSchema,
        manifest.limits.maxOutputBytes,
        "output",
      );

      const completedAt = new Date().toISOString();
      const outputDigest = digestObject(redactedOutput);
      task.state = "delivered";
      task.output = redactedOutput;
      task.outputDigest = outputDigest;
      task.estimatedModelCostMinor = execResult.estimatedModelCostMinor;
      task.latencyMs = Date.now() - startedMs;
      task.updatedAt = completedAt;
      task.completedAt = completedAt;
      this.db.updateTask(task);

      const receipt = this.issueSignedReceipt(task, "delivered", outputDigest, completedAt);
      const voucher = this.issueUsageVoucher(task, manifest.pricing.mode, policy.modelCostCurrency);
      this.updateObservedEvidence(service.serviceId, task.serviceVersion);

      this.db.appendAuditEvent({
        actor: "gateway",
        correlationId: task.traceId,
        entityType: "task",
        entityId: task.taskId,
        prevState: "running",
        nextState: "delivered",
        reason: `latency_ms=${task.latencyMs}, cost=${task.estimatedModelCostMinor}`,
      });

      return { task, receipt, voucher, replayed: false };
    } catch (err) {
      const completedAt = new Date().toISOString();
      const apidErr =
        err instanceof ApidError
          ? err
          : new ApidError(
              ERROR_CODES.ERR_EXECUTION_FAILED,
              err instanceof Error ? err.message : String(err),
              500,
            );
      task.state = "failed";
      task.errorCode = apidErr.code;
      task.errorMessage = apidErr.message;
      task.latencyMs = Date.now() - startedMs;
      task.updatedAt = completedAt;
      task.completedAt = completedAt;
      this.db.updateTask(task);

      const receipt = this.issueSignedReceipt(
        task,
        "failed",
        digestObject({ errorCode: apidErr.code, errorMessage: apidErr.message }),
        completedAt,
      );
      const voucher = this.issueUsageVoucher(task, manifest.pricing.mode, policy.modelCostCurrency);
      this.updateObservedEvidence(service.serviceId, task.serviceVersion);

      this.db.appendAuditEvent({
        actor: "gateway",
        correlationId: task.traceId,
        entityType: "task",
        entityId: task.taskId,
        prevState: "running",
        nextState: "failed",
        reason: `${apidErr.code}: ${apidErr.message}`,
      });

      return { task, receipt, voucher, replayed: false };
    } finally {
      const cur = this.activeConcurrency.get(service.serviceId) ?? 1;
      this.activeConcurrency.set(service.serviceId, Math.max(0, cur - 1));
    }
  }

  async cancelTask(taskId: string, callerAid: string): Promise<TaskRecord> {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `任务不存在：${taskId}`, 404);
    }
    if (task.peerAid !== callerAid && callerAid !== this.keys.aid) {
      throw new ApidError(ERROR_CODES.ERR_UNAUTHORIZED_PEER, "无权取消他人任务。", 403);
    }
    if (task.state === "delivered" || task.state === "failed" || task.state === "cancelled") {
      return task;
    }
    const prevState = task.state;
    const service = this.db.getService(task.serviceId);
    if (service) {
      const executor = this.executors.get(service.localPolicy.runtimeBinding);
      if (executor?.cancel) {
        await executor.cancel(taskId);
      }
    }
    const now = new Date().toISOString();
    task.state = "cancelled";
    task.updatedAt = now;
    task.completedAt = now;
    this.db.updateTask(task);
    this.db.appendAuditEvent({
      actor: callerAid,
      correlationId: task.traceId,
      entityType: "task",
      entityId: taskId,
      prevState,
      nextState: "cancelled",
    });
    return task;
  }

  getTaskWithReceipt(taskId: string): {
    task: TaskRecord;
    receipt?: Receipt;
    voucher?: UsageVoucher;
  } {
    const task = this.db.getTask(taskId);
    if (!task) {
      throw new ApidError(ERROR_CODES.ERR_SERVICE_NOT_FOUND, `任务不存在：${taskId}`, 404);
    }
    return {
      task,
      receipt: this.db.getReceiptByTaskId(taskId) ?? undefined,
      voucher: this.db.getUsageVoucherByTaskId(taskId) ?? undefined,
    };
  }

  private issueSignedReceipt(
    task: TaskRecord,
    status: Receipt["status"],
    outputDigest: string,
    completedAt: string,
  ): Receipt {
    const unsigned = {
      receiptId: `rcpt_${randomUUID().replace(/-/g, "").slice(0, 18)}`,
      taskId: task.taskId,
      serviceId: task.serviceId,
      serviceVersion: task.serviceVersion,
      providerAid: this.keys.aid,
      callerAid: task.peerAid,
      status,
      inputDigest: task.inputDigest,
      outputDigest,
      completedAt,
    };
    const signature = signPayload(unsigned, this.keys.privateKeyPem);
    const receipt: Receipt = { ...unsigned, signature };
    this.db.saveReceipt(receipt);
    return receipt;
  }

  private issueUsageVoucher(
    task: TaskRecord,
    pricingMode: UsageVoucher["pricingMode"],
    currency: string,
  ): UsageVoucher {
    const voucher: UsageVoucher = {
      voucherId: `vch_${randomUUID().replace(/-/g, "").slice(0, 18)}`,
      taskId: task.taskId,
      pricingMode,
      estimatedModelCostMinor: task.estimatedModelCostMinor,
      currency,
      settlementState: pricingMode === "free" && task.estimatedModelCostMinor === 0
        ? "not_required"
        : "metered",
      createdAt: new Date().toISOString(),
    };
    this.db.saveUsageVoucher(voucher);
    return voucher;
  }

  private updateObservedEvidence(serviceId: string, serviceVersion: number): void {
    const stats = this.db.getObservedReceiptStats(serviceId, serviceVersion);
    if (stats.total === 0) return;
    const passRate = Number((stats.delivered / stats.total).toFixed(4));
    const evidenceId = `ev_obs_${serviceId}_v${serviceVersion}`;
    const summary = `历史签名回执统计：累计 ${stats.total} 次真实交付，成功 ${stats.delivered} 次，平均耗时 ${stats.avgLatencyMs}ms。`;
    this.db.addEvidence({
      evidenceId,
      serviceId,
      serviceVersion,
      evidenceType: "receipt_observed",
      sampleCount: stats.total,
      passRate,
      avgLatencyMs: stats.avgLatencyMs,
      summary,
      digest: digestObject({ serviceId, serviceVersion, stats }),
      createdAt: new Date().toISOString(),
    });
  }

  private loadKnowledgeSnippets(refs: string[]): string[] {
    const snippets: string[] = [];
    for (const ref of refs) {
      const safeName = ref.replace(/[^a-zA-Z0-9._-]/g, "");
      if (!safeName) continue;
      for (const ext of ["", ".md", ".txt"]) {
        const candidate = join(this.paths.knowledgeDir, `${safeName}${ext}`);
        if (existsSync(candidate)) {
          snippets.push(readFileSync(candidate, "utf8").slice(0, 8192));
          break;
        }
      }
    }
    return snippets;
  }

  private async runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new ApidError(
                ERROR_CODES.ERR_EXECUTION_TIMEOUT,
                `任务执行超过超时限制（${Math.round(timeoutMs / 1000)}s）。`,
                504,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
