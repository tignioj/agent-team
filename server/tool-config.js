import { db, digest, fail } from './core.js';
import { activeMember } from './resource-access.js';
import { parseTools } from './tool-definitions.js';

const identifier = value => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(value);

// A deployment definition is immutable from the UI. The digest includes
// endpoint, scope, mode, credential reference and all parameter constraints.
export function definitions(tenant, space) {
  const { tools: configured } = parseTools(process.env.AGENT_TOOLS || '[]');
  const tools = [];
  for (const { entry: e } of configured) {
    if (e.tenant_id !== tenant || e.space_id !== space) continue;
    const url = new URL(e.url);
    const roles = e.roles ?? ['owner','admin','editor'];
    const definition = digest(JSON.stringify(e));
    const state = db.prepare('SELECT definition,enabled,version FROM agent_tools WHERE tenant_id=? AND space_id=? AND tool_id=?')
      .get(tenant, space, e.id);
    const descriptor = { id: e.id, name: e.name ?? e.id,
      kind: e.kind, mode: e.mode, parameters: e.parameters ?? [], roles, allow_model: e.allow_model === true,
      definition, version: state?.version ?? 0, enabled: !!state?.enabled && state.definition === definition };
    tools.push({ url, tokenEnv: e.token_env, operation: e.operation, descriptor });
  }
  return tools;
}

export function selectable(user, path, config) {
  if (path.shared_id) return [];
  const role = activeMember(user, path)?.role;
  return definitions(user.tenant_id, path.space_id).filter(({ descriptor: d }) => d.enabled && d.roles.includes(role)
    && (!config || config.tools?.some(ref => ref.id === d.id && ref.definition === d.definition)));
}

export function validateTools(user, path, refs) {
  if (refs === undefined) return [];
  if (!Array.isArray(refs) || refs.length > 6 || new Set(refs.map(r => r?.id)).size !== refs.length ||
    refs.some(ref => !identifier(ref?.id) || typeof ref.definition !== 'string' ||
      Object.keys(ref).some(k => !['id', 'definition'].includes(k)))) fail(400, '最多绑定 6 个已启用的工具定义');
  const available = selectable(user, path);
  return refs.map(ref => {
    if (!available.some(({ descriptor: t }) => t.id === ref.id && t.definition === ref.definition)) fail(403, '工具未启用或定义已更改');
    return { id: ref.id, definition: ref.definition };
  });
}

// Short-lived private read results can be explicitly selected for one
// preview. They are never written to the history, audit log or artifacts.
const previews = new Map();
export function rememberResult(call, content) {
  if (Buffer.byteLength(content) > 16384) return false;
  if (previews.size >= 128) forgetResult(previews.keys().next().value);
  const timer = setTimeout(() => previews.delete(call.id), 300000);
  timer.unref();
  previews.set(call.id, { call, content, timer });
  return true;
}
export function forgetResult(key) {
  clearTimeout(previews.get(key)?.timer);
  previews.delete(key);
}
export function readResult(user, auth, key) {
  const entry = previews.get(key);
  const call = entry?.call;
  if (!call || call.tenant_id !== user.tenant_id || call.user_id !== user.id || auth.path.shared_id ||
      call.agent_id !== auth.resource.id || call.agent_version !== auth.resource.version ||
      call.space_id !== auth.path.space_id) fail(403, '工具结果已过期或不可访问');
  const tool = selectable(user, auth.path, auth.config).find(({ descriptor: t }) =>
    t.id === call.tool_id && t.definition === call.definition && t.version === call.tool_version);
  if (!tool || (auth.config.engine === 'model' && !tool.descriptor.allow_model)) fail(403, '无权使用此工具结果');
  const { id, definition, version, name } = tool.descriptor;
  return { name, content: entry.content, kind: 'tool', tool: { id, definition, version } };
}
