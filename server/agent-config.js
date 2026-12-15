import { audit, checkVersion, db, fail, id, requiredText, route } from './core.js';
import { activeMember, ownedResource, requireResource, visibleResources } from './resource-access.js';
import { connectedSandbox } from './sandbox.js';
import { indexStatus } from './document-access.js';
import { registerOffers } from './skill-offers.js';
import { selectable, validateTools } from './tool-config.js';
import { bindings, parameters, renderSkill } from '../shared/skills.ts';
import { parseAliases } from '../shared/search-aliases.ts';
import { limitDefaults, policyDefaults } from './agent-defaults.ts';
import { modelOptions, selectedModel } from './models.js';

const flags = ['enabled', 'allow_model', 'allow_file', 'allow_app'];
const ceilings = { daily: 10000, per_member: 10000, concurrent: 16, max_results: 12, daily_model_calls: 20000 };

function integer(value, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) fail(400, '请输入 1 到 ' + max + ' 之间的整数');
  return value;
}

function membership(req, roles) {
  const member = activeMember(req.user, { space_id: req.params.spaceId, shared_id: null });
  if (!member || (roles && !roles.includes(member.role))) fail(403, '没有该空间的管理权限');
  return member;
}

export function policy(tenant, space) {
  const row = db.prepare(`SELECT version, enabled, allow_model, allow_file, allow_app,
    daily, per_member, concurrent, max_results, daily_model_calls FROM agent_policies WHERE tenant_id=? AND space_id=?`).get(tenant, space);
  if (!row) return { ...policyDefaults };
  for (const flag of flags) row[flag] = !!row[flag];
  return row;
}

function setPolicy(req) {
  membership(req, ['owner']);
  const space = req.params.spaceId;
  const tenant = req.user.tenant_id;
  checkKeys(req.body, ['version', ...flags, ...Object.keys(ceilings)]);
  const current = policy(tenant, space);
  checkVersion(current, req.body.version);
  const next = { ...current, ...req.body };
  for (const key of flags) if (typeof next[key] !== 'boolean') fail(400, '权限开关无效');
  const counts = Object.entries(ceilings).map(([key, max]) => integer(next[key], max));
  db.prepare(`INSERT INTO agent_policies
    (tenant_id, space_id, version, enabled, allow_model, allow_file, allow_app, daily, per_member, concurrent, max_results, daily_model_calls)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (space_id) DO UPDATE SET version=excluded.version, enabled=excluded.enabled,
      allow_model=excluded.allow_model, allow_file=excluded.allow_file, allow_app=excluded.allow_app,
      daily=excluded.daily, per_member=excluded.per_member, concurrent=excluded.concurrent,
      max_results=excluded.max_results, daily_model_calls=excluded.daily_model_calls`)
    .run(tenant, space, current.version + 1, ...flags.map(k => Number(next[k])), ...counts);
  const result = policy(tenant, space);
  audit(req, 'agent.policy', { space_id: space, version: result.version,
    detail: Object.keys(current).filter(k => k !== 'version' && result[k] !== current[k])
      .map(k => k + '=' + result[k]).join(' · ') });
  return result;
}

const limitFlags = ['enabled', 'lock_config', 'allow_read', 'allow_model', 'allow_file', 'allow_app', 'allow_script'];

export function agentLimits(tenant, resourceId) {
  const row = db.prepare(`SELECT version, enabled, lock_config, allow_read, allow_model, allow_file, allow_app, allow_script, daily
    FROM agent_limits WHERE tenant_id=? AND resource_id=?`).get(tenant, resourceId);
  if (!row) return { ...limitDefaults };
  for (const key of limitFlags) row[key] = !!row[key];
  return row;
}

