import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { upgradeSources } from './source-upgrade.js';
import { checkImportBindings, verifyImportCounts } from './import-history.js';
import { databasePath } from './database-path.js';

export { databasePath };
export const db = new DatabaseSync(databasePath);
db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');

export function initialize() {
  db.exec('BEGIN IMMEDIATE');
  try {
    const legacyConnections = db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'data_connections'
      AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'space_sources')`).get();
    for (const schema of ['core', 'spaces', 'resources', 'knowledge', 'agents', 'apps', 'connectors', 'oidc', 'sandbox', 'chats', 'conversations', 'tools']) {
      db.exec(readFileSync(new URL('./' + schema + '.sql', import.meta.url), 'utf8'));
    }
    // Upgrade existing phase-one databases atomically. Preserve legacy KB descriptions.
    function addColumn(table, column, declaration) {
      if (db.prepare('PRAGMA table_info(' + table + ')').all().some(c => c.name === column)) return false;
      db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + declaration);
      return true;
    }
    addColumn('resources', 'deleted_at', 'TEXT');
    addColumn('resources', 'evidence_digest', 'TEXT CHECK(evidence_digest IS NULL OR length(evidence_digest)=64)');
    addColumn('data_connections', 'required', 'INTEGER NOT NULL DEFAULT 1 CHECK(required IN (0,1))');
    addColumn('data_connections', 'policy_version', 'INTEGER NOT NULL DEFAULT 1');
    if (addColumn('document_versions', 'source_connection_id', 'TEXT REFERENCES data_connections(id)')) {
      verifyImportCounts(db);
      db.exec(`UPDATE document_versions AS d SET source_connection_id=i.connection_id
        FROM imported_documents i WHERE i.document_id=d.document_id
          AND i.tenant_id=d.tenant_id AND i.resource_id=d.resource_id`);
      checkImportBindings(db);
    }
    if (legacyConnections) upgradeSources();
    db.exec('CREATE INDEX IF NOT EXISTS local_resource_order ON resources(tenant_id,space_id,updated_at) WHERE deleted_at IS NULL');
    addColumn('spaces', 'recovery_by', 'TEXT REFERENCES users(id)');
    addColumn('drafts', 'resolution_note', 'TEXT');
    addColumn('drafts', 'resolved_at', 'TEXT');
    addColumn('drafts', 'result_version', 'INTEGER');
    addColumn('drafts', 'seen_version', 'INTEGER');
    addColumn('drafts', 'supersedes', 'TEXT REFERENCES drafts(id)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS draft_replacement ON drafts(supersedes) WHERE supersedes IS NOT NULL');
    db.exec('CREATE INDEX IF NOT EXISTS draft_inbox ON drafts(tenant_id,author_id,space_id,grant_id,resolved_at)');
    addColumn('members', 'agent_access', "TEXT NOT NULL DEFAULT 'inherit' CHECK (agent_access IN ('inherit','allow','deny'))");
    addColumn('agent_policies', 'daily_model_calls', 'INTEGER NOT NULL DEFAULT 20000 CHECK(daily_model_calls BETWEEN 1 AND 20000)');
    addColumn('agent_runs', 'stopped_by', 'TEXT REFERENCES users(id)');
    addColumn('agent_runs', 'interrupted', 'INTEGER NOT NULL DEFAULT 0 CHECK(interrupted IN (0,1))');
    addColumn('agent_runs', 'stage', "TEXT NOT NULL DEFAULT 'search'");
    addColumn('agent_runs', 'conversation_id', 'TEXT REFERENCES agent_conversations(id) ON DELETE SET NULL');
    addColumn('conversation_turns', 'turn_digest', 'TEXT CHECK(turn_digest IS NULL OR length(turn_digest)=64)');
    addColumn('agent_runs', 'tool_result_id', 'TEXT REFERENCES tool_calls(id)');
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS pending_tool_result ON agent_runs(tool_result_id) WHERE status='running' AND tool_result_id IS NOT NULL");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS pending_conversation ON agent_runs(conversation_id) WHERE status='running' AND conversation_id IS NOT NULL");
    addColumn('artifact_citations', 'cited', 'INTEGER CHECK(cited IN (0,1))');
    addColumn('chat_messages', 'reply_to', 'INTEGER REFERENCES chat_messages(id)');
    addColumn('chat_tasks', 'pilot', "TEXT NOT NULL DEFAULT ''");
    db.exec("CREATE INDEX IF NOT EXISTS tasks_by_pilot ON chat_tasks(chat_id,pilot) WHERE pilot<>''");
    addColumn('chat_task_events', 'return_category', `TEXT CHECK(return_category IS NULL OR
      (kind='return' AND return_category IN ('evidence','accuracy','coverage','version','format','other')))`);
    addColumn('chat_messages', 'lineage', "TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(lineage))");
    addColumn('agent_runs', 'use_sandbox', 'INTEGER NOT NULL DEFAULT 0 CHECK(use_sandbox IN (0,1))');
    addColumn('agent_runs', 'binding_trial', 'INTEGER NOT NULL DEFAULT 0 CHECK(binding_trial IN (0,1))');
    addColumn('agent_limits', 'allow_script', 'INTEGER NOT NULL DEFAULT 1 CHECK(allow_script IN (0,1))');
    if (addColumn('resource_versions', 'name', 'TEXT')) {
      db.exec('UPDATE resource_versions SET name = (SELECT name FROM resources WHERE id = resource_id)');
    }
    for (const table of ['resource_acl', 'grants']) {
      addColumn(table, 'can_run', 'INTEGER NOT NULL DEFAULT 0 CHECK (can_run IN (0,1))');
      for (const action of ['can_search', 'can_read']) {
        addColumn(table, action, 'INTEGER NOT NULL DEFAULT 1 CHECK (' + action + ' IN (0,1))');
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const id = randomUUID;
export function digest(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function requiredText(value, label, maxLength = 80) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || value.includes('\0')) {
    fail(400, label + '须为 1 至 ' + maxLength + ' 个字符');
  }
  return value.trim();
}

export function checkVersion(row, version) {
  if (!row || !Number.isSafeInteger(version) || row.version !== version) {
    fail(409, '数据已更新，请刷新后重试');
  }
}

export function audit(req, action, event = {}) {
  const executor = req.executor ?? (req.user.id ? 'member' : 'anonymous');
  db.prepare(`INSERT INTO audit_events
    (tenant_id,user_id,executor,action,result,space_id,shared_id,resource_id,version,target_id,detail)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    req.user.tenant_id, req.user.id ?? null, executor, action, event.result ?? 'allowed',
    event.space_id ?? null, event.shared_id ?? null, event.resource_id ?? null,
    event.version ?? null, event.target_id ?? null, event.detail ?? null,
  );
}

