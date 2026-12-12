import test from 'node:test';
import assert from 'node:assert/strict';
import { workspace, enableModel } from './workspace.js';
import { estimateCost } from '../shared/task-comparison.ts';

async function trial(t, suffix, lead = 'owner') {
  const state = await workspace(t, suffix);
  const { owner, editor, viewer, agent, root, kb, request, create } = state;
  const calls = await enableModel(t, state, (body, number) =>
    body.max_tokens === 160 ? '["保修期"]' : number === 3 ? '未引用条款' : '测试客户答复 [1]');
  const model = await create('agent', '模型代理', { engine: 'model', sources: [{ id: kb.id, version: 2 }] });
  const room = await request(state[lead], 'POST', root + '/chats',
    { name: '销售群', member_ids: [(lead === 'owner' ? editor : owner).id, viewer.id], agent_ids: [agent.id,model.id] });
  const path = root + '/chats/' + room.id;
  const source = await request(owner, 'POST', path + '/messages', { content: '模拟工单原文' });
  const localStep = { agent_id: agent.id, version: 1, task: '复核条款', q: '保修期' };
  const modelStep = { agent_id: model.id, version: 1, task: '汇总政策' };
  const make = (steps, pilot = '保修', expected) => request(owner, 'POST', path + '/tasks', {
    chat_version: 1, source_id: source.id, title: '客户身份不应进入指标', steps, pilot, assignee_id: editor.id,
    reviewer_id: owner.id,
  }, expected);
  const run = (id, version, status) => request(editor, 'POST', path + '/tasks/' + id + '/run', { version, confirm_model: true }, status);
  const change = (id, version, action, extra) => request(action === 'submit' ? editor : owner, 'PUT', path + '/tasks/' + id,
    { action, version, ...extra });
  const summary = (actor = owner, days = '30', status) => request(actor, 'GET',
    path + '/tasks/comparison?days=' + days, undefined, status);
  return { ...state, calls, make, run, change, summary, localStep, modelStep };
}

test('同类任务按原始分组比较，首轮退回后再通过不算首轮成功，重试和规划请求计费一次', async t => {
  const { make, run, change, summary, db, calls, localStep, modelStep, owner, viewer, editor } = await trial(t, 'comparison');
  await make([], 'x'.repeat(33), 400);
  await make([], '拆分\n行', 400);
  await summary(editor, '30', 403);
  await summary(viewer, '30', 403);
  await summary(owner, '365', 400);
  const manual = await make([]);
  await change(manual.id, 1, 'submit', { content: '人工结果' });
  await change(manual.id, 2, 'return', { note: '核实例外' });
  await change(manual.id, 3, 'submit', { content: '已核实' });
  await change(manual.id, 4, 'approve');
  const single = await make([modelStep]);
  await run(single.id, 1);
  await change(single.id, 3, 'approve');
  const multi = await make([localStep, { ...modelStep, q: '保修' }]);
  await run(multi.id, 1);
  await run(multi.id, 3, 409);
  await run(multi.id, 5);
  await change(multi.id, 7, 'approve');
  const changed = await make([localStep], '例外');
  await change(changed.id, 1, 'replan', { steps: [] });
  await change(changed.id, 2, 'cancel');
  await make([], '');
  const stamp = Date.now() - 400000;
  db.prepare('UPDATE chat_task_events SET at_ms=?+version*1500 WHERE task_id=?').run(stamp, manual.id);
  db.prepare(`UPDATE agent_model_calls SET total_tokens=123 WHERE run_id IN
    (SELECT run_id FROM chat_task_events WHERE task_id=? AND kind='start')`).run(single.id);
  const data = await summary();
  assert.equal(data.total, 5);
  assert.equal(data.groups.length, 2);
  assert.equal(data.truncated, false);
  const sample = data.groups.find(g => g.label === '保修');
  assert.equal(sample.total, 3);
  const [a,b,c] = sample.summary;
  assert.deepEqual([a.tasks, a.decided, a.first_approved, a.approved, a.returns, a.attempts], [1,1,0,1,1,0]);
  assert.deepEqual([a.submit_p50_ms, a.review_p50_ms, a.completion_p50_ms], [1500,1500,6000]);
  assert.deepEqual([b.mode, b.first_approved, b.attempts, b.calls, b.reported, b.tokens], ['single',1,1,2,2,246]);
  assert.deepEqual([c.mode, c.approved, c.attempts, c.failures, c.calls, c.reported], ['multi',1,3,1,2,0]);
  assert.equal(calls.length, 4);
  assert.equal(estimateCost(b, '100'), 0.0246);
  for (const value of ['', ' ', '-10', 'abc', '1e9999']) assert.equal(estimateCost(b, value), null);
  assert.equal(estimateCost(c, '100'), null);
  assert.equal(estimateCost(a, '100'), 0);
  const changedGroup = data.groups.find(g => g.label === '例外').summary;
  assert.deepEqual([changedGroup[1].replanned, changedGroup[1].cancelled, changedGroup[0].tasks], [1,1,0]);
  assert.equal(data.overall[0].pending, 1);
  assert.doesNotMatch(JSON.stringify(data), /客户|工单|原文|复核条款|模型代理|答复|核实例外|actor_id|task_id|user_id/);
  db.prepare('UPDATE chat_task_events SET at_ms=at_ms-? WHERE task_id=?').run(8 * 86400000, manual.id);
  assert.equal((await summary(owner, '7')).total, 4);
  assert.equal((await summary(owner, '30')).total, 5);
});

