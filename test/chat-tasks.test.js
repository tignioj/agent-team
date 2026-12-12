import test from 'node:test';
import assert from 'node:assert/strict';
import { workspace, enableModel } from './workspace.js';

async function group(t, prefix, models) {
  const state = await workspace(t, prefix);
  const { request, editor, owner, viewer, root, agent, create, local } = state;
  const chats = root + '/chats';
  const kb = await create('kb', '补充说明');
  await request(owner, 'POST', '/resources/' + kb.id + '/documents', { ...local, name: '发票.md', content: '发票联络财务部', version: 1 });
  const { processNextIndex } = await import('../server/indexing.js');
  while (processNextIndex()) {}
  const calls = models ? await enableModel(t, state, models) : [];
  const report = await create('agent', '汇总助手', { sources: [{ id: kb.id, version: 2 }],
    outputs: ['file'], engine: models ? 'model' : 'local' });
  const data = { name: '售后核查', member_ids: [editor.id, viewer.id], agent_ids: [agent.id, report.id] };
  const room = await request(owner, 'POST', chats, data);
  const chat = chats + '/' + room.id;
  const message = (actor, data, status) => request(actor, 'POST', chat + '/messages', data, status);
  const source = await message(owner, { content: '核实售后条款，确认如何开票' });
  const detail = actor => request(actor, 'GET', chat);
  const plan = [{ agent_id: agent.id, version: 1, q: '保修', task: '查找政策' },
    { agent_id: report.id, version: 1, q: '发票', task: '整理开票方式和政策' }];
  const task = { title: '整理说明', assignee_id: editor.id, source_id: source.id, chat_version: 1 };
  const start = (actor, values, status) => request(actor, 'POST', chat + '/tasks', { ...task, ...values }, status);
  return { ...state, chat, chats, source, detail, report, calls, plan, message, start };
}

test('群消息只按明确选择进入模型，跨群引用失效，引用的上游权限不可绕过', async t => {
  const { request, editor, owner, message, chats, detail, agent, source, report, calls, kb } =
    await group(t, 'quote', () => '请确认 [1]');
  const hidden = await request(owner, 'POST', chats, { name: '私有群' });
  const row = await request(owner, 'POST', chats + '/' + hidden.id + '/messages', { content: '不应出现' });
  await message(editor, { content: '讨论', reply_to: row.id }, 404);
  await message(editor, { content: '保修', version: 1, agent_id: agent.id, reply_to: source.id });
  const answer = (await detail(owner)).messages.at(-1);
  assert.equal(answer.references[0].name, '政策.md');
  const ask = { content: '开票说明', q: '发票', agent_id: report.id, version: 1, reply_to: answer.id, confirm_model: true };
  await message(editor, ask);
  assert.doesNotMatch(JSON.stringify(calls[0]), /保修期两年/);
  await message(editor, { ...ask, include_quote: true });
  assert.match(JSON.stringify(calls[1]), /保修期两年/);
  await message(editor, { content: '引用', reply_to: answer.id });
  assert.equal((await detail(editor)).messages.at(-1).quote.name, '售后助手');
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  const rows = (await detail(editor)).messages;
  assert.ok(rows.at(-1).restricted && rows.at(-2).restricted);
  assert.equal(rows.at(-4).content, '请确认 [1]');
  assert.doesNotMatch(JSON.stringify(rows), /保修期两年|政策.md/);
  await message(editor, { content: '讨论', reply_to: answer.id }, 403);
});

test('按可见来源统计个人待办，撤权后不返回标题且允许发起人取消受限任务', async t => {
  const { chat, chats, request, owner, editor, viewer, message, agent, kb, start, detail } = await group(t, 'assigned');
  await message(editor, { content: '保修', agent_id: agent.id, version: 1 });
  const source_id = (await detail(editor)).messages.at(-1).id;
  const task = await start(editor, { source_id, assignee_id: editor.id, reviewer_id: owner.id });
  const count = async who => (await request(who, 'GET', chats))[0].my_tasks;
  assert.equal(await count(editor), 1);
  assert.equal(await count(owner), undefined);
  const inbox = () => request(editor, 'GET', chats + '/inbox');
  assert.equal((await inbox()).items[0].id, task.id);
  await request(viewer, 'GET', chats + '/inbox', undefined, 403);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { version: 0, access: 'none' });
  assert.equal(await count(editor), undefined);
  assert.deepEqual(await inbox(), { items: [], next: null });
  assert.deepEqual((await detail(editor)).tasks[0], { id: task.id, restricted: true, can_cancel: true, version: 1 });
  const update = (who, status) => request(who, 'PUT', chat + '/tasks/' + task.id, { action: 'cancel', version: 1 }, status);
  await update(viewer, 403);
  await update(editor);
  assert.equal((await detail(owner)).tasks[0].status, 'cancelled');
  assert.deepEqual((await detail(editor)).tasks[0], { id: task.id, restricted: true });
});

