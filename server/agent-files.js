import { audit, checkVersion, db, fail, route, withSession } from './core.js';
import { activeMember, context, recordVersion, requireResource, visibleResources } from './resource-access.js';
import { getDocument, listDocuments } from './document-access.js';
import { agentConfig, executionScope } from './agent-config.js';
import { createArtifact } from './artifacts.js';

const limit = 64 * 1024;
const outputNames = ['stdout', 'result.csv', 'result.tsv', 'result.md', 'result.txt'];
const imports = new Map();

function authorized(req) {
  const path = context(req.method === 'GET' ? req.query : req.body);
  const resource = requireResource(req.user, path, req.params.id);
  if (path.shared_id || !resource.can_run) fail(403, '仅可使用本空间沙箱');
  const config = agentConfig(req.user, resource.id, resource.version);
  if (!config) fail(409, 'Agent 尚未配置');
  const scope = executionScope(req.user, path, resource, config);
  if (!scope.sandbox) fail(403, '当前没有沙箱执行权限');
  return { resource, path, ...scope };
}

function sources(user, scope) {
  return scope.sources.filter(s => s.mode === 'read' && !s.path.shared_id && s.space === scope.path.space_id &&
    requireResource(user, s.path, s.id).can_download);
}

function params(user, source) {
  return { tenant: user.tenant_id, resource: source.id, version: source.version, shared: 0 };
}

function choices(req) {
  const scope = authorized(req);
  return sources(req.user, scope).flatMap(s => listDocuments(params(req.user, s))
    .filter(row => row.size <= limit && row.status === 'ready').map(row => ({
      kb_id: s.id, version: s.version, document_id: row.id, revision: row.revision, name: row.name, size: row.size,
    })));
}

function fromKB(user, scope, ref, read) {
  const source = sources(user, scope).find(s => s.id === ref.kb_id && s.version === ref.version);
  if (!source || typeof ref.document_id !== 'string') fail(403, '请使用绑定版本内可读取和下载的本空间文档');
  const doc = getDocument(params(user, source), ref.document_id, read);
  if (doc.revision !== ref.revision || doc.status !== 'ready' || doc.size > limit) fail(409, '文档修订已变更、索引未就绪或超过 64 KB');
  return doc;
}

export function fileJob(req, scope) {
  const spec = req.body.file_job;
  if (!scope.sandbox || !spec || spec.confirm !== true || req.body.session_id !== undefined ||
      !outputNames.includes(spec.output) || Object.keys(spec).some(k => !['output','confirm','input'].includes(k))) {
    fail(400, '请选择独立沙箱的文件输入与输出方式');
  }
  const { input, output } = spec;
  if (!input) return { output };
  if (input.kind === 'document') {
    const doc = fromKB(req.user, scope, input, false);
    const ext = doc.name.toLowerCase().match(/\.(csv|tsv|md)(?:\.txt)?$/)?.[1] ?? 'txt';
    return { output, input: { name: 'input.' + ext }, ref: {
      kb_id: input.kb_id, document_id: input.document_id, version: input.version, revision: input.revision,
    } };
  }
  if (input.kind !== 'text' || !['txt','csv','tsv','md'].includes(input.format) ||
      typeof input.content !== 'string' || !input.content.trim() || !input.content.isWellFormed() ||
      /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(input.content) || Buffer.byteLength(input.content) > limit) {
    fail(400, '请上传 64 KB 以内的 UTF-8 文本或表格');
  }
  return { output, input: { name: 'input.' + input.format, content: input.content } };
}

export function materializeFile(req, run) {
  const ref = run.files.ref;
  if (!ref) return;
  const doc = fromKB(req.user, run, ref, true);
  run.files.input.content = doc.content;
  run.files.evidence = { ...ref, shared_id: null, name: doc.name, offset: 0, length: doc.content.length, cited: true, can_read: true };
  audit(req, 'document.read', { ...run.path, resource_id: ref.kb_id, target_id: ref.document_id,
    version: ref.version, detail: '沙箱文件输入' });
}

function discard(key) {
  clearTimeout(imports.get(key)?.timer);
  imports.delete(key);
}

