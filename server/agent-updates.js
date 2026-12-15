import { audit, checkVersion, db, fail, requiredText, route } from './core.js';
import { activeMember, readVersion, recordVersion, requireResource, resourceLookup } from './resource-access.js';
import { agentConfig, saveAgentVersion } from './agent-config.js';
import { indexStatus, listDocuments } from './document-access.js';
import { pendingPlans } from './pending-plans.js';
import { selectedModel } from './models.js';

function local(req) {
  const path = { space_id: req.params.spaceId, shared_id: null };
  const member = activeMember(req.user, path);
  if (!member || member.role === 'viewer') fail(403, '没有本空间的 Agent 配置权限');
  return path;
}

function editable(resource) {
  if (resource.kind !== 'agent' || !resource.can_configure) fail(403, '无法更改该 Agent 的能力配置');
}

// The candidate is always derived from the stored configuration. A trial may
// only change a pinned version, never a grant path, access mode or capability.
// Re-evaluate the effective publication at preview, every model call and save.
export function updatedConfig(user, path, resource, config, updates) {
  editable(resource);
  if (path.shared_id || resource.space_id !== path.space_id) fail(403, '请在本地 Agent 所在空间更新');
  if (!Array.isArray(updates) || !updates.length || updates.length > 5) fail(400, '请选择需要更新的知识库');
  const sources = config.sources.slice();
  const seen = new Set();
  for (const change of updates) {
    const index = sources.findIndex(s => s.id === change?.id);
    if (index < 0 || seen.has(change.id) || Object.keys(change).some(k => !['id','version'].includes(k)) ||
        !Number.isSafeInteger(change.version) || change.version < 1 || sources[index].version === change.version) {
      fail(400, '请选择不重复的有效版本更新');
    }
    seen.add(change.id);
    const next = { ...sources[index], version: change.version };
    const library = requireResource(user, { ...path, shared_id: next.shared_id ?? null }, next.id);
    if (!library.can_search || (next.mode === 'read' && !library.can_read)) fail(403, '知识库授权不足');
    checkVersion(library, next.version);
    sources[index] = next;
  }
  return { ...config, sources };
}

// Cache by the configured sharing path, never by source space membership.
// Only the currently effective publication can contribute names or metadata.
function catalog(user, path) {
  const hubs = new Map(db.prepare(`SELECT h.id,h.name FROM hubs h JOIN participation p ON p.hub_id=h.id
    WHERE p.tenant_id=? AND p.space_id=? AND p.status='active' AND h.dissolved_at IS NULL`)
    .all(user.tenant_id, path.space_id).map(h => [h.id, h.name]));
  const libraries = new Map();
  return ref => {
    const hub = ref.shared_id ?? null;
    if (hub && !hubs.has(hub)) return null;
    if (!libraries.has(hub)) libraries.set(hub, resourceLookup(user, { ...path, shared_id: hub }, 'kb'));
    const row = libraries.get(hub).get(ref.id);
    if (!row?.can_search || (ref.mode === 'read' && !row.can_read)) return null;
    return { id: ref.id, name: row.name, hub: hubs.get(hub), shared_id: hub, mode: ref.mode,
      from: ref.version, to: row.version };
  };
}

function changes(resource, config, find) {
  const sources = config.sources.map(find);
  const updates = sources.filter(s => s && s.from !== s.to);
  const unavailable = sources.some(s => !s);
  return { id: resource.id, name: resource.name, version: resource.version, can_run: resource.can_run,
    engine: config.engine, updates, unavailable };
}

export function* pendingUpdates(user, path, agents) {
  const find = catalog(user, path);
  const configs = db.prepare(`SELECT v.resource_id,v.config FROM agent_versions v JOIN resources r
    ON r.id=v.resource_id AND r.version=v.version
    WHERE r.tenant_id=? AND r.space_id=? AND r.deleted_at IS NULL AND r.kind='agent'
    ORDER BY r.updated_at DESC, r.rowid DESC`).iterate(user.tenant_id, path.space_id);
  for (const row of configs) {
    const resource = agents.get(row.resource_id);
    if (!resource?.can_configure) continue;
    const item = changes(resource, JSON.parse(row.config), find);
    if (item.unavailable || item.updates.length) yield item;
  }
}

