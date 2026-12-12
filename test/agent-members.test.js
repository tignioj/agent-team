import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './helpers.js';

test('Agent 运行授权遵循所选成员空间和同一条发布授权', async t => {
  const { call, account } = await setup(t);
  const owner = account('owner@example.test', '发布人');
  const partner = account('partner@example.test', '接收人', owner.tenant_id);
  const admin = account('admin@example.test', '空间管理员', owner.tenant_id);
  const member = account('member@example.test', '成员', owner.tenant_id);
  const other = account('other@example.test', '其他租户');
  const a = await call(owner.cookie, 'POST', '/spaces', { name: '发布空间' });
  const b = await call(partner.cookie, 'POST', '/spaces', { name: '使用空间' });
  const members = space => '/spaces/' + space.id + '/members';
  for (const [space, actor] of [[a, owner], [b, partner]]) {
    await call(actor.cookie, 'POST', members(space), { user_id: admin.id, role: 'admin' });
    await call(actor.cookie, 'POST', members(space), { user_id: member.id, role: 'viewer' });
  }
  const local = { space_id: a.id };
  const hub = await call(owner.cookie, 'POST', '/hubs', { ...local, name: '联合协作' });
  const join = '/hubs/' + hub.id + '/spaces/' + b.id;
  await call(admin.cookie, 'POST', join + '/apply', {}, 403);
  await call(partner.cookie, 'POST', join + '/apply');
  await call(owner.cookie, 'POST', join + '/approve', { version: 1 });
  const shared = { space_id: b.id, shared_id: hub.id };
  const kb = await call(owner.cookie, 'POST', '/resources', { ...local, name: '资料', kind: 'kb', content: '' });
  const config = { sources: [{ id: kb.id, version: 1 }], instructions: '内部执行说明' };
  const agent = await call(owner.cookie, 'POST', '/resources', {
    ...local, name: '查询助手', kind: 'agent', content: '对外简介', agent: config,
  });
  const resource = '/resources/' + agent.id;
  const details = path => resource + '?' + new URLSearchParams(path);
  const access = path => call(member.cookie, 'GET', details(path));
  const run = (path, expected) => call(member.cookie, 'POST', resource + '/runs', {
    ...path, version: 1, q: '资料',
  }, expected);
  const acl = resource + '/members/' + member.id;
  const grant = { shared_id: hub.id, resource_version: 1, access: 'read', can_run: true };
  const memberPath = space => members(space) + '/' + member.id;
  const membership = async space => (await call(member.cookie, 'GET', members(space)))
    .members.find(row => row.user_id === member.id);
  async function setMember(actor, space, changes, expected = 200) {
    const { role, version } = await membership(space);
    await call(actor.cookie, 'PATCH', memberPath(space), { role, version, ...changes }, expected);
  }

  await t.test('管理员不能代替所有者发布、绑定成员例外或覆盖禁止运行', async () => {
    await call(admin.cookie, 'POST', resource + '/grants', grant, 403);
    await call(admin.cookie, 'PUT', acl, { version: 0, access: 'read', can_run: true }, 403);
    await setMember(admin, b, { agent_access: 'allow' }, 403);
    await setMember(partner, b, { agent_access: 'invalid' }, 400);
    await setMember(partner, b, { agent_access: 'allow', version: 0 }, 409);
    assert.equal((await access(local)).can_run, false);
    await call(owner.cookie, 'PUT', acl, { access: 'read', version: 0, can_run: true });
    assert.equal((await access(local)).can_run, true);
    await setMember(owner, a, { agent_access: 'deny' });
    assert.equal((await access(local)).can_run, false);
    await run(local, 403);
    await setMember(admin, a, { role: 'editor' });
    assert.equal((await membership(a)).agent_access, 'deny');
    assert.equal((await access(local)).can_run, false);
  });

  const global = await call(owner.cookie, 'POST', resource + '/grants', grant);
  await t.test('访客由接收空间允许后可运行，具体空间授权优先且不拼接其他身份', async () => {
    await call(other.cookie, 'GET', details(shared), undefined, 403);
    assert.equal((await access(shared)).can_run, false);
    await setMember(partner, b, { agent_access: 'allow' });
    const visible = await access(shared);
    assert.equal(visible.can_run, true);
    assert.equal(visible.can_write, false);
    assert.equal(visible.agent.config, undefined);
    assert.equal(visible.agent.sources, undefined);
    assert.ok(visible.agent.blocked);
    assert.ok(!JSON.stringify(visible).includes(kb.id));
    assert.ok(!JSON.stringify(visible).includes(config.instructions));
    // Even a local membership with access to the source KB cannot supply a missing shared grant.
    await run(shared, 403);
    await call(owner.cookie, 'POST', '/resources/' + kb.id + '/grants', {
      shared_id: hub.id, resource_version: 1, access: 'read', can_search: true,
    });
    assert.deepEqual((await access(shared)).agent.sources, [{ name: '资料', mode: 'search', version: 1 }]);
    await run(shared, 200);
    const scoped = await call(owner.cookie, 'POST', resource + '/grants', {
      ...grant, target_space_id: b.id, can_run: false, access: 'write',
    });
    await setMember(partner, b, { role: 'editor' });
    const current = await access(shared);
    assert.equal(current.can_write, true);
    assert.equal(current.can_run, false);
    await run(shared, 403);
    await call(owner.cookie, 'DELETE', '/grants/' + scoped.id, { version: scoped.version });
    assert.equal((await access(shared)).can_run, true);
    await setMember(partner, b, { agent_access: 'deny' });
    assert.equal((await access(shared)).can_run, false);
    await run(shared, 403);
  });

  await t.test('共享修订仅改变简介，审核保留配置，撤回后路径立即失效', async () => {
    const published = await call(owner.cookie, 'PUT', '/grants/' + global.id, {
      version: global.version, access: 'write',
    });
    const revision = { ...shared, version: 1, content: '修订后的简介' };
    await call(member.cookie, 'PUT', resource, { ...revision, agent: config }, 403);
    const draft = await call(member.cookie, 'PUT', resource, revision);
    await call(owner.cookie, 'POST', '/drafts/' + draft.id + '/review', { version: 1, decision: 'approve' });
    const latest = await call(owner.cookie, 'GET', details(local));
    assert.equal(latest.version, 2);
    assert.equal(latest.agent.config.instructions, config.instructions);
    assert.equal((await access(shared)).version, 1);
    await call(owner.cookie, 'DELETE', '/grants/' + global.id, { version: published.version });
    await call(member.cookie, 'GET', details(shared), undefined, 403);
    assert.equal((await access(local)).can_run, false);
  });
});