function setLimits(req) {
  const resource = ownedResource(req.user, req.params.id);
  if (resource.kind !== 'agent') fail(400, '请选择 Agent');
  const tenant = req.user.tenant_id;
  const current = agentLimits(tenant, resource.id);
  checkVersion(current, req.body.version);
  checkKeys(req.body, ['version', 'daily', ...limitFlags]);
  const next = { ...current, ...req.body };
  for (const key of limitFlags) if (typeof next[key] !== 'boolean') fail(400, '权限开关无效');
  db.prepare(`INSERT INTO agent_limits
    (tenant_id,resource_id,version,enabled,lock_config,allow_read,allow_model,allow_file,allow_app,allow_script,daily)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (resource_id) DO UPDATE SET
    version=excluded.version, enabled=excluded.enabled, lock_config=excluded.lock_config,
    allow_read=excluded.allow_read, allow_model=excluded.allow_model, allow_file=excluded.allow_file,
    allow_app=excluded.allow_app, allow_script=excluded.allow_script, daily=excluded.daily`)
    .run(tenant, resource.id, current.version + 1, ...limitFlags.map(k => Number(next[k])), integer(next.daily, ceilings.daily));
  audit(req, 'agent.limits', { space_id: resource.space_id, resource_id: resource.id, version: resource.version,
    detail: [...limitFlags, 'daily'].filter(k => next[k] !== current[k]).map(k => k + '=' + next[k]).join(' · ') });
  return agentLimits(tenant, resource.id);
}

export function usage(user, space) {
  return db.prepare(`SELECT count(*) FILTER (WHERE created_at>=date('now')) AS total,
    count(*) FILTER (WHERE user_id=? AND created_at>=date('now')) AS mine,
    count(*) FILTER (WHERE status='running' AND created_at>datetime('now','-2 minutes')) AS running
    FROM agent_runs WHERE tenant_id=? AND (space_id=? OR source_id=?) AND created_at>=datetime('now','start of day','-2 minutes')`)
    .get(user.id, user.tenant_id, space, space);
}

function listSkills(req) {
  const member = membership(req);
  const rows = db.prepare(`SELECT s.id, s.name, s.enabled, s.revision, s.version, v.format, v.created_at,
    v.instructions, u.name AS author FROM skills s JOIN skill_versions v ON v.skill_id=s.id AND v.revision=s.revision
    JOIN users u ON u.id=v.author_id WHERE s.tenant_id=? AND s.space_id=? ORDER BY s.name`)
    .all(req.user.tenant_id, req.params.spaceId);
  return rows.map(row => ({ ...row, enabled: !!row.enabled,
    instructions: member.role === 'viewer' ? undefined : row.instructions }));
}

function saveSkill(req) {
  membership(req, ['owner', 'admin']);
  const { params: { spaceId, skillId }, body, user } = req;
  const previous = skillId && db.prepare('SELECT * FROM skills WHERE id=? AND tenant_id=? AND space_id=?')
    .get(skillId, user.tenant_id, spaceId);
  if (skillId && !previous) fail(404, '技能不存在');
  if (previous) checkVersion(previous, body.version);
  const key = skillId || id();
  const version = (previous?.version ?? 0) + 1;
  const event = { space_id: spaceId, target_id: key, version };
  if (req.method === 'PATCH') {
    if (typeof body.enabled !== 'boolean') fail(400, '请选择技能状态');
    db.prepare('UPDATE skills SET enabled=?, version=? WHERE id=?').run(Number(body.enabled), version, key);
    audit(req, body.enabled ? 'skill.enable' : 'skill.disable', { ...event, detail: previous.name });
    return { id: key, version };
  }
  const name = previous?.name ?? requiredText(body.name, '技能名称', 48);
  const instructions = requiredText(body.instructions, '技能说明', 8000);
  if (parameters(instructions).length > 8) fail(400, '一个技能最多支持 8 个参数');
  if (!['extract', 'table', 'checklist'].includes(body.format)) fail(400, '请选择输出格式');
  const revision = (previous?.revision ?? 0) + 1;
  if (!previous) {
    if (db.prepare('SELECT 1 FROM skills WHERE space_id=? AND name=?').get(spaceId, name)) fail(409, '空间内已有同名技能');
    db.prepare('INSERT INTO skills(id, tenant_id, space_id, name) VALUES (?,?,?,?)')
      .run(key, user.tenant_id, spaceId, name);
  } else {
    db.prepare('UPDATE skills SET revision=?, version=? WHERE id=?').run(revision, version, key);
  }
  db.prepare(`INSERT INTO skill_versions(tenant_id, skill_id, revision, format, instructions, author_id)
    VALUES (?,?,?,?,?,?)`).run(user.tenant_id, key, revision, body.format, instructions, user.id);
  audit(req, previous ? 'skill.update' : 'skill.create', { ...event, detail: name + ' · v' + revision });
  return { id: key, version, revision };
}

