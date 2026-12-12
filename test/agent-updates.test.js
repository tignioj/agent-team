import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace, enableModel } from './workspace.js';

const { processNextIndex } = await import('../server/indexing.js');

async function published(t, name, model = false) {
  const state = await workspace(t, name);
  const { owner, editor, viewer, request, local, kb, docs, doc } = state;
  const hub = await request(owner, 'POST', '/hubs', { ...local, name: '发布协作' });
  const team = await request(editor, 'POST', '/spaces', { name: '售后组' });
  const membership = '/hubs/' + hub.id + '/spaces/' + team.id;
  await request(editor, 'POST', membership + '/apply');
  await request(owner, 'POST', membership + '/approve', { version: 1 });
  const target = { space_id: team.id };
  const root = '/spaces/' + team.id;
  await request(editor, 'POST', root + '/members', { user_id: viewer.id, role: 'editor' });
  const grant = await request(owner, 'POST', '/resources/' + kb.id + '/grants', {
    shared_id: hub.id, target_space_id: team.id, resource_version: 2, access: 'read', can_search: true, can_read: false,
  });
  const config = { engine: model ? 'model' : 'local', search_mode: 'hybrid', max_results: 4,
    sources: [{ id: kb.id, version: 2, shared_id: hub.id }], outputs: ['file'], instructions: '核对细则' };
  const helper = await request(editor, 'POST', '/resources', { ...target, kind: 'agent', name: '接收团队助手',
    content: '保留原简介', agent: config });
  const list = root + '/agent-updates', entry = list + '/' + helper.id, path = '/resources/' + helper.id;
  await request(owner, 'PUT', docs + '/' + doc.id, { ...local, version: 2, name: '新版条款.md', content: '家用产品保修期改为三年。' });
  await request(owner, 'POST', docs, { ...local, version: 3, name: '未发布的例外.md', content: '保修例外规则' });
  while (processNextIndex()) {}
  const publish = (version, resource_version, extra) => request(owner, 'PUT', '/grants/' + grant.id, { version, resource_version, ...extra });
  const updates = [{ id: kb.id, version: 3 }];
  const trial = (who, options, status) => request(who, 'POST', entry + '/preview',
    { version: 1, q: '保修期', updates, ...options }, status);
  const save = (who, options, status) => request(who, 'PUT', entry,
    { version: 1, confirm: true, updates, ...options }, status);
  return { ...state, root, hub, list, entry, path, helper, target, grant, publish, trial, save, updates };
}

