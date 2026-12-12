CREATE TABLE IF NOT EXISTS sandbox_settings (
  tenant_id TEXT NOT NULL,
  space_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  provider TEXT CHECK(provider IN ('docker','remote-docker','cubesandbox')),
  idle_minutes INTEGER NOT NULL CHECK(idle_minutes BETWEEN 1 AND 60),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)
) STRICT;

-- Only lifecycle metadata survives a restart. Never store scripts, files,
-- stdout, auth tokens or a provider URL here. NULL session_key means retiring.
CREATE TABLE IF NOT EXISTS sandbox_instances (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  session_key TEXT UNIQUE,
  provider TEXT NOT NULL,
  handle TEXT,
  run_id TEXT REFERENCES agent_runs(id),
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS sandbox_expiration ON sandbox_instances(expires_at);
CREATE INDEX IF NOT EXISTS sandbox_space ON sandbox_instances(space_id);