export function getSkill(tenant, space, ref) {
  if (!ref) return null;
  const skill = db.prepare(`SELECT s.name, v.format, v.instructions FROM skills s
    JOIN skill_versions v ON v.skill_id=s.id AND v.revision=?
    WHERE s.tenant_id=? AND s.space_id=? AND s.id=? AND s.enabled=1`)
    .get(ref.revision, tenant, space, ref.id);
  if (!skill) fail(403, 'Agent 所需的技能不可用');
  return skill;
}

export function agentConfig(user, key, version) {
  const row = db.prepare('SELECT config FROM agent_versions WHERE tenant_id=? AND resource_id=? AND version=?')
    .get(user.tenant_id, key, version);
  return row ? JSON.parse(row.config) : null;
}

function checkKeys(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !allowed.includes(key))) fail(400, 'Agent 配置包含不支持的字段');
}

// For a published Agent every dependency must have its own grant in the selected hub.
// Never fall back to the source owner's or caller's other local memberships.
export function resolveSource(user, path, ref) {
  if (path.shared_id && ref.shared_id && path.shared_id !== ref.shared_id) fail(403, '知识库所属共享空间不匹配');
  const source = { space_id: path.space_id, shared_id: path.shared_id ?? ref.shared_id };
  const kb = requireResource(user, source, ref.id);
  if (kb.kind !== 'kb' || !kb.can_search || (ref.mode === 'read' && !kb.can_read)) {
    fail(403, '缺少所需的知识库检索或原文权限');
  }
  if (ref.version > kb.version || (source.shared_id && kb.version !== ref.version)) {
    fail(403, '没有绑定版本的知识库授权，请核对发布版本');
  }
  return { ...ref, path: source, space: kb.space_id, grant: kb.grant_id, can_read: kb.can_read };
}

function validateConfig(user, path, input, resourceId) {
  checkKeys(input, ['engine', 'model_id', 'instructions', 'sources', 'skill', 'skills', 'tools', 'outputs', 'max_results', 'search_mode', 'aliases']);
  let aliases;
  try { aliases = input.aliases === undefined ? [] : parseAliases(input.aliases); }
  catch (error) { fail(400, error.message); }
  if (input.search_mode !== undefined && !['exact', 'hybrid'].includes(input.search_mode)) fail(400, '检索方式无效');
  const { engine = 'local', instructions = '', outputs = [], sources } = input;
  if (!['local', 'model'].includes(engine)) fail(400, '执行引擎无效');
  if (input.model_id !== undefined) {
    if (engine !== 'model' || typeof input.model_id !== 'string') fail(400, '模型选择无效');
    if (!selectedModel(user.tenant_id, input.model_id)) fail(400, '请选择本企业已启用的模型');
  }
  if (typeof instructions !== 'string' || instructions.length > 4000 || instructions.includes('\0')) fail(400, '任务指令无效');
  if (!Array.isArray(outputs) || outputs.length > 2 || outputs.some(kind => !['file', 'app'].includes(kind))) {
    fail(400, '不支持该产物类型');
  }
  if (!Array.isArray(sources) || sources.length > 5) fail(400, '知识库配置无效，最多绑定 5 个');
  if (!sources.length) {
    if (!connectedSandbox(user.tenant_id, path.space_id)) fail(400, '请至少绑定一个知识库，或先接入沙箱');
    if (!agentLimits(user.tenant_id, resourceId).allow_script) fail(403, '此 Agent 已禁止执行脚本，请绑定知识库');
  }
  const refs = sources.map(item => {
    checkKeys(item, ['id', 'shared_id', 'version', 'mode']);
    const ref = { id: requiredText(item.id, '知识库'), version: integer(item.version, Number.MAX_SAFE_INTEGER),
      mode: item.mode ?? 'search', shared_id: item.shared_id == null ? null : requiredText(item.shared_id, '共享空间') };
    if (!['search', 'read'].includes(ref.mode)) fail(400, '知识库操作无效');
    resolveSource(user, path, ref);
    return ref;
  });
  if (new Set(refs.map(r => r.id)).size !== refs.length) fail(400, '同一知识库只能绑定一个版本和访问路径');
  if (input.skills !== undefined && (!Array.isArray(input.skills) || input.skill != null || input.skills.length > 4)) {
    fail(400, '请按顺序绑定最多 4 个技能');
  }
  const skills = bindings(input).map(ref => {
    checkKeys(ref, ['id', 'revision', 'params']);
    const binding = { id: requiredText(ref.id, '技能'), revision: integer(ref.revision, Number.MAX_SAFE_INTEGER) };
    const skill = getSkill(user.tenant_id, path.space_id, binding);
    try { renderSkill(skill.instructions, ref.params); }
    catch (err) { fail(400, err.message); }
    if (ref.params !== undefined) binding.params = ref.params;
    return binding;
  });
  if (new Set(skills.map(s => s.id)).size !== skills.length) fail(400, '同一技能只能绑定一次');
  const tools = validateTools(user, path, input.tools);
  return { engine, instructions, outputs: [...new Set(outputs)], sources: refs,
    ...(input.model_id && { model_id: input.model_id }),
    ...(aliases.length && { aliases }),
    ...(tools.length && { tools }),
    ...(input.skills ? { skills } : { skill: skills[0] ?? null }),
    ...(input.search_mode && { search_mode: input.search_mode }),
    max_results: integer(input.max_results ?? 5, ceilings.max_results) };
}

