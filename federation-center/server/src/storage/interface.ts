import type {
  AdminRecord,
  AdminSessionRecord,
  AuditRecord,
  CatalogAgentInput,
  CenterAgentRecord,
  CenterServiceRecord,
  CenterTaskRecord,
  CenterTaskStatus,
  EnrollmentRecord,
  FederationRecord,
  HubChallengeRecord,
  HubRecord,
  PendingMessageRecord,
  WssMessageType,
} from "../types.ts";

export interface PublicAgentView {
  agent: CenterAgentRecord;
  hub_name: string;
  hub_online: boolean;
  services: CenterServiceRecord[];
}

export interface FederationStore {
  init(): Promise<void>;
  close(): Promise<void>;
  readyCheck(): Promise<boolean>;

  // Federation metadata
  ensureFederation(params: {
    federationId: string;
    name: string;
    baseUrl: string;
    protocolVersion: string;
  }): Promise<FederationRecord>;
  getFederation(): Promise<FederationRecord | null>;

  // Admins & sessions
  upsertAdmin(email: string, passwordHash: string): Promise<AdminRecord>;
  getAdminByEmail(email: string): Promise<AdminRecord | null>;
  createAdminSession(params: {
    adminId: string;
    sessionTokenHash: string;
    csrfToken: string;
    expiresAt: string;
  }): Promise<AdminSessionRecord>;
  getAdminSessionByTokenHash(tokenHash: string): Promise<AdminSessionRecord | null>;
  deleteAdminSession(sessionId: string): Promise<void>;

  // Enrollments
  createEnrollment(params: {
    tokenHash: string;
    ownerId: string;
    note?: string;
    expiresAt: string;
  }): Promise<EnrollmentRecord>;
  listEnrollments(limit?: number): Promise<EnrollmentRecord[]>;
  registerHubWithEnrollment(params: {
    tokenHash: string;
    federationId: string;
    name: string;
    publicKey: string;
    protocolVersion: string;
  }): Promise<HubRecord>;

  // Hubs, challenges, tokens
  getHubById(hubId: string): Promise<HubRecord | null>;
  listHubs(): Promise<HubRecord[]>;
  updateHubHeartbeat(hubId: string, status: "online" | "offline", lastSeenAt?: string): Promise<void>;
  resetAllHubsOffline(): Promise<void>;
  revokeHub(hubId: string): Promise<HubRecord | null>;

  createHubChallenge(params: {
    hubId: string;
    nonce: string;
    purpose: string;
    domain: string;
    expiresAt: string;
  }): Promise<HubChallengeRecord>;
  consumeHubChallenge(challengeId: string, hubId: string): Promise<HubChallengeRecord | null>;

  issueHubToken(params: {
    hubId: string;
    tokenHash: string;
    tokenType: "api" | "wss_ticket";
    expiresAt: string;
  }): Promise<void>;
  verifyApiToken(tokenHash: string): Promise<HubRecord | null>;
  consumeWssTicket(tokenHash: string): Promise<HubRecord | null>;

  // Catalog (Agents & Services)
  syncHubCatalog(params: {
    hubId: string;
    revision: number;
    agents: CatalogAgentInput[];
  }): Promise<{ revision: number; agentCount: number; serviceCount: number }>;
  searchPublicAgents(params: {
    query?: string;
    tag?: string;
    page: number;
    pageSize: number;
    onlineHubIds: ReadonlySet<string>;
  }): Promise<{ total: number; items: PublicAgentView[] }>;
  searchOwnerPrivateAgents(params: {
    ownerId: string;
    query?: string;
    tag?: string;
    onlineHubIds: ReadonlySet<string>;
  }): Promise<{ total: number; items: PublicAgentView[] }>;
  getPublicAgentById(
    agentId: string,
    onlineHubIds: ReadonlySet<string>,
  ): Promise<PublicAgentView | null>;
  getServiceById(
    serviceId: string,
  ): Promise<(CenterServiceRecord & { agent_visibility: string; hub_owner_id: string }) | null>;

  // Tasks & durable messages (transactional)
  createTaskWithDispatchMessage(params: {
    sourceHubId: string;
    targetHubId: string;
    serviceId: string;
    serviceSlug: string;
    input: Record<string, unknown>;
    deadlineAt: string;
    idempotencyKey: string;
    sameOwner?: boolean;
  }): Promise<{ task: CenterTaskRecord; dispatchMessage: PendingMessageRecord; replayed: boolean }>;
  getTaskById(taskId: string): Promise<CenterTaskRecord | null>;
  listTasks(limit?: number): Promise<CenterTaskRecord[]>;
  countActiveTasksForHub(hubId: string): Promise<number>;
  countPendingMessagesForHub(hubId: string): Promise<number>;
  expireOverdueTasks(nowIso: string): Promise<number>;

  transitionTaskAndEnqueueNotification(params: {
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
  }): Promise<{ task: CenterTaskRecord; updated: boolean; notifyMessage?: PendingMessageRecord }>;

  // Messages
  listPendingMessagesForHub(hubId: string, nowIso: string, limit?: number): Promise<PendingMessageRecord[]>;
  incrementMessageAttempt(messageId: string): Promise<void>;
  ackMessage(messageId: string, recipientHubId: string): Promise<boolean>;

  // Audits & retention
  appendAudit(params: {
    actorId: string;
    action: string;
    resourceId: string;
    result: string;
  }): Promise<AuditRecord>;
  listAudits(limit?: number): Promise<AuditRecord[]>;
  cleanupRetention(params: {
    taskRetentionDays: number;
    auditRetentionDays: number;
  }): Promise<{ cleanedTasks: number; cleanedAudits: number }>;
  getSystemCounts(): Promise<{
    hubsTotal: number;
    publicAgentsTotal: number;
    enabledServicesTotal: number;
    tasksTotal: number;
    pendingMessagesTotal: number;
  }>;
}
