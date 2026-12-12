import { audit, checkVersion, db, fail } from './core.js';
import { chatFor, members } from './chat-access.js';
import { messagesFor } from './chat-messages.js';
import { isReturnCategory } from '../shared/task-state.ts';

const labels = {
  create: '创建并指派', assign: '调整分工', replan: '重新编排', advance: '步骤完成', ready: '提交验收',
  submit: '提交核实结果', approve: '验收通过', return: '退回重做', cancel: '取消任务',
};

// Write once inside the task mutation. For a return/replan, remember the
// outgoing message guard even though the live task resets to its root.
export function taskEvent(req, key, action, run = null, guard = null) {
  const { chatId, spaceId } = req.params;
  const category = action === 'return' ? req.body.return_category ?? null : null;
  const row = db.prepare(`INSERT INTO chat_task_events(task_id,version,kind,step,planned,message_id,actor_id,run_id,return_category)
    SELECT id,version,?,step,json_array_length(steps),coalesce(?,latest_id),?,?,?
    FROM chat_tasks WHERE id=? AND tenant_id=? AND space_id=? AND chat_id=? RETURNING step`)
    .get(action, guard, req.user.id, run, category, key, req.user.tenant_id, spaceId, chatId);
  if (!row) fail(409, '任务状态已变化');
  db.prepare("UPDATE chats SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(chatId);
  audit(req, 'chat.task', { space_id: spaceId, target_id: key,
    detail: action === 'start' ? '执行步骤 ' + (row.step + 1) : labels[action] });
}

export function taskHistory(req) {
  const chat = chatFor(req);
  const { before, version } = req.query;
  const task = db.prepare('SELECT id,version,source_id,latest_id FROM chat_tasks WHERE chat_id=? AND id=?')
    .get(chat.id, req.params.taskId);
  if (!task) fail(404, '群任务不存在');
  const reader = messagesFor(req);
  reader.requireMessage(task.source_id);
  reader.requireMessage(task.latest_id);
  checkVersion(task, Number(version));
  if (before !== undefined && (typeof before !== 'string' || !/^[1-9]\d*$/.test(before) || Number(before) > task.version)) {
    fail(400, '记录的翻页位置无效');
  }
  const roster = new Map(members(req.params.spaceId, chat.id).map(person => [person.id, person.name]));
  const limit = 20;
  const rows = db.prepare(`SELECT e.version,e.at_ms,e.step,e.planned,e.kind,e.actor_id,e.message_id,e.return_category,
      CASE WHEN p.kind='start' AND p.run_id=e.run_id AND e.at_ms>=p.at_ms THEN e.at_ms-p.at_ms END AS duration_ms,
      r.interrupted,r.stopped_by IS NOT NULL AS stopped
    FROM chat_task_events e
    LEFT JOIN chat_task_events p ON p.task_id=e.task_id AND p.version=e.version-1
    LEFT JOIN agent_runs r ON r.id=e.run_id
    WHERE e.task_id=? AND e.version<? ORDER BY e.version DESC LIMIT ?`)
    .all(task.id, before ? Number(before) : task.version + 1, limit + 1);
  const items = rows.slice(0, limit).map(row => {
    if (reader.get(row.message_id).message.restricted) return { restricted: true, version: row.version };
    const { version, at_ms, step, planned, kind, duration_ms } = row;
    return { version, at_ms, step, planned, kind, duration_ms, actor: roster.get(row.actor_id) ?? null,
      ...(kind === 'return' && isReturnCategory(row.return_category) && { return_category: row.return_category }),
      ...(kind === 'failed' && { reason: row.interrupted ? 'interrupted' : row.stopped ? 'stopped' : 'failed' }) };
  });
  const next = rows.length > limit ? items.at(-1).version : null;
  return { version: task.version, items, next, partial: !next && items.at(-1)?.version !== 1 };
}
