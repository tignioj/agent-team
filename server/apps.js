import { audit, db, digest, fail, id, requiredText, route, withSession } from './core.js';
import { activeMember, context, readVersion, requestedVersion, requireInputs, requireResource, visibleResources } from './resource-access.js';
import runtime from './app-runtime.js';

const spaceLimit = 4;
const platformLimit = 24;
const runningQueries = new Map();

function authorize(req, manage = false) {
  const read = req.method === 'GET' || req.method === 'HEAD';
  const input = read ? req.query : req.body;
  const path = context(input);
  const resource = requireResource(req.user, path, req.params.id);
  if (resource.kind !== 'app') fail(400, '请选择动态应用');
  if (manage && !resource.can_manage) fail(403, '仅来源空间所有者可管理部署');
  const version = read ? requestedVersion(path, resource, input) : input.version;
  if (!Number.isSafeInteger(version) || version <= 0) fail(400, '请选择有效的应用版本');
  if (version !== resource.version) {
    if (path.shared_id) fail(403, '无权访问此应用版本');
    requireInputs(req.user, path, resource.id, version);
  }
  const active = db.prepare(`SELECT * FROM app_deployments WHERE tenant_id=? AND resource_id=? AND state='active'`)
    .get(req.user.tenant_id, resource.id);
  if (manage && (active?.id ?? null) !== (input.deployment_id ?? null)) fail(409, '部署已更新，请刷新后重试');
  return { resource, active, event: { ...path, resource_id: resource.id, version } };
}

function status(req) {
  const { resource, event, active } = authorize(req);
  // Local readers can select historical versions. Never disclose a different
  // deployment through a version-pinned shared publication.
  const deployment = active && (!event.shared_id || active.version === event.version)
    ? { version: active.version, created_at: active.created_at } : null;
  if (deployment && resource.can_manage) Object.assign(deployment, { id: active.id, image: active.image });
  return { enabled: process.env.APP_DOCKER === '1', deployment, limit: spaceLimit };
}

function requireDocker() {
  if (process.env.APP_DOCKER !== '1') fail(424, '应用部署服务未启用');
}

