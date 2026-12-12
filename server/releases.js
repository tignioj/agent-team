import { checkVersion, db, fail, requiredText } from './core.js';
import { ownedResource, visibleResources } from './resource-access.js';
import { agentConfig, executionScope } from './agent-config.js';
import { indexStatus } from './document-access.js';

// Offer only existing grants under the same owner, hub, space and role. A
// release never edits an Agent configuration or widens its audience.
export function compatibleAgents(req) {
  const grant = db.prepare('SELECT * FROM grants WHERE id=? AND tenant_id=? AND active=1')
    .get(req.params.id, req.user.tenant_id);
  if (!grant) fail(404, '共享授权不存在或已撤回');
  const resource = ownedResource(req.user, grant.resource_id);
  if (resource.kind !== 'kb') fail(400, '仅知识库授权支持配套发布');
  const bindings = db.prepare(`SELECT g.id, g.version, g.resource_version, r.name, a.version AS agent_version,
      json_extract(src.value,'$.version') AS kb_version, json_extract(src.value,'$.mode') AS mode
    FROM grants g JOIN resources r ON r.id=g.resource_id
    JOIN agent_versions a ON a.resource_id=r.id, json_each(a.config,'$.sources') src
    WHERE g.tenant_id=? AND g.active=1 AND g.can_run=1 AND g.shared_id=? AND g.target_space_id IS ? AND g.role=?
      AND r.space_id=? AND r.kind='agent' AND r.deleted_at IS NULL
      AND json_extract(src.value,'$.id')=? AND coalesce(json_extract(src.value,'$.shared_id'),?)=?
      AND a.version<>g.resource_version ORDER BY r.name,a.version DESC`).all(
    resource.tenant_id, grant.shared_id, grant.target_space_id, grant.role,
    resource.space_id, resource.id, grant.shared_id, grant.shared_id);
  return bindings;
}

function verifyAudience(tenant, grant, config) {
  const identities = db.prepare(`SELECT m.space_id,m.user_id FROM members m
    JOIN users u ON u.id=m.user_id AND u.active=1
    JOIN participation p ON p.space_id=m.space_id AND p.tenant_id=m.tenant_id AND p.status='active'
    WHERE m.tenant_id=? AND p.hub_id=? AND (? IS NULL OR m.space_id=?) AND (?='all' OR m.role=?)`)
    .iterate(tenant, grant.shared_id, grant.target_space_id, grant.target_space_id, grant.role, grant.role);
  let checked = 0;
  for (const member of identities) {
    const user = { id: member.user_id, tenant_id: tenant };
    const path = { space_id: member.space_id, shared_id: grant.shared_id };
    const item = visibleResources(user, path, grant.resource_id)?.[0];
    if (item?.grant_id !== grant.id || !item.can_run) continue;
    try {
      const { index } = executionScope(user, path, item, config);
      if (index.gap === 'required') fail(409, '配套 Agent 的必需资料不可用，请先核对来源和版本');
      if (index.failed || index.queued) fail(409, '配套 Agent 的资料索引尚未就绪');
      checked++;
    } catch (err) {
      if (![403,404,424].includes(err.status)) throw err;
      fail(409, '部分目标成员缺少配套 Agent 所需的资料权限或运行条件，未切换版本');
    }
  }
  if (!checked) fail(409, '该 Agent 没有可通过本条授权运行的成员，无法验证配套发布');
  return checked;
}

// save() uses the ordinary grant writer, including its audit records and
// export invalidation. All versions and after-state checks share one transaction.
export function publishTogether(req, existing, save) {
  const { agent_updates: updates, ...body } = req.body;
  if (!existing || !Array.isArray(updates) || !updates.length || updates.length > 5) {
    fail(400, '请选择一至五条已有 Agent 授权');
  }
  const kb = ownedResource(req.user, existing.resource_id);
  if (kb.kind !== 'kb' || (Object.hasOwn(body,'target_space_id') && body.target_space_id !== existing.target_space_id)
    || (body.role ?? existing.role) !== existing.role) fail(400, '配套发布需要保留原知识库授权受众');
  const target = body.resource_version ?? existing.resource_version;
  const result = save(req, existing, body);
  const readiness = indexStatus({ tenant: kb.tenant_id, resource: kb.id, version: target, shared: 1 });
  if (readiness.failed || readiness.queued) fail(409, '请先完成目标知识库版本的索引');
  const changed = [];
  for (const update of updates) {
    const key = requiredText(update?.grant_id, 'Agent 授权');
    if (changed.some(item => item.id === key)) fail(400, '同一授权只能选择一个版本');
    const grant = db.prepare(`SELECT g.* FROM grants g JOIN resources r ON r.id=g.resource_id
      WHERE g.tenant_id=? AND g.id=? AND r.space_id=? AND r.kind='agent' AND r.deleted_at IS NULL
        AND g.shared_id=? AND g.target_space_id IS ? AND g.role=? AND g.active=1 AND g.can_run=1`)
      .get(kb.tenant_id, key, kb.space_id, existing.shared_id, existing.target_space_id, existing.role);
    if (!grant) fail(403, '只能选择相同来源空间和受众的有效 Agent 运行授权');
    checkVersion(grant, update.version);
    const version = update.resource_version;
    if (!Number.isSafeInteger(version) || version < 1 || version === grant.resource_version) fail(400, '请选择要切换的 Agent 版本');
    const config = agentConfig(req.user, grant.resource_id, version);
    if (!config?.sources.some(s => s.id === kb.id && s.version === target && (!s.shared_id || s.shared_id === existing.shared_id))) {
      fail(409, '所选 Agent 版本没有绑定目标知识库版本');
    }
    const updated = save(req, grant, { resource_version: version });
    const checked = verifyAudience(kb.tenant_id, grant, config);
    changed.push({ ...updated, resource_version: version, checked });
  }
  return { ...result, agent_updates: changed };
}