test('指定验收人独立通过或退回，管理者须显式改派后才能接手', async t => {
  const { request, owner, editor, viewer, start, chat, chats, detail, root } = await group(t, 'reviewer');
  const member = (await request(owner, 'GET', root + '/members')).members.find(m => m.user_id === viewer.id);
  await request(owner, 'PATCH', root + '/members/' + viewer.id, { version: member.version, role: 'editor' });
  const task = await start(owner, { reviewer_id: viewer.id });
  const update = (who, version, action, data, status) => request(who, 'PUT', chat + '/tasks/' + task.id,
    { action, version, ...data }, status);
  await update(editor, 1, 'submit', { content: '已有依据' });
  assert.equal((await detail(owner)).tasks[0].review, false);
  await update(owner, 2, 'approve', {}, 403);
  await update(owner, 2, 'return', { note: '补充依据' }, 403);
  const reviews = async who => (await request(who, 'GET', chats + '/inbox?filter=review')).items.map(t => t.id);
  assert.deepEqual(await reviews(owner), []);
  assert.deepEqual(await reviews(viewer), [task.id]);
  await update(owner, 2, 'assign', { reviewer_id: owner.id });
  assert.deepEqual(await reviews(owner), [task.id]);
  assert.deepEqual(await reviews(viewer), []);
  await update(viewer, 3, 'approve', {}, 403);
  await update(owner, 3, 'approve');
  assert.deepEqual(await reviews(owner), []);
});

test('跨群待办按本人分工筛选、分页，状态变化后旧游标失效', async t => {
  const { request, owner, editor, start, chat, chats } = await group(t, 'inbox');
  const other = await request(owner, 'POST', chats, { name: '复核群', member_ids: [editor.id] });
  const path = chats + '/' + other.id;
  const msg = await request(owner, 'POST', path + '/messages', { content: '确认事项' });
  const review = await request(editor, 'POST', path + '/tasks', { source_id: msg.id, assignee_id: owner.id,
    reviewer_id: editor.id, chat_version: 1, title: '交叉验收' });
  await request(owner, 'PUT', path + '/tasks/' + review.id, { version: 1, action: 'submit', content: '回复正文' });
  const task = await start(owner, {});
  const list = (who, query = {}, status) => request(who, 'GET', chats + '/inbox?' + new URLSearchParams(query), undefined, status);
  const result = await list(editor);
  assert.deepEqual(new Set(result.items.map(item => item.room)), new Set(['售后核查', '复核群']));
  assert.doesNotMatch(JSON.stringify(result), /回复正文|确认事项/);
  assert.equal((await list(editor, { filter: 'review' })).items[0].id, review.id);
  assert.deepEqual((await list(editor, { filter: 'work' })).items.map(x => x.id), [task.id]);
  await list(editor, { filter: 'somebody' }, 400);
  const first = await list(editor, { limit: 1 });
  const second = await list(editor, { after: first.next, limit: 1 });
  assert.deepEqual([...first.items, ...second.items], result.items);
  assert.equal(second.next, null);
  await list(owner, { after: first.next }, 409);
  await list(editor, { after: first.next, filter: 'work' }, 409);
  await request(editor, 'PUT', chat + '/tasks/' + task.id, { version: 1, action: 'submit', content: '已核实' });
  await list(editor, { after: first.next }, 409);
});

