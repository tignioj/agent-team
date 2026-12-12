CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id),
  FOREIGN KEY (tenant_id, creator_id) REFERENCES users(tenant_id, id)
) STRICT;

CREATE TABLE IF NOT EXISTS chat_members (
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (chat_id, user_id),
  FOREIGN KEY (tenant_id, space_id, chat_id) REFERENCES chats(tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, space_id, user_id) REFERENCES members(tenant_id, space_id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS chats_by_member ON chat_members(tenant_id, space_id, user_id);

-- A departure invalidates in-flight runs and stale edits even after re-joining.
CREATE TRIGGER IF NOT EXISTS chat_member_departure BEFORE DELETE ON members
BEGIN
  UPDATE chats SET version=version+1 WHERE id IN (
    SELECT chat_id FROM chat_members WHERE space_id=OLD.space_id AND user_id=OLD.user_id
  );
END;

CREATE TABLE IF NOT EXISTS chat_agents (
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  PRIMARY KEY (chat_id, agent_id),
  FOREIGN KEY (tenant_id, space_id, chat_id) REFERENCES chats(tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, space_id, agent_id) REFERENCES resources(tenant_id, space_id, id)
) STRICT;

-- Only the space owner can lift a restriction. Removing and re-adding a
-- participant or an Agent must not silently restore that user's access.
CREATE TABLE IF NOT EXISTS chat_denials (
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (chat_id, agent_id, user_id),
  FOREIGN KEY (tenant_id, space_id, chat_id) REFERENCES chats(tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, space_id, agent_id) REFERENCES resources(tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
) STRICT;

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  content TEXT NOT NULL,
  run_id TEXT REFERENCES agent_runs(id),
  use_sandbox INTEGER NOT NULL DEFAULT 0 CHECK (use_sandbox IN (0,1)),
  reply INTEGER NOT NULL DEFAULT 0 CHECK (reply IN (0,1) AND (reply=0 OR run_id IS NOT NULL)),
  inputs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(inputs)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (tenant_id, space_id, chat_id) REFERENCES chats(tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS messages_by_chat ON chat_messages(chat_id, id);

CREATE TABLE IF NOT EXISTS chat_tasks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  title TEXT NOT NULL,
  pilot TEXT NOT NULL DEFAULT '',
  creator_id TEXT NOT NULL,
  assignee_id TEXT NOT NULL,
  reviewer_id TEXT,
  source_id INTEGER NOT NULL REFERENCES chat_messages(id),
  latest_id INTEGER NOT NULL REFERENCES chat_messages(id),
  steps TEXT NOT NULL CHECK(json_valid(steps)),
  step INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','active','running','review','done','cancelled')),
  running_id TEXT REFERENCES agent_runs(id),
  note TEXT NOT NULL DEFAULT '',
  note_source_id INTEGER REFERENCES chat_messages(id),
  version INTEGER NOT NULL DEFAULT 1,
  artifact_id TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id, space_id, chat_id) REFERENCES chats(tenant_id, space_id, id),
  FOREIGN KEY (tenant_id, creator_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, assignee_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, reviewer_id) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, space_id, artifact_id) REFERENCES resources(tenant_id, space_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS tasks_by_room ON chat_tasks(chat_id,updated_at);
CREATE INDEX IF NOT EXISTS open_tasks_by_room ON chat_tasks(chat_id,status,assignee_id,reviewer_id)
  WHERE status IN ('open','active','review');
CREATE INDEX IF NOT EXISTS tasks_running ON chat_tasks(running_id) WHERE running_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_by_artifact ON chat_tasks(tenant_id,artifact_id) WHERE artifact_id IS NOT NULL;

-- One event per committed task version. The referenced message is an access
-- guard, never a second copy of the question, answer, plan or review note.
CREATE TABLE IF NOT EXISTS chat_task_events (
  task_id TEXT NOT NULL REFERENCES chat_tasks(id),
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('create','assign','replan','start','advance','ready','failed','submit','return','approve','cancel')),
  step INTEGER NOT NULL CHECK(step BETWEEN 0 AND 4),
  planned INTEGER NOT NULL CHECK(planned BETWEEN 0 AND 4),
  message_id INTEGER NOT NULL REFERENCES chat_messages(id),
  actor_id TEXT REFERENCES users(id),
  run_id TEXT REFERENCES agent_runs(id),
  at_ms INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  PRIMARY KEY(task_id, version)
) STRICT;

-- A failed model request, a manual stop and a process restart all release a
-- running step via chat_task_failed. Record that transition in the same write.
CREATE TRIGGER IF NOT EXISTS chat_task_failure_history AFTER UPDATE OF running_id ON chat_tasks
WHEN OLD.running_id IS NOT NULL AND NEW.running_id IS NULL AND NEW.step=OLD.step
  AND NEW.status IN ('open','active')
BEGIN
  INSERT INTO chat_task_events(task_id,version,kind,step,planned,message_id,run_id)
    VALUES(NEW.id,NEW.version,'failed',NEW.step,json_array_length(NEW.steps),NEW.latest_id,OLD.running_id);
END;

-- Stop, restart, timeout and upstream errors all return the step to the
-- assignee. Failed steps are never replayed automatically.
CREATE TRIGGER IF NOT EXISTS chat_task_failed AFTER UPDATE OF status ON agent_runs
WHEN NEW.status='failed' AND OLD.status='running'
BEGIN
  UPDATE chat_tasks SET status=CASE WHEN step=0 THEN 'open' ELSE 'active' END,
    version=version+1, running_id=NULL,updated_at=CURRENT_TIMESTAMP WHERE running_id=NEW.id;
END;
