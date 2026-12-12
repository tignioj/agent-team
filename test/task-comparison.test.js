import test from 'node:test';
import assert from 'node:assert/strict';
import { workspace, enableModel } from './workspace.js';
import { estimateCost } from '../shared/task-comparison.ts';
import { compareRounds, readRound } from '../scripts/pilot-rounds.js';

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
  const summary = (actor = owner, days = '30', status, pilot) => request(actor, 'GET',
    path + '/tasks/comparison?days=' + days + (pilot === undefined ? '' : '&pilot=' + encodeURIComponent(pilot)), undefined, status);
  const download = (actor, { overall, limit, truncated, days }, pilot, status) => request(actor, 'POST',
    path + '/tasks/comparison/export', { days: String(days), pilot, expected: { overall, limit, truncated } }, status);
  return { ...state, chat: path, calls, make, run, change, summary, download, localStep, modelStep };
}

function parse({ csv }) {
  assert.ok(csv.startsWith('\uFEFF'));
  const [header, ...rows] = csv.slice(1).trimEnd().split('\r\n').map(row => row.split(','));
  assert.equal(new Set(header).size, header.length);
  assert.equal(rows.length, 3);
  return rows.map(row => {
    assert.equal(row.length, header.length);
    return Object.fromEntries(header.map((key, i) => [key,row[i]]));
  });
}

test('同类任务按原始分组比较，首轮退回后再通过不算首轮成功，重试和规划请求计费一次', async t => {
  const { make, run, change, summary, download, db, calls, localStep, modelStep, owner, viewer, editor } = await trial(t, 'comparison');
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
  db.prepare('UPDATE chat_task_events SET at_ms=?+version*1000 WHERE task_id=?').run(stamp, multi.id);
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
  assert.deepEqual(a.return_reasons, { unclassified: 1 });
  assert.deepEqual([a.returned_tasks, a.resubmitted, a.rework_samples, a.rework_p50_ms], [1,1,1,1500]);
  assert.deepEqual([a.submit_p50_ms, a.review_p50_ms, a.completion_p50_ms], [1500,1500,6000]);
  assert.deepEqual(a.completion_intervals, { other_ms: 3000, agent_ms: 0, review_ms: 3000 });
  assert.deepEqual([b.mode, b.first_approved, b.attempts, b.calls, b.reported, b.tokens], ['single',1,1,2,2,246]);
  assert.deepEqual([c.mode, c.approved, c.attempts, c.failures, c.calls, c.reported], ['multi',1,3,1,2,0]);
  assert.deepEqual(c.completion_intervals, { other_ms: 3000, agent_ms: 3000, review_ms: 1000 });
  assert.equal(c.completion_p50_ms, 7000);
  assert.equal(calls.length, 4);
  assert.equal(estimateCost(b, '100'), 0.0246);
  for (const value of ['', ' ', '-10', 'abc', '1e9999']) assert.equal(estimateCost(b, value), null);
  assert.equal(estimateCost(c, '100'), null);
  assert.equal(estimateCost(a, '100'), 0);
  const changedGroup = data.groups.find(g => g.label === '例外').summary;
  assert.deepEqual([changedGroup[1].replanned, changedGroup[1].cancelled, changedGroup[0].tasks], [1,1,0]);
  assert.equal(data.overall[0].pending, 1);
  const exported = await download(owner, { ...data, overall: sample.summary }, '保修');
  const [manualCsv, singleCsv, multiCsv] = parse(exported);
  const round = readRound(exported.csv);
  assert.equal(round.info.total, 3);
  assert.equal(round.groups.manual.return_reasons.unclassified, 1);
  assert.equal(round.groups.single.tokens_per_task, 246);
  assert.equal(round.groups.multi.tokens_per_task, null);
  assert.equal(round.groups.multi.attempts, 3);
  assert.equal(round.groups.multi.failures, 1);
  assert.equal(manualCsv['重做 P50（毫秒）'], '1500');
  assert.equal(manualCsv['首轮通过率（%）'], '0');
  assert.equal(manualCsv['完整总 Token'], '0');
  assert.equal(singleCsv['完整总 Token'], '246');
  assert.equal(singleCsv['按标签筛选'], '是');
  assert.equal(multiCsv['平均 Agent 执行（毫秒）'], '3000');
  assert.equal(multiCsv['未报用量请求'], '2');
  assert.equal(multiCsv['已报 Token'], '');
  assert.equal(multiCsv['完整总 Token'], '');
  assert.doesNotMatch(JSON.stringify(data), /客户|工单|原文|复核条款|模型代理|答复|核实例外|actor_id|task_id|user_id/);
  db.prepare('UPDATE chat_task_events SET at_ms=at_ms-? WHERE task_id=?').run(8 * 86400000, manual.id);
  assert.equal((await summary(owner, '7')).total, 4);
  assert.equal((await summary(owner, '30')).total, 5);
});

