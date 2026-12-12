import { createHash } from 'node:crypto';
import { split } from '../server/chunks.ts';

// A structurally valid SQLite file can still be missing a complete revision,
// or have consistent FTS rows for the wrong chunks. Stream immutable content
// one revision at a time. Do not import core.js (it opens the deployment DB).
function matches(row) {
  return createHash('sha256').update(row.content).digest('hex') === row.digest;
}

export function verifyContents(db, { indexed }) {
  if (db.prepare(`SELECT 1 FROM resources r WHERE NOT EXISTS (SELECT 1 FROM resource_versions v
      WHERE v.tenant_id=r.tenant_id AND v.resource_id=r.id AND v.version=r.version) LIMIT 1`).get()) {
    throw new Error('资源当前版本缺失');
  }
  for (const row of db.prepare('SELECT content,digest FROM resource_versions').iterate()) {
    if (!matches(row)) throw new Error('资源版本正文与摘要不一致');
  }
  if (!indexed) return;
  const chunks = db.prepare('SELECT ordinal,offset,body FROM document_chunks WHERE version_id=? ORDER BY ordinal');
  for (const doc of db.prepare('SELECT id,content,size,digest,status,chunk_count FROM document_versions').iterate()) {
    if (Buffer.byteLength(doc.content) !== doc.size || !matches(doc)) {
      throw new Error('文档修订正文与大小或摘要不一致');
    }
    const expected = doc.status === 'ready' ? split(doc.content) : [];
    if (doc.chunk_count !== expected.length || (doc.status === 'ready' && !expected.length)) {
      throw new Error('文档索引状态或分段数量异常');
    }
    let index = 0;
    for (const chunk of chunks.iterate(doc.id)) {
      const part = expected[index++];
      if (!part || chunk.ordinal !== index || chunk.offset !== part.offset || chunk.body !== part.body) {
        throw new Error('文档索引分段与修订原文不一致');
      }
    }
    if (index !== expected.length) throw new Error('文档索引分段缺失');
  }
}

// Historical scope at the pinned version, independent of later revocations.
export function historicalDocument(db) {
  const document = db.prepare(`SELECT 1 FROM document_versions d
    WHERE d.tenant_id=? AND d.resource_id=? AND d.document_id=? AND d.revision=? AND d.valid_from<=?
      AND (d.valid_until IS NULL OR d.valid_until>?) AND (?=0 OR d.scope='shared')`);
  return (tenant, ref) => {
    const version = ref.kb_version ?? ref.version;
    return document.get(tenant, ref.kb_id ?? ref.id, ref.document_id, ref.revision, version, version, Number(!!ref.shared_id));
  };
}
