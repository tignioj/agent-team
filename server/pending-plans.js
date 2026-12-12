import { db } from './core.js';
import { chatFor } from './chat-access.js';
import { messagesFor } from './chat-messages.js';
import { storedPlan } from './task-integrity.ts';

// Find plans pinned to the version being replaced, or (without a target)
// steps that already need replanning. A resource permission alone must never
// reveal private rooms, task titles or a reply whose evidence has been revoked.
export function* pendingPlans(user, path, visible, target = null) {
  const rows = db.prepare(`SELECT t.id,t.chat_id,t.title,t.status,t.step,t.version,t.creator_id,t.assignee_id,
      t.source_id,t.latest_id,t.steps,t.running_id,c.name AS room,a.agent_id,
      json_extract(t.steps,step.fullkey||'.version') AS pinned, r.version AS current
    FROM chat_members me
    JOIN chats c ON c.id=me.chat_id
    JOIN chat_tasks t ON t.chat_id=c.id
    JOIN json_each(t.steps) step ON step.type='object' AND step.key>=t.step
    JOIN chat_agents a ON a.chat_id=c.id AND a.agent_id=json_extract(t.steps,step.fullkey||'.agent_id')
    JOIN resources r ON r.id=a.agent_id AND r.deleted_at IS NULL
    WHERE me.tenant_id=? AND me.user_id=? AND me.space_id=? AND t.status IN ('open','active')
      AND ${target ? "a.agent_id=? AND json_extract(t.steps,step.fullkey||'.version')=r.version"
        : "json_extract(t.steps,step.fullkey||'.version')<>r.version"}
    ORDER BY t.updated_at DESC,t.rowid DESC,step.key`)
    .iterate(user.tenant_id, user.id, path.space_id, ...(target ? [target] : []));
  const chats = new Map(), seen = new Set();
  for (const row of rows) {
    if (seen.has(row.id) || !visible.has(row.agent_id) || !storedPlan(row)) continue;
    const chatId = row.chat_id;
    if (!chats.has(chatId)) {
      const req = { user, params: { chatId, spaceId: path.space_id } };
      chats.set(chatId, { chat: chatFor(req), reader: messagesFor(req, visible) });
    }
    const { chat, reader } = chats.get(chatId);
    const manage = chat.can_manage || row.creator_id === user.id;
    if (!chat.can_task || (!manage && row.assignee_id !== user.id)) continue;
    if (reader.get(row.source_id).message.restricted || reader.get(row.latest_id).message.restricted) continue;
    seen.add(row.id);
    yield { id: row.id, chat_id: chatId, room: row.room, title: row.title, version: row.version,
      manage, agent: visible.get(row.agent_id).name, from: row.pinned, to: row.current };
  }
}