test('两步协作、非本人验收、保存报告，旧步骤来源被撤回后报告与下游回答一起隐藏', async t => {
  const { start, owner, editor, viewer, chat, request, detail, plan, calls, here, kb, db } =
    await group(t, 'chain', () => '售后与开票汇总 [1]');
  await start(viewer, {}, 403);
  await start(owner, { assignee_id: viewer.id }, 400);
  const task = await start(owner, { steps: plan });
  const url = chat + '/tasks/' + task.id;
  const advance = (actor, version, confirm_model, status) => request(actor, 'POST', url + '/run', { version, confirm_model }, status);
  await advance(owner, 1, false, 403);
  const first = await advance(editor, 1, false);
  await advance(editor, 1, true, 409);
  await advance(editor, first.version, false, 400);
  assert.equal((await detail(owner)).tasks[0].status, 'active');
  const next = await advance(editor, first.version, true);
  assert.match(JSON.stringify(calls[0]), /保修期两年/);
  const check = (actor, extra, status) => request(actor, 'PUT', url, { version: next.version, action: 'approve', ...extra }, status);
  await check(editor, {}, 403);
  await check(owner, { name: '服务报告' }, 403);
  const result = await check(owner, { name: '服务报告', confirm_publish: true });
  assert.equal(result.status, 'done');
  const output = '/resources/' + result.artifact.id + here;
  const doc = await request(editor, 'GET', output);
  assert.deepEqual(doc.references.map(ref => ref.name), ['发票.md', '政策.md']);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  await request(editor, 'GET', output, undefined, 403);
  assert.equal((await detail(editor)).tasks[0].restricted, true);
  assert.doesNotMatch(JSON.stringify(await detail(editor)), /服务报告|售后与开票汇总/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('人工核实可退回再提交，任务可以重派，群主离开时不引入群外身份', async t => {
  const { start, request, owner, editor, viewer, chat, detail, root, account, chats } = await group(t, 'manual');
  const task = await start(owner);
  const update = (actor, version, action, extra, status) => request(actor, 'PUT', chat + '/tasks/' + task.id,
    { action, version, ...extra }, status);
  await update(editor, 1, 'submit', { content: '请查看意见' });
  await update(owner, 2, 'return', { note: '缺少依据' });
  assert.equal((await detail(editor)).tasks[0].note, '缺少依据');
  await update(owner, 3, 'assign', { assignee_id: owner.id, reviewer_id: editor.id });
  await update(editor, 4, 'submit', { content: '已核实' }, 403);
  await update(owner, 4, 'submit', { content: '已核实' });
  await update(editor, 5, 'approve');
  assert.equal((await detail(owner)).tasks[0].status, 'done');
  const next = account('next@example.com', '接任者', owner.tenant_id);
  await request(owner, 'POST', root + '/members', { user_id: next.id, role: 'editor' });
  const privateChat = await request(editor, 'POST', chats, { name: '独立群', member_ids: [next.id, viewer.id] });
  const url = chats + '/' + privateChat.id;
  const member = (await request(owner, 'GET', root + '/members')).members.find(m => m.user_id === editor.id);
  await request(owner, 'DELETE', root + '/members/' + editor.id, { version: member.version });
  await request(owner, 'GET', url, undefined, 403);
  const state = await request(next, 'GET', url);
  assert.equal(state.can_claim, true);
  await request(viewer, 'PUT', url + '/leader', { user_id: viewer.id, version: state.version }, 403);
  await request(next, 'PUT', url + '/leader', { user_id: next.id, version: state.version });
  assert.equal((await request(next, 'GET', url)).can_manage, true);
  await request(owner, 'GET', url, undefined, 403);
});

test('并发领取被拒绝，等待时撤权会释放任务且不写入群聊', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const { start, request, owner, editor, chat, detail, plan, report } = await group(t, 'task-stop', async () => {
    started.resolve(); await finish.promise; return '不落库 [1]';
  });
  const task = await start(owner, { steps: plan.slice(1) });
  const run = status => request(editor, 'POST', chat + '/tasks/' + task.id + '/run', { version: 1, confirm_model: true }, status);
  const pending = run(403);
  await Promise.race([pending, started.promise]);
  try {
    const room = await detail(owner);
    assert.equal(room.tasks[0].status, 'running');
    await run(409);
    await request(owner, 'PUT', chat + '/access', { version: 1, agent_id: report.id, user_id: editor.id, allowed: false });
  } finally { finish.resolve(); }
  await pending;
  const updated = await detail(owner);
  assert.equal(updated.tasks[0].status, 'open');
  assert.equal(updated.messages.length, 1);
});

async function promote({ owner, viewer, request, root }) {
  const path = root + '/members';
  const member = (await request(owner, 'GET', path)).members.find(m => m.user_id === viewer.id);
  await request(owner, 'PATCH', path + '/' + viewer.id, { version: member.version, role: 'editor' });
}

test('创建和重派前按双方权限核对原消息，失败不新增待办也不暴露受限信息', async t => {
  const state = await group(t, 'delivery');
  const { owner, editor, viewer, message, agent, kb, detail, start, chat, chats, request } = state;
  await promote(state);
  await message(owner, { content: '保修', version: 1, agent_id: agent.id });
  const source_id = (await detail(owner)).messages.at(-1).id;
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  const denied = await start(owner, { source_id }, 409);
  assert.match(denied.error, /负责人/);
  assert.doesNotMatch(JSON.stringify(denied), /服务承诺|政策|保修/);
  const blockedReview = await start(owner, { source_id, assignee_id: viewer.id, reviewer_id: editor.id }, 409);
  assert.match(blockedReview.error, /验收人/);
  assert.deepEqual((await detail(owner)).tasks, []);
  assert.deepEqual((await request(editor, 'GET', chats + '/inbox')).items, []);
  const task = await start(owner, { source_id, assignee_id: viewer.id });
  await request(owner, 'PUT', chat + '/tasks/' + task.id, { version: 1, action: 'assign', assignee_id: editor.id }, 409);
  assert.equal((await detail(owner)).tasks[0].version, 1);
  assert.equal((await detail(viewer)).tasks[0].mine, true);
});

test('负责人必须可执行每一步，禁用调用不妨碍独立验收，失效的分工可一次修复', async t => {
  const state = await group(t, 'delivery-steps');
  const { owner, editor, viewer, detail, start, chat, request, plan, report } = state;
  await promote(state);
  const task = await start(owner, { steps: plan });
  await request(owner, 'PUT', chat + '/access', { version: 1, agent_id: report.id, user_id: editor.id, allowed: false });
  assert.match((await detail(owner)).tasks[0].assignment_issue, /负责人/);
  for (const actor of [viewer, editor]) assert.equal((await detail(actor)).tasks[0].assignment_issue, undefined);
  const denied = await start(owner, { chat_version: 2, steps: plan }, 409);
  assert.match(denied.error, /负责人/);
  const path = chat + '/tasks/' + task.id;
  await request(owner, 'PUT', path, { action: 'replan', version: 1, steps: plan.slice(1) }, 409);
  await request(owner, 'PUT', path, { action: 'replan', version: 1, steps: plan.slice(1),
    assignee_id: viewer.id, reviewer_id: editor.id });
  assert.equal((await detail(owner)).tasks[0].assignment_issue, undefined);
  const run = await request(viewer, 'POST', path + '/run', { version: 2 });
  await request(editor, 'PUT', path, { action: 'approve', version: run.version });
  assert.equal((await detail(owner)).tasks[0].status, 'done');
});

test('人工提交时验收人已失去原消息权限，回滚消息和进度，改派后可重新提交', async t => {
  const state = await group(t, 'delivery-manual');
  const { owner, editor, viewer, message, agent, kb, detail, start, chat, request } = state;
  await promote(state);
  await message(owner, { content: '保修', version: 1, agent_id: agent.id });
  const before = (await detail(owner)).messages;
  const task = await start(owner, { source_id: before.at(-1).id, reviewer_id: viewer.id });
  const path = chat + '/tasks/' + task.id;
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + viewer.id, { access: 'none', version: 0 });
  const reply = { action: 'submit', content: '已核实保修期限' };
  const blocked = await request(editor, 'PUT', path, { ...reply, version: 1 }, 409);
  assert.match(blocked.error, /验收人/);
  const room = await detail(owner);
  assert.deepEqual(room.messages, before);
  assert.match(room.tasks[0].assignment_issue, /验收人/);
  assert.equal(room.tasks[0].version, 1);
  await request(owner, 'PUT', path, { version: 1, action: 'assign', reviewer_id: owner.id, assignee_id: editor.id });
  await request(editor, 'PUT', path, { ...reply, version: 2 });
  await request(owner, 'PUT', path, { version: 3, action: 'assign', reviewer_id: viewer.id }, 409);
  assert.equal((await detail(owner)).tasks[0].status, 'review');
  assert.deepEqual((await detail(viewer)).tasks, [{ id: task.id, restricted: true }]);
});

test('模型执行期间撤回验收人的来源权限，本步不落消息或推进任务，改派后可重试', async t => {
  const gate = Promise.withResolvers(), finish = Promise.withResolvers();
  const state = await group(t, 'delivery-async', async () => {
    gate.resolve(); await finish.promise; return '财务办理 [1]';
  });
  const { owner, editor, viewer, detail, start, chat, request, plan, report, db } = state;
  await promote(state);
  const task = await start(owner, { reviewer_id: viewer.id, steps: plan.slice(1) });
  const path = chat + '/tasks/' + task.id;
  const run = (version, code) => request(editor, 'POST', path + '/run', { version, confirm_model: true }, code);
  const pending = run(1, 409);
  try {
    await Promise.race([gate.promise, pending]);
    const config = db.prepare('SELECT config FROM agent_versions WHERE resource_id=?').get(report.id);
    const kb = JSON.parse(config.config).sources[0].id;
    await request(owner, 'PUT', '/resources/' + kb + '/members/' + viewer.id, { access: 'none', version: 0 });
  } finally { finish.resolve(); }
  assert.match((await pending).error, /验收人/);
  const room = await detail(owner);
  assert.equal(room.messages.length, 1);
  assert.equal(room.tasks[0].status, 'open');
  assert.equal(room.tasks[0].step, 0);
  assert.match(room.tasks[0].assignment_issue, /验收人/);
  const changed = await request(owner, 'PUT', path, { version: room.tasks[0].version, action: 'assign',
    assignee_id: editor.id, reviewer_id: owner.id });
  await run(changed.version);
  assert.equal((await detail(owner)).tasks[0].status, 'review');
  assert.doesNotMatch(JSON.stringify(await detail(viewer)), /财务办理/);
});

test('执行记录按版本保留，失败只重试当前步，旧版、越权和未确认请求不生成新记录', async t => {
  const { start, owner, editor, chat, request, detail, plan, calls, db, kb } =
    await group(t, 'retry', (_, attempt) => attempt === 1 ? '未提供引用' : '外部答复内容 [1]');
  const task = await start(owner, { steps: plan });
  const url = chat + '/tasks/' + task.id;
  const run = (version, confirm_model, status) => request(editor, 'POST', url + '/run', { version, confirm_model }, status);
  const events = (who, version, status) => request(who, 'GET', url + '/history?version=' + version, undefined, status);
  const first = await run(1, false);
  await run(first.version, true, 409);
  const failed = (await detail(editor)).tasks[0];
  assert.equal(failed.version, 5);
  assert.equal(failed.step, 1);
  assert.equal(failed.status, 'active');
  assert.equal(failed.retry_reason, 'failed');
  assert.match(failed.result.content, /保修期/);
  await events(owner, 3, 409);
  await run(3, true, 409);
  await run(5, false, 400);
  const previous = await events(owner, 5);
  assert.deepEqual(previous.items.map(item => item.kind), ['failed','start','advance','start','create']);
  assert.ok(previous.items[0].duration_ms >= 0);
  assert.equal(previous.items[0].actor, null);
  assert.equal(previous.items[1].actor, '协作者');
  const done = await run(5, true);
  assert.equal(done.version, 7);
  assert.equal(calls.length, 2);
  assert.equal((await detail(editor)).messages.length, 3);
  const history = await events(editor, 7);
  assert.deepEqual(history.items.map(e => e.version), [7,6,5,4,3,2,1]);
  assert.equal(history.items[0].kind, 'ready');
  assert.equal(history.partial, false);
  assert.equal(history.next, null);
  assert.doesNotMatch(JSON.stringify(history), /外部答复内容|开票|保修|未提供引用|run_id|message_id|actor_id/);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM chat_task_events WHERE task_id=?').all(task.id)), /开票|保修|未提供引用/);
  await request(owner, 'PUT', url, { version: 7, action: 'return', note: '补充规则', return_category: 'coverage' });
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { version: 0, access: 'none' });
  const after = await events(editor, 8);
  assert.deepEqual(after.items[0], { version: 8, restricted: true });
  assert.deepEqual(after.items[1], { version: 7, restricted: true });
  const visible = await events(owner, 8);
  assert.equal(visible.items[0].kind, 'return');
  assert.equal(visible.items[0].return_category, 'coverage');
  assert.doesNotMatch(JSON.stringify(visible), /补充规则/);
});

