import { db, fail } from './core.js';

// All item, listing and search endpoints share this snapshot and visibility rule.
// Tightening a document to local also hides earlier publications. Sharing it
// later only exposes the newly authorized revision, never the older snapshots.
export const visible = `d.tenant_id = $tenant AND d.resource_id = $resource
  AND d.valid_from <= $version AND (d.valid_until IS NULL OR d.valid_until > $version)
  AND NOT EXISTS (
    SELECT 1 FROM imported_documents i JOIN data_connections src ON src.id = i.connection_id
    WHERE i.document_id = d.document_id AND (i.retired OR src.disconnected
      OR src.expires_at IS NULL OR src.expires_at <= unixepoch('subsec') * 1000)
  )
  AND ($shared = 0 OR (d.scope = 'shared' AND NOT EXISTS (
    SELECT 1 FROM document_versions restriction
    WHERE restriction.tenant_id = d.tenant_id AND restriction.resource_id = d.resource_id
      AND restriction.document_id = d.document_id AND restriction.revision > d.revision AND restriction.scope = 'local'
  )))`;
const metadata = `d.document_id AS id, d.revision, d.name, d.size, d.scope,
  d.status, d.chunk_count, d.error, d.created_at,
  EXISTS (SELECT 1 FROM imported_documents i WHERE i.document_id = d.document_id) AS imported`;

export function listDocuments(params) {
  return db.prepare(`SELECT ${metadata} FROM document_versions d
    WHERE ${visible} ORDER BY d.valid_from DESC, d.id`).all(params);
}

export function getDocument(params, docId, withContent = false) {
  const row = db.prepare(`SELECT ${metadata}${withContent ? ', d.content' : ''}
    FROM document_versions d WHERE ${visible} AND d.document_id = $docId`).get({ ...params, docId });
  if (!row) fail(404, '文档不存在或不可见');
  return row;
}

export function indexStatus(params) {
  return db.prepare(`SELECT count(*) FILTER (WHERE d.status='queued') AS queued,
    count(*) FILTER (WHERE d.status='failed') AS failed
    FROM document_versions d WHERE ${visible} AND d.status<>'ready'`).get(params);
}
