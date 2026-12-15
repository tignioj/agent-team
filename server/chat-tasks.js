import { checkVersion, db, fail, id, requiredText, route, withSession } from './core.js';
import { requireResource, visibleById } from './resource-access.js';
import { agentConfig, executionScope } from './agent-config.js';
import { runAgent } from './agents.js';
import { append, chatFor, checkAgent, members, space } from './chat-access.js';
import { messagesFor } from './chat-messages.js';
import { deliveryFor } from './task-delivery.js';
import { captureInputs } from './evidence.js';
import { createArtifact } from './artifacts.js';
import { indexStatus } from './document-access.js';
import { indexWarning } from '../shared/source-status.ts';
import { taskEvent, taskHistory } from './task-history.js';
import { exportComparison, pilotLabel, taskComparison } from './task-comparison.js';
import { pollingView } from './revalidated-view.js';
import { parseTaskPlan, storedPlan } from './task-integrity.ts';
import { isReturnCategory, isWorking, taskActions, transition } from '../shared/task-state.ts';

function assignee(req, key) {
  if (!members(req.params.spaceId, req.params.chatId).some(m => m.id === key && m.role !== 'viewer')) {
    fail(400, '请选择群内非访客成员负责');
  }
  return key;
}

function stepsFor(req, steps) {
  let plan;
  try { plan = parseTaskPlan(steps); }
  catch (error) { fail(400, error.message); }
  for (const { agent_id, version, q } of plan) {
    checkAgent(req, agent_id);
    const resource = requireResource(req.user, space(req), agent_id);
    checkVersion(resource, version);
    const config = agentConfig(req.user, agent_id, version);
    if (!config?.sources.length || !resource.can_run) fail(403, '请选择允许调用的问答 Agent');
    if (!q && config.engine === 'local') fail(400, '本地检索步骤需填写关键词');
  }
  return plan;
}