export function saveAgentVersion(user, path, resourceId, version, input) {
  const config = input === undefined ? agentConfig(user, resourceId, version - 1) : validateConfig(user, path, input, resourceId);
  if (config) db.prepare('INSERT INTO agent_versions(tenant_id, resource_id, version, config) VALUES (?,?,?,?)')
    .run(user.tenant_id, resourceId, version, JSON.stringify(config));
}

// The console checks the same policies as execution. Only show dependency
// names after resolving them in the current user's selected space and hub.
export function executionScope(user, path, resource, config) {
  const limits = agentLimits(user.tenant_id, resource.id);
  const spaces = [...new Set([path.space_id, resource.space_id])];
  const policies = spaces.map(space => policy(user.tenant_id, space));
  const caps = [...policies, limits];
  if (caps.some(p => !p.enabled)) fail(403, '空间所有者已暂停运行');
  if (!limits.allow_read && config.sources.some(s => s.mode === 'read')) fail(403, '当前策略不允许读取原文上下文');
  const skills = bindings(config).map(ref => {
    const row = getSkill(user.tenant_id, resource.space_id, ref);
    // Legacy single bindings without parameter values keep literal instructions.
    return { ...row, revision: ref.revision, instructions: ref.params ? renderSkill(row.instructions, ref.params) : row.instructions };
  });
  const skill = skills.length ? { ...skills.at(-1), instructions: skills.map(s => s.instructions).join('\n\n') } : null;
  const sources = config.sources.map(ref => resolveSource(user, path, ref));
  const index = { queued: 0, failed: 0 };
  for (const source of sources) {
    const status = indexStatus({ tenant: user.tenant_id, resource: source.id,
      version: source.version, shared: Number(!!source.path.shared_id) });
    index.queued += status.queued;
    index.failed += status.failed;
    if (status.gap && index.gap !== 'required') index.gap = status.gap;
  }
  let model;
  if (config.engine === 'model') {
    if (caps.some(p => !p.allow_model) || sources.some(s => !policy(user.tenant_id, s.space).allow_model)) {
      fail(403, '相关空间或 Agent 未允许模型处理数据');
    }
    model = selectedModel(user.tenant_id, config.model_id);
    if (!model) fail(424, config.model_id ? '所选模型不可用，请联系企业管理员或编辑 Agent 更换模型'
      : '企业模型服务尚未配置，请编辑 Agent 选择可用模型');
  }
  const outputs = config.outputs.filter(kind => caps.every(p => p['allow_' + kind]));
  const limit = Math.min(config.max_results, ...policies.map(p => p.max_results));
  const sandbox = !path.shared_id && limits.allow_script && connectedSandbox(user.tenant_id, path.space_id);
  if (!sources.length && !sandbox) fail(403, '此 Agent 需要本空间接入沙箱并允许执行脚本');
  return { limits, spaces, policies, skill, skills, sources, outputs, limit, sandbox, index, model };
}

