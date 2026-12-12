import { closeSync, openSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// Only named, successful events go into the checklist. Audit detail, names,
// credentials, tool arguments and request bodies never belong in the output.
const categories = {
  identities: ['tenant.create','invite.accept','user.enable','user.disable','admin.accept','oidc.link','oidc.provision'],
  access: ['space.create','transfer.accept','member.add','member.role','member.remove','member.leave',
    'hub.create','hub.approve','hub.accept','hub.dissolve','hub.leave','hub.remove','resource.acl',
    'grant.create','grant.update','grant.revoke','chat.create','chat.update','chat.access','chat.transfer'],
  content: ['resource.create','resource.update','kb.delete','document.create','document.update',
    'document.remove','draft.approve','agent.rebind','chat.task','conversation.delete','memory.change'],
  execution: ['agent.policy','agent.limits','tool.configure','sandbox.configure','app.deploy','app.rollback','app.stop',
    'source.register','source.remove','source.create','source.disconnect','source.sync','source.requirement',
    'source.credential','source.schedule','source.unschedule','mcp.create','mcp.stop','skill.enable','skill.disable'],
};
const category = new Map(Object.entries(categories).flatMap(([key, actions]) => actions.map(action => [action, key])));

function checkpoint(db) {
  const older = db.prepare('SELECT max(id) AS last, count(*) AS n FROM prior.audit_events').get();
  if (!older.n) throw new Error('原快照没有可用于核对的审计记录');
  const tail = db.prepare('SELECT max(id) AS last, count(*) AS n FROM recent.audit_events WHERE id>?').get(older.last);
  const prefix = db.prepare('SELECT count(*) AS n FROM recent.audit_events WHERE id<=?').get(older.last);
  // IDs alone are local to a database. Match the complete immutable prefix,
  // including gaps and nulls, to reject reversed, unrelated or forked copies.
  const different = db.prepare(`SELECT 1 FROM prior.audit_events a LEFT JOIN recent.audit_events b ON b.id=a.id
    WHERE b.id IS NULL OR (a.tenant_id,a.user_id,a.executor,a.action,a.result,a.space_id,a.shared_id,
      a.resource_id,a.version,a.target_id,a.detail,a.created_at) IS NOT
      (b.tenant_id,b.user_id,b.executor,b.action,b.result,b.space_id,b.shared_id,
       b.resource_id,b.version,b.target_id,b.detail,b.created_at) LIMIT 1`).get();
  if (prefix.n !== older.n || different) throw new Error('审计历史不一致，请核对备份来源与先后顺序');
  if (db.prepare("SELECT 1 FROM recent.audit_events WHERE id>? AND action='database.restore'").get(older.last)) {
    throw new Error('两份快照之间发生过恢复，请使用同一条恢复前历史上的快照');
  }
  return { backup_event: older.last, latest_event: tail.last ?? older.last, additional_events: tail.n };
}

// A backup can contain an in-flight write even when its audit tail is empty.
// Include changed outcomes and later writes that the restored DB cannot know.
function* writes(db) {
  const current = db.prepare("SELECT 1 FROM recent.sqlite_schema WHERE name='tool_calls'").get();
  const previous = db.prepare("SELECT 1 FROM prior.sqlite_schema WHERE name='tool_calls'").get();
  if (previous && (!current || db.prepare(`SELECT 1 FROM prior.tool_calls b LEFT JOIN recent.tool_calls t ON b.id=t.id
      WHERE b.mode='write' AND (t.id IS NULL OR t.mode<>'write' OR t.tenant_id<>b.tenant_id OR t.space_id<>b.space_id)
      LIMIT 1`).get())) throw new Error('较新快照中的工具写入历史不完整');
  if (!current) return;
  const before = previous ? `SELECT t.id,t.status,o.outcome FROM prior.tool_calls t
    LEFT JOIN prior.tool_reconciliations o ON o.call_id=t.id WHERE t.mode='write'`
    : 'SELECT NULL AS id,NULL AS status,NULL AS outcome WHERE 0';
  yield* db.prepare(`WITH original AS (${before})
    SELECT t.tenant_id,t.space_id,t.id AS call_id,b.status AS backup_status,t.status AS latest_status,
      o.outcome AS latest_outcome
    FROM recent.tool_calls t LEFT JOIN original b ON b.id=t.id
    LEFT JOIN recent.tool_reconciliations o ON o.call_id=t.id
    WHERE t.mode='write' AND (b.status='running' OR (b.status='uncertain' AND b.outcome IS NULL)
      OR (t.status IN ('completed','uncertain','running') AND (b.status IS NOT t.status OR b.outcome IS NOT o.outcome)))
    ORDER BY t.rowid`).iterate();
}

// Both inputs are verified scratch copies. Publish the optional JSONL file
// only after the entire comparison succeeds, via the same no-clobber path
// as backup and restore. Never build an unbounded event list in memory.
export function reviewSnapshots(earlier, later, report) {
  const db = new DatabaseSync(':memory:');
  let output;
  try {
    db.prepare('ATTACH DATABASE ? AS prior').run(earlier);
    db.prepare('ATTACH DATABASE ? AS recent').run(later);
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    const range = checkpoint(db);
    const counts = { identities: 0, access: 0, content: 0, execution: 0, external_writes: 0 };
    if (report) output = openSync(report, 'wx', 0o600);
    const record = (kind, row) => {
      counts[kind]++;
      if (output !== undefined) writeFileSync(output, JSON.stringify({ kind, ...row }) + '\n');
    };
    const events = db.prepare(`SELECT id AS event_id,tenant_id,user_id AS actor_id,action,space_id,shared_id,resource_id,target_id,version,created_at
      FROM recent.audit_events WHERE id>? AND result='allowed' ORDER BY id`);
    for (const event of events.iterate(range.backup_event)) {
      const kind = category.get(event.action);
      if (kind) record(kind, event);
    }
    for (const row of writes(db)) record('external_writes', row);
    return { ...range, counts, details: !!report };
  } finally {
    if (output !== undefined) closeSync(output);
    db.close();
  }
}
