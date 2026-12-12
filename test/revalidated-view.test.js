import test from 'node:test';
import assert from 'node:assert/strict';
import { workspace } from './workspace.js';

async function read(base, user, path, tag, status = 200) {
  const headers = {};
  if (user) headers.Cookie = user.cookie;
  if (tag) headers['If-None-Match'] = tag;
  const result = await fetch(base + path, { headers });
  assert.equal(result.status, status, path);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  const next = result.headers.get('ETag');
  const body = await result.text();
  if (status === 304) {
    assert.equal(body, '');
    assert.equal(next, tag);
    return;
  }
  if (status >= 400) {
    assert.equal(next, null);
    assert.doesNotMatch(body, /保修期两年|政策.md|服务承诺/);
    return;
  }
  assert.match(next, /^"[a-f0-9]{64}"$/);
  assert.notEqual(next, tag);
  return { data: JSON.parse(body), tag: next };
}

test('仅相同会话和路径的未变化资源返回空响应，校验不会覆盖实际阅读和拒绝记录', async t => {
  const { owner, editor, db, base, here, kb, doc, docs, request } = await workspace(t, 'view');
  const library = '/resources/' + kb.id;
  const detail = library + here;
  const original = docs + '/' + doc.id + here;
  const count = (action, result = 'allowed') => db.prepare('SELECT count(*) AS n FROM audit_events WHERE action=? AND result=?')
    .get(action, result).n;
  const tokens = new Map();
  for (const [path, action] of [['/resources' + here + '&limit=20', 'resource.list'], [detail, 'resource.read'],
    [docs + here, 'document.list'], [original, 'document.read']]) {
    const before = count(action);
    const { tag } = await read(base, editor, path);
    tokens.set(action, tag);
    for (let i = 0; i < 3; i++) await read(base, editor, path, tag, 304);
    assert.equal(count(action), before + 1);
    assert.equal((await read(base, editor, path)).tag, tag);
    assert.equal(count(action), before + 2);
    await read(base, null, path, tag, 401);
  }
  // Same public document text, but another actor or request context.
  await read(base, owner, original, tokens.get('document.read'));
  await read(base, editor, original + '&version=2', tokens.get('document.read'));
  const acl = library + '/members/' + editor.id;
  await request(owner, 'PUT', acl, { version: 0, access: 'read', can_search: true, can_read: false });
  const changed = await read(base, editor, detail, tokens.get('resource.read'));
  assert.equal(changed.data.can_read, false);
  assert.equal(changed.data.version, 2);
  await read(base, editor, original, tokens.get('document.read'), 403);
  await request(owner, 'PUT', acl, { version: 1, access: 'none' });
  await read(base, editor, detail, changed.tag, 403);
  await read(base, editor, docs + here, tokens.get('document.list'), 403);
  assert.equal(count('GET /api/resources/:id', 'denied'), 1);
  const list = await read(base, editor, '/resources' + here + '&limit=20', tokens.get('resource.list'));
  assert.equal(list.data.items.some(item => item.id === kb.id), false);
});

test('报告版本不变时也会重验所有来源，降为片段和禁止访问均不能复用旧响应', async t => {
  const { base, here, owner, editor, request, run, kb } = await workspace(t, 'report-access');
  const report = await run(owner, { name: '质保核对', output: 'file' });
  const path = '/resources/' + report.artifact.id + here;
  const acl = '/resources/' + kb.id + '/members/' + editor.id;
  const initial = await read(base, editor, path);
  assert.equal(initial.data.references[0].can_read, true);
  await read(base, editor, path, initial.tag, 304);
  await request(owner, 'PUT', acl, { access: 'read', version: 0, can_search: true, can_read: false });
  const limited = await read(base, editor, path, initial.tag);
  assert.equal(limited.data.version, initial.data.version);
  assert.equal(limited.data.references[0].can_read, false);
  await request(owner, 'PUT', acl, { access: 'none', version: 1 });
  await read(base, editor, path, limited.tag, 403);
});

