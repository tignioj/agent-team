import { randomBytes } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { audit, checkVersion, db, digest, fail, id, requiredText, route, withSession } from './core.js';
import { context, requireResource, visibleResources } from './resource-access.js';
import { syncDocuments } from './knowledge.js';
import registerCatalog, { listSources, resolveSource } from './source-catalog.js';
import { checkSchedule, claimSource, runSource, schedule } from './source-sync.js';
import registerMcp from './mcp.js';
import { readView } from './revalidated-view.js';
import { sourceStatus } from '../shared/source-status.ts';

function access(req, manage = true) {
  const reading = ['GET', 'HEAD'].includes(req.method);
  const input = reading ? req.query : req.body;
  const path = context(input);
  const resource = requireResource(req.user, path, req.params.id);
  if (resource.kind !== 'kb') fail(400, '请选择知识库');
  if (manage && !resource.can_manage_connectors) fail(403, '仅有知识库读写权限的来源空间所有者或管理员可以管理数据源和 MCP 服务');
  if (!reading) checkVersion(resource, input.version);
  return { resource, path, event: { ...path, resource_id: resource.id, version: resource.version } };
}

// Separate the comparison value from the stored authentication digest.
// Two replacements can have the same millisecond expiration.
const tokenVersion = hash => hash ? digest('mcp-token-version-v1/' + hash) : null;

// Use the same authorized KB set for the space directory and the KB view.
// On shared paths a token is specific to both the caller's space and grant.
function endpointsFor(user, path, ids, manage, grantId = null) {
  return db.prepare(`SELECT e.id, e.resource_id, e.name, e.shared_id, h.name AS shared_name, t.expires_at, t.digest
    FROM mcp_endpoints e LEFT JOIN hubs h ON h.id = e.shared_id
    LEFT JOIN mcp_tokens t ON t.endpoint_id = e.id AND t.space_id = ? AND t.user_id = ? AND t.expires_at > ?
      AND t.grant_id IS ?
    WHERE e.tenant_id = ? AND e.resource_id IN (SELECT value FROM json_each(?)) AND (? OR e.shared_id IS ?)
    ORDER BY e.name`).all(path.space_id, user.id, Date.now(), grantId, user.tenant_id, ids, Number(manage), path.shared_id)
    .map(({ digest: hash, ...row }) => ({ ...row, token_version: tokenVersion(hash) }));
}

function management(user, path, libraries) {
  const ids = JSON.stringify(libraries.map(kb => kb.id));
  const sources = listSources(user, path.space_id);
  const byId = new Map(sources.map(s => [s.id, s]));
  const now = Date.now();
  const endpoints = endpointsFor(user, path, ids, true);
  const connections = db.prepare(`SELECT c.id, c.resource_id, source_key, source_ref, share, required, policy_version, synced_at, expires_at,
      s.id AS schedule_id, s.minutes, s.next_at, s.failures,
      syncing_until, (SELECT count(*) FROM imported_documents i
        WHERE i.connection_id = c.id AND i.retired = 0) AS document_count
    FROM data_connections c LEFT JOIN source_schedules s ON s.connection_id = c.id
    WHERE c.tenant_id = ? AND c.resource_id IN (SELECT value FROM json_each(?)) AND disconnected = 0`)
    .all(user.tenant_id, ids).map(row => {
      const { source_ref, ...item } = row;
      const source = byId.get(item.source_key);
      const state = sourceStatus(row, source, now);
      return { ...item, source_version: source?.version ?? null, required: !!item.required, available: state !== 'credentials', state };
    });
  const grants = db.prepare(`SELECT DISTINCT g.resource_id, g.shared_id, h.name AS shared_name
    FROM grants g JOIN hubs h ON h.id = g.shared_id JOIN participation p ON p.hub_id = g.shared_id
    WHERE g.tenant_id = ? AND g.resource_id IN (SELECT value FROM json_each(?)) AND g.active = 1
      AND p.space_id = ? AND p.status = 'active' AND h.dissolved_at IS NULL ORDER BY h.name`)
    .all(user.tenant_id, ids, path.space_id);
  return { sources, endpoints, connections, libraries: libraries.map(kb => ({
    id: kb.id, name: kb.name, version: kb.version, can_manage_connectors: kb.can_manage_connectors,
    can_read: kb.can_read, can_search: kb.can_search, grants: grants.filter(g => g.resource_id === kb.id),
  })) };
}

function spaceOverview(req, path) {
  const libraries = visibleResources(req.user, path, null, '', 'kb').filter(kb => kb.can_manage_connectors);
  return management(req.user, path, libraries);
}

