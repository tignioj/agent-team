// Both files are verified scratch copies. Match immutable versions, including
// a once-shared revision even if it has since been removed or republished.
function indexed(db, schema) {
  return db.prepare("SELECT 1 FROM " + schema + ".sqlite_schema WHERE name='document_versions'").get();
}

export function* restoredPublications(db, after) {
  const resourceDrift = db.prepare(`SELECT 1 FROM prior.resources b LEFT JOIN recent.resources r ON r.id=b.id
      WHERE (r.tenant_id,r.space_id,r.kind) IS NOT (b.tenant_id,b.space_id,b.kind) OR r.version<b.version
    UNION ALL
    SELECT 1 FROM prior.resource_versions b LEFT JOIN recent.resource_versions v
      ON (v.tenant_id,v.resource_id,v.version)=(b.tenant_id,b.resource_id,b.version)
      WHERE (v.digest,v.author_id) IS NOT (b.digest,b.author_id) LIMIT 1`).get();
  if (resourceDrift) throw new Error('两份快照的资源版本历史不一致');
  if (!indexed(db, 'prior')) return;
  if (!indexed(db, 'recent')) throw new Error('较新快照缺少文档修订历史');
  const documentDrift = db.prepare(`SELECT 1 FROM prior.document_versions b
    JOIN prior.resources kb ON kb.id=b.resource_id
    LEFT JOIN recent.document_versions d ON (d.tenant_id,d.resource_id,d.document_id,d.revision)
      =(b.tenant_id,b.resource_id,b.document_id,b.revision)
    WHERE (d.name,d.digest,d.scope,d.valid_from,d.author_id) IS NOT (b.name,b.digest,b.scope,b.valid_from,b.author_id)
      OR (b.valid_until IS NOT NULL AND b.valid_until IS NOT d.valid_until)
      OR (b.valid_until IS NULL AND d.valid_until<=kb.version) LIMIT 1`).get();
  if (documentDrift) throw new Error('两份快照的文档修订历史不一致');

  // Restoring a DB invalidates all imports until separately revalidated.
  // Only surface manual documents that an active publication could reveal.
  const imports = db.prepare("SELECT 1 FROM prior.sqlite_schema WHERE name='imported_documents'").get();
  const manual = imports ? 'AND NOT EXISTS (SELECT 1 FROM prior.imported_documents i WHERE i.document_id=d.document_id)' : '';
  yield* db.prepare(`WITH tightened AS (
      SELECT n.tenant_id,n.resource_id,n.document_id,min(n.valid_from) AS restricted_at_version
      FROM recent.document_versions n JOIN prior.resources kb ON kb.tenant_id=n.tenant_id AND kb.id=n.resource_id
      WHERE n.scope='local' AND n.valid_from>kb.version
      GROUP BY n.tenant_id,n.resource_id,n.document_id
    ), events AS (
      SELECT tenant_id,resource_id,target_id,version,min(id) AS event_id FROM recent.audit_events
      WHERE id>? AND result='allowed' AND action='document.update'
      GROUP BY tenant_id,resource_id,target_id,version
    )
    SELECT g.tenant_id,kb.space_id,g.shared_id,g.id AS grant_id,g.resource_id,g.resource_version,
      d.document_id AS target_id,d.revision AS backup_revision,t.restricted_at_version,e.event_id
    FROM tightened t JOIN prior.document_versions d
      ON (d.tenant_id,d.resource_id,d.document_id)=(t.tenant_id,t.resource_id,t.document_id)
    JOIN prior.resources kb ON kb.id=d.resource_id
    JOIN prior.grants g ON g.tenant_id=d.tenant_id AND g.resource_id=d.resource_id AND g.active=1
    LEFT JOIN events e ON (e.tenant_id,e.resource_id,e.target_id,e.version)
      =(t.tenant_id,t.resource_id,t.document_id,t.restricted_at_version)
    WHERE d.scope='shared' AND d.valid_from<=g.resource_version
      AND (d.valid_until IS NULL OR d.valid_until>g.resource_version) ${manual}
      AND NOT EXISTS (SELECT 1 FROM prior.document_versions b
        WHERE (b.tenant_id,b.resource_id,b.document_id)=(d.tenant_id,d.resource_id,d.document_id)
          AND b.revision>d.revision AND b.scope='local')
    ORDER BY g.id,d.document_id`).iterate(after);
}
