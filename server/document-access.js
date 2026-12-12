import { db, fail } from './core.js';
import { mismatchedImport } from './import-history.js';

// All item, listing and search endpoints share this snapshot and visibility rule.
// Tightening a document to local also hides earlier publications. Sharing it
// later only exposes the newly authorized revision, never the older snapshots.
const inScope = `d.tenant_id = $tenant AND d.resource_id = $resource
  AND d.valid_from <= $version AND (d.valid_until IS NULL OR d.valid_until > $version)
  AND ($shared = 0 OR (d.scope = 'shared' AND NOT EXISTS (
    SELECT 1 FROM document_versions restriction
    WHERE restriction.tenant_id = d.tenant_id AND restriction.resource_id = d.resource_id
      AND restriction.document_id = d.document_id AND restriction.revision > d.revision AND restriction.scope = 'local'
  )))`;
const unavailable = `(i.retired OR src.disconnected
  OR src.expires_at IS NULL OR src.expires_at <= unixepoch('subsec') * 1000)`;
// An import needs two matching records. A missing or changed association
// must not make it an ordinary document or borrow another source's TTL.
export const visible = `${inScope} AND CASE WHEN d.source_connection_id IS NULL THEN
    NOT EXISTS (SELECT 1 FROM imported_documents i WHERE i.document_id=d.document_id)
  ELSE EXISTS (
    SELECT 1 FROM imported_documents i JOIN data_connections src ON src.id=i.connection_id
    WHERE i.document_id=d.document_id AND NOT ${mismatchedImport} AND NOT ${unavailable}
  ) END`;
const metadata = `d.document_id AS id, d.revision, d.name, d.size, d.scope,
  d.status, d.chunk_count, d.error, d.created_at,
  d.source_connection_id IS NOT NULL AS imported`;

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
  const status = db.prepare(`SELECT count(*) FILTER (WHERE d.status='queued') AS queued,
    count(*) FILTER (WHERE d.status='failed') AS failed
    FROM document_versions d WHERE ${visible} AND d.status<>'ready'`).get(params);
  // A suspended import vanishes from the searchable set. Only flag imports
  // belonging to this exact snapshot and scope. Never expose names or counts.
  const gap = db.prepare(`SELECT CASE WHEN ${mismatchedImport} THEN 1 ELSE src.required END AS required
    FROM document_versions d LEFT JOIN imported_documents i ON i.document_id=d.document_id
    LEFT JOIN data_connections src ON src.id=i.connection_id
    WHERE ${inScope} AND (d.source_connection_id IS NOT NULL OR i.document_id IS NOT NULL)
      AND (${mismatchedImport} OR ${unavailable})
    ORDER BY 1 DESC LIMIT 1`).get(params);
  if (gap) status.gap = gap.required ? 'required' : 'optional';
  return status;
}
