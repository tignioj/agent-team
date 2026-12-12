import { isDeepStrictEqual } from 'node:util';
import { audit, db, fail, requiredText } from './core.js';
import { chatFor, space } from './chat-access.js';
import { messagesFor } from './chat-messages.js';
import { resourceLookup } from './resource-access.js';
import { compareTasks } from '../shared/task-comparison.ts';
import { consistentHistory, storedPlan } from './task-integrity.ts';
import { taskCsv } from './task-export.ts';

const limit = 200;

export function pilotLabel(value) {
  const label = requiredText(value, '试点标签', 32).normalize('NFC');
  if (!label.isWellFormed() || label.length > 32 || /[\r\n\t]/.test(label)) fail(400, '试点标签请使用 32 字以内的单行文字');
  return label;
}

export function taskComparison(req, filters = req.query, asOf = Date.now()) {
  const chat = chatFor(req);
  if (!chat.can_manage) fail(403, '仅群管理者可查看试点对比');
  const { days = '30' } = filters;
  if (!['7','30','90'].includes(days)) fail(400, '试点周期须为 7、30 或 90 天');
  const since = asOf - Number(days) * 86400000;
  const pilot = filters.pilot === undefined ? null : pilotLabel(filters.pilot);
  const agents = resourceLookup(req.user, space(req), 'agent');
  const reader = messagesFor(req, agents);
  const tasks = db.prepare(`SELECT t.id,t.version,t.source_id,t.latest_id,t.pilot,t.status,t.step,t.running_id,
      t.steps
    FROM chat_tasks t JOIN chat_task_events e ON e.task_id=t.id AND e.version=1 AND e.kind='create'
    WHERE t.chat_id=? AND t.tenant_id=? AND t.space_id=? AND e.at_ms>=?
      ${pilot ? "AND t.pilot<>'' AND t.pilot=?" : ''}
    ORDER BY e.at_ms DESC,t.rowid DESC`).iterate(chat.id, req.user.tenant_id, req.params.spaceId, since, ...(pilot ? [pilot] : []));
  const events = db.prepare(`SELECT e.version,e.kind,e.step,e.run_id,e.message_id,e.at_ms,e.planned,e.return_category,r.agent_id,
      count(c.step) AS calls, count(c.total_tokens) AS reported, coalesce(sum(c.total_tokens),0) AS tokens
    FROM chat_task_events e LEFT JOIN agent_runs r ON e.kind='start' AND r.id=e.run_id
    LEFT JOIN agent_model_calls c ON c.run_id=r.id
    WHERE e.task_id=? GROUP BY e.version ORDER BY e.version`);
  const sample = [];
  const readable = id => !reader.get(id).message.restricted;
  for (const row of tasks) {
    if (!readable(row.source_id) || !readable(row.latest_id)) continue;
    const plan = storedPlan(row);
    if (!plan) continue;
    const data = events.all(row.id);
    // Check all previous attempts as well as the final result. Omit the
    // whole task, including its label, when an older dependency was revoked.
    if (data.length !== row.version || !consistentHistory({ ...row, planned: plan.length }, data)) continue;
    if (data.some(item => !readable(item.message_id) || (item.agent_id && !agents.has(item.agent_id)))) continue;
    sample.push({ label: row.pilot, events: data });
    if (sample.length > limit) break;
  }
  return { days: Number(days), limit, truncated: sample.length > limit, ...compareTasks(sample.slice(0, limit)) };
}

export function exportComparison(req) {
  const asOf = Date.now();
  const { days, pilot, expected } = req.body;
  const report = taskComparison(req, { days, pilot }, asOf);
  // Only use the submitted numbers to detect a stale view. The export is
  // generated entirely from the currently authorized sample in this transaction.
  const { overall, limit, truncated } = report;
  if (!report.total || !isDeepStrictEqual(expected, { overall, limit, truncated })) {
    fail(409, '可见指标已变化，请核对刷新后的数据再下载');
  }
  const csv = taskCsv(report, pilot !== undefined, asOf);
  audit(req, 'chat.task.export', { space_id: req.params.spaceId, target_id: req.params.chatId });
  return { csv };
}
