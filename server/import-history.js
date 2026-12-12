// Pure SQL for the live service and the offline verifier. Never import core
// here: opening an application database during a restore would be unsafe.
export const mismatchedImport = `(d.source_connection_id IS NOT i.connection_id OR
  (i.document_id IS NOT NULL AND (i.tenant_id IS NOT d.tenant_id OR i.resource_id IS NOT d.resource_id
    OR src.tenant_id IS NOT d.tenant_id OR src.resource_id IS NOT d.resource_id
    OR (d.scope='shared' AND src.share<>1))))`;

export function checkImportBindings(db, params = {}) {
  const where = as => params.resource ? as + '.tenant_id=$tenant AND ' + as + '.resource_id=$resource AND ' : '';
  const invalid = db.prepare(`SELECT 1 FROM document_versions d
    LEFT JOIN imported_documents i ON i.document_id=d.document_id
    LEFT JOIN data_connections src ON src.id=i.connection_id
    WHERE ${where('d')}${mismatchedImport}
    UNION ALL
    SELECT 1 FROM imported_documents i WHERE ${where('i')}(
      NOT EXISTS (SELECT 1 FROM document_versions d WHERE d.tenant_id=i.tenant_id AND d.resource_id=i.resource_id
        AND d.document_id=i.document_id AND d.revision=1)
      OR i.retired = EXISTS (SELECT 1 FROM document_versions d WHERE d.tenant_id=i.tenant_id AND d.resource_id=i.resource_id
        AND d.document_id=i.document_id AND d.valid_until IS NULL)
    ) LIMIT 1`).get(params);
  if (invalid) throw Object.assign(new Error('导入文档与来源关联不一致，请核对备份'), { status: 409 });
}

// A legacy snapshot has no per-revision connection ID. Check its import
// records against successful syncs before backfilling. One update both
// closes and opens a revision, so count each document once per version.
// A zero-change sync can share the version of an unrelated edit.
export function verifyImportCounts(db) {
  const changes = `SELECT tenant_id,resource_id,target_id,version,CAST(detail AS INTEGER) AS n
    FROM audit_events WHERE action='source.sync' AND result='allowed'
      AND CAST(detail AS INTEGER)>0 AND detail=CAST(detail AS INTEGER) || ' 份文档有变动'`;
  if (!db.prepare(changes + ' LIMIT 1').get()) return;
  const revisions = `FROM imported_documents i JOIN document_versions d
    ON d.tenant_id=i.tenant_id AND d.resource_id=i.resource_id AND d.document_id=i.document_id`;
  const mismatch = db.prepare(`WITH changes AS (${changes}), boundaries AS (
      SELECT i.connection_id,i.document_id,d.valid_from AS version ${revisions}
      UNION
      SELECT i.connection_id,i.document_id,d.valid_until ${revisions} WHERE d.valid_until IS NOT NULL
    ), counts AS (
      SELECT connection_id,version,count(*) AS n FROM boundaries GROUP BY connection_id,version
    )
    SELECT 1 FROM changes a LEFT JOIN data_connections c
      ON c.tenant_id=a.tenant_id AND c.resource_id=a.resource_id AND c.id=a.target_id
    LEFT JOIN counts b ON b.connection_id=c.id AND b.version=a.version
    WHERE b.n IS NOT a.n LIMIT 1`).get();
  if (mismatch) throw new Error('同步审计与导入文档变动数量不一致，请核对备份');
}