export function identify(req) {
  const token = req.headers.cookie?.match(/(?:^|;\s*)team_sid=([\da-f]{64})(?:;|$)/)?.[1];
  if (!token) return;
  req.sessionDigest = digest(token);
  return db.prepare(`SELECT u.id, u.tenant_id, u.name, u.email, u.is_admin, u.version
    FROM users u JOIN sessions s ON s.user_id=u.id
    WHERE s.digest=? AND s.expires_at>? AND u.active=1`).get(req.sessionDigest, Date.now());
}

// Only use verified tenant objects for the scope of a refused operation.
function logDenied(req, reason) {
  const source = req.method === 'GET' ? req.query : req.body;
  const spaceId = req.params.spaceId ?? source.space_id;
  const hubId = req.params.hubId ?? source.shared_id;
  const resourceId = req.route.path.startsWith('/api/resources/:id') ? req.params.id : null;
  function owned(table, key) {
    if (typeof key !== 'string') return null;
    return db.prepare('SELECT id FROM ' + table + ' WHERE tenant_id=? AND id=?')
      .get(req.user.tenant_id, key)?.id;
  }
  const action = req.route.path.replace(':decision', decisionLabel(req.params.decision));
  audit(req, req.method + ' ' + action, {
    result: 'denied', detail: reason, space_id: owned('spaces', spaceId),
    shared_id: owned('hubs', hubId), resource_id: owned('resources', resourceId),
  });
}

function decisionLabel(value) {
  return ['apply', 'invite', 'approve', 'reject', 'accept', 'decline', 'cancel', 'leave', 'remove']
    .includes(value) ? value : ':decision';
}

// Never hold a SQLite lock across I/O. An async endpoint must re-enter withSession
// after waiting and re-authorize its operations against the new snapshot.
export function withSession(req, handler, { publicAccess = false, optionalSession = false, deferred = false } = {}) {
  const started = performance.now();
  try {
    // Reserve the writer up front for user actions. Monitoring reads and
    // retryable queue checks can work from a single committed WAL snapshot.
    db.exec(deferred ? 'BEGIN DEFERRED' : 'BEGIN IMMEDIATE');
  } finally {
    req.beginWait = (req.beginWait ?? 0) + performance.now() - started;
  }
  try {
    if (!publicAccess) {
      const previous = req.user?.id;
      req.user = identify(req);
      if (!req.user && !optionalSession) fail(401, '请登录后继续');
      if ((previous && previous !== req.user?.id) ||
          (req.get('X-Acting-User') && req.get('X-Acting-User') !== req.user?.id)) {
        fail(401, '登录账号已切换，请刷新页面');
      }
    }
    const result = handler(req);
    if (result instanceof Promise) throw new Error('Async transaction handler');
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    if (req.user && [403, 404, 409, 429].includes(error.status)) logDenied(req, error.message);
    throw error;
  }
}

export function route(handler, options) {
  return (req, res) => {
    const result = withSession(req, handler, options);
    if (typeof result?.fileContent === 'string') {
      res.attachment(result.fileName).type('text/plain').send(result.fileContent);
    } else {
      res.json(result ?? { ok: true });
    }
  };
}