test('数据源计划、有效期和凭据状态能独立变化，未变化的前台复查不重复记录', async t => {
  const { base, owner, editor, request, root, here, local, kb, db } = await workspace(t, 'services');
  const path = root + '/sources';
  const controls = '/resources/' + kb.id + '/connectors';
  const source = await request(owner, 'POST', path, { name: '内部政策', kind: 'api',
    token: 'synthetic-credential', url: 'https://docs.example.org/private-path', ttl_minutes: 30 });
  const conn = await request(owner, 'POST', controls, { ...local, version: 2, source_key: source.id });
  const initial = await read(base, owner, path);
  assert.equal(initial.data.connections[0].state, 'new');
  await read(base, owner, path, initial.tag, 304);
  await read(base, editor, path, initial.tag, 403);
  const detail = await read(base, owner, controls + here, initial.tag);
  await read(base, owner, controls + here, detail.tag, 304);
  const regular = await read(base, editor, controls + here, detail.tag);
  assert.deepEqual(regular.data, { endpoints: [] });
  assert.doesNotMatch(JSON.stringify(detail.data), /synthetic-credential|private-path|source_ref/);
  const counts = db.prepare("SELECT action,count(*) AS n FROM audit_events WHERE action IN ('source.list','source.services') GROUP BY action");
  assert.deepEqual(counts.all().map(row => row.n).sort(), [1, 2]);
  const now = Date.now();
  const state = async expected => {
    const panel = await read(base, owner, controls + here);
    const catalog = await read(base, owner, path);
    const home = (await request(owner, 'GET', root + '/workbench')).notifications.items;
    assert.equal(panel.data.connections[0].state, expected);
    assert.equal(catalog.data.connections[0].state, expected);
    assert.equal(home.find(item => item.id === conn.id)?.state, ['syncing','ready'].includes(expected) ? undefined : expected);
    assert.doesNotMatch(JSON.stringify(home), /example.org|private-path|synthetic-credential/);
    return panel;
  };
  db.prepare('UPDATE data_connections SET expires_at=0 WHERE id=?').run(conn.id);
  await state('expired');
  db.prepare('UPDATE data_connections SET syncing_until=? WHERE id=?').run(now + 60000, conn.id);
  await state('syncing');
  db.prepare('UPDATE data_connections SET synced_at=?,expires_at=?,syncing_until=NULL WHERE id=?')
    .run(now - 1620000, now + 180000, conn.id);
  const fresh = await state('ready');
  await request(owner, 'PUT', controls + '/' + conn.id + '/schedule', { ...local, version: 2, minutes: 10 });
  const risk = await state('gap');
  assert.notEqual(fresh.tag, risk.tag, '第一次排队时长超过当前剩余有效期');
  await read(base, owner, controls + here, risk.tag, 304);
  db.prepare('UPDATE source_schedules SET failures=1 WHERE connection_id=?').run(conn.id);
  await state('failed');
  db.prepare('UPDATE space_sources SET token=randomblob(32) WHERE id=?').run(source.id);
  await state('credentials');
});

