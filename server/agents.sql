-- Agent versions only reference the id. Credentials never enter their JSON.
CREATE TABLE IF NOT EXISTS tenant_models (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL COLLATE NOCASE,
  model TEXT NOT NULL,
  url TEXT NOT NULL,
  token BLOB,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, name)
) STRICT;

-- Skill revisions are immutable. Disabling a skill also blocks old bindings.
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, space_id, name),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)
) STRICT;

CREATE TABLE IF NOT EXISTS skill_versions (
  tenant_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  format TEXT NOT NULL CHECK(format IN ('extract','table','checklist')),
  instructions TEXT NOT NULL,
  author_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, skill_id, revision),
  FOREIGN KEY (tenant_id, skill_id) REFERENCES skills(tenant_id, id),
  FOREIGN KEY (tenant_id, author_id) REFERENCES users(tenant_id, id)
) STRICT;

-- Keep private instructions and bindings outside the searchable public description.
CREATE TABLE IF NOT EXISTS agent_versions (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  config TEXT NOT NULL CHECK(json_valid(config)),
  PRIMARY KEY (tenant_id, resource_id, version),
  FOREIGN KEY (tenant_id, resource_id, version) REFERENCES resource_versions(tenant_id, resource_id, version)
) STRICT;

CREATE TABLE IF NOT EXISTS agent_policies (
  tenant_id TEXT NOT NULL,
  space_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  allow_model INTEGER NOT NULL,
  allow_file INTEGER NOT NULL,
  allow_app INTEGER NOT NULL,
  daily INTEGER NOT NULL,
  per_member INTEGER NOT NULL,
  concurrent INTEGER NOT NULL,
  max_results INTEGER NOT NULL,
  daily_model_calls INTEGER NOT NULL DEFAULT 20000 CHECK(daily_model_calls BETWEEN 1 AND 20000),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)
) STRICT;

-- A shared run counts against both spaces. This usage table has no queries,
-- prompts or answers. Saved conversations, group messages and artifacts
-- have their own storage, retention and authorization rules.
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  shared_id TEXT,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_version INTEGER NOT NULL,
  engine TEXT NOT NULL,
  use_sandbox INTEGER NOT NULL DEFAULT 0 CHECK(use_sandbox IN (0,1)),
  binding_trial INTEGER NOT NULL DEFAULT 0 CHECK(binding_trial IN (0,1)),
  hits INTEGER NOT NULL,
  output_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
  stopped_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TEXT,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id),
  FOREIGN KEY (tenant_id, shared_id) REFERENCES hubs(tenant_id, id),
  FOREIGN KEY (tenant_id, source_id, agent_id) REFERENCES resources(tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, agent_id, agent_version) REFERENCES agent_versions(tenant_id, resource_id, version),
  FOREIGN KEY (tenant_id, space_id, output_id) REFERENCES resources(tenant_id, space_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS runs_by_space ON agent_runs(tenant_id, space_id, created_at);
CREATE INDEX IF NOT EXISTS runs_by_output ON agent_runs(tenant_id,output_id) WHERE output_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS runs_by_source ON agent_runs(tenant_id, source_id, created_at);
CREATE INDEX IF NOT EXISTS running_agents ON agent_runs(created_at) WHERE status = 'running';

-- Count each outbound attempt exactly once even if the provider times out.
-- NULL distinguishes missing usage reports from an actual zero-token response.
CREATE TABLE IF NOT EXISTS agent_model_calls (
  run_id TEXT NOT NULL REFERENCES agent_runs(id),
  step TEXT NOT NULL CHECK(step IN ('plan','generate')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  total_tokens INTEGER CHECK(total_tokens >= 0),
  PRIMARY KEY (run_id, step)
) STRICT;

-- All subsequent edits/reviews of a generated resource inherit its dependencies.
CREATE TABLE IF NOT EXISTS artifact_inputs (
  tenant_id TEXT NOT NULL,
  output_id TEXT NOT NULL,
  kb_id TEXT NOT NULL,
  kb_version INTEGER NOT NULL,
  shared_id TEXT,
  document_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('search','read')),
  PRIMARY KEY (tenant_id, output_id, kb_id, document_id),
  FOREIGN KEY (tenant_id, output_id) REFERENCES resources(tenant_id, id),
  FOREIGN KEY (tenant_id, shared_id) REFERENCES hubs(tenant_id, id),
  FOREIGN KEY (tenant_id, kb_id, kb_version) REFERENCES resource_versions(tenant_id, resource_id, version),
  FOREIGN KEY (tenant_id, kb_id, document_id, revision)
    REFERENCES document_versions(tenant_id, resource_id, document_id, revision)
) STRICT;

-- The owner's live ceilings apply even to versions already shared. Editors
-- can design narrower configurations, but cannot change these ceilings.
CREATE TABLE IF NOT EXISTS agent_limits (
  tenant_id TEXT NOT NULL,
  resource_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  lock_config INTEGER NOT NULL,
  allow_script INTEGER NOT NULL DEFAULT 1 CHECK(allow_script IN (0,1)),
  allow_read INTEGER NOT NULL,
  allow_model INTEGER NOT NULL,
  allow_file INTEGER NOT NULL,
  allow_app INTEGER NOT NULL,
  daily INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, resource_id) REFERENCES resources(tenant_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS daily_agent_runs ON agent_runs(tenant_id, agent_id, created_at);

-- Persist positions, not copies of document text or user queries.
CREATE TABLE IF NOT EXISTS artifact_citations (
  tenant_id TEXT NOT NULL,
  output_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  kb_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  offset INTEGER NOT NULL,
  length INTEGER NOT NULL,
  PRIMARY KEY(tenant_id, output_id, ordinal),
  FOREIGN KEY (tenant_id, output_id, kb_id, document_id)
    REFERENCES artifact_inputs(tenant_id, output_id, kb_id, document_id)
) STRICT;

-- A targeted, one-time copy offer. Both memberships must still be the
-- same ones that existed when the offer was made.
CREATE TABLE IF NOT EXISTS skill_offers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  hub_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  target_version INTEGER NOT NULL,
  skill_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  expires_at TEXT NOT NULL DEFAULT (datetime('now','+7 days')),
  FOREIGN KEY (tenant_id,hub_id,source_id) REFERENCES participation(tenant_id,hub_id,space_id),
  FOREIGN KEY (tenant_id,hub_id,target_id) REFERENCES participation(tenant_id,hub_id,space_id),
  FOREIGN KEY (tenant_id,skill_id,revision) REFERENCES skill_versions(tenant_id,skill_id,revision)
) STRICT;
CREATE INDEX IF NOT EXISTS skill_offers_target ON skill_offers(tenant_id,target_id);
CREATE INDEX IF NOT EXISTS skill_offers_source ON skill_offers(tenant_id,source_id);
CREATE TRIGGER IF NOT EXISTS cancel_skill_offers AFTER UPDATE OF enabled ON skills
WHEN NEW.enabled=0 BEGIN DELETE FROM skill_offers WHERE skill_id=NEW.id; END;
