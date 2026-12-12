import { turnReader } from '../server/conversation-records.js';
import { historicalDocument } from './snapshot-content.js';

export function verifyConversations(db, format) {
  if (!format.conversations) return;
  // Deleting an entire thread clears conversation_id on retained run records.
  // A completed run that still belongs to a thread must have exactly one turn.
  const orphan = db.prepare(`SELECT 1 FROM agent_runs r LEFT JOIN conversation_turns t ON t.run_id=r.id
    WHERE r.conversation_id IS NOT NULL AND r.status='completed' AND t.run_id IS NULL LIMIT 1`).get();
  if (orphan) throw new Error('个人对话缺少已完成运行的问答记录');
  const document = historicalDocument(db);
  const read = turnReader(db, format);
  const threads = db.prepare(`SELECT c.id,c.tenant_id,c.shared_id,c.version,
      CASE WHEN json_type(v.config,'$.sources')='array' THEN json_extract(v.config,'$.sources') END AS bindings
    FROM agent_conversations c LEFT JOIN agent_versions v
      ON v.tenant_id=c.tenant_id AND v.resource_id=c.agent_id AND v.version=c.agent_version`);
  for (const row of threads.iterate()) {
    const sources = JSON.parse(row.bindings);
    const turns = Array.isArray(sources) && sources.length && read(row.id, row.version, sources, row.shared_id);
    if (!turns) throw new Error('个人对话的轮次、运行与来源记录不一致');
    for (const turn of turns) {
      for (const ref of turn.evidence.inputs) {
        if (!document(row.tenant_id, ref)) throw new Error('个人对话引用的文档修订与绑定版本不一致');
      }
    }
  }
}
