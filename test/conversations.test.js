import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace, enableModel } from './workspace.js';

test('个人对话核对轮次、原运行和回答，损坏的记录拒绝读取和继续，旧记录仍按现有权限保护', async t => {
  const { db, root, editor, owner, run, request, local, path, here } = await workspace(t, 'turn-integrity');
  const note = await request(owner, 'POST', root + '/agent-memories',
    { scope: 'space', title: '手册', content: '保修详情请致电' });
  const thread = await request(editor, 'POST', path + '/conversations', { ...local, title: '已有对话', version: 1 });
  const first = await run(editor, { conversation: thread, memory_refs: [note],
    attachment: { name: '用户资料', content: '保修约定' } });
  const second = await run(editor, { conversation: first.conversation, q: '继续' });
  const read = status => request(editor, 'GET', path + '/conversations/' + thread.id + here, undefined, status);
  assert.doesNotMatch(JSON.stringify(await read()), /valid_run|turn_digest|memory_refs|conversation_id|run_id/);
  const original = db.prepare('SELECT * FROM conversation_turns WHERE run_id=?').get(first.id);
  assert.match(original.turn_digest, /^[0-9a-f]{64}$/);
  const reset = () => db.prepare(`UPDATE conversation_turns SET evidence=?,turn_digest=?,answer=? WHERE run_id=?`)
    .run(original.evidence, original.turn_digest, original.answer, first.id);
  const reject = async () => {
    const result = await read(409);
    assert.match(result.error, /对话记录异常/);
    assert.doesNotMatch(JSON.stringify(result), /保修|用户资料|手册|致电/);
    await run(editor, { conversation: second.conversation }, 409);
  };
  db.prepare("UPDATE conversation_turns SET answer='替换的问答' WHERE run_id=?").run(first.id);
  await reject();
  reset();
  db.prepare("UPDATE conversation_turns SET evidence=json_set(evidence,'$.memory_refs[0].version',2) WHERE run_id=?").run(first.id);
  await reject();
  reset();
  const evidence = JSON.parse(original.evidence);
  for (const value of [null, [], { ...evidence, inputs: [] }, { ...evidence, memory_refs: [] },
    { ...evidence, memory_refs: [null] }, { ...evidence, warnings: {} },
    { ...evidence, terms: [{}] }, { ...evidence, retrieval: [null] },
    { ...evidence, retrieval: [{ status: 'cited', references: [2], used: [2] }] },
    { ...evidence, extras: [{ name: '替换', extra: 'tool', cited: true }, evidence.extras[1]] },
    { ...evidence, inputs: [{ ...evidence.inputs[0], mode: 'read' }] }]) {
    db.prepare('UPDATE conversation_turns SET turn_digest=NULL,evidence=? WHERE run_id=?').run(JSON.stringify(value), first.id);
    await reject();
  }
  reset();
  db.prepare("UPDATE conversation_turns SET turn_digest=NULL,evidence=json_remove(evidence,'$.retrieval') WHERE run_id=?")
    .run(first.id);
  assert.equal((await read()).turns[0].references.length, 3);
  await request(owner, 'DELETE', root + '/agent-memories/' + note.id, note);
  assert.ok((await read()).turns.every(row => row.restricted));
  db.prepare('DELETE FROM conversation_turns WHERE run_id=?').run(first.id);
  await reject();
  assert.equal(db.prepare('SELECT count(*) AS n FROM agent_runs WHERE conversation_id=?').get(thread.id).n, 2);
  await request(editor, 'DELETE', '/conversations/' + thread.id, second.conversation);
});

