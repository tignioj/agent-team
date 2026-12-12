import { createHash } from 'node:crypto';
import { turnEvidence } from './conversation-integrity.ts';

// Keep the checksum with the saved turn so deletion erases it too. Match
// SQLite's UTF-8 representation of plain text, including lone surrogates.
export function turnDigest({ conversation_id, ordinal, run_id, question, keywords, answer, evidence }) {
  return createHash('sha256').update(JSON.stringify([conversation_id, ordinal, run_id,
    question.toWellFormed(), keywords.toWellFormed(), answer.toWellFormed(), evidence])).digest('hex');
}

// Read at most one conversation, even when processing a whole backup.
// A missing or moved earlier turn can otherwise expose a dependent answer.
export function turnReader(db, { turnDigests = true, bindingTrials = true } = {}) {
  const query = db.prepare(`SELECT t.conversation_id,t.ordinal,t.run_id,t.question,t.keywords,t.answer,t.evidence,t.created_at,
      ${turnDigests ? 't.turn_digest' : 'NULL AS turn_digest'}, r.hits,
      r.conversation_id=c.id AND r.tenant_id=c.tenant_id AND r.space_id=c.space_id AND r.shared_id IS c.shared_id
        AND r.user_id=c.user_id AND r.agent_id=c.agent_id AND r.agent_version=c.agent_version
        AND r.status='completed' AND r.output_id IS NULL AND r.use_sandbox=0 AND r.tool_result_id IS NULL
        ${bindingTrials ? 'AND r.binding_trial=0' : ''} AS valid_run
    FROM conversation_turns t JOIN agent_conversations c ON c.id=t.conversation_id
      LEFT JOIN agent_runs r ON r.id=t.run_id
    WHERE t.conversation_id=? ORDER BY t.ordinal LIMIT 41`);
  return (id, version, sources, hub) => {
    if (!Number.isSafeInteger(version) || version < 1 || version > 41) return null;
    const rows = query.all(id);
    if (rows.length !== version - 1) return null;
    const turns = [];
    for (const [index, row] of rows.entries()) {
      if (row.ordinal !== index + 1 || row.valid_run !== 1 ||
          (row.turn_digest !== null && row.turn_digest !== turnDigest(row))) return null;
      const evidence = turnEvidence(row.evidence, row.hits, sources, hub);
      if (!evidence) return null;
      const { ordinal, question, keywords, answer, created_at } = row;
      turns.push({ ordinal, question, keywords, answer, created_at, evidence });
    }
    return turns;
  };
}
