import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './helpers.js';

test('资源按租户、成员路径和发布版本授权', async t => {
  const { db, call, account, processNextJob } = await setup(t);
  const owner = account('owner@example.com', '来源所有者');
  const partner = account('partner@example.com', '协作所有者', owner.tenant_id);
  const editor = account('editor@example.com', '协作者', owner.tenant_id);
  const admin = account('admin@example.com', '来源管理员', owner.tenant_id);
  const outsider = account('other@example.com', '其他租户');
  const source = await call(owner.cookie, 'POST', '/spaces', { name: '销售' });
  const target = await call(partner.cookie, 'POST', '/spaces', { name: '售后' });
  const members = '/spaces/' + source.id + '/members';
  await call(owner.cookie, 'POST', members, { user_id: editor.id, role: 'viewer' });
  await call(owner.cookie, 'POST', members, { user_id: admin.id, role: 'admin' });
  await call(partner.cookie, 'POST', '/spaces/' + target.id + '/members', { user_id: editor.id, role: 'editor' });

  const hub = await call(owner.cookie, 'POST', '/hubs', { space_id: source.id, name: '客户协作' });
  const join = '/hubs/' + hub.id + '/spaces/' + target.id;
  await call(partner.cookie, 'POST', join + '/apply');
  const { participation } = await call(owner.cookie, 'GET', '/spaces');
  const application = participation.find(row => row.hub_id === hub.id && row.space_id === target.id);
  await call(owner.cookie, 'POST', join + '/approve', { version: application.version });
  const local = { space_id: source.id };
  const shared = { space_id: target.id, shared_id: hub.id };
  const here = '?' + new URLSearchParams(local);
  const there = '?' + new URLSearchParams(shared);
  const grant = {
    shared_id: hub.id, target_space_id: target.id, role: 'editor',
    access: 'write', can_download: true, resource_version: 1,
  };

  async function createResource(name) {
    const record = await call(owner.cookie, 'POST', '/resources', { ...local, name, kind: 'kb', content: name });
    return '/resources/' + record.id;
  }

  await t.test('每个请求须有完整授权路径，成员权限覆盖角色模板', async () => {
    const url = await createResource('内部资料');
    await call(outsider.cookie, 'GET', url + here, undefined, 403);
    await call(admin.cookie, 'POST', url + '/grants', grant, 403);
    await call(editor.cookie, 'PUT', url, { ...local, version: 1, content: '越权' }, 403);
    const acl = url + '/members/' + editor.id;
    const deny = await call(owner.cookie, 'PUT', acl, { access: 'none', version: 0 });
    await call(owner.cookie, 'PUT', acl, { access: 'write', version: 0 }, 409);
    await call(editor.cookie, 'GET', url + here, undefined, 403);
    assert.deepEqual(await call(editor.cookie, 'GET', '/resources' + here + '&q=内部资料'), []);
    await call(owner.cookie, 'PUT', acl, { access: 'write', version: deny.version, can_download: false });
    assert.equal((await call(editor.cookie, 'GET', url + here)).can_write, true);
    await call(editor.cookie, 'GET', url + '/download' + here, undefined, 403);

    // The editor is a viewer in the source space and an editor in the target space.
    await call(owner.cookie, 'POST', url + '/grants', { ...grant, target_space_id: source.id });
    await call(editor.cookie, 'GET', url + here + '&shared_id=' + hub.id, undefined, 403);
    await call(editor.cookie, 'GET', url + there, undefined, 403);
    await call(owner.cookie, 'POST', url + '/grants', grant);
    await call(owner.cookie, 'POST', url + '/grants', grant, 409);
    assert.equal((await call(editor.cookie, 'GET', url + there)).can_write, true);
    await call(partner.cookie, 'GET', url + there, undefined, 403);
  });

  await t.test('并发编辑拒绝旧版本，修订审批后由所有者单独更新共享版本', async () => {
    const url = await createResource('资料原文');
    const [first, second] = await Promise.all([owner, admin].map(user => call(user.cookie, 'GET', url + here)));
    await call(owner.cookie, 'PUT', url, { ...local, version: first.version, content: '已修订资料' });
    await call(admin.cookie, 'PUT', url, { ...local, version: second.version, content: '冲突' }, 409);
    await call(owner.cookie, 'POST', url + '/grants', { shared_id: hub.id, access: 'read', resource_version: 1 });
    const scoped = await call(owner.cookie, 'POST', url + '/grants', { ...grant, resource_version: 2 });
    assert.equal((await call(partner.cookie, 'GET', url + there)).content, '资料原文');
    const pinned = await call(editor.cookie, 'GET', url + there);
    assert.equal(pinned.content, '已修订资料');
    assert.equal(pinned.versions.length, 1);
    const submit = { ...shared, version: 2, content: '新增明细' };
    const a = await call(editor.cookie, 'PUT', url, submit);
    const b = await call(editor.cookie, 'PUT', url, { ...submit, content: '另一条修订' });
    const review = { decision: 'approve', version: 1 };
    assert.equal((await call(partner.cookie, 'GET', url + there)).drafts.length, 0);
    assert.equal((await call(admin.cookie, 'GET', url + here)).pending_count, 2);
    await call(editor.cookie, 'POST', '/drafts/' + a.id + '/review', review, 403);
    const acl = url + '/members/' + admin.id;
    const restricted = await call(owner.cookie, 'PUT', acl, { access: 'read', version: 0 });
    assert.equal((await call(admin.cookie, 'GET', url + here)).drafts.length, 0);
    await call(admin.cookie, 'POST', '/drafts/' + a.id + '/review', review, 403);
    await call(owner.cookie, 'PUT', acl, { access: 'inherit', version: restricted.version });
    await call(admin.cookie, 'POST', '/drafts/' + a.id + '/review', review);
    await call(owner.cookie, 'POST', '/drafts/' + b.id + '/review', review, 409);
    await call(owner.cookie, 'POST', '/drafts/' + b.id + '/review', { decision: 'reject', version: 1 });
    assert.equal((await call(owner.cookie, 'GET', url + here)).content, '新增明细');
    assert.equal((await call(owner.cookie, 'GET', url + here + '&version=1')).can_write, false);
    assert.equal((await call(editor.cookie, 'GET', url + there)).content, '已修订资料');
    assert.deepEqual(await call(editor.cookie, 'GET', '/resources' + there + '&q=新增明细'), []);
    await call(editor.cookie, 'GET', url + there + '&version=3', undefined, 403);
    await call(editor.cookie, 'GET', url + '/download' + there + '&version=3', undefined, 403);
    const publish = { ...grant, version: scoped.version, resource_version: 3 };
    await call(owner.cookie, 'PUT', '/grants/' + scoped.id, publish);
    await call(owner.cookie, 'PUT', '/grants/' + scoped.id, publish, 409);
    assert.equal((await call(editor.cookie, 'GET', url + there)).content, '新增明细');
    assert.equal((await call(partner.cookie, 'GET', url + there)).content, '资料原文');
  });

  await t.test('后台执行前重新检查当前授权，具体空间的新限制优先于全体授权', async () => {
    const url = await createResource('受限导出');
    await call(owner.cookie, 'POST', url + '/grants', {
      ...grant, target_space_id: null, role: 'all',
    });
    const queued = await call(editor.cookie, 'POST', url + '/exports', shared);
    await call(owner.cookie, 'POST', url + '/grants', { ...grant, access: 'read', can_download: false });
    assert.equal(processNextJob(), true);
    assert.equal((await call(editor.cookie, 'GET', '/exports/' + queued.id)).status, 'cancelled');
    await call(editor.cookie, 'GET', '/exports/' + queued.id + '/download', undefined, 403);
    const history = await call(owner.cookie, 'GET', '/audit?result=denied');
    assert.ok(history.events.some(event => event.action === 'export.cancel' && event.target_id === queued.id));
  });

  await t.test('撤回授权同步阻断搜索、详情、下载、待审核修订和排队或已完成的导出', async () => {
    const url = await createResource('限时材料');
    const permission = await call(owner.cookie, 'POST', url + '/grants', grant);
    const draft = await call(editor.cookie, 'PUT', url, { ...shared, version: 1, content: '待审核' });
    const ready = await call(editor.cookie, 'POST', url + '/exports', shared);
    processNextJob();
    const file = '/exports/' + ready.id + '/download';
    assert.equal(await call(editor.cookie, 'GET', file), '限时材料');
    await call(partner.cookie, 'GET', file, undefined, 404);
    const queued = await call(editor.cookie, 'POST', url + '/exports', shared);
    await call(owner.cookie, 'DELETE', '/grants/' + permission.id, { version: permission.version });
    processNextJob();
    assert.deepEqual(await call(editor.cookie, 'GET', '/resources' + there + '&q=限时材料'), []);
    await call(editor.cookie, 'GET', url + there, undefined, 403);
    await call(editor.cookie, 'GET', url + '/download' + there, undefined, 403);
    await call(editor.cookie, 'GET', file, undefined, 403);
    assert.equal((await call(editor.cookie, 'GET', '/exports/' + queued.id)).status, 'cancelled');
    await call(owner.cookie, 'POST', '/drafts/' + draft.id + '/review', { decision: 'approve', version: 1 }, 409);
    const history = await call(owner.cookie, 'GET', '/audit');
    assert.ok(history.events.some(event => event.action === 'grant.revoke' && event.target_id === permission.id));
    assert.ok(history.events.some(event => event.result === 'denied' && event.user_id === editor.id));
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  });
});