test('仅在实际发布后提醒接收团队，试问受检索权限限制，确认后另存 Agent 版本且不改群计划', async t => {
  const { owner, editor, viewer, request, publish, list, entry, path, helper, target, root, kb, hub, trial, save, db } =
    await published(t, 'upgrade');
  const here = '?' + new URLSearchParams(target);
  const get = (url, actor = editor) => request(actor, 'GET', url);
  assert.deepEqual(await get(list), { items: [], next: null });
  const before = await get(path + here);
  const chat = await request(editor, 'POST', root + '/chats', { name: '接收群', member_ids: [viewer.id], agent_ids: [helper.id] });
  const room = root + '/chats/' + chat.id;
  const source = await request(editor, 'POST', room + '/messages', { content: '请核对保修期' });
  const task = await request(editor, 'POST', room + '/tasks', { title: '核实保修规定', source_id: source.id, chat_version: 1,
    assignee_id: viewer.id, reviewer_id: editor.id, steps: [{ agent_id: helper.id, task: '核对', q: '保修期', version: 1 }] });
  await publish(1, 3);
  await request(owner, 'GET', entry, undefined, 403);
  const item = (await get(list)).items[0];
  assert.equal(item.id, helper.id);
  assert.deepEqual(item.updates, [{ id: kb.id, name: '服务承诺', hub: '发布协作', shared_id: hub.id, mode: 'search', from: 2, to: 3 }]);
  const info = await get(entry);
  assert.deepEqual(info.updates[0].documents, [{ name: '新版条款.md', change: 'current' }]);
  assert.doesNotMatch(JSON.stringify(info), /政策.md|未发布的例外|两年|三年/);
  assert.deepEqual(info.tasks.map(row => row.id), [task.id]);
  const board = root + '/workbench';
  assert.equal((await get(board)).updates.items[0].id, helper.id);
  assert.deepEqual((await get(board)).notifications.items, []);
  await request(editor, 'POST', path + '/runs', { ...target, q: '保修期', version: 1 }, 403);
  const preview = await trial(editor);
  assert.match(preview.answer, /三年/);
  assert.equal(preview.references[0].can_read, false);
  assert.equal(preview.references[0].version, 3);
  assert.ok(preview.preview_ms);
  assert.equal(preview.artifact, null);
  assert.equal((await get(path + here)).version, 1);
  const guard = path + '/runs/' + preview.id + '/preview' + here;
  await get(guard);
  await request(viewer, 'GET', guard, undefined, 403);
  assert.equal((await get(path + '/runs' + here))[0].binding_trial, 1);
  assert.equal((await get(root + '/agent-policy')).usage.mine, 1);
  await save(editor, { confirm: false }, 400);
  assert.equal((await save(editor)).version, 2);
  await save(editor, {}, 409);
  await request(editor, 'GET', guard, undefined, 403);
  const current = await get(path + here);
  const expected = before.agent.config;
  expected.sources[0].version = 3;
  assert.deepEqual(current.agent.config, expected);
  assert.equal(current.content, '保留原简介');
  assert.equal(current.versions.length, 2);
  assert.deepEqual((await get(list)).items, []);
  const reminders = (await get(board)).notifications.items;
  assert.deepEqual(reminders.map(r => [r.kind, r.id, r.manage, r.from, r.to]), [['plan', task.id, true, 1, 2]]);
  assert.equal((await get(board, viewer)).notifications.items[0].manage, false);
  const stale = (await get(room)).tasks[0];
  assert.equal(stale.version, 1);
  assert.equal(stale.steps[0].version, 1);
  assert.match(stale.steps[0].blocked, /重新编排/);
  const now = await request(editor, 'POST', path + '/runs', { ...target, q: '保修期', version: 2 });
  assert.equal(now.references[0].shared_id, hub.id);
  assert.equal(now.references[0].version, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE action='agent.rebind' AND resource_id=?").get(helper.id).n, 1);
});

test('不能从更新入口切换路径、修改能力、附加私有输入、创建产物或越过撤权和锁定', async t => {
  const { request, editor, owner, viewer, grant, kb, list, entry, path, target, publish, trial, save, updates } =
    await published(t, 'upgrade-guard');
  await publish(1, 3);
  for (const injection of [{ mode: 'read' }, { shared_id: null }, { id: 'wrong' }, { version: 2 }]) {
    await trial(editor, { updates: [{ ...updates[0], ...injection }] }, 400);
    await save(editor, { updates: [{ ...updates[0], ...injection }] }, 400);
  }
  for (const extra of [{ output: 'file' }, { conversation: {} }, { attachment: {} }, { use_sandbox: true }, { memory_refs: [] }]) {
    await trial(editor, extra, 400);
  }
  await save(editor, { updates: [...updates, ...updates] }, 400);
  await save(editor, { agent: { sources: [] } }, 400);
  await request(editor, 'PUT', path + '/agent-limits', { version: 0, lock_config: true });
  assert.deepEqual((await request(viewer, 'GET', list)).items, []);
  await request(viewer, 'GET', entry, undefined, 403);
  await trial(viewer, {}, 403);
  await save(viewer, {}, 403);
  const preview = await trial(editor);
  await publish(2, 4);
  await trial(editor, {}, 409);
  await save(editor, {}, 409);
  await request(owner, 'DELETE', '/grants/' + grant.id, { version: 3 });
  const hidden = await request(editor, 'GET', entry);
  assert.equal(hidden.unavailable, true);
  assert.deepEqual(hidden.updates, []);
  assert.doesNotMatch(JSON.stringify(hidden), /服务承诺|新版条款|未发布的例外|发布协作/);
  assert.ok(!JSON.stringify(hidden).includes(kb.id));
  await request(editor, 'GET', path + '/runs/' + preview.id + '/preview?space_id=' + target.space_id, undefined, 403);
  await trial(editor, {}, 403);
  await save(editor, {}, 403);
  assert.equal((await request(editor, 'GET', entry)).version, 1);
});

test('本地版本可选择性更新，差异只显示可见元数据，任务来源失效时不显示群名和标题', async t => {
  const { owner, editor, viewer, request, agent, kb, root, local, doc, docs, here, create, path } = await workspace(t, 'upgrade-local');
  const chat = await request(owner, 'POST', root + '/chats', { name: '内部群名', member_ids: [editor.id], agent_ids: [agent.id] });
  const room = root + '/chats/' + chat.id;
  await request(owner, 'POST', room + '/messages', { content: '保修', agent_id: agent.id, version: 1 });
  const source = (await request(owner, 'GET', room)).messages.at(-1);
  await request(owner, 'POST', room + '/tasks', { title: '限制标题', source_id: source.id, chat_version: 1,
    assignee_id: editor.id, reviewer_id: owner.id, steps: [{ agent_id: agent.id, version: 1, task: '核查', q: '保修' }] });
  const other = await create('kb','第二个库');
  const mixed = await create('agent','双库助手',{ sources: [{ id: kb.id, version: 2 }, { id: other.id, version: 1 }] });
  await request(owner, 'PUT', docs + '/' + doc.id, { ...local, version: 2, name: '改版.md', content: '新保修期限为三年' });
  await request(owner, 'POST', docs, { ...local, version: 3, name: '新文件.md', content: '额外细则' });
  await request(owner, 'PUT', '/resources/' + other.id, { ...local, version: 1, content: '第二版' });
  while (processNextIndex()) {}
  const list = root + '/agent-updates', item = list + '/' + agent.id;
  await request(viewer, 'GET', list, undefined, 403);
  const detail = await request(editor, 'GET', item);
  assert.deepEqual(detail.updates[0].documents, [{ name: '新文件.md', change: 'added' }, { name: '改版.md', change: 'changed' }]);
  assert.equal(detail.tasks[0].title, '限制标题');
  assert.doesNotMatch(JSON.stringify(detail), /三年|额外细则/);
  await request(owner, 'PUT', list + '/' + mixed.id, { version: 1, confirm: true, updates: [{ id: kb.id, version: 4 }] });
  const updated = await request(owner, 'GET', '/resources/' + mixed.id + here);
  assert.deepEqual(updated.agent.config.sources.map(ref => ref.version), [4,1]);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  const hidden = await request(editor, 'GET', item);
  assert.equal(hidden.unavailable, true);
  assert.doesNotMatch(JSON.stringify(hidden), /限制标题|内部群名|服务承诺|新文件/);
  await request(owner, 'PUT', path + '/members/' + editor.id, { access: 'none', version: 0 });
  assert.ok(!(await request(editor, 'GET', list)).items.some(a => a.id === agent.id));
});

test('版本试问同样需要模型确认，等待期间授权切换则丢弃回答，保留实际用量', async t => {
  const state = await published(t, 'upgrade-model', true);
  const { editor, request, root, publish, trial, path, target, entry } = state;
  await publish(1, 3);
  const calls = await enableModel(t, { ...state, owner: editor, root }, async () => {
    const activity = await request(editor, 'GET', root + '/agent-activity');
    assert.equal(activity.runs[0].binding_trial, true);
    await publish(2, 4);
    return '响应期间发生变化 [1]';
  });
  await trial(editor, { confirm_model: true }, 403);
  await request(state.owner, 'PUT', '/spaces/' + state.local.space_id + '/agent-policy', { version: 0, allow_model: true });
  await trial(editor, {}, 400);
  assert.equal(calls.length, 0);
  await trial(editor, { confirm_model: true }, 409);
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(calls[0].body), /家用产品保修期改为三年/);
  assert.doesNotMatch(JSON.stringify(calls[0].body), /未发布的例外|保修期两年/);
  const [run] = await request(editor, 'GET', path + '/runs?space_id=' + target.space_id);
  assert.equal(run.status, 'failed');
  assert.equal(run.binding_trial, 1);
  assert.equal(run.model_calls, 1);
  assert.doesNotMatch(JSON.stringify(run), /响应期间|保修期|新版条款/);
  const info = await request(editor, 'GET', entry);
  assert.equal(info.version, 1);
  assert.equal(info.updates[0].to, 4);
});

test('更新清单分页按配置权限过滤，切换版本后拒绝陈旧游标', async t => {
  const { owner, request, local, docs, root, kb, create, config } = await workspace(t, 'upgrade-page');
  for (let i = 0; i < 21; i++) await create('agent', '问答 ' + i, config);
  await request(owner, 'POST', docs, { ...local, version: 2, name: '新政策.md', content: '条款变更' });
  while (processNextIndex()) {}
  const list = root + '/agent-updates';
  const page = await request(owner, 'GET', list);
  assert.equal(page.items.length, 20);
  assert.ok(page.next);
  const next = list + '?after=' + encodeURIComponent(page.next);
  const rest = await request(owner, 'GET', next);
  assert.equal(rest.items.length, 2);
  assert.equal(rest.next, null);
  assert.equal(new Set([...page.items, ...rest.items].map(x => x.id)).size, 22);
  await request(owner, 'PUT', list + '/' + page.items.at(-1).id, { version: 1, confirm: true, updates: [{ id: kb.id, version: 3 }] });
  await request(owner, 'GET', next, undefined, 409);
});
