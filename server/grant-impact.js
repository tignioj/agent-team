import { db, requiredText } from './core.js';
import { ownedResource, visibleResources } from './resource-access.js';
import { agentConfig, executionScope } from './agent-config.js';
import { targets, grantDelta } from '../shared/access.ts';

function runnable(user, path, resource) {
  if (!resource?.can_run) return false;
  const config = agentConfig(user, resource.id, resource.version);
  if (!config) return false;
  try {
    executionScope(user, path, resource, config);
    return true;
  } catch (error) {
    if ([403, 404, 424].includes(error.status)) return false;
    throw error;
  }
}

// Compare the same active member in their local space and in the hub.
// No names, account identifiers or private configuration cross spaces.
function snapshot(member, hub, resource, grantId, dependencies) {
  const path = { space_id: member.space_id, shared_id: hub };
  const user = { id: member.user_id, tenant_id: resource.tenant_id };
  const direct = visibleResources(user, path, resource.id)?.[0];
  const state = { visible: !!direct, selected: direct?.grant_id === grantId,
    runnable: runnable(user, path, direct), agents: new Set(), artifacts: new Set(), downloads: new Set() };
  for (const { id, kind, space_id } of dependencies) {
    for (const shared_id of space_id === path.space_id ? [hub, null] : [hub]) {
      const source = { ...path, shared_id };
      const item = visibleResources(user, source, id)?.[0];
      if (!item) continue;
      const key = id + '/' + (shared_id ?? 'local');
      if (kind === 'agent') {
        if (runnable(user, source, item)) state.agents.add(key);
      } else {
        state.artifacts.add(key);
        if (item.can_download) state.downloads.add(key);
      }
    }
  }
  return state;
}

// saveGrant and retireGrant are synchronous SQLite-only changes. Simulate
// them inside the request transaction, including overlapping grant rules,
// and discard all side effects (drafts, exports, and audit events included).
export function previewGrant(req, existing, apply) {
  const resource = ownedResource(req.user, existing?.resource_id ?? req.params.id);
  const hub = requiredText(req.body.shared_id ?? existing?.shared_id, '共享空间');
  const dependencies = resource.kind !== 'kb' ? [] : db.prepare(`SELECT id, kind, space_id FROM resources
    WHERE tenant_id=? AND deleted_at IS NULL AND id IN (
      SELECT resource_id FROM agent_versions, json_each(config, '$.sources') src
      WHERE tenant_id=? AND json_extract(src.value,'$.id')=?
      UNION SELECT output_id FROM artifact_inputs WHERE tenant_id=? AND kb_id=?
    ) ORDER BY id LIMIT 65`).all(resource.tenant_id, resource.tenant_id, resource.id, resource.tenant_id, resource.id);
  const proposal = req.body.revoke === true && existing ? null : {
    target_space_id: Object.hasOwn(req.body, 'target_space_id') ? req.body.target_space_id : existing?.target_space_id,
    role: req.body.role ?? existing?.role ?? 'all',
  };
  const people = db.prepare(`SELECT m.user_id, m.space_id, m.role FROM participation p
    JOIN members m ON m.space_id=p.space_id AND m.tenant_id=p.tenant_id
    JOIN users u ON u.id=m.user_id AND u.active=1
    WHERE p.tenant_id=? AND p.hub_id=? AND p.status='active' ORDER BY m.space_id,m.user_id`)
    .all(resource.tenant_id, hub).filter(row => targets(existing, row) || targets(proposal, row));
  // Bound work while holding the write transaction. Label estimates in the UI.
  const candidates = dependencies.slice(0, 64);
  const sample = people.slice(0, Math.min(128, Math.floor(384 / (candidates.length + 1))));
  const inspect = id => sample.map(person => snapshot(person, hub, resource, id, candidates));
  const before = inspect(existing?.id ?? '');
  db.exec('SAVEPOINT grant_preview');
  try {
    const saved = apply();
    const after = inspect(saved?.id ?? existing.id);
    const pairs = before.map((from, i) => [from, after[i]]);
    const result = grantDelta(pairs);
    const affected = [];
    if (req.body.include_affected === true) {
      for (const { id, kind, space_id } of candidates) {
        if (space_id !== resource.space_id) continue;
        const keys = [id + '/' + hub, id + '/local'];
        const lost = ['agents', 'artifacts', 'downloads'].filter(field => pairs.some(([from, to]) =>
          keys.some(key => from[field].has(key) && !to[field].has(key))));
        if (!lost.length) continue;
        const item = visibleResources(req.user, { space_id, shared_id: null }, id)?.[0];
        if (item) affected.push({ kind, name: item.name, lost });
      }
    }
    return { ...result, audience: people.length, partial: sample.length < people.length || dependencies.length > candidates.length,
      ...(affected.length && { affected }), ...(saved?.agent_updates && { agent_updates: saved.agent_updates }) };
  } finally {
    db.exec('ROLLBACK TO grant_preview; RELEASE grant_preview');
  }
}