export function rememberOutput(run) {
  if (!run.files || !run.outputText || run.exitCode) return;
  if (imports.size >= 128) discard(imports.keys().next().value);
  const timer = setTimeout(() => discard(run.key), 600000);
  timer.unref();
  const doc = run.files.evidence;
  const inputs = doc ? [{ id: doc.kb_id, version: doc.version, revision: doc.revision, mode: 'read', shared_id: null,
    document_id: doc.document_id, offset: 0, length: doc.length, cited: true }] : [];
  imports.set(run.key, { timer, inputs, ref: run.files.ref, content: run.outputText, sandboxVersion: run.sandbox.version });
}

function saveContext(req) {
  const { user, params: { runId } } = req;
  const scope = authorized(req);
  const { path, resource } = scope;
  const output = imports.get(runId);
  const run = db.prepare(`SELECT * FROM agent_runs WHERE tenant_id=? AND space_id=? AND id=? AND user_id=?
    AND agent_id=? AND use_sandbox=1 AND status='completed'`).get(user.tenant_id, path.space_id, runId, user.id, resource.id);
  if (!run) fail(403, '此沙箱输出不可用');
  if (!output || run.output_id) fail(409, '此输出已保存或已过期');
  if (run.agent_version !== resource.version || output.sandboxVersion !== scope.sandbox.version) fail(409, 'Agent 或沙箱已变更');
  if (activeMember(user, path).role === 'viewer') fail(403, '保存产物需要资源创建权限');
  if (output.ref) fromKB(user, scope, output.ref, false);
  return { ...scope, run, output };
}

function priorOutputs(req, scope) {
  const { run, output, path } = scope;
  const rows = db.prepare(`SELECT DISTINCT output_id FROM agent_runs WHERE user_id=? AND tenant_id=?
    AND agent_id=? AND use_sandbox=1 AND output_id IS NOT NULL ORDER BY created_at DESC LIMIT 30`)
    .all(run.user_id, run.tenant_id, run.agent_id);
  return rows.flatMap(({ output_id }) => {
    const existing = visibleResources(req.user, path, output_id)?.[0];
    if (!existing?.can_write || !scope.outputs.includes(existing.kind)) return [];
    // Evidence is attached to a resource across all its versions. Never
    // replace an output with a different source or a less protected one.
    const refs = db.prepare('SELECT * FROM artifact_inputs WHERE output_id=?').all(output_id);
    if (refs.length !== output.inputs.length || refs.some(row => row.kb_id !== output.ref?.kb_id ||
      row.document_id !== output.ref?.document_id || row.revision !== output.ref?.revision ||
      row.kb_version !== output.ref?.version || row.mode !== 'read' || row.shared_id !== null)) return [];
    const { id, version, kind, name } = existing;
    return [{ id, version, kind, name }];
  });
}

function save(req) {
  const scope = saveContext(req);
  const { user, body } = req;
  const { path, resource, output, run } = scope;
  checkVersion(resource, body.version);
  if (body.confirm_save !== true || !scope.outputs.includes(body.output)) fail(403, '请确认保存到获准的产物类型');
  let artifact;
  if (body.target_id != null) {
    const target = priorOutputs(req, scope).find(row => row.id === body.target_id && row.kind === body.output);
    if (!target) fail(403, '请选择此前生成且来源一致的可写产物');
    checkVersion(target, body.target_version);
    recordVersion(user, target.id, target.version + 1, output.content);
    artifact = { ...target, version: target.version + 1 };
  } else {
    artifact = createArtifact({ user, path, name: body.name, output: body.output, content: output.content,
      inputs: output.inputs, runId: run.id, origin: '沙箱' });
  }
  db.prepare('UPDATE agent_runs SET output_id=? WHERE id=?').run(artifact.id, run.id);
  audit(req, 'sandbox.save', { ...path, resource_id: artifact.id, version: artifact.version, target_id: run.id });
  return artifact;
}

export function registerFiles(app) {
  const root = '/api/resources/:id';
  app.get(root + '/sandbox-inputs', route(choices));
  const output = root + '/runs/:runId/artifacts';
  app.get(output, route(req => priorOutputs(req, saveContext(req))));
  app.post(output, (req, res) => {
    const result = withSession(req, () => save(req));
    discard(req.params.runId);
    res.json(result);
  });
}