export function agentDetails(user, path, resource, version) {
  const config = agentConfig(user, resource.id, version);
  const details = { agent: null, limits: resource.can_manage ? agentLimits(user.tenant_id, resource.id) : undefined };
  if (!config) return details;
  const options = { engine: config.engine, outputs: [], max_results: config.max_results, sources_count: config.sources.length };
  if (resource.can_configure) options.config = config;
  if (resource.can_run) {
    try {
      const scope = executionScope(user, path, resource, config);
      if (scope.model) options.model = scope.model;
      options.index = scope.index;
      options.search_mode = config.search_mode ?? 'exact';
      if (config.sources.length && config.search_mode === 'hybrid' && config.aliases?.length) options.has_aliases = true;
      options.max_results = scope.limit;
      options.outputs = scope.outputs;
      if (scope.sandbox) options.sandbox = scope.sandbox;
      if (!path.shared_id && config.tools?.length) options.tools = selectable(user, path, config).map(t => t.descriptor);
      options.sources = scope.sources.map(s => ({
        name: db.prepare('SELECT name FROM resource_versions WHERE tenant_id=? AND resource_id=? AND version=?')
          .get(user.tenant_id, s.id, s.version).name,
        mode: s.mode, version: s.version,
      }));
      if (!path.shared_id && scope.skill) {
        options.skills = scope.skills.map(({ name, revision }) => ({ name, revision }));
        options.skill = options.skills.at(-1);
      }
    } catch (error) {
      if (![403, 424].includes(error.status)) throw error;
      options.blocked = error.message;
    }
  } else if (details.limits && !details.limits.enabled) options.blocked = '空间所有者已暂停运行';
  return { ...details, agent: options };
}

function choices(req) {
  const member = membership(req);
  if (member.role === 'viewer') fail(403, '需要资源创建权限');
  const { user, params: { spaceId } } = req;
  const hubs = db.prepare(`SELECT h.id, h.name FROM hubs h JOIN participation p ON h.id=p.hub_id
    WHERE p.space_id=? AND p.status='active' AND h.dissolved_at IS NULL`).all(spaceId);
  const sources = [{ id: null, name: '本空间' }, ...hubs].flatMap(hub =>
    visibleResources(user, { space_id: spaceId, shared_id: hub.id }, null, '', 'kb')
      .filter(r => r.can_search)
      .map(({ id, name, version, can_read, space_name }) => ({
        id, name, version, can_read, space_name, shared_id: hub.id, hub: hub.name,
      })));
  const models = modelOptions(user.tenant_id);
  return { sources, skills: listSkills(req).filter(skill => skill.enabled), policy: policy(user.tenant_id, spaceId),
    tools: selectable(user, { space_id: spaceId, shared_id: null }).map(t => t.descriptor),
    models, model: models.length > 0, sandbox: connectedSandbox(user.tenant_id, spaceId) };
}

export default function registerAgentConfig(app) {
  const root = '/api/spaces/:spaceId';
  app.put('/api/resources/:id/agent-limits', route(setLimits));
  app.get(root + '/agent-options', route(choices));
  app.get(root + '/agent-policy', route(req => {
    membership(req);
    return { policy: policy(req.user.tenant_id, req.params.spaceId), usage: usage(req.user, req.params.spaceId) };
  }));
  app.put(root + '/agent-policy', route(setPolicy));
  registerOffers(app, root, saveSkill);
  app.get(root + '/skills', route(listSkills));
  app.get(root + '/skills/:skillId/versions', route(req => {
    membership(req, ['owner', 'admin', 'editor']);
    return db.prepare(`SELECT v.revision, v.instructions, v.format, v.created_at, u.name AS author
      FROM skill_versions v JOIN users u ON u.id=v.author_id JOIN skills s ON s.id=v.skill_id
      WHERE v.tenant_id=? AND s.space_id=? AND s.id=? ORDER BY v.revision DESC`)
      .all(req.user.tenant_id, req.params.spaceId, req.params.skillId);
  }));
  app.post(root + '/skills', route(saveSkill));
  app.put(root + '/skills/:skillId', route(saveSkill));
  app.patch(root + '/skills/:skillId', route(saveSkill));
}
