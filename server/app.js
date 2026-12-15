import express from 'express';
import { db, fail, identify, initialize, route } from './core.js';
import registerOperations from './operations.js';
import { isSqliteBusy } from './job-queue.js';
import registerWorkbench from './workbench.js';
import registerAccounts from './accounts.js';
import registerSpaces from './spaces.js';
import registerResources from './resources.js';
import registerAgents from './agents.js';
import registerModels from './models.js';
import registerChats from './chats.js';
import registerSandbox from './sandbox.js';
import registerApps from './apps.js';
import registerConnectors from './connectors.js';
import registerKnowledge from './knowledge.js';

function auditHistory(req) {
  const { space_id: spaceId, result, before } = req.query;
  const clauses = ['a.tenant_id=?'];
  const values = [req.user.tenant_id];
  if (!req.user.is_admin) {
    const manager = typeof spaceId === 'string' && db.prepare(`SELECT 1 FROM members
      WHERE tenant_id=? AND user_id=? AND space_id=? AND role IN ('owner','admin')`)
      .get(req.user.tenant_id, req.user.id, spaceId);
    if (!manager) fail(403, '仅管理员和所有者可以查看所管理空间的审计记录');
  }
  if (spaceId) {
    if (typeof spaceId !== 'string') fail(400, '空间参数无效');
    clauses.push(`(a.space_id=? OR r.space_id=? OR (a.action LIKE 'hub.%' AND h.host_space_id=?))`);
    values.push(spaceId, spaceId, spaceId);
  }
  if (result) {
    if (!['allowed', 'denied'].includes(result)) fail(400, '审计结果参数无效');
    clauses.push('a.result=?');
    values.push(result);
  }
  if (before) {
    if (!Number.isSafeInteger(Number(before))) fail(400, '分页参数无效');
    clauses.push('a.id<?');
    values.push(Number(before));
  }
  const events = db.prepare(`SELECT a.*, r.space_id AS source_space_id,
    u.name AS actor_name,s.name AS space_name,
    h.name AS shared_name,coalesce(v.name, r.name) AS resource_name,t.name AS target_name
    FROM audit_events a
    LEFT JOIN users u ON a.user_id=u.id AND u.tenant_id=a.tenant_id
    LEFT JOIN users t ON a.target_id=t.id AND t.tenant_id=a.tenant_id
    LEFT JOIN spaces s ON a.space_id=s.id AND s.tenant_id=a.tenant_id
    LEFT JOIN hubs h ON a.shared_id=h.id AND h.tenant_id=a.tenant_id
    LEFT JOIN resources r ON a.resource_id=r.id AND r.tenant_id=a.tenant_id
    LEFT JOIN resource_versions v ON v.tenant_id=a.tenant_id AND v.resource_id=a.resource_id AND v.version=a.version
    WHERE ${clauses.join(' AND ')} ORDER BY a.id DESC LIMIT 51`).all(...values);
  // A refused access attempt must not turn the audit log into a resource directory.
  for (const event of events) {
    if (!req.user.is_admin && event.result === 'denied' && event.source_space_id !== spaceId) {
      event.resource_id = null;
      event.resource_name = null;
      event.source_space_id = null;
    }
  }
  return { events: events.slice(0, 50), more: events.length > 50 };
}

export function createApp() {
  initialize();
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.get('/favicon.ico', (req, res) => res.status(204).end());
  app.use((req, res, next) => {
    res.set({
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(req.method)) {
      const origin = req.get('origin');
      if (req.get('sec-fetch-site') === 'cross-site' ||
          (origin && URL.parse(origin)?.host !== req.get('host'))) {
        fail(403, '请从本站提交请求');
      }
      if (!req.is('application/json')) fail(415, '请使用 JSON 请求');
    }
    next();
  });
  // Escaping a 512 KiB text file for JSON can more than double its wire size.
  const normalJson = express.json({ limit: '1mb' });
  const documentJson = express.json({ limit: '4mb' });
  app.use('/api', (req, res, next) => {
    const upload = /^\/resources\/[^/]+\/documents(?:\/[^/]+)?\/?$/.test(req.path);
    (upload ? documentJson : normalJson)(req, res, next);
  }, (req, res, next) => {
    req.body ??= {};
    if (Array.isArray(req.body)) fail(400, '请求体格式错误');
    next();
  });
  registerOperations(app);
  registerAccounts(app);
  registerSpaces(app);
  registerWorkbench(app);
  registerResources(app);
  registerKnowledge(app);
  registerAgents(app);
  registerModels(app);
  registerChats(app);
  registerSandbox(app);
  registerApps(app);
  registerConnectors(app);
  app.get('/api/audit', route(auditHistory));
  app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (isSqliteBusy(error)) {
      req.sqliteBusy = true;
      // A competing WAL writer can prevent BEGIN before authentication.
      // Attribute this sample only if a read-only session lookup still works.
      if (!req.user) {
        try { req.user = identify(req); } catch { /* unscoped; do not collect */ }
      }
      return res.status(503).json({ error: '数据库繁忙，请先核对操作结果再重试' });
    }
    const status = error.status ?? 500;
    if (status >= 500) console.error(error);
    let message = status < 500 ? error.message : '请求失败，请稍后再试';
    if (error.type === 'entity.parse.failed') message = 'JSON 格式错误';
    if (status === 413) message = '请求内容超出大小限制';
    res.status(status).json({ error: message });
  });
  return app;
}