test('两轮工单由同一群的管理者分标签导出，保留首轮退回和失败重试，统计窗口重叠仍分开取样', async t => {
  const { owner, make, change, run, summary, download, localStep, modelStep } = await trial(t, 'pilot-round-trip');
  const files = [];
  for (const round of [1, 2]) {
    const tag = '轮次' + round;
    const { id } = await make([], tag);
    await change(id, 1, 'submit', { content: '保修答复' });
    if (round === 1) {
      await change(id, 2, 'return', { note: '核实例外条款', return_category: 'coverage' });
      await change(id, 3, 'submit', { content: '补齐条件' });
      await change(id, 4, 'approve');
    } else await change(id, 2, 'approve');
    const single = await make([modelStep], tag);
    await run(single.id, 1);
    await change(single.id, 3, 'approve');
    const multi = await make([localStep, { ...modelStep, q: '保修' }], tag);
    await run(multi.id, 1);
    if (round === 1) {
      await run(multi.id, 3, 409);
      await run(multi.id, 5);
      await change(multi.id, 7, 'approve');
    } else {
      await run(multi.id, 3);
      await change(multi.id, 5, 'approve');
    }
    const data = await summary(owner, '30', 200, tag);
    assert.equal(data.total, 3);
    const { csv } = await download(owner, data, tag);
    assert.doesNotMatch(csv, /轮次|客户|保修|条款/);
    files.push(csv);
  }
  const result = compareRounds(readRound(files[0]), readRound(files[1], 2));
  const [manual, single, multi] = result.groups;
  assert.equal(manual.delta.first_rate_pp, 100);
  assert.equal(manual.baseline.return_reasons.coverage, 1);
  assert.equal(manual.current.returns, 0);
  assert.equal(single.baseline.missing, 2);
  assert.equal(single.delta.tokens_per_task, null);
  assert.deepEqual([multi.baseline.failures, multi.current.failures], [1, 0]);
  assert.equal(result.notes.some(note => note.includes('重叠')), true);
});

test('失去任一历史依据时整单退出对比，撤权不会留下单独的标签或计量', async t => {
  const { owner, editor, kb, db, request, make, run, change, summary, download, localStep } = await trial(t, 'comparison-acl', 'editor');
  const task = await make([localStep], '受限业务');
  await run(task.id, 1);
  await change(task.id, 3, 'return', { note: '补充', return_category: 'evidence' });
  await change(task.id, 4, 'replan', { steps: [] });
  const manual = await make([], '原有手工任务');
  const original = await summary(editor);
  assert.equal(original.total, 2);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { version: 0, access: 'none' });
  const trimmed = await summary(editor);
  assert.equal(trimmed.total, 1);
  assert.doesNotMatch(JSON.stringify(trimmed), /受限业务|evidence/);
  await download(editor, original, undefined, 409);
  const visible = await download(editor, trimmed);
  assert.doesNotMatch(visible.csv, /受限业务|原有手工任务|补充/);
  assert.equal(parse(visible)[1]['创建任务'], '0');
  const hidden = await summary(editor, '30', 200, '受限业务');
  assert.deepEqual(hidden, await summary(editor, '30', 200, '不存在'));
  assert.equal(hidden.total, 0);
  assert.doesNotMatch(JSON.stringify(hidden), /受限业务|evidence/);
  assert.deepEqual((await summary(owner)).overall[1].return_reasons, { evidence: 1 });
  assert.equal((await summary(owner)).total, 2);
  db.prepare('DELETE FROM chat_task_events WHERE task_id=?').run(manual.id);
  assert.deepEqual((await summary(editor)).groups, []);
  assert.equal((await summary(owner)).total, 1);
});

