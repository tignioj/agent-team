import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setup } from './helpers.js';

const { processNextIndex } = await import('../server/indexing.js');

async function fixture(t, prefix, engine = 'local') {
  const { db, account, call } = await setup(t);
  const owner = account(prefix + '-owner@example.test', '所有者');
  const editor = account(prefix + '-editor@example.test', '员工', owner.tenant_id);
  const viewer = account(prefix + '-viewer@example.test', '访客', owner.tenant_id);
  const other = account(prefix + '-other@example.test', '外部用户');
  const { id } = await call(owner.cookie, 'POST', '/spaces', { name: '客服' });
  const space = '/spaces/' + id;
  const root = space + '/chats';
  const create = (name, kind, agent) => call(owner.cookie, 'POST', '/resources',
    { space_id: id, name, kind, content: '', agent });
  const add = user => call(owner.cookie, 'POST', space + '/members',
    { user_id: user.id, role: user === editor ? 'editor' : 'viewer' });
  await add(editor);
  await add(viewer);
  const kb = await create('售后手册', 'kb');
  await call(owner.cookie, 'POST', '/resources/' + kb.id + '/documents', {
    space_id: id, version: 1, name: '售后.md', content: '保修期为两年，换货期为十天。',
  });
  while (processNextIndex()) {}
  const config = { engine, sources: [{ id: kb.id, version: 2, mode: 'read' }], instructions: '私有指令' };
  const agent = await create('售后助手', 'agent', config);
  const second = await create('第二名助手', 'agent', config);
  const group = { name: '临时讨论', member_ids: [editor.id, viewer.id], agent_ids: [agent.id, second.id] };
  const chat = root + '/' + (await call(owner.cookie, 'POST', root, group)).id;
  const detail = actor => call(actor.cookie, 'GET', chat);
  const send = (actor, body, status) => call(actor.cookie, 'POST', chat + '/messages', body, status);
  const access = (actor, version, allowed, status) => call(actor.cookie, 'PUT', chat + '/access',
    { version, agent_id: agent.id, user_id: editor.id, allowed }, status);
  const ask = { content: '保修期', version: 1, agent_id: agent.id };
  return { db, call, owner, editor, viewer, other, space, root, chat, kb, agent, second, group, detail, send, access, ask, add };
}

