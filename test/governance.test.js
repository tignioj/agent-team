import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './helpers.js';

test('space governance', async t => {
  const { account, call } = await setup(t);
  const host = account('host@example.com', '销售负责人');
  const partner = account('partner@example.com', '售后负责人', host.tenant_id);
  const successor = account('successor@example.com', '销售主管', host.tenant_id);
  const outsider = account('outside@example.com', '另一家企业');
  const { cookie: sales } = host;
  const { cookie: support } = partner;
  const { cookie: manager } = successor;

  await t.test('tenant boundaries, role ceilings and stale member edits after rejoining', async () => {
    const space = await call(sales, 'POST', '/spaces', { name: '成员权限测试' });
    const members = `/spaces/${space.id}/members`;
    await call(outsider.cookie, 'GET', members, undefined, 404);
    await call(sales, 'POST', members, { user_id: outsider.id, role: 'viewer' }, 404);
    await call(sales, 'POST', members, { user_id: successor.id, role: 'admin' });
    await call(manager, 'POST', members, { user_id: partner.id, role: 'admin' }, 403);
    await call(manager, 'POST', members, { user_id: partner.id, role: 'editor' });
    const { members: rows } = await call(manager, 'GET', members);
    const target = rows.find(row => row.user_id === partner.id);
    const path = `${members}/${target.user_id}`;
    await call(manager, 'PATCH', path, { version: target.version, role: 'owner' }, 403);
    await call(support, 'DELETE', path, { version: target.version });
    await call(support, 'GET', members, undefined, 403);
    await call(manager, 'POST', members, { user_id: partner.id, role: 'viewer' });
    await call(sales, 'PATCH', path, { version: target.version, role: 'editor' }, 409);
    const current = await call(support, 'GET', '/spaces');
    assert.equal(current.spaces.find(row => row.id === space.id).role, 'viewer');
  });

  await t.test('ownership changes require acceptance and invalidate the former owner’s invitations', async () => {
    const space = await call(sales, 'POST', '/spaces', { name: '交接空间' });
    const other = await call(support, 'POST', '/spaces', { name: '被邀请空间' });
    const path = `/spaces/${space.id}`;
    await call(sales, 'POST', path + '/members', { user_id: successor.id, role: 'editor' });
    const hub = await call(sales, 'POST', '/hubs', { name: '交接协作', space_id: space.id });
    const invitation = `/hubs/${hub.id}/spaces/${other.id}`;
    await call(sales, 'POST', invitation + '/invite', {});
    const directory = await call(sales, 'GET', '/spaces');
    const current = directory.spaces.find(row => row.id === space.id);
    await call(sales, 'POST', path + '/transfer', { to_user_id: successor.id, version: current.version });
    const { transfers } = await call(manager, 'GET', '/spaces');
    const { version } = transfers.find(row => row.space_id === space.id);
    await call(sales, 'POST', path + '/transfer/accept', { version }, 403);
    await call(manager, 'POST', path + '/transfer/accept', { version });
    const { members } = await call(manager, 'GET', path + '/members');
    assert.equal(members.find(row => row.user_id === successor.id).role, 'owner');
    assert.equal(members.find(row => row.user_id === host.id).role, 'admin');
    await call(support, 'POST', invitation + '/accept', { version: 1 }, 409);
    await call(sales, 'POST', invitation + '/invite', { version: 2 }, 403);
    await call(manager, 'POST', invitation + '/invite', { version: 2 });
    await call(support, 'POST', invitation + '/accept', { version: 3 });
  });

  await t.test('two-party approval, exit and rejoin retire scoped publications and pending work', async () => {
    const source = await call(sales, 'POST', '/spaces', { name: '产品' });
    const recipient = await call(support, 'POST', '/spaces', { name: '服务' });
    const foreign = await call(outsider.cookie, 'POST', '/spaces', { name: '服务' });
    const hub = await call(sales, 'POST', '/hubs', { name: '产品协作', space_id: source.id });
    const participations = `/hubs/${hub.id}/spaces`;
    const path = `${participations}/${recipient.id}`;
    await call(outsider.cookie, 'POST', `${participations}/${foreign.id}/apply`, {}, 404);
    await call(sales, 'POST', path + '/apply', {}, 403);
    await call(support, 'POST', path + '/apply', {});
    await call(support, 'POST', path + '/approve', { version: 1 }, 403);
    const context = { space_id: recipient.id, shared_id: hub.id };
    const query = '?' + new URLSearchParams(context);
    await call(support, 'GET', '/resources' + query, undefined, 403);
    await call(sales, 'POST', path + '/approve', { version: 1 });
    const resource = await call(sales, 'POST', '/resources', {
      space_id: source.id, name: '产品手册', kind: 'file', content: '原始内容',
    });
    const item = `/resources/${resource.id}`;
    const grant = { shared_id: hub.id, target_space_id: recipient.id, access: 'write',
      can_download: true, resource_version: 1 };
    await call(sales, 'POST', item + '/grants', grant);
    await call(sales, 'POST', path + '/remove', { version: 1 }, 409);
    const draft = await call(support, 'PUT', item, { ...context, version: 1, content: '修改建议' });
    const job = await call(support, 'POST', item + '/exports', context);
    await call(support, 'POST', path + '/leave', { version: 2 });
    await call(support, 'GET', item + '/download' + query, undefined, 403);
    await call(support, 'GET', '/resources' + query + '&q=手册', undefined, 403);
    assert.equal((await call(support, 'GET', `/exports/${job.id}`)).status, 'cancelled');
    await call(sales, 'POST', `/drafts/${draft.id}/review`, { decision: 'approve', version: 1 }, 409);
    await call(sales, 'POST', path + '/invite', { version: 3 });
    await call(support, 'POST', path + '/accept', { version: 4 });
    await call(support, 'GET', item + query, undefined, 403);
    await call(sales, 'POST', item + '/grants', grant);
    assert.equal((await call(support, 'GET', item + query)).content, '原始内容');
    const { hubs } = await call(sales, 'GET', '/spaces');
    const { version } = hubs.find(row => row.id === hub.id);
    await call(sales, 'DELETE', `/hubs/${hub.id}`, { version });
    await call(support, 'GET', item + query, undefined, 403);
  });
});