test('历史记录核对群成员、消息来源和版本，支持分页，老任务不补造时间', async t => {
  const { start, owner, editor, chat, request, root, message, agent, kb, detail, account, db } =
    await group(t, 'history');
  const outside = account('outside-history@example.test', '群外用户', owner.tenant_id);
  await request(owner, 'POST', root + '/members', { user_id: outside.id, role: 'admin' });
  await message(owner, { content: '请核实保修', version: 1, q: '保修', agent_id: agent.id });
  const source_id = (await detail(owner)).messages.at(-1).id;
  const task = await start(owner, { source_id });
  const url = chat + '/tasks/' + task.id;
  const events = (actor, query, status) => request(actor, 'GET', url + '/history?' + query, undefined, status);
  await events(outside, 'version=1', 403);
  await events(editor, 'version=1&before=4', 400);
  for (let i = 1; i <= 21; i++) await request(owner, 'PUT', url, { action: 'assign', version: i, assignee_id: editor.id });
  const page = await events(editor, 'version=22');
  assert.equal(page.items.length, 20);
  assert.equal(page.next, 3);
  const last = await events(editor, 'version=22&before=' + page.next);
  assert.deepEqual(last.items.map(e => e.version), [2,1]);
  assert.equal(last.partial, false);
  db.prepare('DELETE FROM chat_task_events WHERE task_id=? AND version=1').run(task.id);
  assert.equal((await events(editor, 'version=22&before=3')).partial, true);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { version: 0, access: 'none' });
  await events(editor, 'version=22', 403);
});