test('MCP 个人令牌的版本独立于到期时间和知识库版本，旧页面不能撤销或替换新令牌', async t => {
  const { base, owner, editor, request, here, local, kb, db } = await workspace(t, 'token-version');
  const resources = '/resources/' + kb.id;
  const service = await request(owner, 'POST', resources + '/mcp', { ...local, version: 2, name: '服务承诺' });
  const path = resources + '/mcp/' + service.id + '/token';
  const overview = resources + '/connectors' + here;
  const change = (method, token_version, status = 200) => request(owner, method, path,
    { ...local, version: 2, token_version, can_search: true }, status);
  const before = await read(base, owner, overview);
  assert.equal(before.data.endpoints[0].token_version, null);
  const issued = await change('POST', null);
  await change('POST', null, 409);
  const active = await read(base, owner, overview, before.tag);
  assert.equal(active.data.endpoints[0].token_version, issued.token_version);
  assert.match(issued.token_version, /^[a-f0-9]{64}$/);
  const hash = db.prepare('SELECT digest FROM mcp_tokens WHERE endpoint_id=?').get(service.id).digest;
  assert.ok(!JSON.stringify(active.data).includes(hash));
  assert.ok(!JSON.stringify(active.data).includes(issued.token));
  assert.equal((await read(base, editor, overview)).data.endpoints[0].token_version, null);
  const next = await change('POST', issued.token_version);
  db.prepare('UPDATE mcp_tokens SET expires_at=? WHERE endpoint_id=?').run(issued.expires_at, service.id);
  const rotated = await read(base, owner, overview, active.tag);
  assert.equal(rotated.data.endpoints[0].expires_at, active.data.endpoints[0].expires_at);
  assert.notEqual(next.token_version, issued.token_version);
  assert.equal(rotated.data.endpoints[0].token_version, next.token_version);
  for (const method of ['POST', 'DELETE']) await change(method, issued.token_version, 409);
  await read(base, owner, overview, rotated.tag, 304);
  const rpc = async () => fetch(base + '/mcp/' + service.id, {
    method: 'POST', headers: { Authorization: 'Bearer ' + next.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal((await rpc()).status, 200);
  await change('DELETE', next.token_version);
  assert.equal((await rpc()).status, 401);
  await change('POST', next.token_version, 409);
  assert.equal((await read(base, owner, overview, rotated.tag)).data.endpoints[0].token_version, null);
});

test('空闲群聊和工作台不重传，群版本不变时任务指派和撤权均覆盖旧标记', async t => {
  const { owner, editor, base, request, agent, root, kb } = await workspace(t, 'chat-view');
  const chats = root + '/chats';
  const room = await request(owner, 'POST', chats, { name: '售后', member_ids: [editor.id], agent_ids: [agent.id] });
  const path = chats + '/' + room.id;
  await request(owner, 'POST', path + '/messages', { content: '保修', version: 1, agent_id: agent.id });
  const initial = await read(base, editor, path);
  await read(base, editor, path, initial.tag, 304);
  const source = initial.data.messages.at(-1);
  const task = await request(owner, 'POST', path + '/tasks', { title: '跟进客户', source_id: source.id,
    chat_version: 1, assignee_id: editor.id, reviewer_id: owner.id });
  const busy = await read(base, editor, path, initial.tag);
  assert.equal(busy.data.version, initial.data.version);
  assert.equal(busy.data.tasks[0].id, task.id);
  const inbox = chats + '/inbox?filter=work';
  const work = root + '/workbench';
  const history = path + '/tasks/' + task.id + '/history?version=1';
  const comparison = path + '/tasks/comparison?days=7';
  const views = new Map();
  for (const url of [chats, chats + '/options', inbox, work, path, history, comparison]) {
    const who = url === comparison ? owner : editor;
    const { tag } = await read(base, who, url);
    await read(base, who, url, tag, 304);
    views.set(url, tag);
  }
  await read(base, editor, comparison, views.get(comparison), 403);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { version: 0, access: 'none' });
  for (const url of [chats, inbox, work, path]) {
    const { data, tag } = await read(base, editor, url, views.get(url));
    assert.doesNotMatch(JSON.stringify(data), /跟进客户|保修期两年|政策.md/);
    if (url === path) {
      assert.equal(data.version, initial.data.version);
      assert.equal(data.tasks[0].restricted, true);
      assert.equal(data.messages.at(-1).restricted, true);
    }
    await read(base, editor, url, tag, 304);
    views.set(url, tag);
  }
  await read(base, editor, history, views.get(history), 403);
  const member = (await request(owner, 'GET', root + '/members')).members.find(m => m.user_id === editor.id);
  await request(owner, 'DELETE', root + '/members/' + editor.id, { version: member.version });
  await read(base, editor, path, views.get(path), 403);
});