function create(req) {
  const chat = chatFor(req);
  const path = space(req, true);
  const { body, user } = req;
  checkVersion(chat, body.chat_version);
  messagesFor(req).requireMessage(body.source_id);
  const key = id();
  const assigned = assignee(req, body.assignee_id);
  const reviewer = body.reviewer_id ? assignee(req, body.reviewer_id) : assigned === user.id
    ? members(path.space_id, chat.id).find(m => m.id !== user.id && m.role !== 'viewer')?.id : user.id;
  if (!reviewer || assigned === reviewer) fail(400, '请选择另一位非访客成员验收');
  const steps = stepsFor(req, body.steps ?? []);
  const title = requiredText(body.title, '任务标题', 100);
  const pilot = body.pilot === undefined || body.pilot === '' ? '' : pilotLabel(body.pilot);
  deliveryFor(req).ensure({ assignee_id: assigned, reviewer_id: reviewer, step: 0,
    source_id: body.source_id, latest_id: body.source_id }, steps);
  const open = db.prepare("SELECT count(*) n FROM chat_tasks WHERE chat_id=? AND status NOT IN ('done','cancelled')").get(chat.id).n;
  if (open >= 50) fail(409, '请先处理已有的 50 个待办任务');
  db.prepare(`INSERT INTO chat_tasks (id,tenant_id,space_id,chat_id,title,pilot,creator_id,assignee_id,reviewer_id,steps,source_id,latest_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(key, user.tenant_id, path.space_id, chat.id, title, pilot, user.id, assigned, reviewer,
    JSON.stringify(steps), body.source_id, body.source_id);
  taskEvent(req, key, 'create');
  return { id: key, version: 1 };
}

function rights(chat, user, task) {
  const mine = task.assignee_id === user.id && chat.can_task;
  const manage = chat.can_task && (chat.can_manage || user.id === task.creator_id);
  return { mine, manage, review: chat.can_task && user.id === task.reviewer_id && !mine };
}

export function taskList(req, chat, agents, reader) {
  const delivery = deliveryFor(req);
  const rows = db.prepare(`SELECT t.*,
      (SELECT CASE WHEN r.interrupted THEN 'interrupted' WHEN r.stopped_by IS NOT NULL THEN 'stopped' ELSE 'failed' END
       FROM chat_task_events e JOIN agent_runs r ON r.id=e.run_id
       WHERE e.task_id=t.id AND e.version=t.version AND e.kind='failed') AS retry_reason
    FROM chat_tasks t WHERE t.chat_id=? ORDER BY
    t.status IN ('done','cancelled'), t.updated_at DESC, t.rowid DESC LIMIT 80`).all(chat.id);
  const files = rows.map(row => row.artifact_id).filter(Boolean);
  const reports = files.length && visibleById(req.user, space(req), files, 'file');
  return rows.map(task => {
    const { id, status, step, title, creator_id, assignee_id, reviewer_id, version, updated_at } = task;
    const note = task.note_source_id && reader.get(task.note_source_id).message.restricted ? '验收意见不可见' : task.note;
    const source = reader.get(task.source_id).message;
    const latest = reader.get(task.latest_id).message;
    if (source.restricted || latest.restricted) {
      const cancel = rights(chat, req.user, task).manage && (isWorking(task) || status === 'review');
      return { id, restricted: true, ...(cancel && { can_cancel: true, version }) };
    }
    const plan = storedPlan(task);
    if (!plan) return { id, restricted: true, invalid: true };
    const access = rights(chat, req.user, task);
    const problem = access.manage && (isWorking(task) || status === 'review') && delivery.issue(task, plan);
    const steps = plan.map(row => {
      const agent = agents.find(a => a.id === row.agent_id);
      if (!agent) return { blocked: 'Agent 已移除或不可见' };
      return { ...row, name: agent.name, engine: agent.engine, model: agent.model,
        blocked: agent.version !== row.version ? 'Agent 已更新，请重新编排' : agent.blocked };
    });
    const output = task.artifact_id && reports.get(task.artifact_id);
    return { id, status, step, title, creator_id, assignee_id, reviewer_id, note, version, updated_at, steps,
      ...access, ...(problem && { assignment_issue: problem }),
      ...(task.pilot && { pilot: task.pilot }),
      ...(task.retry_reason && { retry_reason: task.retry_reason }),
      source: { id: source.id, content: source.content.slice(0, 280).toWellFormed() },
      result: latest.id === source.id ? null : { ...latest, content: latest.content.slice(0, 4000).toWellFormed(), truncated: latest.content.length > 4000 },
      artifact: output ? { id: output.id, name: output.name } : null };
  });
}

function load(req, version) {
  const chat = chatFor(req);
  space(req, true);
  if (req.body.chat_version !== undefined && req.body.chat_version !== chat.version) {
    fail(409, '群设置已变化，请核对当前成员和任务后重试');
  }
  const task = db.prepare('SELECT * FROM chat_tasks WHERE chat_id=? AND id=?').get(chat.id, req.params.taskId);
  if (!task) fail(404, '群任务不存在');
  checkVersion(task, version);
  if (['cancelled', 'done'].includes(task.status)) fail(409, '此任务已经结束');
  const steps = storedPlan(task);
  if (!steps) fail(409, '任务进度与步骤配置不一致，请联系管理员核查');
  return { chat, task, steps, ...rights(chat, req.user, task) };
}

function publish(req, chat, task, latest) {
  if (!chat.can_set_access || req.body.confirm_publish !== true) fail(403, '需空间所有者确认发布至本空间');
  const path = space(req, true);
  const agentId = latest.message.agent_id;
  if (!agentId || !latest.direct.some(input => input.cited)) fail(409, '仅可发布有引用的 Agent 验收结果');
  checkAgent(req, agentId);
  const resource = requireResource(req.user, path, agentId);
  checkVersion(resource, latest.agent_version);
  const config = agentConfig(req.user, agentId, resource.version);
  const scope = executionScope(req.user, path, resource, config);
  if (!resource.can_run || !scope.outputs.includes('file')) fail(403, '当前不允许生成静态报告');
  if (indexWarning(scope.index)) fail(409, indexWarning(scope.index));
  const artifact = createArtifact({ user: req.user, path, name: req.body.name, output: 'file',
    content: latest.message.content, runId: latest.run_id, origin: '群任务验收',
    inputs: [...latest.direct, ...latest.prior.map(ref => ({ ...ref, cited: false }))] });
  db.prepare('UPDATE agent_runs SET output_id=? WHERE id=?').run(artifact.id, latest.run_id);
  return artifact;
}

// A missing exception may never have matched the query. Recheck every
// completed step's pinned libraries, not just the final answer's citations.
function checkCoverage(user, steps) {
  const seen = new Set();
  for (const step of steps) {
    const config = agentConfig(user, step.agent_id, step.version);
    if (!config) fail(409, '任务所用的 Agent 版本不可用，请重新编排');
    for (const source of config.sources) {
      const snapshot = { tenant: user.tenant_id, resource: source.id, version: source.version,
        shared: Number(!!source.shared_id) };
      const key = JSON.stringify(snapshot);
      if (seen.has(key)) continue;
      seen.add(key);
      const status = indexStatus(snapshot);
      if (status.gap === 'required') fail(409, indexWarning(status));
    }
  }
}

function update(req) {
  const { body } = req;
  const state = load(req, body.version);
  const { chat, task, steps } = state;
  if (task.status === 'running') fail(409, '请先等待该步骤完成或停止运行');
  const action = body.action;
  const next = taskActions(task, steps.length, state).get(action);
  // A run must go through the separate execution endpoint and reserve a run ID.
  if (!next || action === 'run') fail(403, '当前身份或任务阶段不支持此操作，仅指定的独立验收人可通过或退回');
  if (body.return_category != null && (action !== 'return' || !isReturnCategory(body.return_category))) {
    fail(400, '退回时请选择有效的退回分类');
  }
  // Withdrawing a stale task must remain possible after losing all evidence.
  // Do not load, return, or quote the restricted message in that case.
  const latest = action === 'cancel' ? null : messagesFor(req).requireMessage(task.latest_id);
  const { status, step } = next;
  let { latest_id, assignee_id, reviewer_id, note, note_source_id } = task;
  let plan = steps, artifact = null;
  if (action === 'submit') {
    const content = requiredText(body.content, '核实结果', 4000);
    latest_id = append(req, content, null, false, [], latest).id;
  } else if (action === 'assign') {
    if (status !== 'review') assignee_id = assignee(req, body.assignee_id);
    reviewer_id = assignee(req, body.reviewer_id ?? reviewer_id);
    if (assignee_id === reviewer_id) fail(400, '负责人和验收人必须不同');
  } else if (action === 'replan') {
    plan = stepsFor(req, body.steps);
    if (body.assignee_id !== undefined) assignee_id = assignee(req, body.assignee_id);
    if (body.reviewer_id !== undefined) reviewer_id = assignee(req, body.reviewer_id);
    if (assignee_id === reviewer_id) fail(400, '负责人和验收人必须不同');
    latest_id = task.source_id;
  } else if (action === 'return') {
    note = requiredText(body.note, '退回原因', 500);
    note_source_id = latest_id;
    latest_id = task.source_id;
  } else if (action === 'approve') {
    checkCoverage(req.user, steps);
    if (body.confirm_publish === true || body.name !== undefined) artifact = publish(req, chat, task, latest);
    note = body.note ? requiredText(body.note, '验收说明', 500) : '';
    note_source_id = latest_id;
  }
  if (['assign', 'replan', 'submit'].includes(action)) {
    deliveryFor(req).ensure({ source_id: task.source_id, latest_id, assignee_id, reviewer_id, status, step }, plan);
  }
  db.prepare(`UPDATE chat_tasks SET status=?, step=?,latest_id=?,assignee_id=?,reviewer_id=?,note=?,note_source_id=?,steps=?,artifact_id=?,
    version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(status, step, latest_id, assignee_id, reviewer_id, note, note_source_id, JSON.stringify(plan), artifact?.id ?? null, task.id);
  taskEvent(req, task.id, action, null, ['return', 'replan'].includes(action) ? task.latest_id : null);
  return { id: task.id, version: task.version + 1, status, artifact };
}

async function advance(req, res) {
  const body = req.body;
  const { chat, task, steps, next, parent, source, config, started } = withSession(req, () => {
    const state = load(req, body.version);
    const { chat, task, steps } = state;
    if (!state.mine) fail(403, '仅当前负责人可执行任务步骤');
    const started = taskActions(task, steps.length, state).get('run');
    if (!started) fail(409, '当前无可执行的步骤');
    const next = steps[task.step];
    checkAgent(req, next.agent_id);
    checkVersion(requireResource(req.user, space(req), next.agent_id), next.version);
    checkCoverage(req.user, steps.slice(0, task.step + 1));
    const config = agentConfig(req.user, next.agent_id, next.version);
    const reader = messagesFor(req);
    const parent = reader.requireMessage(task.latest_id, config.engine === 'model');
    const source = reader.requireMessage(task.source_id, config.engine === 'model');
    deliveryFor(req).ensure(task, steps);
    return { chat, task, steps, next, parent, source, config, started };
  });
  req.params.id = next.agent_id;
  req.body = { space_id: req.params.spaceId, task: next.task, q: next.q, version: next.version,
    confirm_model: body.confirm_model, model_version: body.model_version };
  let running = null;
  const result = await runAgent(req, {
    background: source.message.id === parent.message.id ? [source.context] : [source.context, parent.context],
    check() {
      const current = load(req, task.version + Number(!!running));
      checkVersion(checkAgent(req, next.agent_id), chat.version);
      if (!current.mine || current.task.running_id !== running) fail(409, '任务负责人或进度已变化');
      messagesFor(req).requireMessage(task.latest_id, config.engine === 'model');
    },
    start(runId) {
      running = runId;
      db.prepare('UPDATE chat_tasks SET status=?,running_id=?,version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?')
        .run(started.status, runId, task.id);
      taskEvent(req, task.id, 'start', runId);
    },
    finish({ id, answer, references, warnings }) {
      if (!references.length || warnings.length) fail(409, '证据不足或索引不完整，本步骤未推进。请核实资料和检索词');
      checkCoverage(req.user, steps.slice(0, task.step));
      const inputs = captureInputs(references, config);
      const reply = append(req, answer, id, true, inputs, parent);
      const event = started.step + 1 === steps.length ? 'ready' : 'advance';
      const completed = transition(started, steps.length, event);
      if (!completed) fail(409, '当前进度无法完成本步骤');
      deliveryFor(req).ensure({ ...task, ...completed, latest_id: reply.id }, steps);
      db.prepare(`UPDATE chat_tasks SET status=?,step=?,latest_id=?,running_id=NULL,version=version+1,
        updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(completed.status, completed.step, reply.id, task.id);
      taskEvent(req, task.id, event, id);
    },
  });
  res.json({ id: task.id, run_id: result.id, version: task.version + 2 });
}

export function registerTasks(app, root) {
  const path = root + '/:chatId/tasks';
  app.post(path, route(create));
  app.get(path + '/comparison', pollingView(taskComparison));
  app.post(path + '/comparison/export', route(exportComparison));
  app.get(path + '/:taskId/history', pollingView(taskHistory));
  app.put(path + '/:taskId', route(update));
  app.get(path + '/:taskId/result', route(req => {
    const chat = chatFor(req);
    const task = db.prepare('SELECT latest_id,version FROM chat_tasks WHERE chat_id=? AND id=?').get(chat.id, req.params.taskId);
    checkVersion(task, Number(req.query.version));
    const { message } = messagesFor(req).requireMessage(task.latest_id);
    return { content: message.content };
  }));
  app.post(path + '/:taskId/run', advance);
}
