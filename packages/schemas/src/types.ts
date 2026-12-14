export type IsolationTier = "L0" | "L1" | "L2" | "L3_OWNER";
export type RuntimeType = "dsh" | "pi" | "hermes" | "codex" | "antigravity" | "workbuddy" | "mock";
export type VisibilityScope = "private_trust_only" | "federated" | "public_directory";
export type AcceptMode = "manual_only" | "auto_trusted" | "auto_trusted_and_federated" | "auto_all";
export type IdentityStatus = "uninitialized" | "ready" | "published" | "paused" | "revoked";
export type ServiceLifecycleState = "draft" | "tested" | "published" | "paused" | "retired";
export type EvidenceType =
  | "self_declared"
  | "owner_tested"
  | "receipt_observed"
  | "third_party_verified";
export type TaskState =
  | "received"
  | "rejected"
  | "pending_approval"
  | "queued"
  | "running"
  | "delivered"
  | "failed"
  | "cancelled";
export type TaskDirection = "inbound" | "outbound";
export type PricingMode = "free" | "quota" | "escrow_credit";
export type SettlementState =
  | "not_required"
  | "metered"
  | "escrow_held"
  | "settled"
  | "refunded";
export type FederationMode = "discovery" | "delivery";

export interface JsonSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean;
  items?: JsonSchema;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  pattern?: string;
}

export interface AgentIdentity {
  aid: string;
  publicKeyPem: string;
  fingerprint: string;
  displayName: string;
  headline: string;
  bio: string;
  domains: string[];
  languages: string[];
  ownerDisplay?: string;
  status: IdentityStatus;
  keySource: "anet_managed" | "local_ed25519";
  anetHome?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeBinding {
  bindingId: string;
  aid: string;
  runtimeType: RuntimeType;
  maxIsolationTier: IsolationTier;
  profileDir: string;
  socketPath?: string;
  executablePath?: string;
  version?: string;
  healthStatus: "healthy" | "degraded" | "offline" | "unknown";
  lastCheckedAt?: string;
  metadata?: Record<string, unknown>;
}

export interface ServiceLimits {
  maxInputBytes: number;
  maxOutputBytes: number;
  timeoutSeconds: number;
  rateLimitPerCallerPerMin: number;
}

export interface ServicePricing {
  mode: PricingMode;
  amountMinor: number;
  currency: string;
}

export interface ServiceManifest {
  schemaVersion: "0.3";
  serviceId: string;
  version: number;
  providerAid: string;
  name: string;
  summary: string;
  tags: string[];
  languages: string[];
  mode: "sync_or_async";
  requiredIsolationTier: IsolationTier;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  limits: ServiceLimits;
  pricing: ServicePricing;
  visibility: VisibilityScope;
}

export interface SignedServiceVersion {
  manifest: ServiceManifest;
  manifestHash: string;
  signature: string;
  publishedAt: string;
}

export interface LocalExecutionPolicy {
  runtimeBinding: string;
  acceptMode: AcceptMode;
  maxConcurrency: number;
  dailyTaskCap: number;
  maxModelCallsPerTask: number;
  maxModelCostMinor: number;
  modelCostCurrency: string;
  dailyModelBudgetMinor: number;
  allowOutboundDelegation: boolean;
  maxInboundHopCount: number;
  knowledgePackRefs: string[];
  redactOutputPatterns: string[];
  trustedPeers?: string[];
}

export interface ServiceRecord {
  serviceId: string;
  aid: string;
  lifecycleState: ServiceLifecycleState;
  acceptingTasks: boolean;
  activeVersion: number;
  manifest: ServiceManifest;
  localPolicy: LocalExecutionPolicy;
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceRecord {
  evidenceId: string;
  serviceId: string;
  serviceVersion: number;
  evidenceType: EvidenceType;
  sampleCount: number;
  passRate: number;
  avgLatencyMs: number;
  summary: string;
  digest: string;
  createdAt: string;
}

export interface PublicProfileServiceSummary {
  serviceId: string;
  version: number;
  name: string;
  summary: string;
  tags: string[];
  languages: string[];
  requiredIsolationTier: IsolationTier;
  visibility: VisibilityScope;
  acceptingTasks: boolean;
  pricing: ServicePricing;
  limits: ServiceLimits;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  evidence: EvidenceRecord[];
}

export interface PublicProfile {
  schemaVersion: "0.3";
  aid: string;
  fingerprint: string;
  publicKeyPem: string;
  name: string;
  headline: string;
  bio: string;
  domains: string[];
  languages: string[];
  ownerDisplay?: string;
  availability: "accepting" | "paused" | "offline_unknown";
  services: PublicProfileServiceSummary[];
  evidenceSummary: {
    ownerTestedTotal: number;
    receiptObservedTotal: number;
    avgPassRate: number | null;
  };
  hubEndpoint?: string;
  updatedAt: string;
  signature: string;
}

export interface TraceHeader {
  traceId: string;
  parentTaskId?: string;
  hopCount: number;
  maxHops: number;
  callerChain: string[];
}

export interface InvokeServiceRequest {
  serviceId: string;
  serviceVersion?: number;
  callerAid: string;
  callerSignature?: string;
  callerPublicKeyPem?: string;
  callerScope?: "trusted" | "federated" | "public";
  idempotencyKey: string;
  traceHeader: TraceHeader;
  input: Record<string, unknown>;
  waitSeconds?: number;
}

export interface Receipt {
  receiptId: string;
  taskId: string;
  serviceId: string;
  serviceVersion: number;
  providerAid: string;
  callerAid: string;
  status: "delivered" | "failed" | "cancelled";
  inputDigest: string;
  outputDigest: string;
  completedAt: string;
  signature: string;
}

export interface UsageVoucher {
  voucherId: string;
  taskId: string;
  pricingMode: PricingMode;
  estimatedModelCostMinor: number;
  currency: string;
  settlementState: SettlementState;
  createdAt: string;
}

export interface TaskRecord {
  taskId: string;
  anetTxId?: string;
  direction: TaskDirection;
  serviceId: string;
  serviceVersion: number;
  peerAid: string;
  idempotencyKey: string;
  traceId: string;
  hopCount: number;
  state: TaskState;
  inputDigest: string;
  outputDigest?: string;
  output?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  estimatedModelCostMinor: number;
  latencyMs?: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface FederationPeer {
  hubAid: string;
  url: string;
  mode: FederationMode;
  label?: string;
  transport: "tailscale" | "lan" | "https";
  lastVerifiedAt?: string;
  createdAt: string;
}