function reserve(req) {
  const { resource, event, active } = authorize(req, true);
  const content = readVersion(req.user, resource.id, event.version);
  if (!content.trim()) fail(400, '请先为应用添加数据');
  requireDocker();
  // Allow exactly one additional staging slot for a replacement at capacity.
  const stats = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE space_id = ?) AS local,
    count(*) FILTER (WHERE space_id = ? AND state = 'staged') AS staging FROM app_deployments`)
    .get(resource.space_id, resource.space_id);
  if (stats.staging) fail(409, '本空间有应用正在部署，请稍后再试');
  if (stats.local >= spaceLimit + Number(!!active) || stats.total >= platformLimit + Number(!!active)) {
    fail(429, '部署配额已满，请先停止其他应用');
  }
  const token = id();
  db.prepare(`INSERT INTO app_deployments(id, tenant_id, space_id, resource_id, version, state)
    VALUES (?, ?, ?, ?, ?, 'staged')`).run(token, req.user.tenant_id, resource.space_id, resource.id, event.version);
  const action = active && active.version > event.version ? 'app.rollback' : 'app.deploy';
  return { token, action, event, hash: digest(content) };
}

function retire(token) {
  db.prepare("UPDATE app_deployments SET state='retired' WHERE id=?").run(token);
}

async function cleanup(token) {
  try {
    await runtime.remove(token);
    db.prepare("DELETE FROM app_deployments WHERE id=? AND state='retired'").run(token);
    return true;
  } catch {
    // The gateway already rejected traffic. Keep the slot until removal succeeds.
    return false;
  }
}

async function deploy(req, res) {
  const { token, action, event, hash } = withSession(req, reserve);
  const user = req.user;
  let old;
  try {
    const image = await runtime.start(token, hash);
    old = withSession(req, () => {
      const { active } = authorize(req, true);
      if (active) retire(active.id);
      const result = db.prepare(`UPDATE app_deployments SET state='active', image=? WHERE id=? AND state='staged'`)
        .run(image, token);
      if (!result.changes) fail(409, '部署任务已失效，请重试');
      audit(req, action, { ...event, target_id: token, detail: image });
      return active;
    });
  } catch (error) {
    retire(token);
    audit({ user }, action, { ...event, target_id: token, result: 'denied',
      detail: error.status === 424 ? '容器启动失败' : '部署已取消' });
    await cleanup(token);
    throw error;
  }
  const pending = !!old && !await cleanup(old.id);
  res.json({ version: event.version, cleanup_pending: pending });
}

// A revoked source can hide a derived app even from its space owner. Keep a
// separate deployment handle so they can reclaim its slot without reading it.
function ownerPath(req) {
  const path = { space_id: req.params.spaceId, shared_id: null };
  if (activeMember(req.user, path)?.role !== 'owner') fail(403, '仅来源空间所有者可管理部署');
  return path;
}

function deployments(req) {
  const path = ownerPath(req);
  const rows = db.prepare(`SELECT * FROM app_deployments WHERE tenant_id=? AND space_id=? ORDER BY created_at DESC`)
    .all(req.user.tenant_id, path.space_id);
  const items = rows.map(({ id, state, resource_id, version, created_at }) => {
    const visible = visibleResources(req.user, path, resource_id)?.[0];
    return { id, state, created_at, ...(visible ? { name: visible.name, version } : {}) };
  });
  return { items, enabled: process.env.APP_DOCKER === '1', limit: spaceLimit };
}

async function stop(req, res) {
  const token = withSession(req, () => {
    const path = ownerPath(req);
    const active = db.prepare(`SELECT * FROM app_deployments WHERE tenant_id=? AND space_id=? AND id=? AND state='active'`)
      .get(req.user.tenant_id, path.space_id, req.params.deploymentId);
    if (!active) fail(409, '应用部署已变更');
    requireDocker();
    retire(active.id);
    audit(req, 'app.stop', { ...path, resource_id: active.resource_id, version: active.version, target_id: active.id });
    return active.id;
  });
  res.json({ cleanup_pending: !await cleanup(token) });
}

function currentApp(req) {
  const { event, active } = authorize(req);
  if (active?.version !== event.version) fail(409, '此版本尚未部署或已停止');
  requireDocker();
  return { event, token: active.id };
}

async function query(req, res) {
  const { token, input } = withSession(req, () => {
    const { token, event } = currentApp(req);
    const { q = '', offset = 0, section = 0, view = 'text', column = -1, sort = -1, descending = false } = req.body;
    if (![section, offset].every(x => Number.isSafeInteger(x) && x >= 0 && x <= 65536) ||
        !['text', 'table'].includes(view) || typeof descending !== 'boolean' ||
        ![column, sort].every(x => Number.isSafeInteger(x) && x >= -1 && x < 16)) {
      fail(400, '无效的筛选参数');
    }
    const total = [...runningQueries.values()].reduce((sum, count) => sum + count, 0);
    if ((runningQueries.get(token) ?? 0) >= 2 || total >= 8) fail(429, '应用繁忙，请稍后重试');
    const content = readVersion(req.user, event.resource_id, event.version);
    return { token, input: { content, q: q === '' ? '' : requiredText(q, '关键词', 120),
      offset, section, view, column, sort, descending } };
  });
  runningQueries.set(token, (runningQueries.get(token) ?? 0) + 1);
  try {
    const result = await runtime.query(token, input);
    withSession(req, () => {
      const current = currentApp(req);
      if (current.token !== token) fail(409, '应用已切换版本，请重新查询');
      if (input.view === 'table' && !result.columns) fail(400, '表格不可用或列号无效');
      audit(req, 'app.query', { ...current.event, target_id: token, detail: input.view === 'table' ? '数据看板' : '全文查询' });
    });
    res.json(result);
  } finally {
    const count = runningQueries.get(token) - 1;
    if (count) runningQueries.set(token, count);
    else runningQueries.delete(token);
  }
}

// Recover interrupted publishes and removals after a restart.
let reaping = false;
async function reap() {
  if (reaping || process.env.APP_DOCKER !== '1') return;
  reaping = true;
  try {
    db.prepare(`UPDATE app_deployments SET state='retired'
      WHERE state='staged' AND created_at < datetime('now', '-2 minutes')`).run();
    for (const row of db.prepare("SELECT id FROM app_deployments WHERE state='retired'").all()) {
      await cleanup(row.id);
    }
  } finally {
    reaping = false;
  }
}

export default function registerApps(app) {
  app.get('/api/resources/:id/deployment', route(status));
  app.post('/api/resources/:id/deployment', deploy);
  app.get('/api/spaces/:spaceId/deployments', route(deployments));
  app.delete('/api/spaces/:spaceId/deployments/:deploymentId', stop);
  app.post('/api/resources/:id/app-query', query);
  if (process.env.APP_DOCKER === '1') {
    setInterval(() => reap().catch(() => console.error('应用清理失败')), 60000).unref();
  }
}
