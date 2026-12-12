import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './helpers.js';
import { workspace } from './workspace.js';

test('凭据轮换不改变知识库版本，旧页面不能新建计划、绑定、调整必需性或断开来源', async t => {
  const { owner, request, local, root, kb, create, here } = await workspace(t, 'source-version');
  const api = (...args) => request(owner, ...args);
  const catalog = root + '/sources';
  const source = await api('POST', catalog, { name: '资料源', kind: 'api', url: 'https://docs.example.org/feed' });
  const path = '/resources/' + kb.id + '/connectors';
  const original = { ...local, version: 2, source_version: 1, source_key: source.id };
  const connection = await api('POST', path, original);
  const url = path + '/' + connection.id;
  await api('PUT', catalog + '/' + source.id, { version: 1, token: 'upstream-v2' });
  const stale = await api('PUT', url + '/schedule', { ...original, minutes: 30 }, 409);
  assert.match(stale.error, /数据源/);
  await api('PUT', url + '/requirement', { ...original, policy_version: 1, required: false }, 409);
  await api('DELETE', url, original, 409);
  const second = await create('kb', '新库');
  const target = '/resources/' + second.id + '/connectors';
  for (const source_version of [1, '2', null]) {
    await api('POST', target, { ...original, version: 1, source_version }, 409);
  }
  for (const listing of [await api('GET', catalog), await api('GET', path + here)]) {
    assert.equal(listing.connections.length, 1);
    const [item] = listing.connections;
    assert.equal(item.required, true);
    assert.equal(item.schedule_id, null);
    assert.equal(item.source_version, 2);
    assert.doesNotMatch(JSON.stringify(listing), /upstream-v2|source_ref/);
  }
  await api('PUT', url + '/schedule', { ...original, source_version: 2, minutes: 30 });
  await api('POST', target, { ...original, source_version: 2, version: 1 });
});

test('断开来源复查将被删除的计划和必需性，不能用旧确认移除新设置', async t => {
  const { owner, request, local, root, kb } = await workspace(t, 'source-disconnect');
  const api = (...args) => request(owner, ...args);
  const catalog = root + '/sources';
  const source = await api('POST', catalog, { name: '内部资料', kind: 'api', url: 'https://docs.example.org/trial' });
  const path = '/resources/' + kb.id + '/connectors';
  const fields = { ...local, version: 2, source_version: 1 };
  const connection = await api('POST', path, { ...fields, source_key: source.id });
  const url = path + '/' + connection.id;
  const stale = { ...fields, schedule_id: null, policy_version: 1 };
  const { schedule_id } = await api('PUT', url + '/schedule', { ...fields, minutes: 15 });
  await api('DELETE', url, stale, 409);
  const { policy_version } = await api('PUT', url + '/requirement', { ...fields, required: false, policy_version: 1 });
  await api('DELETE', url, { ...stale, schedule_id }, 409);
  const [current] = (await api('GET', catalog)).connections;
  assert.equal(current.schedule_id, schedule_id);
  assert.equal(current.required, false);
  await api('DELETE', url, { ...fields, schedule_id, policy_version });
  assert.deepEqual((await api('GET', catalog)).connections, []);
});

test('凭据更新复查所有受影响的绑定和计划，保持原凭据与新计划直到管理员重新确认', async t => {
  const { owner, request, local, root, kb, create } = await workspace(t, 'source-impact');
  const api = (...args) => request(owner, ...args);
  const catalog = root + '/sources';
  const { id } = await api('POST', catalog, { name: '政策', kind: 'api', url: 'https://docs.example.org/articles' });
  const revision = async () => (await api('GET', catalog)).sources[0].bindings_version;
  const rotate = (bindings_version, status = 409) => api('PUT', catalog + '/' + id,
    { version: 1, token: 'new-key', bindings_version }, status);
  const before = await revision();
  const fields = { ...local, version: 2, source_key: id, source_version: 1 };
  const path = '/resources/' + kb.id + '/connectors';
  const connection = await api('POST', path, fields);
  await rotate(before);
  const first = await revision();
  const other = await create('kb', '其他资料');
  await api('POST', '/resources/' + other.id + '/connectors', { ...fields, version: 1 });
  await rotate(first);
  const bound = await revision();
  const schedule = path + '/' + connection.id + '/schedule';
  const prior = await api('PUT', schedule, { ...fields, minutes: 30 });
  await rotate(bound);
  const scheduled = await revision();
  const fresh = await api('PUT', schedule, { ...fields, minutes: 30, schedule_id: prior.schedule_id });
  await rotate(scheduled);
  const data = await api('GET', catalog);
  assert.equal(data.sources[0].version, 1);
  assert.equal(data.sources[0].has_token, false);
  assert.equal(data.connections.find(c => c.id === connection.id).schedule_id, fresh.schedule_id);
  assert.equal(data.sources[0].bindings_version, await revision());
  await rotate(data.sources[0].bindings_version, 200);
  const after = await api('GET', catalog);
  assert.equal(after.sources[0].version, 2);
  assert.ok(after.connections.every(c => c.schedule_id === null && c.source_version === 2));
});

