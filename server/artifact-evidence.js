import { createHash } from 'node:crypto';
import { messageInspector, metadata } from './message-provenance.js';

// Version edits inherit these dependencies. Include the empty set too:
// a text-only sandbox job and a lost file dependency must be distinguishable.
export function evidenceDigest(tenant, output, inputs, citations) {
  const documents = Array.from(inputs, r =>
    JSON.stringify([r.kb_id, r.kb_version, r.shared_id, r.document_id, r.revision, r.mode])).sort();
  const passages = citations.map(r => [r.kb_id, r.document_id, r.offset, r.length, r.cited]);
  return createHash('sha256').update(JSON.stringify([tenant, output, documents, passages])).digest('hex');
}

// One record per protected document, but one citation per passage in original
// prompt order. Repeated documents must keep the stronger permission.
export function artifactPlan(references) {
  const documents = new Map(), citations = [];
  for (const ref of references) {
    const key = JSON.stringify([ref.id, ref.document_id]);
    const previous = documents.get(key);
    if (previous && (previous.kb_version !== ref.version || previous.shared_id !== (ref.shared_id ?? null) ||
        previous.revision !== ref.revision)) return null;
    if (!previous || ref.mode === 'read') documents.set(key, {
      kb_id: ref.id, kb_version: ref.version, shared_id: ref.shared_id ?? null,
      document_id: ref.document_id, revision: ref.revision, mode: ref.mode,
    });
    if (ref.offset != null && ref.length) citations.push({
      kb_id: ref.id, document_id: ref.document_id, offset: ref.offset, length: ref.length, cited: Number(!!ref.cited),
    });
  }
  return { documents, citations };
}

function matches(row, expected) {
  return !!expected && Object.keys(expected).every(field => row[field] === expected[field]);
}

function matchesTask(db, task, runs, inputs, citations) {
  if (runs.length !== 1 || task.status !== 'done' || runs[0].kind !== 'file' || task.space_id !== runs[0].space_id) return false;
  const result = db.prepare(`SELECT ${metadata} FROM chat_messages m LEFT JOIN agent_runs r ON r.id=m.run_id
    WHERE m.chat_id=? AND m.id=? AND m.reply=1 AND m.run_id=?`).get(task.chat_id, task.latest_id, runs[0].id);
  const info = result && messageInspector(db, task.chat_id)(result);
  if (!info) return false;
  const plan = artifactPlan([...info.direct, ...info.prior.inputs.map(ref => ({ ...ref, cited: false }))]);
  return plan && inputs.length === plan.documents.size && citations.length === plan.citations.length &&
    inputs.every(input => matches(input, plan.documents.get(JSON.stringify([input.kb_id, input.document_id])))) &&
    citations.every((row, i) => matches(row, plan.citations[i]));
}

function matchesRun(run, inputs, citations) {
  if (run.sandbox) {
    // A sandbox may process user text without a knowledge document.
    if (inputs.length > 1 || citations.length !== inputs.length ||
        inputs.some(input => input.mode !== 'read' || input.shared_id !== null)) return false;
  } else if (!inputs.length || citations.length !== run.hits) return false;
  let bindings;
  try { bindings = JSON.parse(run.bindings); } catch { return false; }
  return Array.isArray(bindings) && inputs.every(input =>
    bindings.some(ref => ref?.id === input.kb_id && ref.version === input.kb_version &&
      ref.mode === input.mode && (run.shared_id ?? ref.shared_id ?? null) === input.shared_id) &&
    citations.some(row => row.kb_id === input.kb_id && row.document_id === input.document_id));
}

// This checks stable relationships only. A successful check never replaces
// authorization of each document for the current reader and sharing path.
export function artifactReader(db, { taskPlans = true, chats = true, cited = true, evidenceDigests = true } = {}) {
  const digest = evidenceDigests && db.prepare('SELECT evidence_digest FROM resources WHERE tenant_id=? AND id=?');
  const source = db.prepare(`SELECT kb_id,kb_version,shared_id,document_id,revision,mode FROM artifact_inputs
    WHERE tenant_id=? AND output_id=?`);
  const passages = db.prepare(`SELECT ordinal,kb_id,document_id,offset,length,${cited ? 'cited' : 'NULL AS cited'}
    FROM artifact_citations WHERE tenant_id=? AND output_id=? ORDER BY ordinal`);
  const executions = db.prepare(`SELECT r.id,r.status,r.shared_id,r.hits,r.space_id,${chats ? 'r.use_sandbox' : '0'} AS sandbox,
      json_extract(v.config,'$.sources') AS bindings, o.kind,o.space_id AS output_space
    FROM agent_runs r JOIN resources o ON o.id=r.output_id AND o.tenant_id=r.tenant_id
    JOIN agent_versions v ON v.tenant_id=r.tenant_id AND v.resource_id=r.agent_id AND v.version=r.agent_version
    WHERE r.tenant_id=? AND r.output_id=?`);
  const tasks = taskPlans && db.prepare(`SELECT status,space_id,chat_id,latest_id FROM chat_tasks
    WHERE tenant_id=? AND artifact_id=?`);
  return (tenant, output) => {
    const inputs = source.all(tenant, output), citations = passages.all(tenant, output);
    const expected = digest && digest.get(tenant, output)?.evidence_digest;
    if (expected && expected !== evidenceDigest(tenant, output, inputs, citations)) return null;
    const runs = executions.all(tenant, output);
    const owners = tasks ? tasks.all(tenant, output) : [];
    if (!runs.length) return expected || inputs.length || citations.length || owners.length ? null : { inputs, citations };
    if (runs.some(run => run.status !== 'completed' || run.space_id !== run.output_space || !['file', 'app'].includes(run.kind)) ||
        citations.some((row, i) => row.ordinal !== i + 1 || row.offset < 0 || row.length < 1)) return null;
    if (owners.length) {
      if (owners.length !== 1 || !matchesTask(db, owners[0], runs, inputs, citations)) return null;
    } else if (runs.some(run => (!run.sandbox && runs.length !== 1) || !matchesRun(run, inputs, citations))) return null;
    return { inputs, citations };
  };
}
