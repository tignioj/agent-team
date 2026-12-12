import { db, fail, route } from './core.js';
import { context, requireResource } from './resource-access.js';
import { agentConfig, executionScope } from './agent-config.js';
import { updatedConfig } from './agent-updates.js';
import { captureInputs, resolveInputs } from './evidence.js';
import { selectable } from './tool-config.js';

// Keep only the authorization inputs for transient previews. Never store the
// answer, prompt, attachment, tool response, file or document contents here.
const guards = new Map();

function forget(key) {
  clearTimeout(guards.get(key)?.timer);
  guards.delete(key);
}

export function rememberPreview(run, result) {
  if (run.check || result.conversation || (!result.references.length && !result.file)) return;
  const tool = run.personal?.documents.find(doc => doc.kind === 'tool')?.tool;
  const duration = tool ? 300000 : 600000;
  if (guards.size >= 512) forget(guards.keys().next().value);
  const timer = setTimeout(() => forget(run.key), duration);
  timer.unref();
  const refs = result.references.filter(ref => !ref.extra);
  guards.set(run.key, {
    timer, until: Date.now() + duration, actor: run.user.id, tenant: run.user.tenant_id,
    agent: run.resource.id, version: run.resource.version, grant: run.resource.grant_id, path: run.path, updates: run.updates,
    inputs: captureInputs(refs, run.config), readable: refs.map(ref => ref.can_read),
    memories: run.personal?.memory_refs ?? [], tool, sandbox: run.sandbox?.version,
  });
  result.preview_ms = duration;
}

export default function registerPreviews(app) {
  app.get('/api/resources/:id/runs/:runId/preview', route(req => {
    const guard = guards.get(req.params.runId);
    const { user } = req;
    const path = context(req.query);
    const invalid = () => fail(403, '预览已过期或相关权限已变更');
    if (!guard || guard.until <= Date.now() || guard.tenant !== user.tenant_id || guard.actor !== user.id ||
        guard.agent !== req.params.id || guard.path.space_id !== path.space_id || guard.path.shared_id !== path.shared_id) invalid();
    const resource = requireResource(user, path, guard.agent);
    if (!resource.can_run || resource.version !== guard.version || resource.grant_id !== guard.grant) invalid();
    const stored = agentConfig(user, resource.id, resource.version);
    const config = guard.updates ? updatedConfig(user, path, resource, stored, guard.updates) : stored;
    const scope = executionScope(user, path, resource, config);
    const inputs = resolveInputs(user, path, guard.inputs);
    if (inputs.some((ref, i) => guard.readable[i] && !ref.can_read)) invalid();
    if (guard.sandbox && (guard.sandbox !== scope.sandbox?.version ||
      inputs.some(ref => !requireResource(user, path, ref.kb_id).can_download))) invalid();
    if (guard.memories.some(ref => !db.prepare(`SELECT 1 FROM agent_memories WHERE id=? AND tenant_id=?
      AND space_id=? AND version=? AND (scope='space' OR user_id=?)`)
      .get(ref.id, user.tenant_id, path.space_id, ref.version, user.id))) invalid();
    if (guard.tool && !selectable(user, path, config).some(({ descriptor: d }) =>
      d.id === guard.tool.id && d.definition === guard.tool.definition && d.version === guard.tool.version)) invalid();
    return { ok: true };
  }));
}
