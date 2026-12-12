import { resolveSource } from './agent-config.js';
import { getDocument, visible } from './document-access.js';
import { db, fail } from './core.js';
import { excerpt, maxQueryLength } from './retrieval.ts';

// Never persist a reader's permissions or a copy of a private document as
// citation metadata. Resolve the original path for each new reader instead.
export function captureInputs(references, config) {
  return references.map(({ kb_id, shared_id, version, document_id, revision, offset, length, cited }) => {
    const source = config.sources.find(s => s.id === kb_id);
    return { id: kb_id, shared_id, version, mode: source.mode, document_id, revision, offset, length, cited };
  });
}

export function resolveInputs(user, path, inputs, cache = new Map()) {
  return inputs.map(input => {
    const { id, shared_id, version, document_id, revision, mode, offset, length, cited } = input;
    const key = [id, shared_id, version, document_id, revision, mode].join('/');
    if (!cache.has(key)) {
      const source = resolveSource(user, path, input);
      const doc = getDocument({ tenant: user.tenant_id, resource: source.id, version,
        shared: Number(!!source.path.shared_id) }, document_id);
      if (doc.revision !== revision) fail(403, '引用资料已变更');
      cache.set(key, { kb_id: id, shared_id: source.path.shared_id, version, document_id, revision,
        name: doc.name, can_read: source.can_read });
    }
    return { ...cache.get(key), offset, length, cited };
  });
}

// Recreate search-only excerpts using server-recorded offsets AFTER the
// caller has authorized every dependency. Never accept client offsets.
export function withExcerpts(user, references, cache = new Map()) {
  return references.map(ref => {
    const { kb_id, shared_id, version, document_id, revision, offset, length } = ref;
    if (ref.can_read || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(length) || length < 1 || length > maxQueryLength) return ref;
    const key = ['excerpt', kb_id, shared_id, version, document_id, revision, offset, length].join('/');
    if (!cache.has(key)) {
      const hit = db.prepare(`SELECT c.body, c.offset FROM document_versions d
        JOIN document_chunks c ON c.version_id=d.id
        WHERE ${visible} AND d.document_id=$doc AND d.revision=$revision AND d.status='ready' AND c.offset<=$offset
        ORDER BY c.ordinal DESC LIMIT 1`).get({ tenant: user.tenant_id, resource: kb_id,
        shared: Number(!!shared_id), version, doc: document_id, revision, offset });
      if (!hit || offset + length > hit.offset + hit.body.length) return ref;
      cache.set(key, excerpt(hit.body, offset - hit.offset, length));
    }
    return { ...ref, snippet: cache.get(key) };
  });
}

export function readableInputs(user, path, inputs, cache) {
  try {
    return withExcerpts(user, resolveInputs(user, path, inputs, cache), cache);
  } catch (err) {
    if ([403, 404].includes(err.status)) return null;
    throw err;
  }
}