test('人工停止和服务重启均写入一步失败记录，不回放请求', async t => {
  const { interruptRuns } = await import('../server/recovery.js');
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const pending = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => gates.forEach(gate => gate.resolve()));
  const { start, owner, editor, chat, root, request, detail, plan, calls, db } =
    await group(t, 'stop-record', async (_, attempt) => {
      pending[attempt - 1].resolve();
      await gates[attempt - 1].promise;
      return '应丢弃的回复 [1]';
    });
  const task = await start(owner, { steps: [plan[1]] });
  const url = chat + '/tasks/' + task.id;
  for (const [i, reason] of ['stopped','interrupted'].entries()) {
    const version = 1 + i * 2;
    const result = request(editor, 'POST', url + '/run', { version, confirm_model: true }, 409);
    await Promise.race([result.then(() => assert.fail('未收到模型请求')), pending[i].promise]);
    const activity = await request(editor, 'GET', root + '/agent-activity');
    if (i === 0) await request(editor, 'POST', root + '/agent-activity/' + activity.runs[0].id + '/stop');
    else interruptRuns(db);
    gates[i].resolve();
    await result;
    const room = await detail(owner);
    assert.equal(room.tasks[0].retry_reason, reason);
    assert.equal(room.tasks[0].step, 0);
    assert.equal(room.messages.length, 1);
    const page = await request(owner, 'GET', url + '/history?version=' + (version + 2));
    assert.equal(page.items[0].reason, reason);
    assert.equal(page.items.filter(row => row.kind === 'failed').length, i + 1);
    assert.equal(calls.length, i + 1);
  }
});

