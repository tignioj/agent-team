import { validSchema } from '../shared/tool-contracts.ts';

const keys = new Set(['id', 'tenant_id', 'space_id', 'kind', 'mode', 'name', 'roles',
  'url', 'token_env', 'parameters', 'operation', 'allow_model']);
const identifier = value => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(value);
const label = value => typeof value === 'string' && value.trim() && value.length <= 80 &&
  value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value);

function problem(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return '工具定义必须是对象';
  if (Object.keys(entry).some(key => !keys.has(key))) return '存在未知字段，请检查角色、参数和凭据字段名';
  if (!label(entry.tenant_id) || !label(entry.space_id) || !identifier(entry.id)) return '企业、空间或工具 ID 无效';
  if (entry.name !== undefined && !label(entry.name)) return '工具名称无效';
  if (!['read', 'write'].includes(entry.mode) || !['api', 'mcp'].includes(entry.kind)) return '操作类型或读写模式无效';
  if (entry.kind === 'mcp' ? !identifier(entry.operation) : entry.operation !== undefined) return '仅 MCP 工具需要指定操作名';
  if (entry.allow_model !== undefined && (typeof entry.allow_model !== 'boolean' ||
      (entry.allow_model && entry.mode !== 'read'))) return '只有读取操作可允许模型处理结果，请使用布尔值';
  if (entry.parameters !== undefined && !validSchema(entry.parameters)) return '参数定义无效';
  if (entry.token_env !== undefined && (typeof entry.token_env !== 'string' ||
      !/^[A-Z_][A-Z0-9_]{0,95}$/.test(entry.token_env))) return '凭据环境变量名无效';
  const roles = entry.roles;
  if (roles !== undefined && (!Array.isArray(roles) || !roles.length || new Set(roles).size !== roles.length ||
      roles.some(role => !['owner','admin','editor'].includes(role)))) return '可用角色无效';
  const url = typeof entry.url === 'string' && URL.parse(entry.url);
  const local = url && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || (!local && url.protocol !== 'https:') || url.username || url.password || /[?#\s]/.test(entry.url)) {
    return '请使用无凭据、查询串和片段的 HTTPS 地址，回环地址可用 HTTP';
  }
}

// Used by the server and offline preflight. Never echo user-supplied keys,
// values, credentials or parser errors into diagnostics.
export function parseTools(text) {
  let entries;
  try { entries = JSON.parse(text); }
  catch { return { tools: [], errors: ['AGENT_TOOLS 需要有效的 JSON'] }; }
  if (!Array.isArray(entries) || entries.length > 256) {
    return { tools: [], errors: ['AGENT_TOOLS 需要最多 256 项的数组'] };
  }
  const identity = e => JSON.stringify([e?.tenant_id, e?.space_id, e?.id]);
  const counts = new Map();
  for (const entry of entries) {
    const key = identity(entry);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const tools = [], errors = [];
  for (const [index, entry] of entries.entries()) {
    const error = problem(entry) || (counts.get(identity(entry)) > 1 && '同一企业和空间内工具 ID 重复');
    if (error) errors.push('第 ' + (index + 1) + ' 项 · ' + error);
    else tools.push({ entry, index });
  }
  return { tools, errors };
}