test('受限成员离开后仅所有者能重新添加，常规成员不受影响', async t => {
  const { call, account } = await setup(t);
  const owner = account('rejoin-owner@example.test', '所有者');
  const admin = account('rejoin-admin@example.test', '管理员', owner.tenant_id);
  const editor = account('rejoin-editor@example.test', '协作者', owner.tenant_id);
  const viewer = account('rejoin-viewer@example.test', '访客', owner.tenant_id);
  const space = await call(owner.cookie, 'POST', '/spaces', { name: '再加入验证' });
  const path = '/spaces/' + space.id + '/members';
  const actor = path + '/' + editor.id;
  const list = user => call(user.cookie, 'GET', path);
  const membership = async () => (await list(owner)).members.find(row => row.user_id === editor.id);
  const add = (user, extra = {}, expected = 200) => call(user.cookie, 'POST', path,
    { user_id: editor.id, role: 'editor', ...extra }, expected);
  const remove = async user => call(user.cookie, 'DELETE', actor, { version: (await membership()).version });
  await call(owner.cookie, 'POST', path, { user_id: admin.id, role: 'admin' });
  await call(owner.cookie, 'POST', path, { user_id: viewer.id, role: 'viewer' });
  await add(owner, { agent_access: 'deny' });
  await remove(admin);
  await add(admin, {}, 403);
  assert.deepEqual((await list(viewer)).owner_rejoins, []);
  assert.deepEqual((await list(admin)).owner_rejoins, [{ user_id: editor.id, agent_denied: 1 }]);
  await add(owner);
  assert.equal((await membership()).agent_access, 'deny');
  await remove(editor);
  await add(admin, {}, 403);
  await add(owner, { agent_access: 'inherit' });
  assert.equal((await membership()).agent_access, 'inherit');

  const agent = await call(owner.cookie, 'POST', '/resources', {
    space_id: space.id, name: '测试助手', kind: 'agent', content: '权限测试',
  });
  const acl = '/resources/' + agent.id + '/members/' + editor.id;
  await call(owner.cookie, 'PUT', acl, { version: 0, access: 'write', can_download: true, can_run: false });
  await remove(editor);
  await add(admin, {}, 403);
  await add(owner);
  await call(owner.cookie, 'PUT', acl, { version: 0, access: 'write', can_download: true, can_run: true });
  await remove(admin);
  await add(admin);
  await remove(admin);
  await add(admin);
  assert.equal((await membership()).role, 'editor');
  assert.deepEqual((await list(owner)).owner_rejoins, []);
});