test('无效步骤和内部事件不能改写进度，明确要求发布却缺名称时不单独验收', async t => {
  const { owner, editor, request, detail, plan, start, chat, db } = await group(t, 'workflow-input');
  for (const bad of [false, 0, null, { q: '试探' }]) {
    await start(owner, { steps: [{ ...plan[0], q: bad }] }, 400);
  }
  const task = await start(owner, { steps: [plan[0]] });
  const path = chat + '/tasks/' + task.id;
  for (const action of ['run','ready','advance','failed','start','create','__proto__','constructor',null]) {
    await request(editor, 'PUT', path, { action, version: 1 }, 403);
  }
  assert.equal((await detail(owner)).tasks[0].version, 1);
  await request(editor, 'POST', path + '/run', { version: 1 });
  await request(owner, 'PUT', path, { version: 3, action: 'approve', confirm_publish: true }, 400);
  const pending = (await detail(owner)).tasks[0];
  assert.equal(pending.status, 'review');
  assert.equal(pending.version, 3);
  assert.equal(db.prepare('SELECT count(*) n FROM chat_task_events WHERE task_id=?').get(task.id).n, 3);
  await request(owner, 'PUT', path, { version: 3, action: 'approve', confirm_publish: true, name: '有效报告' });
  assert.equal((await detail(owner)).tasks[0].artifact.name, '有效报告');
});