test('群聊只接受空间内的成员与 Agent，群外身份不能查看历史或写入消息', async t => {
  const { db, call, owner, editor, viewer, other, space, root, chat, kb, group, detail, send, ask, add } = await fixture(t, 'roster');
  const otherSpace = await call(owner.cookie, 'POST', '/spaces', { name: '研发' });
  const hidden = await call(owner.cookie, 'POST', '/resources', {
    space_id: otherSpace.id, kind: 'agent', name: '其他空间的助手', content: '',
  });
  const options = await call(editor.cookie, 'GET', root + '/options');
  assert.equal(options.members.length, 3);
  assert.equal(options.agents.length, 2);
  assert.doesNotMatch(JSON.stringify(options), /私有指令|其他空间的助手/);
  await call(other.cookie, 'GET', root, undefined, 403);
  await call(viewer.cookie, 'POST', root, group, 403);
  await call(viewer.cookie, 'GET', root + '/options', undefined, 403);
  for (const patch of [{ member_ids: [other.id] }, { agent_ids: [hidden.id] }, { agent_ids: [kb.id] }]) {
    await call(editor.cookie, 'POST', root, { ...group, ...patch }, 403);
  }
  await call(editor.cookie, 'PUT', chat, { ...group, version: 1 }, 403);
  const privateId = (await call(editor.cookie, 'POST', root, { name: '私人群聊' })).id;
  const path = root + '/' + privateId;
  await call(owner.cookie, 'GET', path, undefined, 403);
  await call(owner.cookie, 'POST', path + '/messages', { content: '越权' }, 403);
  await call(editor.cookie, 'POST', path + '/messages', ask, 403);
  assert.equal((await call(owner.cookie, 'GET', root)).length, 1);
  await call(editor.cookie, 'GET', '/spaces/' + otherSpace.id + '/chats/' + privateId, undefined, 403);

  await send(viewer, { content: '群聊历史内容' });
  await send(editor, { content: '下一条' });
  const recent = await call(owner.cookie, 'GET', chat + '?limit=1');
  assert.equal(recent.more, true);
  const earlier = await call(owner.cookie, 'GET', chat + '?before=' + recent.messages[0].id);
  assert.equal(earlier.messages[0].content, '群聊历史内容');
  assert.equal(earlier.messages[0].user_id, viewer.id);
  await call(viewer.cookie, 'GET', chat + '?limit=-1', undefined, 400);
  await send(viewer, { content: '伪造', user_id: editor.id }, 400);
  await send(editor, { ...ask, session_id: '伪造' }, 400);
  await send(editor, { ...ask, space_id: otherSpace.id }, 400);
  await send(editor, { ...ask, version: 2 }, 409);
  await send(editor, { ...ask, use_sandbox: true }, 403);

  const member = (await call(owner.cookie, 'GET', space + '/members')).members.find(m => m.user_id === viewer.id);
  await call(owner.cookie, 'DELETE', space + '/members/' + viewer.id, { version: member.version });
  await call(viewer.cookie, 'GET', chat, undefined, 403);
  await add(viewer);
  assert.deepEqual(await call(viewer.cookie, 'GET', root), []);
  await send(viewer, { content: '重新加入空间' }, 403);
  await call(owner.cookie, 'PUT', chat, { ...group, version: 1 }, 409);
  await call(owner.cookie, 'PUT', chat, { ...group, version: 2 });
  assert.equal((await detail(viewer)).messages.length, 2);
  assert.doesNotMatch(JSON.stringify(await call(owner.cookie, 'GET', '/audit')), /群聊历史内容/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('群内禁用仅影响指定成员和 Agent，阅读结果仍校验各自的来源权限', async t => {
  const { call, owner, editor, viewer, chat, root, kb, agent, second, group, detail, send, access, ask } = await fixture(t, 'acl');
  await send(viewer, ask, 403);
  await access(editor, 1, false, 403);
  await access(owner, 1, false);
  await access(owner, 1, true, 409);
  assert.deepEqual((await detail(owner)).agents.find(a => a.id === agent.id).denied_ids, [editor.id]);
  assert.equal((await detail(editor)).agents.find(a => a.id === agent.id).can_run, false);
  await send(editor, ask, 403);
  await send(editor, { ...ask, agent_id: second.id });
  await send(owner, ask);
  for (const actor of [editor, viewer]) {
    const snapshot = await detail(actor);
    assert.equal(snapshot.messages.length, 4);
    assert.equal(snapshot.messages[2].target_name, '售后助手');
    assert.equal(snapshot.messages[3].agent_id, agent.id);
    assert.match(snapshot.messages[3].content, /换货期为十天/);
    assert.doesNotMatch(JSON.stringify(snapshot), /私有指令/);
  }
  await call(owner.cookie, 'PUT', chat, { name: group.name, member_ids: [], agent_ids: [], version: 2 });
  await send(editor, ask, 403);
  await call(owner.cookie, 'PUT', chat, { ...group, version: 3 });
  await send(editor, ask, 403);
  await access(owner, 4, true);
  const before = (await detail(editor)).messages.length;
  await send(editor, { ...ask, chat_version: 1 }, 409);
  await send(editor, { content: '失效的草稿', chat_version: 1 }, 409);
  await send(editor, { content: '失效的草稿', chat_version: null }, 409);
  assert.equal((await detail(editor)).messages.length, before);
  await send(editor, { ...ask, chat_version: 5 });
  const acl = '/resources/' + agent.id + '/members/' + editor.id;
  await call(owner.cookie, 'PUT', acl, { version: 0, access: 'read', can_run: false });
  await send(editor, ask, 403);
  assert.match((await detail(editor)).messages.at(-1).content, /换货期为十天/);
  await call(owner.cookie, 'PUT', acl, { version: 1, access: 'none' });
  assert.equal((await call(editor.cookie, 'GET', root))[0].agent_count, 1);
  assert.doesNotMatch(JSON.stringify(await detail(editor)), /售后助手/);
  await call(owner.cookie, 'PUT', '/resources/' + kb.id + '/members/' + viewer.id,
    { version: 0, access: 'read', can_read: false });
  const limited = await detail(viewer);
  assert.equal(limited.messages[0].content, ask.content);
  assert.equal(limited.messages.at(-1).restricted, true);
  assert.doesNotMatch(JSON.stringify(limited), /换货期为十天/);
});

test('等待模型时撤回群内调用权限，问题和回答均不会写入群聊', async t => {
  const { db, call, owner, editor, space, detail, send, access, ask } = await fixture(t, 'async', 'model');
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const provider = createServer(async (req, res) => {
    req.resume();
    started.resolve();
    await resume.promise;
    res.end(JSON.stringify({ choices: [{ message: { content: '不能发送的回复' } }] }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => { resume.resolve(); provider.close(); });
  process.env.AGENT_MODEL_TENANT_ID = owner.tenant_id;
  process.env.AGENT_MODEL_URL = 'http://127.0.0.1:' + provider.address().port;
  process.env.AGENT_MODEL_NAME = 'fixture';
  await call(owner.cookie, 'PUT', space + '/agent-policy', { version: 0, allow_model: true });
  await send(editor, ask, 400);
  const pending = send(editor, { ...ask, q: ask.content, confirm_model: true }, 403);
  await Promise.race([pending, started.promise]);
  await access(owner, 1, false);
  resume.resolve();
  await pending;
  assert.deepEqual((await detail(owner)).messages, []);
  assert.equal(db.prepare('SELECT status FROM agent_runs WHERE user_id=?').get(editor.id).status, 'failed');
});

test('历史消息中的共享资料随原文范围变化立即隐藏，无权通过本地身份补足', async t => {
  const { call, owner, viewer, space, chat, group, detail, send } = await fixture(t, 'shared');
  const source = await call(owner.cookie, 'POST', '/spaces', { name: '售后' });
  const sourcePath = { space_id: source.id };
  const hub = await call(owner.cookie, 'POST', '/hubs', { ...sourcePath, name: '联合服务' });
  const join = '/hubs/' + hub.id + space;
  await call(owner.cookie, 'POST', join + '/apply');
  await call(owner.cookie, 'POST', join + '/approve', { version: 1 });
  const kb = await call(owner.cookie, 'POST', '/resources', { ...sourcePath, name: '售后细则', kind: 'kb', content: '' });
  const path = '/resources/' + kb.id;
  const text = { ...sourcePath, name: '细则.md', content: '退款需要提供购买凭证。' };
  const doc = await call(owner.cookie, 'POST', path + '/documents', { ...text, version: 1 });
  while (processNextIndex()) {}
  await call(owner.cookie, 'POST', path + '/grants', {
    shared_id: hub.id, resource_version: 2, access: 'read', can_search: true,
  });
  const agent = await call(owner.cookie, 'POST', '/resources', {
    space_id: space.split('/').at(-1), name: '共享客服', kind: 'agent', content: '',
    agent: { sources: [{ id: kb.id, version: 2, shared_id: hub.id }] },
  });
  await call(owner.cookie, 'PUT', chat, { ...group, version: 1, agent_ids: [agent.id] });
  await send(owner, { content: '退款', agent_id: agent.id, version: 1 });
  assert.match((await detail(viewer)).messages.at(-1).content, /购买凭证/);
  await call(owner.cookie, 'PUT', path + '/documents/' + doc.id, { ...text, version: 2, scope: 'local' });
  for (const actor of [owner, viewer]) {
    const { messages } = await detail(actor);
    assert.equal(messages.at(-1).restricted, true);
    assert.doesNotMatch(JSON.stringify(messages), /购买凭证/);
  }
});

test('名单标记只覆盖可见项，隐藏期间可改名，成员恢复可见后旧名单失效', async t => {
  const { db, call, owner, editor, viewer, chat, group, agent, second, detail } = await fixture(t, 'roster-version');
  await call(owner.cookie, 'PUT', chat + '/leader', { user_id: editor.id, version: 1 });
  const acl = '/resources/' + agent.id + '/members/' + editor.id;
  await call(owner.cookie, 'PUT', acl, { version: 0, access: 'none' });
  const visible = await detail(editor);
  assert.equal((await detail(viewer)).roster_version, undefined);
  assert.match(visible.roster_version, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(visible).includes(agent.id));
  const submitted = { ...group, version: visible.version, roster_version: visible.roster_version,
    member_ids: [owner.id, editor.id, viewer.id], name: '新群名', agent_ids: [second.id] };
  await call(editor.cookie, 'PUT', chat, submitted);
  assert.equal((await detail(owner)).agents.length, 2);
  db.prepare('UPDATE users SET active=0 WHERE id=?').run(viewer.id);
  const inactive = await detail(editor);
  db.prepare('UPDATE users SET active=1 WHERE id=?').run(viewer.id);
  const restored = await detail(editor);
  assert.equal(restored.version, inactive.version);
  assert.notEqual(restored.roster_version, inactive.roster_version);
  await call(editor.cookie, 'PUT', chat, { ...submitted, member_ids: [owner.id, editor.id],
    version: inactive.version, roster_version: inactive.roster_version }, 409);
  assert.equal((await detail(owner)).members.length, 3);
});

test('历史引用异常只隔离关联消息和待办，合法旧格式仍可重查并受撤权约束', async t => {
  const { db, call, editor, owner, root, chat, ask, detail, send, kb } = await fixture(t, 'chat-guard');
  await send(owner, ask);
  const answer = (await detail(editor)).messages.at(-1);
  const quoting = await send(editor, { reply_to: answer.id, content: '引用资料的说明' });
  const next = await send(owner, { reply_to: quoting.id, content: '继续引用的内容' });
  await send(owner, { content: '独立的普通消息' });
  const task = await call(owner.cookie, 'POST', chat + '/tasks', { title: '引用任务标题', chat_version: 1,
    source_id: next.id, assignee_id: editor.id, reviewer_id: owner.id });
  const original = db.prepare('SELECT * FROM chat_messages WHERE id=?');
  const record = original.get(answer.id);
  const middle = original.get(quoting.id);
  const restore = db.prepare('UPDATE chat_messages SET inputs=?,lineage=?,reply_to=? WHERE id=?');
  const inbox = async () => (await call(editor.cookie, 'GET', root + '/inbox')).items;
  assert.equal((await inbox())[0].id, task.id);
  const bad = async () => {
    const { messages, tasks } = await detail(editor);
    assert.ok(messages.at(-2).restricted && messages.at(-3).restricted);
    assert.ok(tasks[0].restricted);
    assert.equal(messages.at(-1).content, '独立的普通消息');
    assert.doesNotMatch(JSON.stringify([messages, tasks]), /继续引用的内容|引用资料的说明|引用任务标题/);
    assert.equal((await inbox()).length, 0);
    await send(editor, { content: '引用失败', reply_to: next.id }, 403);
  };
  for (const lineage of ['{}', 'null', '{"agents":[],"inputs":[]}', '{"agents":false}', '{"inputs":{}}']) {
    restore.run('[]', lineage, middle.reply_to, middle.id);
    await bad();
  }
  restore.run('[]', middle.lineage, next.id, middle.id);
  await bad();
  restore.run('[]', middle.lineage, middle.reply_to, middle.id);
  const input = JSON.parse(record.inputs)[0];
  for (const inputs of [[], {}, [null], [{ ...input, mode: 'search' }], [{ ...input, revision: '1' }]]) {
    restore.run(JSON.stringify(inputs), '{}', null, record.id);
    await bad();
    const messages = (await detail(editor)).messages;
    assert.equal(messages[1].content, '');
    assert.ok(messages[1].restricted);
  }
  const { offset, length, cited, ...legacy } = input;
  restore.run(JSON.stringify([legacy]), '{}', null, record.id);
  const previous = { ...JSON.parse(middle.lineage), inputs: [legacy] };
  for (const id of [quoting.id, next.id]) db.prepare('UPDATE chat_messages SET lineage=? WHERE id=?').run(JSON.stringify(previous), id);
  assert.equal((await detail(editor)).messages.at(-2).content, '继续引用的内容');
  await call(owner.cookie, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  await bad();
});

test('停用只暂停群资格，改名不静默移除，重新启用会阻止按旧收件范围发信', async t => {
  const { db, call, owner, editor, viewer, root, chat, group, detail, send } = await fixture(t, 'inactive-roster');
  const isolation = root + '/' + (await call(owner.cookie, 'POST', root, { name: '其他群' })).id;
  const account = (version, active) => call(owner.cookie, 'PATCH', '/users/' + viewer.id, { version, active });
  await account(1, false);
  const suspended = await detail(owner);
  assert.equal(suspended.inactive_count, 1);
  assert.equal(suspended.version, 2);
  assert.equal((await detail(editor)).inactive_count, undefined);
  assert.doesNotMatch(JSON.stringify(suspended), /inactive-roster-viewer/);
  assert.equal(suspended.members.length, 2);
  const save = { ...group, version: 2, member_ids: [editor.id], name: '已改名', roster_version: suspended.roster_version };
  await call(owner.cookie, 'PUT', chat, save);
  const inactive = await detail(owner);
  assert.equal(inactive.inactive_count, 1);
  assert.equal(inactive.members.length, 2);
  await account(2, false);
  assert.equal((await detail(owner)).version, 3);
  await account(3, true);
  await send(editor, { content: '旧范围的草稿', chat_version: 3 }, 409);
  const enabled = await detail(owner);
  assert.equal(enabled.version, 4);
  assert.equal(enabled.members.length, 3);
  assert.equal(enabled.messages.length, 0);
  assert.equal((await call(owner.cookie, 'GET', isolation)).version, 1);
  await account(4, false);
  const again = await detail(owner);
  await call(owner.cookie, 'PUT', chat, { ...save, remove_inactive: true, version: 5 }, 409);
  await call(owner.cookie, 'PUT', chat, { ...save, remove_inactive: true, version: 5, roster_version: undefined }, 409);
  await call(owner.cookie, 'PUT', chat, { ...save, remove_inactive: true, version: 5, roster_version: again.roster_version });
  assert.equal((await detail(owner)).inactive_count, 0);
  await account(5, true);
  assert.equal((await detail(owner)).members.length, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM chat_members WHERE chat_id=? AND user_id=?')
    .get(chat.split('/').at(-1), viewer.id).n, 0);
});
