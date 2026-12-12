import { inspectMessage, provenanceFields } from '../server/message-integrity.ts';

// Stream the message log in insertion order, retaining only parents with
// outstanding children. Never consult today's grants or a remote endpoint.
export function verifyMessages(db, { chats, taskPlans }) {
  if (!chats) return;
  const columns = new Set(db.prepare("PRAGMA table_info('chat_messages')").all().map(item => item.name));
  const quotes = columns.has('reply_to');
  if (quotes !== columns.has('lineage') || (!quotes && taskPlans && db.prepare('SELECT 1 FROM chat_messages LIMIT 1').get())) {
    throw new Error('群消息引用字段不完整');
  }
  const fields = quotes ? 'm.reply_to,m.lineage,children.last_id' : "NULL AS reply_to,'{}' AS lineage,NULL AS last_id";
  const children = quotes ? `LEFT JOIN (SELECT reply_to, max(id) AS last_id FROM chat_messages
    WHERE reply_to IS NOT NULL GROUP BY reply_to) children ON children.reply_to=m.id` : '';
  const rows = db.prepare(`SELECT ${provenanceFields}, m.tenant_id,m.chat_id,${fields}
    FROM chat_messages m LEFT JOIN agent_runs r ON r.id=m.run_id ${children} ORDER BY m.id`);
  const document = db.prepare(`SELECT 1 FROM document_versions d
    WHERE d.tenant_id=? AND d.resource_id=? AND d.document_id=? AND d.revision=? AND d.valid_from<=?
      AND (d.valid_until IS NULL OR d.valid_until>?) AND (?=0 OR d.scope='shared')`);
  const pending = new Map();
  for (const row of rows.iterate()) {
    const parent = pending.get(row.reply_to);
    const info = inspectMessage(row, parent?.guard);
    if (!info || (parent && parent.chat !== row.chat_id)) throw new Error('群消息引用链或运行关联不一致');
    for (const ref of info.direct) {
      if (!document.get(row.tenant_id, ref.id, ref.document_id, ref.revision, ref.version, ref.version, Number(!!ref.shared_id))) {
        throw new Error('群消息引用的文档修订与绑定版本不一致');
      }
    }
    if (parent?.last === row.id) pending.delete(row.reply_to);
    if (row.last_id) pending.set(row.id, { chat: row.chat_id, last: row.last_id, guard: info.guard });
  }
}