test('一条已存计划异常不影响同群其他任务，异常任务不进待办或统计，不能开始运行', async t => {
  const { owner, editor, request, detail, plan, start, chats, chat, db, root } = await group(t, 'workflow-damaged');
  const task = await start(owner, { steps: plan, title: '异常计划' });
  const healthy = await start(owner, { title: '正常计划' });
  db.prepare('UPDATE chat_tasks SET steps=? WHERE id=?').run('["无效步骤"]', task.id);
  const response = await detail(owner);
  assert.deepEqual(response.tasks.find(row => row.id === task.id), { id: task.id, restricted: true, invalid: true });
  const inbox = await request(editor, 'GET', chats + '/inbox');
  assert.deepEqual(inbox.items.map(row => row.id), [healthy.id]);
  assert.equal((await request(owner, 'GET', chat + '/tasks/comparison')).total, 1);
  await request(editor, 'POST', chat + '/tasks/' + task.id + '/run', { version: 1 }, 409);
  assert.equal(db.prepare('SELECT count(*) n FROM agent_runs WHERE tenant_id=?').get(owner.tenant_id).n, 0);
  const work = await request(editor, 'GET', root + '/workbench');
  assert.doesNotMatch(JSON.stringify(work), /异常计划/);
});

test('报告必须保留前一步的来源及引用次序，缺少上游依赖时整份产物不可见', async t => {
  const { start, owner, editor, chat, request, plan, here, kb, db } = await group(t, 'report-guard');
  const task = await start(owner, { steps: plan });
  const url = chat + '/tasks/' + task.id;
  await request(editor, 'POST', url + '/run', { version: 1 });
  await request(editor, 'POST', url + '/run', { version: 3 });
  const { artifact } = await request(owner, 'PUT', url, { version: 5, action: 'approve', name: '跨步骤报告', confirm_publish: true });
  const output = '/resources/' + artifact.id + here;
  const good = await request(editor, 'GET', output);
  assert.deepEqual(good.references.map(row => row.name), ['发票.md', '政策.md']);
  // A pre-digest report must still match the complete task result.
  db.prepare('UPDATE resources SET evidence_digest=NULL WHERE id=?').run(artifact.id);
  await request(editor, 'GET', output);
  db.prepare('DELETE FROM artifact_citations WHERE output_id=? AND kb_id=?').run(artifact.id, kb.id);
  db.prepare('DELETE FROM artifact_inputs WHERE output_id=? AND kb_id=?').run(artifact.id, kb.id);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  await request(editor, 'GET', output, undefined, 403);
  await request(owner, 'GET', output, undefined, 403);
  assert.deepEqual((await request(editor, 'GET', '/resources' + here + '&limit=20&q=跨步骤')).items, []);
});

test('同一任务版本下群成员变化，旧发送范围的执行、人工提交和验收均不生效', async t => {
  const { owner, editor, viewer, chat, request, start, plan, detail, calls, db } =
    await group(t, 'task-audience', () => '开票请联系财务 [1]');
  const manual = await start(owner, { reviewer_id: owner.id });
  const model = await start(owner, { reviewer_id: owner.id, steps: [plan[1]] });
  const path = chat + '/tasks/';
  const account = (version, active) => request(owner, 'PATCH', '/users/' + viewer.id, { version, active });
  await account(1, false);
  const send = { action: 'submit', content: '待核实', version: 1 };
  await request(editor, 'PUT', path + manual.id, { ...send, chat_version: 1 }, 409);
  await request(editor, 'PUT', path + manual.id, { ...send, chat_version: null }, 409);
  await request(editor, 'PUT', path + manual.id, { ...send, chat_version: 2 });
  await account(2, true);
  const execute = { version: 1, confirm_model: true };
  await request(editor, 'POST', path + model.id + '/run', { ...execute, chat_version: 2 }, 409);
  assert.equal(calls.length, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM chat_task_events WHERE task_id=?').get(model.id).n, 1);
  const review = { action: 'return', note: '请另行核实', version: 2 };
  await request(owner, 'PUT', path + manual.id, { ...review, chat_version: 2 }, 409);
  assert.equal((await detail(owner)).tasks.find(row => row.id === manual.id).status, 'review');
  await request(owner, 'PUT', path + manual.id, { ...review, chat_version: 3 });
  await request(editor, 'POST', path + model.id + '/run', { ...execute, chat_version: 3 });
  assert.equal(calls.length, 1);
  assert.equal((await detail(owner)).messages.length, 3);
});
