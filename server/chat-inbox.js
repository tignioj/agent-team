import { db, fail, requiredText } from './core.js';
import { space } from './chat-access.js';
import { messagesFor } from './chat-messages.js';
import { resourceLookup } from './resource-access.js';
import { storedPlan } from './task-integrity.ts';

// Counts and the inbox must agree. Neither a pending assignment nor a cursor
// is a grant to read an old title after losing the group or the evidence.
export function* assignments(req, path, filter = 'all', visible) {
  const rows = db.prepare(`SELECT t.id,t.chat_id,c.name AS room,t.title,t.status,t.version,t.updated_at,
      t.source_id,t.latest_id,t.step,t.steps,t.running_id
    FROM chat_members me JOIN members m ON m.space_id=me.space_id AND m.user_id=me.user_id
    JOIN chats c ON c.id=me.chat_id JOIN chat_tasks t ON t.chat_id=c.id
    WHERE me.user_id=? AND me.tenant_id=? AND me.space_id=? AND m.role<>'viewer'
      AND t.status IN ('open','active','review')
      AND ((?<>'review' AND t.assignee_id=me.user_id AND t.status IN ('open','active'))
        OR (?<>'work' AND t.reviewer_id=me.user_id AND t.status='review'))
    ORDER BY t.updated_at DESC,t.rowid DESC`)
    .iterate(req.user.id, req.user.tenant_id, path.space_id, filter, filter);
  const readers = new Map();
  for (const row of rows) {
    if (!storedPlan(row)) continue;
    const { source_id, latest_id, step, steps, running_id, ...task } = row;
    const chatId = task.chat_id;
    if (!readers.has(chatId)) {
      visible ??= resourceLookup(req.user, path, 'agent');
      readers.set(chatId, messagesFor({ user: req.user, params: { spaceId: path.space_id, chatId } }, visible));
    }
    const reader = readers.get(chatId);
    if (!reader.get(source_id).message.restricted && !reader.get(latest_id).message.restricted) yield task;
  }
}

export function inbox(req) {
  const path = space(req, true);
  const { filter = 'all', limit = '20', after } = req.query;
  if (!['all', 'work', 'review'].includes(filter)) fail(400, '请选择有效的待办类型');
  if (typeof limit !== 'string' || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit)) fail(400, '每页待办须为 1 至 50 条');
  let anchor = after === undefined ? null : requiredText(after, '翻页位置');
  const cursor = row => [filter, row.id, row.version].join(':');
  const items = [];
  for (const task of assignments(req, path, filter)) {
    if (anchor) {
      if (cursor(task) === anchor) anchor = null;
      continue;
    }
    if (items.length === Number(limit)) return { items, next: cursor(items.at(-1)) };
    items.push(task);
  }
  if (anchor) fail(409, '待办或权限已变化，请从首页重新查看');
  return { items, next: null };
}
