import { db, fail, requiredText, route } from './core.js';
import { activeMember, resourceLookup, visibleResources } from './resource-access.js';
import { assignments } from './chat-inbox.js';
import { pendingPlans } from './pending-plans.js';
import { pendingUpdates, updatePage } from './agent-updates.js';
import { indexStatus } from './document-access.js';

// Derive work from the records still authorized at read time. There is no
// separate notification feed that can outlive a grant or group membership.
function access(req) {
  const path = { space_id: req.params.spaceId, shared_id: null };
  const member = activeMember(req.user, path);
  if (!member) fail(403, '无法访问此工作台');
  const manager = ['admin','owner'].includes(member.role);
  return { user: req.user, path, manager, contributing: member.role !== 'viewer',
    agents: resourceLookup(req.user, path, 'agent') };
}

function* reviews({ user, path, manager }) {
  const seen = new Set();
  const rows = db.prepare(`SELECT d.resource_id,
      CASE WHEN r.space_id=$space AND d.status='pending' THEN NULL ELSE d.shared_id END AS shared_id
    FROM drafts d JOIN resources r ON r.id=d.resource_id
    WHERE d.tenant_id=$tenant AND r.deleted_at IS NULL AND (
      ($manager AND r.space_id=$space AND d.status='pending') OR
      (d.author_id=$user AND d.space_id=$space AND d.resolved_at IS NOT NULL AND
        (d.seen_version IS NULL OR d.seen_version<d.result_version)))
    ORDER BY coalesce(d.resolved_at,d.created_at) DESC,d.rowid DESC`)
    .iterate({ tenant: user.tenant_id, user: user.id, manager: Number(manager), space: path.space_id });
  for (const { resource_id, shared_id } of rows) {
    const key = resource_id + ':' + (shared_id ?? '');
    if (seen.has(key)) continue;
    seen.add(key);
    // Use the same effective grant, scope and document rules as the library.
    const item = visibleResources(user, { ...path, shared_id }, resource_id)?.[0];
    const count = shared_id ? item?.review_count : item?.pending_count;
    if (count) yield { kind: shared_id ? 'result' : 'review', id: resource_id, shared_id, count,
      name: item.name, version: item.version };
  }
}

function* operations({ user, path, manager }) {
  if (!manager) return;
  const calls = db.prepare(`SELECT count(*) FILTER (WHERE c.status='pending' AND c.created_at>datetime('now','-15 minutes')) AS pending,
    count(*) FILTER (WHERE c.status='uncertain' AND o.call_id IS NULL) AS uncertain
    FROM tool_calls c LEFT JOIN tool_reconciliations o ON o.call_id=c.id
    WHERE c.tenant_id=? AND c.space_id=? AND c.user_id<>? AND c.mode='write' AND c.status IN ('pending','uncertain')`)
    .get(user.tenant_id, path.space_id, user.id);
  if (calls.pending || calls.uncertain) yield { kind: 'tools', id: 'tools', ...calls };
  const libraries = resourceLookup(user, path, 'kb');
  function manageable(id) {
    const kb = libraries.get(id);
    return kb?.can_manage_connectors ? kb : null;
  }
  const connections = db.prepare(`SELECT c.id,c.resource_id,c.required,c.synced_at,c.expires_at,
      s.id AS source, s.name, s.ttl_minutes, c.source_ref<>CAST(s.version AS TEXT) OR length(s.token)=0 AS reauthorize,
      p.minutes,p.failures,p.next_at
    FROM data_connections c JOIN resources r ON r.id=c.resource_id
    LEFT JOIN space_sources s ON s.id=c.source_key AND s.space_id=r.space_id AND s.tenant_id=c.tenant_id
    LEFT JOIN source_schedules p ON p.connection_id=c.id
    WHERE c.tenant_id=? AND r.space_id=? AND r.deleted_at IS NULL AND c.disconnected=0
      AND (c.syncing_until IS NULL OR c.syncing_until<=?)
    ORDER BY c.required DESC,c.expires_at,c.id`).iterate(user.tenant_id, path.space_id, Date.now());
  for (const row of connections) {
    const state = !row.source || row.reauthorize ? 'credentials' : row.failures ? 'failed' :
      !row.synced_at ? 'new' : !row.expires_at || row.expires_at <= Date.now() ? 'expired' :
        row.minutes >= row.ttl_minutes || row.next_at >= row.expires_at ? 'gap' : null;
    if (!state) continue;
    const kb = manageable(row.resource_id);
    if (kb) yield { kind: 'source', id: row.id, name: row.name, library: kb.name, kb_id: kb.id,
      required: !!row.required, state };
  }
  const failed = db.prepare(`SELECT DISTINCT d.resource_id FROM document_versions d JOIN resources r ON r.id=d.resource_id
    WHERE d.tenant_id=? AND r.space_id=? AND r.deleted_at IS NULL AND d.valid_until IS NULL AND d.status='failed'
    ORDER BY d.resource_id`).iterate(user.tenant_id, path.space_id);
  for (const { resource_id } of failed) {
    const kb = manageable(resource_id);
    if (!kb) continue;
    const status = indexStatus({ tenant: user.tenant_id, resource: kb.id, version: kb.version, shared: 0 });
    if (status.failed) yield { kind: 'index', id: kb.id, name: kb.name, count: status.failed };
  }
}

