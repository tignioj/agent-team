import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace } from './workspace.js';

test('工作台只聚合本人待办与最近使用的资源，失去消息依据后同步清除标题和报告入口', async t => {
  const { owner, editor, viewer, request, run, kb, agent, root, account } = await workspace(t, 'board');
  const path = root + '/workbench';
  const get = (who, suffix = '') => request(who, 'GET', path + suffix);
  const other = account('outsider@example.test', '另一企业');
  await request(other, 'GET', path, undefined, 403);
  await request(other, 'GET', path + '?summary=1', undefined, 403);
  assert.deepEqual(await get(editor, '?summary=1'), { attention: false });
  const generated = await run(editor, { output: 'file', name: '售后记录' });
  const room = await request(owner, 'POST', root + '/chats', { name: '内部复核', agent_ids: [agent.id], member_ids: [editor.id] });
  const url = root + '/chats/' + room.id;
  await request(owner, 'POST', url + '/messages', { agent_id: agent.id, content: '保修', version: 1 });
  const message = (await request(owner, 'GET', url)).messages.at(-1);
  for (let i = 0; i < 6; i++) await request(owner, 'POST', url + '/tasks', { title: '请核对 ' + i, source_id: message.id,
    assignee_id: editor.id, reviewer_id: owner.id, chat_version: 1 });
  const state = await get(editor);
  assert.equal(state.more_tasks, true);
  assert.equal(state.tasks.length, 5);
  assert.deepEqual(state.recent.map(item => item.id), [generated.artifact.id, agent.id]);
  assert.doesNotMatch(JSON.stringify(state), /保修期两年|政策.md|cookie/);
  assert.deepEqual(await get(editor, '?summary=1'), { attention: true });
  assert.deepEqual((await get(owner)).tasks, []);
  assert.deepEqual((await get(owner)).recent.map(item => item.id), [agent.id]);
  assert.deepEqual((await get(viewer)).tasks, []);
  assert.equal((await get(viewer)).updates, null);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  const hidden = await get(editor);
  assert.deepEqual(hidden.tasks, []);
  assert.doesNotMatch(JSON.stringify(hidden), /请核对|内部复核|售后记录|服务承诺|政策.md/);
  assert.equal(hidden.updates.items[0].unavailable, true);
  await request(owner, 'PUT', '/resources/' + agent.id + '/members/' + editor.id, { access: 'none', version: 0 });
  assert.deepEqual(await get(editor, '?summary=1'), { attention: false });
  assert.deepEqual((await get(editor)).recent, []);
});

test('工作提醒仅向能管理相应知识库的人报告来源过期、定时空档和失败索引', async t => {
  const { owner, editor, viewer, request, db, kb, doc, root, local } = await workspace(t, 'source-notice');
  const path = root + '/workbench';
  const notices = async who => (await request(who, 'GET', path)).notifications.items;
  const source = await request(owner, 'POST', root + '/sources', {
    name: '内部数据源', kind: 'api', url: 'https://docs.example.org/confidential', ttl_minutes: 10,
  });
  const url = '/resources/' + kb.id + '/connectors';
  const binding = await request(owner, 'POST', url, { ...local, version: 2, source_key: source.id });
  const before = await notices(owner);
  assert.equal(before[0].state, 'new');
  assert.equal(before[0].required, true);
  assert.doesNotMatch(JSON.stringify(before), /example.org|confidential/);
  assert.deepEqual(await notices(editor), []);
  assert.deepEqual(await notices(viewer), []);
  await request(owner, 'PUT', url + '/' + binding.id + '/schedule', { ...local, version: 2, minutes: 15, confirm_gap: true });
  db.prepare('UPDATE data_connections SET synced_at=?, expires_at=? WHERE id=?').run(Date.now(), Date.now() + 600000, binding.id);
  assert.equal((await notices(owner))[0].state, 'gap');
  db.prepare('UPDATE data_connections SET expires_at=0 WHERE id=?').run(binding.id);
  assert.equal((await notices(owner))[0].state, 'expired');
  db.prepare('UPDATE source_schedules SET failures=1 WHERE connection_id=?').run(binding.id);
  assert.equal((await notices(owner))[0].state, 'failed');
  db.prepare("UPDATE document_versions SET status='failed' WHERE document_id=?").run(doc.id);
  assert.equal((await notices(owner)).find(x => x.kind === 'index').count, 1);
  const m = (await request(owner, 'GET', root + '/members')).members.find(x => x.user_id === editor.id);
  await request(owner, 'PATCH', root + '/members/' + editor.id, { role: 'admin', version: m.version });
  assert.equal((await notices(editor)).length, 2);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  assert.deepEqual(await notices(editor), []);
  assert.doesNotMatch(JSON.stringify(await request(editor, 'GET', path)), /内部数据源|服务承诺/);
});

test('提醒分页重新检查当前权限，游标所在记录消失则要求从首页重新读取', async t => {
  const { owner, request, root, create, local } = await workspace(t, 'queue');
  const source = await request(owner, 'POST', root + '/sources', {
    name: '目录', kind: 'api', url: 'https://docs.example.org/team', ttl_minutes: 60,
  });
  for (let i = 0; i < 9; i++) {
    const library = await create('kb', '文库' + i);
    await request(owner, 'POST', '/resources/' + library.id + '/connectors', { ...local, version: 1, source_key: source.id });
  }
  const path = root + '/workbench';
  const page = (await request(owner, 'GET', path)).notifications;
  assert.equal(page.items.length, 6);
  const next = path + '/notifications?after=' + encodeURIComponent(page.next);
  const rest = await request(owner, 'GET', next);
  assert.equal(rest.items.length, 3);
  assert.equal(rest.next, null);
  assert.equal(new Set([...page.items, ...rest.items].map(row => row.id)).size, 9);
  const last = page.items.at(-1);
  await request(owner, 'DELETE', '/resources/' + last.kb_id + '/connectors/' + last.id, { ...local, version: 1 });
  await request(owner, 'GET', next, undefined, 409);
});
