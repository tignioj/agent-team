import { inspectMessage, provenanceFields } from './message-integrity.ts';

export const metadata = provenanceFields + ', m.lineage, m.reply_to';

// Read the dependency metadata alone, even when checking a published
// artifact. This does not confer permission to read the original chat.
export function messageInspector(db, chatId) {
  const checked = new Map();
  const ancestor = db.prepare(`SELECT ${metadata} FROM chat_messages m
    LEFT JOIN agent_runs r ON r.id=m.run_id WHERE m.chat_id=? AND m.id=?`);
  // Verify each ancestor at most once per snapshot. Ordinary quotes can
  // nest indefinitely, so never recurse or copy their text into the stack.
  return function inspect(row) {
    const pending = [];
    let current = row;
    while (current && !checked.has(current.id)) {
      pending.push(current);
      const parent = current.reply_to;
      if (!parent || parent >= current.id || checked.has(parent)) break;
      current = ancestor.get(chatId, parent);
    }
    while (pending.length) {
      const item = pending.pop();
      checked.set(item.id, inspectMessage(item, checked.get(item.reply_to)?.guard));
    }
    return checked.get(row.id);
  };
}
