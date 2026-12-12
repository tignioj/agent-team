import { consistentHistory, storedPlan } from '../server/task-integrity.ts';

// These relationships are not captured by the simple message_id/run_id
// foreign keys. Check ownership and identity, never current authorizations:
// a later revocation must not make a valid historical backup unusable.
function verifyLinks(db, history) {
  const broken = db.prepare(`SELECT 1 FROM chat_tasks t
    JOIN chat_messages s ON s.id=t.source_id
    JOIN chat_messages m ON m.id=t.latest_id
    LEFT JOIN chat_messages n ON n.id=t.note_source_id
    LEFT JOIN agent_runs r ON r.id=t.running_id
    WHERE s.chat_id<>t.chat_id OR m.chat_id<>t.chat_id OR n.chat_id<>t.chat_id
      OR r.tenant_id<>t.tenant_id OR r.space_id<>t.space_id OR r.status<>'running' OR r.user_id<>t.assignee_id
    LIMIT 1`).get();
  if (broken) throw new Error('群任务的消息或运行关联不一致');
  if (!history) return;
  const badEvent = db.prepare(`SELECT 1 FROM chat_task_events e
    JOIN chat_tasks t ON t.id=e.task_id
    JOIN chat_messages m ON m.id=e.message_id
    LEFT JOIN agent_runs r ON r.id=e.run_id
    WHERE m.chat_id<>t.chat_id OR r.tenant_id<>t.tenant_id OR r.space_id<>t.space_id
      OR (e.kind IN ('start','ready','advance','failed'))<>(e.run_id IS NOT NULL)
      OR (e.kind IN ('start','ready','advance') AND e.actor_id IS NOT r.user_id)
      OR (e.kind IN ('ready','advance') AND (r.status<>'completed' OR m.run_id IS NOT r.id OR m.reply<>1))
      OR (e.kind='failed' AND r.status<>'failed')
      OR (e.kind='submit' AND (m.run_id IS NOT NULL OR m.user_id IS NOT e.actor_id))
    LIMIT 1`).get();
  if (badEvent) throw new Error('群任务执行记录与消息或运行关联不一致');
}

export function verifyTasks(db, { taskPlans, taskHistory }) {
  if (!taskPlans) return;
  verifyLinks(db, taskHistory);
  const pinned = db.prepare(`SELECT 1 FROM agent_versions a JOIN resources r ON r.id=a.resource_id
    WHERE a.tenant_id=? AND a.resource_id=? AND a.version=? AND r.space_id=? AND r.kind='agent'`);
  const first = taskHistory && db.prepare('SELECT version FROM chat_task_events WHERE task_id=? ORDER BY version LIMIT 1');
  const events = taskHistory && db.prepare(`SELECT version,kind,planned,step,message_id,run_id FROM chat_task_events
    WHERE task_id=? ORDER BY version`);
  let partial = 0;
  for (const task of db.prepare(`SELECT id,tenant_id,space_id,version,steps,step,status,source_id,latest_id,running_id
    FROM chat_tasks`).iterate()) {
    const plan = storedPlan(task);
    if (!plan || task.version < 1) throw new Error('群任务进度或步骤配置异常');
    if (plan.some(step => !pinned.get(task.tenant_id, step.agent_id, step.version, task.space_id))) {
      throw new Error('群任务引用的 Agent 版本不存在或不属于当前空间');
    }
    const start = first && first.get(task.id)?.version;
    if (start === 1) {
      if (!consistentHistory({ ...task, planned: plan.length }, events.iterate(task.id))) {
        throw new Error('群任务执行记录与任务进度不一致');
      }
    } else {
      // An upgrade cannot reconstruct events that predate history tracking.
      // Only check the consecutive suffix that is available.
      partial++;
      if (!start) continue;
      let version = start, last;
      for (const row of events.iterate(task.id)) {
        if (row.version !== version++ || row.kind === 'create') throw new Error('群任务后续执行记录不连续');
        last = row;
      }
      const running = last.kind === 'start' ? last.run_id : null;
      if (last.version !== task.version || last.step !== task.step || last.planned !== plan.length ||
          running !== task.running_id) {
        throw new Error('群任务后续记录与当前进度不一致');
      }
    }
  }
  return partial;
}
