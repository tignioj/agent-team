import { createHash } from 'node:crypto';
import { split } from '../server/chunks.ts';
import { checkImportBindings, verifyImportCounts } from '../server/import-history.js';

// A structurally valid SQLite file can still be missing a complete revision,
// or have consistent FTS rows for the wrong chunks. Stream immutable content
// one revision at a time. Do not import core.js (it opens the deployment DB).
function matches(row) {
  return createHash('sha256').update(row.content).digest('hex') === row.digest;
}

function verifyDocumentHistory(db) {
  // Updates close the previous revision in the same KB version. A removal
  // ends the chain. Reimporting a removed record starts a new document ID.
  if (db.prepare(`SELECT 1 FROM document_versions d
      JOIN resources r ON r.id=d.resource_id AND r.tenant_id=d.tenant_id
      LEFT JOIN document_versions b ON b.tenant_id=d.tenant_id AND b.resource_id=d.resource_id
        AND b.document_id=d.document_id AND b.revision=d.revision-1
      WHERE r.kind<>'kb' OR (d.revision>1 AND b.valid_until IS NOT d.valid_from) LIMIT 1`).get()) {
    throw new Error('文档修订历史不连续或不属于知识库');
  }
  // Losing the last local revision (including its FTS rows) can reopen an
  // older publication. Check the immutable events even when no row remains.
  // Imported documents and old fixtures may have no per-document events.
  if (db.prepare(`SELECT 1 FROM audit_events a WHERE a.result='allowed'
      AND a.action IN ('document.create','document.update','document.remove')
      AND NOT EXISTS (
        SELECT 1 FROM document_versions d WHERE d.tenant_id=a.tenant_id AND d.resource_id=a.resource_id
          AND d.document_id=a.target_id
          AND CASE a.action
            WHEN 'document.create' THEN d.revision=1 AND d.valid_from=a.version
            WHEN 'document.update' THEN d.revision>1 AND d.valid_from=a.version
            WHEN 'document.remove' THEN d.valid_until=a.version AND NOT EXISTS (
              SELECT 1 FROM document_versions n WHERE n.tenant_id=d.tenant_id AND n.resource_id=d.resource_id
                AND n.document_id=d.document_id AND n.revision>d.revision)
          END
          AND d.scope=CASE a.detail WHEN '仅本空间' THEN 'local' WHEN '跟随知识库授权' THEN 'shared' ELSE d.scope END
      ) LIMIT 1`).get()) {
    throw new Error('文档审计与修订版本、移除记录或共享范围不一致');
  }
  // Raw legacy schemas can predate the deleted_at migration.
  if (db.prepare("SELECT 1 FROM audit_events WHERE action='kb.delete' AND result='allowed' LIMIT 1").get() &&
      (!db.prepare("SELECT 1 FROM pragma_table_info('resources') WHERE name='deleted_at'").get() ||
      db.prepare(`SELECT 1 FROM audit_events a LEFT JOIN resources r ON r.id=a.resource_id AND r.tenant_id=a.tenant_id
        WHERE a.action='kb.delete' AND a.result='allowed'
          AND (r.deleted_at IS NULL OR r.kind<>'kb' OR r.version IS NOT a.version) LIMIT 1`).get())) {
    throw new Error('知识库删除审计与资源状态不一致');
  }
}

export function verifyContents(db, { indexed, artifacts, importOrigins }) {
  if (db.prepare(`SELECT 1 FROM resources r WHERE NOT EXISTS (SELECT 1 FROM resource_versions v
      WHERE v.tenant_id=r.tenant_id AND v.resource_id=r.id AND v.version=r.version) LIMIT 1`).get()) {
    throw new Error('资源当前版本缺失');
  }
  if (db.prepare(`SELECT 1 FROM resources r JOIN resource_versions v ON v.tenant_id=r.tenant_id AND v.resource_id=r.id
      GROUP BY r.tenant_id,r.id HAVING count(*)<>r.version OR max(v.version)<>r.version LIMIT 1`).get()) {
    throw new Error('资源版本历史不连续');
  }
  for (const row of db.prepare('SELECT content,digest FROM resource_versions').iterate()) {
    if (!matches(row)) throw new Error('资源版本正文与摘要不一致');
  }
  if (!indexed) return;
  verifyDocumentHistory(db);
  if (artifacts) {
    if (importOrigins) checkImportBindings(db);
    verifyImportCounts(db);
  }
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