test('共享 Agent 对话沿用被授权的共享路径，原始本地绑定不能覆盖当前路径', async t => {
  const { db, request, owner, editor, local, path, kb } = await workspace(t, 'turn-shared');
  const receiver = await request(editor, 'POST', '/spaces', { name: '接收方' });
  const hub = await request(owner, 'POST', '/hubs', { ...local, name: '服务协作' });
  const join = '/hubs/' + hub.id + '/spaces/' + receiver.id;
  await request(editor, 'POST', join + '/apply');
  await request(owner, 'POST', join + '/approve', { version: 1 });
  const shared = { space_id: receiver.id, shared_id: hub.id };
  const grant = { shared_id: hub.id, access: 'read', resource_version: 1 };
  await request(owner, 'POST', path + '/grants', { ...grant, can_run: true });
  await request(owner, 'POST', '/resources/' + kb.id + '/grants',
    { ...grant, resource_version: 2, can_search: true, can_read: false });
  const thread = await request(editor, 'POST', path + '/conversations', { ...shared, title: '共享对话', version: 1 });
  const result = await request(editor, 'POST', path + '/runs', { ...shared, version: 1, q: '保修', conversation: thread });
  const read = status => request(editor, 'GET', path + '/conversations/' + thread.id + '?' + new URLSearchParams(shared), undefined, status);
  const ref = (await read()).turns[0].references[0];
  assert.equal(ref.shared_id, hub.id);
  assert.equal(ref.can_read, false);
  assert.match(ref.snippet, /保修/);
  db.prepare("UPDATE conversation_turns SET turn_digest=NULL,evidence=json_set(evidence,'$.inputs[0].shared_id',NULL) WHERE run_id=?")
    .run(result.id);
  await read(409);
  await request(editor, 'DELETE', '/conversations/' + thread.id, result.conversation);
});