test('试点导出只接受实时可见汇总，拒绝旧数值和非管理者，不复制任意文本到文件或审计', async t => {
  const { make, db, summary, download, owner, editor, viewer, chat } = await trial(t, 'comparison-csv');
  const label = '=1+2,私有标签';
  const empty = await summary();
  await download(owner, empty, undefined, 409);
  await make([], label);
  const data = await summary(owner, '7', 200, label);
  await download(editor, data, label, 403);
  await download(viewer, data, label, 403);
  await download(owner, { ...data, truncated: true }, label, 409);
  const forged = structuredClone(data);
  forged.overall[0].tokens = '=1+2';
  await download(owner, forged, label, 409);
  const result = await download(owner, data, label);
  assert.doesNotMatch(result.csv, /私有|客户|模拟|工单|原文|[=+@]|姓名|价格|费用|单价/);
  const [manual, single] = parse(result);
  assert.equal(manual['首轮通过率（%）'], '');
  assert.equal(manual['周期（天）'], '7');
  assert.equal(manual['已截断'], '否');
  assert.equal(single['完整总 Token'], '');
  assert.equal(single['创建任务'], '0');
  const audit = db.prepare("SELECT * FROM audit_events WHERE tenant_id=? AND action='chat.task.export'").all(owner.tenant_id);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].target_id, chat.split('/').at(-1));
  assert.equal(audit[0].detail, null);
  await make([], label);
  await download(owner, data, label, 409);
});

