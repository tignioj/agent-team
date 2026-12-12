CREATE TABLE IF NOT EXISTS agent_tools (
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  definition TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  version INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,space_id,tool_id),
  FOREIGN KEY (tenant_id,space_id) REFERENCES spaces(tenant_id,id)
) STRICT;

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_version INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  reviewer_id TEXT,
  tool_id TEXT NOT NULL,
  definition TEXT NOT NULL,
  tool_version INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('read','write')),
  status TEXT NOT NULL CHECK(status IN
    ('pending','running','completed','failed','uncertain','cancelled','rejected','expired')),
  arguments TEXT CHECK(arguments IS NULL OR json_valid(arguments)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(tenant_id,space_id,user_id,request_key),
  FOREIGN KEY (tenant_id,space_id) REFERENCES spaces(tenant_id,id),
  FOREIGN KEY (tenant_id,space_id,agent_id) REFERENCES resources(tenant_id,space_id,id),
  FOREIGN KEY (tenant_id,agent_id,agent_version) REFERENCES agent_versions(tenant_id,resource_id,version),
  FOREIGN KEY (tenant_id,user_id) REFERENCES users(tenant_id,id),
  FOREIGN KEY (tenant_id,reviewer_id) REFERENCES users(tenant_id,id)
) STRICT;
CREATE INDEX IF NOT EXISTS tool_calls_by_space ON tool_calls(tenant_id,space_id,created_at);
CREATE INDEX IF NOT EXISTS open_tool_calls ON tool_calls(status,created_at) WHERE status IN ('pending','running');

-- Human observation only, never an instruction to replay a provider call.
CREATE TABLE IF NOT EXISTS tool_reconciliations (
  call_id TEXT PRIMARY KEY REFERENCES tool_calls(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  outcome TEXT NOT NULL CHECK(outcome IN ('applied','absent')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