test('失去任一历史依据时整单退出对比，撤权不会留下单独的标签或计量', async t => {
  const { owner, editor, kb, db, request, make, run, change, summary, localStep } = await trial(t, 'comparison-acl', 'editor');
  const task = await make([localStep], '受限业务');
  await run(task.id, 1);
  await change(task.id, 3, 'return', { note: '补充' });
  await change(task.id, 4, 'replan', { steps: [] });
  const manual = await make([], '原有手工任务');
  assert.equal((await summary(editor)).total, 2);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { version: 0, access: 'none' });
  const trimmed = await summary(editor);
  assert.equal(trimmed.total, 1);
  assert.doesNotMatch(JSON.stringify(trimmed), /受限业务/);
  assert.equal((await summary(owner)).total, 2);
  db.prepare('DELETE FROM chat_task_events WHERE task_id=?').run(manual.id);
  assert.deepEqual((await summary(editor)).groups, []);
  assert.equal((await summary(owner)).total, 1);
});

test('试点上限按最新可见任务计算，不能由不完整历史挤占名额', async t => {
  const { make, db, summary } = await trial(t, 'comparison-limit');
  const original = await make([], '最旧');
  const now = Date.now();
  db.prepare('UPDATE chat_task_events SET at_ms=? WHERE task_id=?').run(now - 1000, original.id);
  db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<200)
    INSERT INTO chat_tasks(id,tenant_id,space_id,chat_id,title,pilot,creator_id,assignee_id,reviewer_id,source_id,latest_id,steps,version,status)
    SELECT 'trial-'||i,tenant_id,space_id,chat_id,title,CASE WHEN i=200 THEN '缺记录' ELSE '近期' END,
      creator_id,assignee_id,reviewer_id,source_id,latest_id,'[]',2,'cancelled'
    FROM chat_tasks,seq WHERE id=?`).run(original.id);
  db.prepare(`INSERT INTO chat_task_events(task_id,version,kind,step,planned,message_id,at_ms)
    SELECT id,1,'create',0,0,source_id,? FROM chat_tasks WHERE id LIKE 'trial-%'`).run(now - 500);
  const cancel = db.prepare(`INSERT INTO chat_task_events(task_id,version,kind,step,planned,message_id,at_ms)
    SELECT id,2,'cancel',0,0,source_id,? FROM chat_tasks WHERE id LIKE 'trial-%' AND id<>?`);
  cancel.run(now, 'trial-200');
  const exact = await summary();
  assert.deepEqual([exact.total, exact.truncated, exact.overall[0].cancelled], [200, false, 199]);
  assert.deepEqual(exact.groups.map(row => row.label), ['近期','最旧']);
  db.prepare(`INSERT INTO chat_task_events(task_id,version,kind,step,planned,message_id,at_ms)
    SELECT id,2,'cancel',0,0,source_id,? FROM chat_tasks WHERE id='trial-200'`).run(now);
  const clipped = await summary();
  assert.deepEqual([clipped.total, clipped.truncated, clipped.overall[0].cancelled], [200, true, 200]);
  assert.equal(clipped.groups.some(row => row.label === '最旧'), false);
});

test('同样条数但流转不成立的执行记录不能计入完成率、用量或标签', async t => {
  const { make, run, change, summary, db, localStep } = await trial(t, 'comparison-integrity');
  const a = await make([], '取消的任务');
  await change(a.id, 1, 'cancel');
  const b = await make([localStep], '步骤错位');
  await run(b.id, 1);
  const c = await make([localStep], '运行错位');
  await run(c.id, 1);
  const active = await make([], '正常');
  await change(active.id, 1, 'submit', { content: '已核对' });
  assert.equal((await summary()).total, 4);
  // All rows still satisfy SQLite enum checks and foreign keys.
  db.prepare("UPDATE chat_task_events SET kind='approve' WHERE task_id=? AND version=2").run(a.id);
  db.prepare("UPDATE chat_task_events SET step=0 WHERE task_id=? AND version=3").run(b.id);
  db.prepare('UPDATE chat_task_events SET run_id=(SELECT run_id FROM chat_task_events WHERE task_id=? AND version=2) WHERE task_id=? AND version=3')
    .run(b.id, c.id);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const result = await summary();
  assert.equal(result.total, 1);
  assert.deepEqual(result.groups.map(row => row.label), ['正常']);
  assert.equal(result.overall[0].approved, 0);
});
