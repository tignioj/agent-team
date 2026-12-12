import { audit, db, fail, id, requiredText } from './core.js';
import { recordVersion } from './resource-access.js';

// All evidence that could have influenced the output remains a dependency,
// including earlier steps not cited by the final model response.
export function createArtifact({ user, path, name, output, content, inputs, runId, origin = 'Agent' }) {
  if (!['file', 'app'].includes(output)) fail(400, '产物类型无效');
  name = requiredText(name, '产物名称');
  if (typeof content !== 'string' || !content.trim() || content.length > 65536 ||
      !content.isWellFormed() || content.includes('\0')) fail(400, '产物须为 65536 字以内的有效文本');
  const key = id();
  db.prepare('INSERT INTO resources(id, tenant_id, space_id, name, kind) VALUES (?,?,?,?,?)')
    .run(key, user.tenant_id, path.space_id, name, output);
  recordVersion(user, key, 1, content);
  const insert = db.prepare(`INSERT INTO artifact_inputs
    (tenant_id, output_id, kb_id, kb_version, shared_id, document_id, revision, mode)
    VALUES (?,?,?,?,?,?,?,?)`);
  const cite = db.prepare(`INSERT INTO artifact_citations
    (tenant_id, output_id, ordinal, kb_id, document_id, offset, length, cited) VALUES (?,?,?,?,?,?,?,?)`);
  const documents = new Map();
  for (const input of inputs) {
    const token = input.id + '/' + input.document_id;
    const previous = documents.get(token);
    if (previous && (previous.version !== input.version || previous.shared_id !== input.shared_id ||
        previous.revision !== input.revision)) fail(409, '同一文档来自不同授权路径或版本，无法合并保存');
    if (!previous || input.mode === 'read') documents.set(token, input);
  }
  for (const ref of documents.values()) {
    insert.run(user.tenant_id, key, ref.id, ref.version, ref.shared_id, ref.document_id, ref.revision, ref.mode);
  }
  let ordinal = 0;
  for (const ref of inputs) {
    if (ref.offset == null || !ref.length) continue;
    cite.run(user.tenant_id, key, ++ordinal, ref.id, ref.document_id, ref.offset, ref.length, Number(!!ref.cited));
  }
  audit({ user, executor: 'worker' }, 'resource.create', {
    space_id: path.space_id, resource_id: key, version: 1, target_id: runId, detail: origin,
  });
  return { id: key, name, kind: output, version: 1 };
}
