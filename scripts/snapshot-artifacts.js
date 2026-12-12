import { historicalDocument } from './snapshot-content.js';
import { artifactReader } from '../server/artifact-evidence.js';

// Check output pointers in both directions, including the case where all
// citation records disappeared together. Later sandbox revisions may reuse
// the first output, but the originating run cannot move to another file.
export function verifyArtifacts(db, format) {
  if (!format.artifacts) return;
  const orphan = db.prepare(`SELECT 1 FROM audit_events e LEFT JOIN agent_runs r
      ON r.id=e.target_id AND r.tenant_id=e.tenant_id AND r.output_id=e.resource_id
    WHERE e.executor='worker' AND e.action='resource.create' AND e.result='allowed' AND e.target_id IS NOT NULL
      AND r.id IS NULL LIMIT 1`).get();
  if (orphan) throw new Error('产物创建记录与原运行不一致');
  const document = historicalDocument(db);
  const queries = [
    'SELECT tenant_id,output_id FROM agent_runs WHERE output_id IS NOT NULL',
    'SELECT tenant_id,output_id FROM artifact_inputs',
  ];
  if (format.taskPlans) queries.push('SELECT tenant_id,artifact_id FROM chat_tasks WHERE artifact_id IS NOT NULL');
  if (format.evidenceDigests) queries.push('SELECT tenant_id,id FROM resources WHERE evidence_digest IS NOT NULL');
  // Older snapshots may lack the reverse indexes. Roll them back even
  // when verifying the scratch file that will become the rollback copy.
  db.exec('SAVEPOINT artifact_checks');
  try {
    db.exec('CREATE INDEX IF NOT EXISTS runs_by_output ON agent_runs(tenant_id,output_id) WHERE output_id IS NOT NULL');
    if (format.taskPlans) db.exec('CREATE INDEX IF NOT EXISTS tasks_by_artifact ON chat_tasks(tenant_id,artifact_id) WHERE artifact_id IS NOT NULL');
    const read = artifactReader(db, format);
    for (const row of db.prepare(queries.join(' UNION ')).iterate()) {
      const evidence = read(row.tenant_id, row.output_id);
      if (!evidence) throw new Error('产物来源、引用次序或运行关联不一致');
      for (const ref of evidence.inputs) {
        if (!document(row.tenant_id, ref)) {
          throw new Error('产物引用的文档修订与绑定版本不一致');
        }
      }
    }
  } finally { db.exec('ROLLBACK TO artifact_checks; RELEASE artifact_checks'); }
}
