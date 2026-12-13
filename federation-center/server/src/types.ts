import type { JsonSchema } from "../../../packages/schemas/src/index.ts";

export const CENTER_PROTOCOL_VERSION = "1";
export const MAX_WSS_MESSAGE_BYTES = 256 * 1024; // 256 KiB hard limit per Spec 8.2

export type CenterTaskStatus =
  | "queued"
  | "dispatched"
  | "accepted"
  | "running"
  | "succeeded"
  | "failed"
  | "rejected"
  | "expired"
  | "cancelled";

export const TERMINAL_TASK_STATUSES: ReadonlySet<CenterTaskStatus> = new Set([
  "succeeded",
  "failed",
  "rejected",
  "expired",
  "cancelled",
]);

export type WssMessageType =
  | "hello"
  | "heartbeat"
  | "catalog.sync"
  | "task.dispatch"
  | "task.accepted"
  | "task.rejected"
  | "task.progress"
  | "task.result"
  | "task.failed"
  | "task.cancel"
  | "ack"
  | "error";

export interface WssEnvelope {
  version: string;
  message_id: string;
  type: WssMessageType;
  task_id?: string;
  sent_at: string;
  payload: Record<string, unknown>;
}

export interface FederationRecord {
  federation_id: string;
  name: string;
  base_url: string;
  protocol_version: string;
  created_at: string;
  updated_at: string;
}

export interface AdminRecord {
  admin_id: string;
  email: string;
  password_hash: string;
  created_at: string;
  updated_at: string;
}

export interface AdminSessionRecord {
  session_id: string;
  admin_id: string;
  email: string;
  csrf_token: string;
  expires_at: string;
}

export interface EnrollmentRecord {
  enrollment_id: string;
  owner_id: string;
  note: string;
  expires_at: string;
  used_at: string | null;
  used_by_hub_id: string | null;
  created_at: string;
}

export interface HubRecord {
  hub_id: string;
  federation_id: string;
  owner_id: string;
  name: string;
  public_key: string;
  protocol_version: string;
  catalog_revision: number;
  status: "online" | "offline" | "revoked";
  last_seen_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface HubChallengeRecord {
  challenge_id: string;
  hub_id: string;
  nonce: string;
  purpose: string;
  domain: string;
  expires_at: string;
  used_at: string | null;
}

export interface CenterAgentRecord {
  agent_id: string;
  hub_id: string;
  external_aid: string;
  display_name: string;
  description: string;
  tags: string[];
  languages: string[];
  visibility: "public" | "federated" | "private";
  revision: number;
  updated_at: string;
}

export interface CenterServiceRecord {
  service_id: string;
  agent_id: string;
  hub_id: string;
  service_slug: string;
  name: string;
  description: string;
  tags: string[];
  input_schema: JsonSchema;
  output_schema: JsonSchema;
  required_isolation_tier: string;
  enabled: boolean;
  revision: number;
  updated_at: string;
}

export interface CenterTaskRecord {
  task_id: string;
  source_hub_id: string;
  target_hub_id: string;
  service_id: string;
  service_slug: string;
  status: CenterTaskStatus;
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  receipt: Record<string, unknown> | null;
  error_code: string | null;
  error_message: string | null;
  deadline_at: string;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface PendingMessageRecord {
  message_id: string;
  task_id: string | null;
  recipient_hub_id: string;
  type: WssMessageType;
  payload: Record<string, unknown>;
  attempts: number;
  acked_at: string | null;
  expires_at: string;
  created_at: string;
}

export interface AuditRecord {
  event_id: string;
  actor_id: string;
  action: string;
  resource_id: string;
  result: string;
  created_at: string;
}

export interface CatalogAgentInput {
  external_aid: string;
  display_name: string;
  description?: string;
  tags?: string[];
  languages?: string[];
  visibility: "public" | "federated" | "private";
  services: Array<{
    service_slug: string;
    name: string;
    description?: string;
    tags?: string[];
    input_schema: JsonSchema;
    output_schema: JsonSchema;
    required_isolation_tier?: string;
    enabled?: boolean;
  }>;
}

export class CenterHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "CenterHttpError";
    this.status = status;
    this.code = code;
  }
}
