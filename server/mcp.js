import { rateLimit } from 'express-rate-limit';
import { audit, db, digest, fail, requiredText, withSession } from './core.js';
import { search } from './knowledge.js';
import { getDocument, listDocuments } from './document-access.js';
import { requireResource } from './resource-access.js';
import { protocols } from './source-client.js';

function tool(name, description, field, maxLength) {
  return {
    name, description, annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object', required: [field], additionalProperties: false,
      properties: { [field]: { type: 'string', minLength: 1, maxLength } },
    },
  };
}

function dispatch(req, token, resource, path, user) {
  const { method, params = {}, id } = req.body;
  const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  const ok = result => ({ jsonrpc: '2.0', id, result });
  const canSearch = token.can_search && resource.can_search;
  const canRead = token.can_read && resource.can_read;
  const tools = [];
  if (canSearch) tools.push(tool('search', '检索知识库中的可见片段', 'q', 80));
  if (canRead) tools.push(tool('get_document', '按文档 ID 读取原文', 'id', 80));
  if (!tools.length) fail(403, '此令牌已无可用权限');
  if (method.startsWith('notifications/') && id === undefined) return null;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) fail(400, '缺少有效请求 ID');
  if (!params || typeof params !== 'object' || Array.isArray(params)) return error(-32602, '无效参数');

  const snapshot = {
    tenant: user.tenant_id, resource: resource.id, version: resource.version, shared: Number(!!path.shared_id),
  };
  const uri = docId => 'kb://' + resource.id + '/' + docId;
  const read = docId => {
    const doc = getDocument(snapshot, requiredText(docId, '文档 ID'), true);
    audit({ user }, 'document.read', { ...path, resource_id: resource.id, version: resource.version, target_id: doc.id });
    return doc;
  };
  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: protocols.includes(params.protocolVersion) ? params.protocolVersion : protocols[0],
        serverInfo: { name: 'agent-team-kb', title: token.name, version: '1.0' },
        capabilities: canRead ? { tools: {}, resources: {} } : { tools: {} },
      });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools });
    case 'tools/call': {
      if (!tools.some(t => t.name === params.name)) return error(-32602, '工具不可用');
      const args = params.arguments;
      if (!args || typeof args !== 'object' || Object.keys(args).length !== 1) return error(-32602, '无效工具参数');
      const data = params.name === 'search'
        ? search({ user, method: 'GET', params: { id: resource.id }, query: { ...path, q: args.q } })
        : read(args.id);
      return ok({ content: [{ type: 'text', text: JSON.stringify(data) }] });
    }
    case 'resources/list': {
      if (!canRead) fail(403, '没有原文权限');
      const cursor = params.cursor ?? '0';
      if (typeof cursor !== 'string' || !/^\d{1,9}$/.test(cursor)) return error(-32602, '分页参数无效');
      const start = Number(cursor);
      const all = listDocuments(snapshot);
      const resources = all.slice(start, start + 32).map(doc => ({
        name: doc.name, uri: uri(doc.id), mimeType: 'text/plain', size: doc.size,
      }));
      return ok({ resources, nextCursor: all.length > start + 32 ? String(start + 32) : undefined });
    }
    case 'resources/read': {
      if (!canRead) fail(403, '没有原文权限');
      if (typeof params.uri !== 'string' || !params.uri.startsWith(uri(''))) return error(-32002, '找不到资源');
      const doc = read(params.uri.slice(uri('').length));
      return ok({ contents: [{ uri: uri(doc.id), mimeType: 'text/plain', text: doc.content }] });
    }
    default: return error(-32601, '不支持此方法');
  }
}

// Stateless Streamable HTTP. An endpoint URL alone, a browser session or an
// arbitrary combination of space IDs never conveys API access.
function handle(req) {
  const bearer = /^Bearer ([a-f0-9]{64})$/i.exec(req.get('authorization') || '')?.[1];
  const token = bearer && db.prepare(`SELECT t.*, e.resource_id, e.shared_id, e.name
    FROM mcp_tokens t JOIN mcp_endpoints e ON e.id = t.endpoint_id
    JOIN users u ON u.id = t.user_id
    WHERE t.digest = ? AND e.id = ? AND t.expires_at > ? AND u.active = 1`)
    .get(digest(bearer), req.params.endpointId, Date.now());
  if (!token) fail(401, '需要有效的 MCP 个人令牌');
  const { method, id } = req.body;
  const version = req.get('MCP-Protocol-Version');
  if (version && !protocols.includes(version)) fail(400, '协议版本不受支持');
  if (req.body.jsonrpc !== '2.0' || typeof method !== 'string') fail(400, '需要 JSON-RPC 2.0 请求');
  const path = { space_id: token.space_id, shared_id: token.shared_id };
  const user = { id: token.user_id, tenant_id: token.tenant_id };
  const event = { ...path, resource_id: token.resource_id, target_id: token.endpoint_id };
  try {
    const resource = requireResource(user, path, token.resource_id);
    if (resource.kind !== 'kb' || resource.grant_id !== token.grant_id) fail(403, '授权已变更');
    event.version = resource.version;
    const result = dispatch(req, token, resource, path, user);
    audit({ user }, 'mcp.call', { ...event, result: result?.error ? 'denied' : 'allowed',
      detail: ['initialize', 'tools/list', 'tools/call', 'resources/list', 'resources/read', 'ping', 'notifications/initialized']
        .includes(method) ? method : 'unknown' });
    return { status: result ? 200 : 202, result };
  } catch (error) {
    if (![400, 403, 404].includes(error.status)) throw error;
    audit({ user }, 'mcp.call', { ...event, result: 'denied', detail: error.message });
    return { status: error.status === 403 ? 403 : 200, result: {
      jsonrpc: '2.0', id: typeof id === 'string' || Number.isSafeInteger(id) ? id : null,
      error: { code: error.status === 404 ? -32002 : -32602, message: error.message },
    } };
  }
}

export default function registerMcp(app) {
  const url = '/api/mcp/:endpointId';
  app.all(url, (req, res, next) => {
    const origin = req.get('origin');
    const protocol = process.env.SECURE_COOKIE === '1' ? 'https' : req.protocol;
    if (origin && origin !== protocol + '://' + req.get('host')) fail(403, '来源无效');
    if (req.method !== 'POST') return res.set('Allow', 'POST').status(405).end();
    next();
  });
  app.post(url, rateLimit({
    windowMs: 60_000, limit: 120, message: { error: 'MCP 请求过于频繁' },
  }), (req, res) => {
    const { status, result } = withSession(req, handle, { publicAccess: true });
    if (!result) return res.status(status).end();
    res.status(status).json(result);
  });
}
