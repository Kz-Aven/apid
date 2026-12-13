-- APID Federation Center - Initial PostgreSQL Schema (v1)
-- All timestamps are stored in UTC (TIMESTAMPTZ).

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS federations (
  federation_id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  protocol_version TEXT NOT NULL DEFAULT '1',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admins (
  admin_id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  session_id UUID PRIMARY KEY,
  admin_id UUID NOT NULL REFERENCES admins(admin_id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);

CREATE TABLE IF NOT EXISTS enrollments (
  enrollment_id UUID PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  used_by_hub_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_enrollments_expires ON enrollments(expires_at);

CREATE TABLE IF NOT EXISTS hubs (
  hub_id UUID PRIMARY KEY,
  federation_id UUID NOT NULL REFERENCES federations(federation_id),
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL UNIQUE,
  protocol_version TEXT NOT NULL DEFAULT '1',
  catalog_revision BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'offline',
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hubs_federation ON hubs(federation_id);

CREATE TABLE IF NOT EXISTS hub_challenges (
  challenge_id UUID PRIMARY KEY,
  hub_id UUID NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
  nonce TEXT NOT NULL,
  purpose TEXT NOT NULL,
  domain TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hub_challenges_expires ON hub_challenges(expires_at);

CREATE TABLE IF NOT EXISTS hub_tokens (
  token_id UUID PRIMARY KEY,
  hub_id UUID NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_type TEXT NOT NULL CHECK (token_type IN ('api', 'wss_ticket')),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hub_tokens_expires ON hub_tokens(expires_at);

CREATE TABLE IF NOT EXISTS agents (
  agent_id UUID PRIMARY KEY,
  hub_id UUID NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
  external_aid TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  languages_json JSONB NOT NULL DEFAULT '["zh-CN"]'::jsonb,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'federated', 'private')),
  revision BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (hub_id, external_aid)
);
CREATE INDEX IF NOT EXISTS idx_agents_visibility ON agents(visibility);
CREATE INDEX IF NOT EXISTS idx_agents_hub ON agents(hub_id);

CREATE TABLE IF NOT EXISTS services (
  service_id UUID PRIMARY KEY,
  agent_id UUID NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  hub_id UUID NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
  service_slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  input_schema_json JSONB NOT NULL,
  output_schema_json JSONB NOT NULL,
  required_isolation_tier TEXT NOT NULL DEFAULT 'L0',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  revision BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (agent_id, service_slug)
);
CREATE INDEX IF NOT EXISTS idx_services_hub ON services(hub_id);
CREATE INDEX IF NOT EXISTS idx_services_enabled ON services(enabled);

CREATE TABLE IF NOT EXISTS tasks (
  task_id UUID PRIMARY KEY,
  source_hub_id UUID NOT NULL REFERENCES hubs(hub_id),
  target_hub_id UUID NOT NULL REFERENCES hubs(hub_id),
  service_id UUID NOT NULL REFERENCES services(service_id),
  service_slug TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'dispatched', 'accepted', 'running', 'succeeded', 'failed', 'rejected', 'expired', 'cancelled')
  ),
  input_json JSONB NOT NULL,
  result_json JSONB,
  receipt_json JSONB,
  error_code TEXT,
  error_message TEXT,
  deadline_at TIMESTAMPTZ NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (source_hub_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_tasks_status_deadline ON tasks(status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_tasks_target_hub ON tasks(target_hub_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_source_hub ON tasks(source_hub_id, created_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  message_id UUID PRIMARY KEY,
  task_id UUID REFERENCES tasks(task_id) ON DELETE CASCADE,
  recipient_hub_id UUID NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  acked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_messages_pending ON messages(recipient_hub_id, acked_at, expires_at);

CREATE TABLE IF NOT EXISTS audits (
  event_id UUID PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audits_created ON audits(created_at DESC);
