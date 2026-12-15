import { audit, checkVersion, db, fail, id, requiredText, route } from './core.js';
import { readToken, sealToken } from './source-credentials.js';

// Deployment settings are only used by the optional legacy default model.
function deployedUrl(tenant) {
  if (tenant !== (process.env.AGENT_MODEL_TENANT_ID || process.env.OIDC_TENANT_ID)) return;
  const url = URL.parse(process.env.AGENT_MODEL_URL ?? '');
  if (!url || url.username || url.password) return;
  if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
}

function deployment(tenant) {
  const model = process.env.AGENT_MODEL_NAME;
  if (model && deployedUrl(tenant)) return { id: 'env', name: '部署默认模型', model };
}

function endpoint(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[?#\\\x00-\x1f\x7f]/.test(value)) return;
  if (!/^https?:\/\/[^/@\s]+(?:\/|$)/i.test(value.trim())) return;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port === '0' || url.href.length > 2048) return;
  return url.href;
}

// Distinct authenticated context from space data sources, including the
// tenant, immutable model entry id and complete destination URL.
function credential(row) {
  return { ...row, kind: 'tenant_model', space_id: null };
}

function lookup(tenant, key) {
  return db.prepare('SELECT * FROM tenant_models WHERE tenant_id=? AND id=?').get(tenant, key);
}

function problem(row) {
  if (!endpoint(row.url)) return '请更新模型接口地址';
  if (readToken(credential(row)) === undefined) return '请重新填写 API Key';
}

function summary({ id, name, model, version }) {
  return { id, name, model, version };
}

function catalog(tenant) {
  return db.prepare('SELECT * FROM tenant_models WHERE tenant_id=? ORDER BY name').all(tenant);
}

export function modelOptions(tenant) {
  const models = catalog(tenant).filter(row => row.enabled && !problem(row)).map(summary);
  const env = deployment(tenant);
  if (env) models.push(env);
  return models;
}

// A missing id on pre-catalog Agent versions always means the deployment
// model. Never redirect an existing Agent to the first available entry.
export function selectedModel(tenant, key = 'env') {
  if (key === 'env') return deployment(tenant);
  const row = lookup(tenant, key);
  if (row?.enabled && !problem(row)) return summary(row);
}

// Keep private fields out of execution scopes, run records and client views.
export function modelConnection(tenant, selected) {
  if (selected.id === 'env') {
    return { url: deployedUrl(tenant), token: process.env.AGENT_MODEL_KEY };
  }
  const row = lookup(tenant, selected.id);
  checkVersion(row, selected.version);
  const url = endpoint(row.url);
  const token = readToken(credential(row));
  if (!row.enabled || !url || token === undefined) fail(424, '所选模型不可用');
  return { url, token };
}

function list(req) {
  const tenant = req.user.tenant_id;
  const models = catalog(tenant).map(row => ({
    ...summary(row), url: row.url, has_key: row.token !== null, enabled: !!row.enabled, issue: problem(row),
  }));
  return { models, deployment: deployment(tenant) };
}

function change(req) {
  const tenant = req.user.tenant_id;
  const { modelId } = req.params;
  const previous = modelId && lookup(tenant, modelId);
  if (modelId && !previous) fail(404, '模型不存在');
  const { body } = req;
  if (previous) checkVersion(previous, body.version);
  const allowed = { POST: ['name', 'model', 'url', 'key'], PUT: ['version', 'name', 'model', 'url', 'key'],
    PATCH: ['version', 'enabled'], DELETE: ['version'] };
  if (Object.keys(body).some(k => !allowed[req.method].includes(k))) fail(400, '模型配置包含不支持的字段');
  const key = modelId ?? id();
  const version = (previous?.version ?? 0) + 1;
  const event = { target_id: key, version, detail: previous?.name };

  if (req.method === 'DELETE') {
    db.prepare('DELETE FROM tenant_models WHERE tenant_id=? AND id=?').run(tenant, key);
    audit(req, 'model.delete', event);
    return;
  }
  if (req.method === 'PATCH') {
    if (typeof body.enabled !== 'boolean') fail(400, '请选择模型状态');
    const issue = problem(previous);
    if (body.enabled && issue) fail(400, issue);
    db.prepare('UPDATE tenant_models SET enabled=?, version=? WHERE tenant_id=? AND id=?')
      .run(Number(body.enabled), version, tenant, key);
    audit(req, body.enabled ? 'model.enable' : 'model.disable', event);
    return { id: key, version };
  }

  const name = requiredText(body.name, '显示名称', 48);
  const model = requiredText(body.model, '模型标识', 160);
  if (/[\x00-\x1f\x7f]/.test(name + model)) fail(400, '模型名称或标识无效');
  if (name === '部署默认模型') fail(400, '该名称已为环境变量配置保留，请更换显示名称');
  const url = endpoint(body.url);
  if (!url) fail(400, '请填写完整的 HTTP 或 HTTPS 接口地址，不含账号、密码、查询参数或片段');
  if (db.prepare('SELECT 1 FROM tenant_models WHERE tenant_id=? AND name=? AND id<>?').get(tenant, name, key)) {
    fail(409, '企业内已有同名模型');
  }
  // Omission keeps an existing credential. An explicit empty string removes it.
  if (previous?.token && previous.url !== url && body.key === undefined) {
    fail(400, '更换接口地址时，请重新填写或移除 API Key');
  }
  const target = { id: key, tenant_id: tenant, url };
  const token = body.key === undefined ? previous?.token ?? null : sealToken(credential(target), body.key);
  if (previous) {
    db.prepare('UPDATE tenant_models SET name=?, model=?, url=?, token=?, version=? WHERE tenant_id=? AND id=?')
      .run(name, model, url, token, version, tenant, key);
  } else {
    db.prepare('INSERT INTO tenant_models(id,tenant_id,name,model,url,token) VALUES(?,?,?,?,?,?)')
      .run(key, tenant, name, model, url, token);
  }
  audit(req, previous ? 'model.update' : 'model.create', { ...event, detail: name });
  return { id: key, version };
}

export default function registerModels(app) {
  const admin = handler => route(req => {
    if (!req.user.is_admin) fail(403, '仅企业管理员可以管理模型');
    return handler(req);
  });
  app.get('/api/models', admin(list));
  app.post('/api/models', admin(change));
  app.put('/api/models/:modelId', admin(change));
  app.patch('/api/models/:modelId', admin(change));
  app.delete('/api/models/:modelId', admin(change));
}