function overview(req) {
  const { resource, path, event } = access(req, false);
  if (!resource.can_manage_connectors) {
    return { event, data: { endpoints: endpointsFor(req.user, path, JSON.stringify([resource.id]), false, resource.grant_id) } };
  }
  const { libraries, ...data } = management(req.user, path, [resource]);
  return { event, data: { ...data, grants: libraries[0].grants } };
}

// Credentials can change without revising a KB, its policy or its schedule.
// Older clients omit this field. A null revision identifies an orphaned binding.
function checkSourceVersion(req, version) {
  if (req.body.source_version !== undefined && req.body.source_version !== version) {
    fail(409, '数据源凭据已变化，请重新核对后操作');
  }
}

function createConnection(req) {
  const { resource, event } = access(req);
  const source = resolveSource(req.user.tenant_id, resource.space_id, req.body.source_key);
  checkSourceVersion(req, Number(source.ref));
  const share = req.body.share === true;
  const { required = true } = req.body;
  if (typeof required !== 'boolean') fail(400, '请选择是否为必需来源');
  if (share && !source.allow_share) fail(403, '此数据源仅供本空间使用');
  const connectionId = id();
  const result = db.prepare(`INSERT OR IGNORE INTO data_connections
    (id, tenant_id, resource_id, source_key, source_ref, share, required) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(connectionId, req.user.tenant_id, resource.id, source.id, source.ref, Number(share), Number(required));
  if (!result.changes) fail(409, '此数据源已接入');
  audit(req, 'source.create', { ...event, target_id: connectionId,
    detail: (share ? '可随知识库共享' : '仅本空间') + (required ? ' · 必需' : ' · 可选') });
  return { id: connectionId };
}

function connectionFor(req) {
  const { resource, event } = access(req);
  const connection = db.prepare(`SELECT c.*, s.version AS source_version FROM data_connections c
    LEFT JOIN space_sources s ON s.id = c.source_key AND s.tenant_id = c.tenant_id AND s.space_id = ?
    WHERE c.id = ? AND c.tenant_id = ? AND c.resource_id = ? AND c.disconnected = 0`)
    .get(resource.space_id, req.params.connectionId, req.user.tenant_id, resource.id);
  if (!connection) fail(404, '数据源未接入或已断开');
  checkSourceVersion(req, connection.source_version);
  return { resource, connection, event: { ...event, target_id: connection.id } };
}

function disconnect(req) {
  const { resource, connection, event } = connectionFor(req);
  const { schedule_id, policy_version } = req.body;
  if (schedule_id !== undefined) checkSchedule(connection, schedule_id);
  if (policy_version !== undefined) checkVersion({ version: connection.policy_version }, policy_version);
  const result = syncDocuments(req, resource, connection, []);
  db.prepare('UPDATE data_connections SET disconnected = 1, expires_at = 0 WHERE id = ?').run(connection.id);
  audit(req, 'source.disconnect', { ...event, version: result.version });
  return result;
}

function setRequirement(req) {
  const { connection, event } = connectionFor(req);
  const { required, policy_version } = req.body;
  if (typeof required !== 'boolean') fail(400, '请选择是否为必需来源');
  checkVersion({ version: connection.policy_version }, policy_version);
  db.prepare('UPDATE data_connections SET required=?, policy_version=policy_version+1 WHERE id=?')
    .run(Number(required), connection.id);
  audit(req, 'source.requirement', { ...event, detail: required ? '设为必需来源' : '设为可选来源' });
  return { required, policy_version: policy_version + 1 };
}

async function sync(req, res) {
  const authorize = operation => withSession(req, () => operation(connectionFor(req)));
  const job = authorize(state => claimSource(req, state));
  res.json(await runSource(job, authorize));
}

function publish(req) {
  const { resource, event } = access(req);
  const name = requiredText(req.body.name, '服务名称');
  const hub = req.body.hub_id == null ? null : requiredText(req.body.hub_id, '共享空间');
  if (hub && !db.prepare(`SELECT 1 FROM grants g JOIN participation p ON p.hub_id = g.shared_id
    JOIN hubs h ON h.id = g.shared_id WHERE g.tenant_id = ? AND g.resource_id = ? AND g.active = 1
    AND g.shared_id = ? AND p.space_id = ? AND p.status = 'active' AND h.dissolved_at IS NULL`)
    .get(req.user.tenant_id, resource.id, hub, resource.space_id)) fail(403, '请先向目标共享空间授权知识库');
  const endpointId = id();
  const result = db.prepare(`INSERT OR IGNORE INTO mcp_endpoints (id, tenant_id, resource_id, shared_id, name)
    VALUES (?, ?, ?, ?, ?)`).run(endpointId, req.user.tenant_id, resource.id, hub, name);
  if (!result.changes) fail(409, '此范围已有 MCP 服务');
  audit(req, 'mcp.create', { ...event, shared_id: hub, target_id: endpointId });
  return { id: endpointId };
}

function stop(req) {
  const { resource, event } = access(req);
  const endpoint = db.prepare(`DELETE FROM mcp_endpoints WHERE id = ? AND tenant_id = ? AND resource_id = ?
    RETURNING id, shared_id`).get(req.params.endpointId, req.user.tenant_id, resource.id);
  if (!endpoint) fail(404, '服务不存在');
  audit(req, 'mcp.stop', { ...event, shared_id: endpoint.shared_id, target_id: endpoint.id });
}

function token(req) {
  const { resource, path, event } = access(req, false);
  const target = req.params.endpointId;
  if (!db.prepare(`SELECT 1 FROM mcp_endpoints WHERE id = ? AND tenant_id = ? AND resource_id = ? AND shared_id IS ?`)
    .get(target, req.user.tenant_id, resource.id, path.shared_id)) fail(403, '当前路径无此服务');
  const now = Date.now();
  // Older clients only sent the KB version. The web app always sends the
  // observed token version, including null on first issue.
  if (req.body.token_version !== undefined) {
    const active = db.prepare(`SELECT digest FROM mcp_tokens
      WHERE tenant_id=? AND endpoint_id=? AND user_id=? AND space_id=? AND grant_id IS ? AND expires_at>?`)
      .get(req.user.tenant_id, target, req.user.id, path.space_id, resource.grant_id ?? null, now);
    if (tokenVersion(active?.digest) !== req.body.token_version) fail(409, '个人令牌已变化，请核对后重试');
  }
  db.prepare('DELETE FROM mcp_tokens WHERE (endpoint_id = ? AND user_id = ? AND space_id = ?) OR expires_at <= ?')
    .run(target, req.user.id, path.space_id, now);
  if (req.method === 'DELETE') {
    audit(req, 'mcp.revoke', { ...event, target_id: target });
    return;
  }
  const search = req.body.can_search === true;
  const read = req.body.can_read === true;
  if ((!search && !read) || (search && !resource.can_search) || (read && !resource.can_read)) {
    fail(403, '请选择已有的检索或原文读取权限');
  }
  const bearer = randomBytes(32).toString('hex');
  const hash = digest(bearer);
  const expires = now + 12 * 3600_000;
  db.prepare(`INSERT INTO mcp_tokens
    (digest, tenant_id, endpoint_id, user_id, space_id, grant_id, can_search, can_read, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(hash, req.user.tenant_id, target, req.user.id, path.space_id, resource.grant_id,
      Number(search), Number(read), expires);
  audit(req, 'mcp.issue', { ...event, target_id: target, detail: [search && 'search', read && 'get_document'].filter(Boolean).join(' + ') });
  return { token: bearer, expires_at: expires, token_version: tokenVersion(hash) };
}

export default function registerConnectors(app) {
  // A missing key after a restore must not leave cached content available.
  const live = db.prepare(`SELECT c.id, c.tenant_id, c.source_key, c.source_ref, r.space_id
    FROM data_connections c JOIN resources r ON r.id = c.resource_id
    WHERE c.disconnected = 0 AND (c.expires_at > ? OR EXISTS (SELECT 1 FROM source_schedules s WHERE s.connection_id = c.id))`).all(Date.now());
  for (const item of live) {
    try {
      resolveSource(item.tenant_id, item.space_id, item.source_key, item.source_ref);
    } catch (error) {
      if (error.status !== 403) throw error;
      db.prepare('UPDATE data_connections SET expires_at = 0 WHERE id = ?').run(item.id);
      db.prepare('DELETE FROM source_schedules WHERE connection_id = ?').run(item.id);
    }
  }
  registerCatalog(app, spaceOverview);
  const base = '/api/resources/:id/connectors';
  app.get(base, readView('source.services', overview));
  app.post(base, route(createConnection));
  app.put(base + '/:connectionId/requirement', route(setRequirement));
  app.post(base + '/:connectionId/sync', rateLimit({
    windowMs: 60_000, limit: 15, message: { error: '同步请求过于频繁' },
  }), sync);
  const plan = route(req => schedule(req, connectionFor(req)));
  app.put(base + '/:connectionId/schedule', plan);
  app.delete(base + '/:connectionId/schedule', plan);
  app.delete(base + '/:connectionId', route(disconnect));
  const servers = '/api/resources/:id/mcp';
  app.post(servers, route(publish));
  app.delete(servers + '/:endpointId', route(stop));
  app.post(servers + '/:endpointId/token', route(token));
  app.delete(servers + '/:endpointId/token', route(token));
  registerMcp(app);
}

export { startSourceSync } from './source-sync.js';
