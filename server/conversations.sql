-- Opt-in, private, version-scoped history. Usage records remain content-free.
CREATE TABLE IF NOT EXISTS agent_conversations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  shared_id TEXT,
  agent_id TEXT NOT NULL,
  agent_version INTEGER NOT NULL,
  title TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id),
  FOREIGN KEY (tenant_id, shared_id) REFERENCES hubs(tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id, agent_version) REFERENCES agent_versions(tenant_id, resource_id, version)
) STRICT;
CREATE INDEX IF NOT EXISTS conversations_for_agent ON agent_conversations(tenant_id,user_id,space_id,agent_id,agent_version,shared_id);

CREATE TABLE IF NOT EXISTS conversation_turns (
  conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  run_id TEXT NOT NULL UNIQUE REFERENCES agent_runs(id),
  question TEXT NOT NULL,
  keywords TEXT NOT NULL,
  answer TEXT NOT NULL,
  evidence TEXT NOT NULL CHECK(json_valid(evidence)),
  turn_digest TEXT CHECK(turn_digest IS NULL OR length(turn_digest)=64),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (conversation_id, ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS agent_memories (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('personal','space')),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS memory_scope ON agent_memories(tenant_id,space_id,scope,user_id);
