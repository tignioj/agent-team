import { audit, checkVersion, db, digest, fail, id, requiredText, route } from './core.js';
import { activeMember, requireResource } from './resource-access.js';
import { readToken, sealToken } from './source-credentials.js';
import { parseSourceUrl } from './source-transport.js';
import { readView } from './revalidated-view.js';

function managementPath(req) {
  const path = { space_id: req.params.spaceId, shared_id: null };
  if (!['owner', 'admin'].includes(activeMember(req.user, path)?.role)) {
    fail(403, '仅空间所有者和管理员可以管理数据源和 MCP 服务');
  }
  return path;
}

function manager(handler) {
  return route(req => handler(req, managementPath(req)));
}

const inUse = `EXISTS (SELECT 1 FROM data_connections c JOIN resources r ON r.id = c.resource_id
  WHERE c.tenant_id = s.tenant_id AND c.source_key = s.id AND c.disconnected = 0
    AND r.space_id = s.space_id AND r.deleted_at IS NULL)`;

export function listSources(user, spaceId) {
  return db.prepare(`SELECT s.*, ${inUse} AS in_use FROM space_sources s
    WHERE s.tenant_id = ? AND s.space_id = ? ORDER BY s.name`).all(user.tenant_id, spaceId).map(row => {
    const needs_token = readToken(row) === undefined;
    return {
      id: row.id, name: row.name, kind: row.kind, origin: new URL(row.url).origin, version: row.version,
      ttl_minutes: row.ttl_minutes, allow_share: !!row.allow_share, in_use: !!row.in_use,
      has_token: !needs_token && row.token !== null, needs_token,
    };
  });
}

function sourceFor(tenant, spaceId, key) {
  if (typeof key !== 'string') fail(400, '请选择数据源');
  return db.prepare('SELECT * FROM space_sources WHERE tenant_id = ? AND space_id = ? AND id = ?')
    .get(tenant, spaceId, key);
}

export function resolveSource(tenant, spaceId, key, ref) {
  const row = sourceFor(tenant, spaceId, key);
  if (!row || (ref !== undefined && ref !== String(row.version))) fail(403, '数据源不可用或配置已变更');
  const token = readToken(row);
  if (token === undefined) fail(403, '请先在本空间更新数据源凭据');
  return {
    id: row.id, ref: String(row.version), kind: row.kind, url: new URL(row.url),
    ttl: row.ttl_minutes, allow_share: !!row.allow_share, token,
  };
}

function createSource(req, path) {
  const { name, kind, url, token = '', allow_share = false, ttl_minutes = 1440 } = req.body;
  if (Object.keys(req.body).some(k => !['name', 'kind', 'url', 'token', 'allow_share', 'ttl_minutes'].includes(k))) {
    fail(400, '数据源配置包含不支持的字段');
  }
  if (!['api', 'mcp'].includes(kind)) fail(400, '请选择 API 或 MCP 数据源');
  if (!Number.isSafeInteger(ttl_minutes) || ttl_minutes < 1 || ttl_minutes > 10080) fail(400, '有效期须为 1 至 10080 分钟的整数');
  if (typeof allow_share !== 'boolean') fail(400, '请选择有效的共享范围');
  const source = {
    tenant_id: req.user.tenant_id, space_id: path.space_id, id: id(), name: requiredText(name, '数据源名称'),
    kind, url: parseSourceUrl(url).href, ttl_minutes, allow_share: Number(allow_share),
  };
  const result = db.prepare(`INSERT INTO space_sources (tenant_id, space_id, id, name, kind, url, ttl_minutes, allow_share, token)
    VALUES ($tenant_id, $space_id, $id, $name, $kind, $url, $ttl_minutes, $allow_share, $token)
    ON CONFLICT(tenant_id, space_id, name) DO NOTHING`).run({ ...source, token: sealToken(source, token) });
  if (!result.changes) fail(409, '本空间已有同名数据源');
  audit(req, 'source.register', { ...path, target_id: source.id, detail: kind.toUpperCase() });
  return { id: source.id, version: 1 };
}

