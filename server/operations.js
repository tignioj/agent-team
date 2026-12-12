import { db, fail, route } from './core.js';
import { activeMember } from './resource-access.js';

const windowSize = 512;

function percentile(rows, key) {
  if (!rows.length) return null;
  const values = rows.map(row => row[key]).sort((a, b) => a - b);
  return Number(values[Math.ceil(.95 * values.length) - 1].toFixed(2));
}

function spaceHealth(req) {
  const { tenant_id: tenant } = req.user;
  const space_id = req.params.spaceId;
  if (!['owner','admin'].includes(activeMember(req.user, { space_id, shared_id: null })?.role)) {
    fail(403, '仅空间所有者和管理员可以查看空间运行概况');
  }
  const get = sql => db.prepare(sql).get({ tenant, space: space_id });
  const here = 'tenant_id=$tenant AND space_id=$space';
  const resources = 'r.tenant_id=$tenant AND r.space_id=$space AND r.deleted_at IS NULL';
  return {
    index: get(`SELECT count(*) FILTER (WHERE d.status='queued') AS queued,
      count(*) FILTER (WHERE d.status='failed' AND d.valid_until IS NULL) AS failed,
      count(*) FILTER (WHERE d.status='failed' AND d.valid_until IS NOT NULL) AS historical
      FROM document_versions d JOIN resources r ON r.id=d.resource_id
      WHERE ${resources} AND d.status IN ('queued','failed')`),
    agents: get(`SELECT count(*) FILTER (WHERE status='running') AS running,
      count(*) FILTER (WHERE status='failed' AND stopped_by IS NULL AND interrupted=0) AS failed,
      count(*) FILTER (WHERE interrupted=1) AS interrupted
      FROM agent_runs WHERE tenant_id=$tenant AND (space_id=$space OR source_id=$space)
        AND (created_at>=datetime('now','-1 day') OR status='running')`),
    tools: get(`SELECT count(*) FILTER (WHERE status='pending') AS pending,
      count(*) FILTER (WHERE status='uncertain' AND NOT EXISTS
        (SELECT 1 FROM tool_reconciliations WHERE call_id=tool_calls.id)) AS uncertain
      FROM tool_calls WHERE ${here} AND status IN ('pending','uncertain')`),
    connections: get(`SELECT count(*) AS expired FROM data_connections c JOIN resources r ON r.id=c.resource_id
      WHERE ${resources} AND c.disconnected=0 AND (c.expires_at IS NULL OR c.expires_at<=unixepoch('subsec')*1000)`),
    exports: get(`SELECT count(*) AS queued FROM exports WHERE ${here} AND status='queued'`),
    apps: get(`SELECT count(*) FILTER (WHERE state='active') AS active,
      count(*) FILTER (WHERE state='retired') AS retired FROM app_deployments WHERE ${here}`),
    sandboxes: get(`SELECT count(*) AS allocated FROM sandbox_instances WHERE ${here}`),
  };
}

export default function registerOperations(app) {
  // Never capture paths, arguments, user IDs or traces. Every tenant has an
  // independent bounded window. Neither the health check nor guest traffic
  // participates in the authenticated latency distribution.
  const windows = new Map();
  app.get('/healthz', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      db.prepare('SELECT 1 FROM tenants LIMIT 1').get();
      // An initialized database may not have its first tenant yet.
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });
  app.get('/api/spaces/:spaceId/health', route(spaceHealth, { deferred: true }));
  app.get('/api/operations', route(req => {
    if (!req.user.is_admin) fail(403, '仅企业管理员可查看接口运行指标');
    const rows = windows.get(req.user.tenant_id) ?? [];
    return { count: rows.length, limit: windowSize, p95_ms: percentile(rows, 'ms'),
      begin_p95_ms: percentile(rows, 'wait'), server_errors: rows.filter(row => row.error).length,
      busy: rows.filter(row => row.busy).length };
  }, { deferred: true }));
  app.use('/api', (req, res, next) => {
    const start = performance.now();
    res.once('finish', () => {
      const tenant = req.user?.tenant_id;
      if (!tenant) return;
      const rows = windows.get(tenant) ?? [];
      rows.push({ ms: performance.now()-start, wait: req.beginWait ?? 0,
        error: res.statusCode >= 500, busy: !!req.sqliteBusy });
      if (rows.length > windowSize) rows.shift();
      windows.delete(tenant);
      windows.set(tenant, rows);
      if (windows.size > 256) windows.delete(windows.keys().next().value);
    });
    next();
  });
}