test('临时问答不写历史，保存的对话版本隔离，附件和记忆须明确选用', async t => {
  const { db, request, root, owner, editor, viewer, path, local, run, here, kb } = await workspace(t, 'memory');
  const threads = path + '/conversations';
  const notes = root + '/agent-memories';
  const personal = { scope: 'personal', title: '客户偏好', content: '保修常见问题清单' };
  const shared = { scope: 'space', title: '团队规范', content: '保修流程' };
  const mine = await request(editor, 'POST', notes, personal);
  const team = await request(owner, 'POST', notes, shared);
  await request(editor, 'POST', notes, shared, 403);
  await request(editor, 'DELETE', notes + '/' + team.id, team, 403);
  assert.deepEqual((await request(owner, 'GET', notes)).map(n => n.title), ['团队规范']);
  assert.equal((await request(viewer, 'GET', notes))[0].editable, false);
  await run(owner, { memory_refs: [mine] }, 403);
  await run(editor, { memory_refs: [mine, mine] }, 400);
  await run(editor, { memory_refs: [team], output: 'file', name: '外发' }, 400);
  const attachment = { name: '临时.txt', content: '保修记录单 A' };
  assert.deepEqual((await run(editor, { attachment, memory_refs: [mine] })).references.map(r => r.extra),
    [undefined, 'attachment', 'personal']);
  assert.equal(db.prepare('SELECT count(*) n FROM conversation_turns').get().n, 0);
  const thread = await request(editor, 'POST', threads, { ...local, version: 1, title: '客户 A' });
  const detail = threads + '/' + thread.id + here;
  assert.deepEqual(await request(owner, 'GET', threads + here), []);
  await request(owner, 'GET', detail, undefined, 404);
  await request(owner, 'DELETE', '/conversations/' + thread.id, thread, 404);
  const conversation = { id: thread.id, version: 1 };
  const first = await run(editor, { conversation, memory_refs: [team] });
  assert.equal(first.conversation.version, 2);
  await run(editor, { conversation }, 409);
  const second = await run(editor, { conversation: first.conversation, q: '继续' });
  assert.deepEqual(second.terms, ['保修']);
  assert.match(second.answer, /两年/);
  assert.equal((await request(editor, 'GET', detail)).turns[0].references[0].name, '政策.md');
  await request(owner, 'PUT', notes + '/' + team.id, { ...shared, version: 1, content: '改版' });
  const blocked = await request(editor, 'GET', detail);
  assert.ok(blocked.blocked && blocked.turns.every(row => row.restricted));
  assert.doesNotMatch(JSON.stringify(blocked), /保修|政策|两年/);
  await run(editor, { conversation: second.conversation }, 403);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  await request(editor, 'GET', detail, undefined, 403);
  await request(editor, 'DELETE', '/conversations/' + thread.id, second.conversation);
  assert.equal(db.prepare('SELECT count(*) n FROM conversation_turns WHERE conversation_id=?').get(thread.id).n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('历史作为后续背景，运行时锁定对话，撤销记忆会阻止写入和返回', async t => {
  const state = await workspace(t, 'context');
  const { request, root, editor, local, here, config, create, input } = state;
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const requests = await enableModel(t, state, async (body, number) => {
    if (number === 2) { started.resolve(); await resume.promise; }
    return '第一轮结论 [1]';
  });
  const agent = await create('agent', '记忆助手', { ...config, engine: 'model' });
  const path = '/resources/' + agent.id;
  const notes = root + '/agent-memories';
  const note = await request(editor, 'POST', notes, { scope: 'personal', title: '别名', content: '我的私有说明' });
  const thread = await request(editor, 'POST', path + '/conversations', { ...local, version: 1, title: '自测' });
  const run = (conversation, extra, status) => request(editor, 'POST', path + '/runs',
    { ...input, conversation, confirm_model: true, task: '继续整理', ...extra }, status);
  const first = await run(thread);
  const pending = run(first.conversation, { memory_refs: [note] }, 403);
  await Promise.race([started.promise, pending]);
  try {
    assert.match(JSON.stringify(requests[1].body), /第一轮结论/);
    assert.match(JSON.stringify(requests[1].body), /我的私有说明/);
    assert.doesNotMatch(JSON.stringify(requests[0].body), /我的私有说明/);
    await run(first.conversation, {}, 409);
    assert.equal(requests.length, 2);
    const activity = await request(editor, 'GET', path + '/runs' + here);
    assert.equal(activity[0].stage, 'generate');
    await request(editor, 'DELETE', notes + '/' + note.id, note);
  } finally { resume.resolve(); }
  await pending;
  assert.equal((await request(editor, 'GET', path + '/conversations/' + thread.id + here)).turns.length, 1);
});

test('临时预览只校验本人输入，记忆变更或原文授权丢失后关闭；退出后仍可单独清理个人记录', async t => {
  const { request, editor, owner, kb, root, path, local, here, run, db } = await workspace(t, 'privacy');
  const notes = root + '/agent-memories';
  const label = { title: '内部代号', content: '保修报价仅限本人' };
  const shared = await request(owner, 'POST', notes, { ...label, scope: 'space' });
  const mine = await request(editor, 'POST', notes, { ...label, scope: 'personal' });
  const result = await run(editor, { memory_refs: [shared] });
  const validate = (who, response, status) => request(who, 'GET', path + '/runs/' + response.id + '/preview' + here, undefined, status);
  assert.equal(result.preview_ms, 600000);
  assert.deepEqual(await validate(editor, result), { ok: true });
  await validate(owner, result, 403);
  await request(owner, 'DELETE', notes + '/' + shared.id, shared);
  await validate(editor, result, 403);
  const again = await run(editor);
  await validate(editor, again);
  const thread = await request(editor, 'POST', path + '/conversations', { ...local, version: 1, title: '只记录名称' });
  const turn = await run(editor, { conversation: thread, memory_refs: [mine] });
  assert.equal(turn.preview_ms, undefined);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id,
    { version: 0, access: 'read', can_read: false, can_search: true });
  await validate(editor, again, 403);
  await request(owner, 'DELETE', root + '/members/' + editor.id, {
    version: db.prepare('SELECT version FROM members WHERE space_id=? AND user_id=?').get(local.space_id, editor.id).version,
  });
  const list = () => request(editor, 'GET', '/me/agent-data');
  const records = await list();
  assert.deepEqual(records.items.map(row => row.title).sort(), [label.title,thread.title].sort());
  assert.doesNotMatch(JSON.stringify(records), /保修|政策|测试团队|售后助手/);
  assert.equal((await request(owner, 'GET', '/me/agent-data')).items.length, 0);
  const erase = '/me/agent-memories/' + mine.id;
  await request(owner, 'DELETE', erase, mine, 404);
  await request(editor, 'DELETE', erase, { version: 0 }, 409);
  await request(editor, 'DELETE', erase, mine);
  await request(editor, 'DELETE', '/conversations/' + thread.id, turn.conversation);
  assert.equal((await list()).items.length, 0);
});