// A rotation invalidates every binding and removes every plan. Include the
// plan identity, even when the replacement uses the same interval. Normal
// polling, leases and successful syncs must not invalidate a confirmation.
function activeBindings(tenant, spaceId, sourceId) {
  return db.prepare(`SELECT c.source_key, c.id, c.resource_id, r.name, c.policy_version, p.id AS schedule_id
    FROM space_sources s JOIN data_connections c ON c.tenant_id=s.tenant_id AND c.source_key=s.id
    JOIN resources r ON r.tenant_id=s.tenant_id AND r.id=c.resource_id AND r.space_id=s.space_id
    LEFT JOIN source_schedules p ON p.connection_id=c.id
    WHERE s.tenant_id=? AND s.space_id=? AND c.disconnected=0 AND r.deleted_at IS NULL
      ${sourceId ? 'AND s.id=?' : ''} ORDER BY c.id`).all(tenant, spaceId, ...(sourceId ? [sourceId] : []));
}

const bindingsVersion = (id, rows) => digest(JSON.stringify([id, rows]));

function withImpact(tenant, spaceId, data) {
  const visible = new Set(data.libraries.map(kb => kb.id));
  const grouped = Map.groupBy(activeBindings(tenant, spaceId), row => row.source_key);
  for (const source of data.sources) {
    const rows = grouped.get(source.id) ?? [];
    source.bindings_version = rows.every(row => visible.has(row.resource_id)) ? bindingsVersion(source.id, rows) : null;
  }
  return data;
}

function changeSource(req, path) {
  const tenant = req.user.tenant_id;
  const source = sourceFor(tenant, path.space_id, req.params.sourceId);
  if (!source) fail(404, '本空间未接入该数据源');
  checkVersion(source, req.body.version);
  const bindings = activeBindings(tenant, path.space_id, source.id);
  const event = { ...path, target_id: source.id, detail: source.kind.toUpperCase() };
  if (req.method === 'DELETE') {
    if (bindings.length) fail(409, '请先从所有知识库断开该数据源');
    db.prepare('DELETE FROM space_sources WHERE id = ?').run(source.id);
    audit(req, 'source.remove', event);
    return;
  }
  if (Object.keys(req.body).some(k => !['version', 'token', 'bindings_version'].includes(k))) fail(400, '只能更新数据源凭据');
  for (const binding of bindings) {
    if (!requireResource(req.user, path, binding.resource_id).can_manage_connectors) {
      fail(403, '更新凭据需要对所有已绑定的知识库具有管理权限');
    }
  }
  if (req.body.bindings_version !== undefined && req.body.bindings_version !== bindingsVersion(source.id, bindings)) {
    fail(409, '绑定或定时计划已变化，请重新核对更新凭据的影响范围');
  }
  const token = sealToken(source, req.body.token);
  const version = source.version + 1;
  db.prepare('UPDATE space_sources SET token = ?, version = ? WHERE id = ?').run(token, version, source.id);
  for (const binding of bindings) {
    db.prepare('DELETE FROM source_schedules WHERE connection_id = ?').run(binding.id);
    db.prepare(`UPDATE data_connections SET source_ref = ?, expires_at = 0, sync_id = NULL, syncing_until = NULL
      WHERE id = ?`).run(String(version), binding.id);
  }
  audit(req, 'source.credential', event);
  return { version };
}

export default function registerCatalog(app, overview) {
  const path = '/api/spaces/:spaceId/sources';
  app.get(path, readView('source.list', req => {
    const event = managementPath(req);
    return { event, data: withImpact(req.user.tenant_id, event.space_id, overview(req, event)) };
  }));
  app.post(path, manager(createSource));
  app.put(path + '/:sourceId', manager(changeSource));
  app.delete(path + '/:sourceId', manager(changeSource));
}