test('空间目录独立于知识库和部署，隔离企业、空间、来源地址与管理权限', async t => {
  const { account, call, db } = await setup(t);
  const enterprise = account('tenant@catalog.test', '企业管理员');
  const member = name => account(name + '@catalog.test', name, enterprise.tenant_id);
  const owner = member('owner');
  const admin = member('admin');
  const editor = member('editor');
  const other = account('other@catalog.test', '不同企业');
  const { id: space_id } = await call(owner.cookie, 'POST', '/spaces', { name: '资料' });
  const root = '/spaces/' + space_id;
  const sources = root + '/sources';
  const local = { space_id, version: 1 };
  await call(owner.cookie, 'POST', root + '/members', { user_id: admin.id, role: 'admin' });
  await call(owner.cookie, 'POST', root + '/members', { user_id: editor.id, role: 'editor' });
  const config = { name: '远程资料', kind: 'mcp', url: 'https://mcp.example.org/private/path?lang=zh', token: 'secret-demo' };
  const manage = (...args) => call(admin.cookie, ...args);
  const catalog = () => manage('GET', sources);
  const remote = await manage('POST', sources, config);
  const path = sources + '/' + remote.id;
  assert.deepEqual((await catalog()).libraries, []);
  assert.equal((await catalog()).sources[0].origin, 'https://mcp.example.org');
  const stored = db.prepare('SELECT token FROM space_sources WHERE id=?').get(remote.id);
  assert.ok(stored.token.length > 0 && !Buffer.from(stored.token).includes(config.token));
  await manage('POST', sources, config, 409);
  for (const user of [enterprise, editor, other]) {
    await call(user.cookie, 'GET', sources, null, 403);
    await call(user.cookie, 'POST', sources, config, 403);
    await call(user.cookie, 'PUT', path, { version: 1, token: '' }, 403);
    await call(user.cookie, 'DELETE', path, { version: 1 }, 403);
  }
  for (const invalid of [
    { name: ' ' }, { kind: 'tool' }, { url: 'http://localhost:9000' }, { token_env: 'PATH' }, { token: 'a\rb' },
    { token: 42 }, { token: 'x'.repeat(4097) }, { ttl_minutes: 0 }, { ttl_minutes: 10081 }, { ttl_minutes: 2.5 },
    { allow_share: 'false' }, { space_id }, { tenant_id: other.tenant_id },
  ]) await manage('POST', sources, { ...config, ...invalid }, 400);
  const second = await manage('POST', '/spaces', { name: '另一个空间' });
  const otherSources = '/spaces/' + second.id + '/sources';
  assert.deepEqual((await manage('GET', otherSources)).sources, []);
  await manage('POST', otherSources, config);
  await manage('PUT', otherSources + '/' + remote.id, { version: 1, token: '' }, 404);
  await manage('DELETE', otherSources + '/' + remote.id, { version: 1 }, 404);
  await manage('PUT', path, { version: 1, token: '', url: 'https://another.example.org' }, 400);
  await manage('PUT', path, { version: 1 }, 400);
  await manage('PUT', path, { version: 1, token: '' });
  assert.equal((await catalog()).sources[0].has_token, false);
  await manage('PUT', path, { version: 1, token: 'stale' }, 409);
  await manage('DELETE', path, { version: 1 }, 409);

  const { id } = await manage('POST', '/resources', { space_id, name: '本地资料', kind: 'kb', content: '' });
  const kb = '/resources/' + id;
  const binding = await manage('POST', kb + '/connectors', { ...local, source_key: remote.id });
  await manage('DELETE', path, { version: 2 }, 409);
  const hub = await call(owner.cookie, 'POST', '/hubs', { space_id, name: '客户共享' });
  const endpoint = { ...local, name: '客户服务', hub_id: hub.id };
  await manage('POST', kb + '/mcp', endpoint, 403);
  const grant = { shared_id: hub.id, access: 'read', resource_version: 1 };
  await manage('POST', kb + '/grants', grant, 403);
  await call(owner.cookie, 'POST', kb + '/grants', grant);
  assert.equal((await catalog()).libraries[0].grants[0].shared_id, hub.id);
  const published = await manage('POST', kb + '/mcp', endpoint);
  await manage('POST', kb + '/mcp', endpoint, 409);
  await manage('DELETE', kb, local, 403);
  const shared = { ...local, shared_id: hub.id };
  const visible = await manage('GET', kb + '/connectors?' + new URLSearchParams(shared));
  assert.deepEqual(Object.keys(visible), ['endpoints']);
  assert.equal(visible.endpoints[0].id, published.id);
  await manage('DELETE', kb + '/mcp/' + published.id, shared, 403);
  await manage('DELETE', kb + '/connectors/' + binding.id, shared, 403);

  await call(owner.cookie, 'PUT', kb + '/members/' + admin.id, { access: 'read', version: 0 });
  const restricted = await catalog();
  assert.deepEqual(restricted.libraries, []);
  assert.deepEqual(restricted.endpoints, []);
  assert.deepEqual(restricted.connections, []);
  assert.equal(restricted.sources[0].bindings_version, null, '不能管理全部绑定时不返回隐藏知识库的变化标识');
  await manage('DELETE', kb + '/mcp/' + published.id, local, 403);
  await manage('PUT', path, { version: 2, token: 'denied' }, 403);
  await manage('POST', kb + '/mcp', { ...local, name: '本地服务' }, 403);
  await call(owner.cookie, 'DELETE', kb, local);
  assert.equal((await catalog()).sources[0].in_use, false);
  assert.equal(db.prepare('SELECT 1 FROM mcp_endpoints WHERE id=?').get(published.id), undefined);
  await manage('DELETE', path, { version: 2 });
  assert.deepEqual((await catalog()).sources, []);
  assert.equal((await manage('GET', otherSources)).sources.length, 1);

  const events = db.prepare('SELECT * FROM audit_events WHERE space_id=?').all(space_id);
  for (const name of ['source.register', 'source.credential', 'source.remove', 'mcp.create']) {
    assert.ok(events.some(e => e.action === name && e.user_id === admin.id));
  }
  const serialized = JSON.stringify([restricted, visible, events]);
  assert.ok(!serialized.includes(config.token) && !serialized.includes('/private/path'));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