function* notices(state) {
  if (!state.contributing) return;
  for (const plan of pendingPlans(state.user, state.path, state.agents)) yield { kind: 'plan', ...plan };
  yield* reviews(state);
  yield* operations(state);
}

function page(state, after, limit) {
  let cursor = after == null ? null : requiredText(after, '翻页位置', 180);
  const key = row => [row.kind, row.id, row.shared_id, row.version].join(':');
  const items = [];
  for (const item of notices(state)) {
    if (cursor) {
      if (key(item) === cursor) cursor = null;
      continue;
    }
    if (items.length === limit) return { items, next: key(items.at(-1)) };
    items.push(item);
  }
  if (cursor) fail(409, '提醒或权限有变动，请从首页重新查看');
  return { items, next: null };
}

function recent({ user, path, agents }) {
  const entries = [], seen = new Set();
  const runs = db.prepare(`SELECT agent_id,shared_id,output_id,created_at FROM agent_runs
    WHERE tenant_id=? AND space_id=? AND user_id=? AND status='completed' AND binding_trial=0
    ORDER BY rowid DESC LIMIT 40`).iterate(user.tenant_id, path.space_id, user.id);
  for (const run of runs) {
    for (const [id, shared_id] of [[run.output_id, null], [run.agent_id, run.shared_id]]) {
      if (!id) continue;
      const key = id + ':' + (shared_id ?? '');
      if (seen.has(key)) continue;
      seen.add(key);
      const item = !shared_id && run.agent_id === id ? agents.get(id)
        : visibleResources(user, { ...path, shared_id }, id)?.[0];
      if (!item || (item.kind === 'agent' && !item.can_run)) continue;
      entries.push({ id, shared_id, name: item.name, version: item.version, kind: item.kind, used_at: run.created_at });
      if (entries.length === 5) return entries;
    }
  }
  return entries;
}

export function workbench(req) {
  const state = access(req);
  const { user, path, contributing, agents } = state;
  const summary = req.query.summary === '1';
  if (!contributing && summary) return { attention: false };
  const tasks = [];
  if (contributing) {
    for (const job of assignments(req, path, 'all', agents)) {
      if (summary) return { attention: true };
      tasks.push(job);
      if (tasks.length > 5) break;
    }
  }
  if (summary) return { attention: notices(state).some(() => true) || pendingUpdates(user, path, agents).some(() => true) };
  return {
    tasks: tasks.slice(0, 5), more_tasks: tasks.length > 5, recent: recent(state),
    notifications: page(state, null, 6),
    updates: contributing ? updatePage(user, path, agents, null, 5) : null,
  };
}

export default function registerWorkbench(app) {
  const path = '/api/spaces/:spaceId/workbench';
  app.get(path, route(workbench));
  app.get(path + '/notifications', route(req => page(access(req), req.query.after, 20)));
}