export function updatePage(user, path, agents, after, limit = 20) {
  let cursor = after == null ? null : requiredText(after, '翻页位置');
  const key = item => item.id + ':' + item.version;
  const items = [];
  for (const item of pendingUpdates(user, path, agents)) {
    if (cursor) {
      if (key(item) === cursor) cursor = null;
      continue;
    }
    if (items.length === limit) return { items, next: key(items.at(-1)) };
    items.push(item);
  }
  if (cursor) fail(409, '更新清单已变化，请从首页重新查看');
  return { items, next: null };
}

function list(req) {
  const path = local(req);
  const agents = resourceLookup(req.user, path, 'agent');
  return updatePage(req.user, path, agents, req.query.after);
}

function compare(user, update) {
  const snapshot = { tenant: user.tenant_id, resource: update.id, version: update.to, shared: Number(!!update.shared_id) };
  const current = listDocuments(snapshot);
  // A shared grant authorizes one version only. Never inspect the superseded
  // document list, even if this user also belongs to the publishing space.
  const old = new Map((update.shared_id ? [] : listDocuments({ ...snapshot, version: update.from })).map(d => [d.id, d]));
  const documents = [];
  for (const doc of current) {
    const previous = old.get(doc.id);
    old.delete(doc.id);
    if (previous?.revision === doc.revision) continue;
    documents.push({ name: doc.name, change: update.shared_id ? 'current' : previous ? 'changed' : 'added' });
  }
  for (const doc of old.values()) documents.push({ name: doc.name, change: 'removed' });
  return { ...update, index: indexStatus(snapshot), count: current.length,
    documents: documents.slice(0, 12), more: Math.max(0, documents.length - 12) };
}

function details(req) {
  const path = local(req);
  const { user } = req;
  const resource = requireResource(user, path, req.params.id);
  editable(resource);
  const config = agentConfig(user, resource.id, resource.version);
  if (!config) fail(409, 'Agent 尚未配置');
  const item = changes(resource, config, catalog(user, path));
  if (config.engine === 'model') item.model = selectedModel(user.tenant_id, config.model_id);
  const agents = resourceLookup(user, path, 'agent');
  const tasks = [];
  for (const task of pendingPlans(user, path, agents, resource.id)) {
    tasks.push(task);
    if (tasks.length > 10) break;
  }
  return { ...item, updates: item.updates.map(update => compare(user, update)), tasks: tasks.slice(0, 10),
    more_tasks: tasks.length > 10 };
}

function save(req) {
  const path = local(req);
  const { user, body } = req;
  if (body.confirm !== true || Object.keys(body).some(k => !['updates','version','confirm'].includes(k))) {
    fail(400, '请确认所选的版本更新');
  }
  const resource = requireResource(user, path, req.params.id);
  editable(resource);
  checkVersion(resource, body.version);
  const config = agentConfig(user, resource.id, resource.version);
  if (!config) fail(409, 'Agent 尚未配置');
  const next = updatedConfig(user, path, resource, config, body.updates);
  const content = readVersion(user, resource.id, resource.version);
  const result = recordVersion(user, resource.id, resource.version + 1, content);
  saveAgentVersion(user, path, resource.id, result.version, next);
  audit(req, 'agent.rebind', { ...path, resource_id: resource.id, version: result.version,
    detail: '更新 ' + body.updates.length + ' 个知识库绑定' });
  return result;
}

export default function registerAgentUpdates(app, runAgent) {
  const root = '/api/spaces/:spaceId/agent-updates';
  app.get(root, route(list));
  app.get(root + '/:id', route(details));
  app.put(root + '/:id', route(save));
  app.post(root + '/:id/preview', async (req, res) => {
    const { updates, version, q, task, confirm_model, model_version, ...extra } = req.body;
    if (!Array.isArray(updates) || Object.keys(extra).length) fail(400, '仅支持试问所选版本');
    req.body = { space_id: req.params.spaceId, version, q, task, confirm_model, model_version };
    res.json(await runAgent(req, { updates }));
  });
}