test('试点上限按最新可见任务计算，不能由不完整历史挤占名额', async t => {
  const { make, db, summary, owner, editor } = await trial(t, 'comparison-limit');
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
  const oldest = await summary(owner, '30', 200, '最旧');
  assert.deepEqual([oldest.total, oldest.truncated, oldest.overall[0].pending], [1, false, 1]);
  assert.deepEqual(oldest.groups.map(row => row.label), ['最旧']);
  assert.equal((await summary(owner, '30', 200, '最')).total, 0);
  assert.equal((await summary(owner, '30', 200, '%')).total, 0);
  await summary(editor, '30', 403, '最旧');
  await summary(owner, '30', 400, ' ');
  await summary(owner, '30', 400, 'x'.repeat(33));
  await summary(owner, '30', 400, '多\n行');
  await make([], '同组 + & # é');
  const normalized = await summary(owner, '30', 200, '同组 + & # e\u0301');
  assert.deepEqual(normalized.groups.map(row => row.label), ['同组 + & # é']);
  db.prepare("UPDATE chat_tasks SET pilot='近期' WHERE id='trial-200' OR id=?").run(original.id);
  const recent = await summary(owner, '30', 200, '近期');
  assert.deepEqual([recent.total, recent.truncated, recent.overall[0].cancelled], [200, true, 200]);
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

test('退回按事件计数，跨改编排核对再次送验，取消与时钟回退不扭曲重做耗时', async t => {
  const { make, change, run, localStep, summary, db, chat, request, owner, editor } = await trial(t, 'review-reasons');
  const { id } = await make([]);
  const url = chat + '/tasks/' + id;
  await change(id, 1, 'submit', { content: '第一次' });
  const note = '只留在当前任务的私有评语';
  for (const return_category of ['constructor','__proto__','自编内容', [], {}, 2]) {
    await request(owner, 'PUT', url, { version: 2, action: 'return', note, return_category }, 400);
  }
  await request(owner, 'PUT', url, { version: 2, action: 'approve', note, return_category: 'accuracy' }, 400);
  await request(editor, 'PUT', url, { version: 2, action: 'return', note, return_category: 'accuracy' }, 403);
  await change(id, 2, 'return', { note, return_category: 'accuracy' });
  await change(id, 3, 'replan', { steps: [localStep] });
  await run(id, 4);
  await change(id, 6, 'return', { note, return_category: 'evidence' });
  await run(id, 7);
  await change(id, 9, 'return', { note, return_category: 'evidence' });
  await change(id, 10, 'cancel');
  const stamp = Date.now() - 40000;
  db.prepare('UPDATE chat_task_events SET at_ms=?+version*1000 WHERE task_id=?').run(stamp, id);
  const read = async () => (await summary()).groups[0].summary[0];
  const first = await read();
  assert.deepEqual([first.returned_tasks, first.returns, first.resubmitted, first.rework_samples], [1,3,2,2]);
  assert.deepEqual(first.return_reasons, { accuracy: 1, evidence: 2 });
  assert.equal(first.rework_p50_ms, 2000);
  const history = await request(owner, 'GET', url + '/history?version=11');
  assert.deepEqual(history.items.filter(e => e.kind === 'return').map(e => e.return_category), ['evidence','evidence','accuracy']);
  assert.ok(!JSON.stringify([first, history]).includes(note));
  assert.throws(() => db.prepare("UPDATE chat_task_events SET return_category='other' WHERE task_id=? AND version=1").run(id), /CHECK/);
  db.prepare('UPDATE chat_task_events SET at_ms=? WHERE task_id=? AND version=9').run(stamp, id);
  const skew = await read();
  assert.deepEqual([skew.resubmitted, skew.rework_samples, skew.rework_p50_ms], [2,1,3000]);
});

test('完成耗时拆分保留改派中的验收等待与改编排后的执行，时钟回退只排除相应计时', async t => {
  const { make, change, run, owner, localStep, summary, db } = await trial(t, 'pilot-intervals');
  const { id } = await make([]);
  await change(id, 1, 'submit', { content: '首次送验' });
  await change(id, 2, 'assign', { reviewer_id: owner.id });
  await change(id, 3, 'return', { note: '核实' });
  await change(id, 4, 'replan', { steps: [localStep] });
  await run(id, 5);
  await change(id, 7, 'approve');
  const other = await make([]);
  await change(other.id, 1, 'submit', { content: '同步送验' });
  await change(other.id, 2, 'approve');
  const pending = await make([]);
  await change(pending.id, 1, 'submit', { content: '未结束' });
  const stamp = Date.now() - 30000;
  db.prepare('UPDATE chat_task_events SET at_ms=?+(version-1)*1000 WHERE task_id=?').run(stamp, id);
  db.prepare('UPDATE chat_task_events SET at_ms=? WHERE task_id=?').run(stamp, other.id);
  const read = async () => (await summary()).overall[0];
  const valid = await read();
  assert.deepEqual([valid.submit_samples, valid.review_samples, valid.completion_samples], [3, 2, 2]);
  assert.deepEqual([valid.completion_p50_ms, valid.completion_p95_ms], [0, 7000]);
  assert.deepEqual(valid.completion_intervals, { other_ms: 3000, agent_ms: 1000, review_ms: 3000 });
  // The endpoints still form a positive interval. A backward jump inside it
  // makes both the completion total and this individual rework time unsafe.
  db.prepare('UPDATE chat_task_events SET at_ms=? WHERE task_id=? AND version=6').run(stamp + 3500, id);
  const skew = await read();
  assert.deepEqual([skew.tasks, skew.approved, skew.decided, skew.returns, skew.attempts], [3, 2, 2, 1, 1]);
  assert.deepEqual([skew.submit_samples, skew.review_samples, skew.completion_samples], [3, 2, 1]);
  assert.deepEqual(skew.completion_intervals, { other_ms: 0, agent_ms: 0, review_ms: 0 });
  assert.deepEqual([skew.resubmitted, skew.rework_samples, skew.rework_p50_ms], [1, 0, null]);
});
