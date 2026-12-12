import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

async function fixture(t, suffix) {
  const { account, call, db } = await setup(t);
  const admin = account('admin-' + suffix + '@test.org', '企业管理员');
  const member = name => account(name + suffix + '@test.org', name, admin.tenant_id);
  const owner = member('owner');
  const target = member('target');
  const other = member('other');
  const foreign = account('outside-' + suffix + '@test.org', '其他企业管理员');
  const space = await call(owner.cookie, 'POST', '/spaces', { name: '客户资料' });
  const root = '/spaces/' + space.id;
  const url = '/users/' + owner.id;
  const summary = () => call(admin.cookie, 'GET', url + '/ownership');
  const status = (active, version) => call(admin.cookie, 'PATCH', url, { active, version });
  const nominate = async (values = {}, expected) => {
    const { owner, spaces } = await summary();
    return call(admin.cookie, 'POST', root + '/recovery', {
      version: spaces[0].version, owner_version: owner.version, owner_id: owner.id,
      to_user_id: target.id, reason: '负责人离职', ...values,
    }, expected);
  };
  return { admin, owner, other, target, foreign, space, root, url, call, summary, status, nominate, db };
}

test('应急交接仅限本企业管理员，停用后由在用空间成员确认，接管后可以撤回共享', async t => {
  const { admin, owner, other, target, foreign, space, root, url, call, summary, status, nominate, db } = await fixture(t, 'member');
  const local = { space_id: space.id };
  await call(owner.cookie, 'POST', root + '/members', { user_id: target.id, role: 'editor' });
  const hub = await call(owner.cookie, 'POST', '/hubs', { ...local, name: '共享' });
  const file = await call(owner.cookie, 'POST', '/resources', { ...local, name: '说明', kind: 'file', content: '内部资料' });
  const grant = await call(owner.cookie, 'POST', '/resources/' + file.id + '/grants',
    { shared_id: hub.id, access: 'read', resource_version: 1 });
  const impact = await summary();
  assert.equal(impact.spaces[0].grants, 1);
  assert.ok(!JSON.stringify(impact).includes('内部资料'));
  await call(other.cookie, 'GET', url + '/ownership', undefined, 403);
  await call(foreign.cookie, 'GET', url + '/ownership', undefined, 404);
  await nominate({}, 409);
  await status(false, 1);
  assert.deepEqual((await summary()).spaces[0].candidates, [target.id]);
  await call(other.cookie, 'POST', root + '/recovery', {}, 403);
  await call(foreign.cookie, 'POST', root + '/recovery', {}, 404);
  await nominate({ owner_version: 1 }, 409);
  await nominate({ version: 1 }, 409);
  await nominate({ to_user_id: admin.id }, 400);
  await nominate({ reason: ' ' }, 400);
  const offer = await nominate();
  await nominate({}, 409);
  await call(admin.cookie, 'POST', root + '/transfer/accept', offer, 403);
  await call(target.cookie, 'DELETE', '/grants/' + grant.id, { version: 1 }, 403);
  assert.equal((await call(target.cookie, 'GET', '/session')).transfers[0].recovery_by, admin.id);
  await call(target.cookie, 'POST', root + '/transfer/accept', { version: 1 }, 409);
  await call(target.cookie, 'POST', root + '/transfer/accept', offer);
  await call(target.cookie, 'DELETE', '/grants/' + grant.id, { version: 1 });
  assert.deepEqual((await summary()).spaces, []);
  const event = db.prepare("SELECT * FROM audit_events WHERE space_id=? AND action='transfer.recovery'").get(space.id);
  assert.equal(event.target_id, target.id);
  assert.equal(event.user_id, admin.id);
  assert.match(event.detail, /负责人离职/);
  assert.equal(db.prepare('SELECT owner_id FROM spaces WHERE id=?').get(space.id).owner_id, target.id);
  assert.equal(db.prepare('SELECT active FROM users WHERE id=?').get(owner.id).active, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('无人空间可由同企业账号接管，提名前后均无提前访问，拒绝、撤销与恢复原账号都会作废邀请', async t => {
  const { admin, target, foreign, root, call, status, nominate, summary } = await fixture(t, 'empty');
  await status(false, 1);
  await nominate({ to_user_id: foreign.id }, 400);
  const decide = (action, offer, code) => call(target.cookie, 'POST', root + '/transfer/' + action, offer, code);
  await call(target.cookie, 'GET', root + '/members', undefined, 403);
  const first = await nominate();
  await call(target.cookie, 'GET', root + '/members', undefined, 403);
  await decide('reject', first);
  const next = await nominate();
  await call(admin.cookie, 'POST', root + '/transfer/cancel', next);
  await decide('accept', next, 403);
  const third = await nominate();
  await status(true, 2);
  await decide('accept', third, 403);
  await status(false, 3);
  const fourth = await nominate();
  await decide('accept', first, 409);
  await decide('accept', fourth);
  assert.deepEqual((await summary()).spaces, []);
  const members = await call(target.cookie, 'GET', root + '/members');
  assert.equal(members.members.find(m => m.user_id === target.id).role, 'owner');
});

test('停用或移除继任者后旧交接不可恢复', async t => {
  const { admin, owner, target, other, root, call, status, nominate, summary } = await fixture(t, 'depart');
  await call(owner.cookie, 'POST', root + '/members', { user_id: target.id, role: 'editor' });
  await status(false, 1);
  const first = await nominate();
  await call(target.cookie, 'DELETE', root + '/members/' + target.id, { version: 2 });
  await call(target.cookie, 'POST', root + '/transfer/accept', first, 403);
  await nominate({ to_user_id: other.id });
  await call(admin.cookie, 'PATCH', '/users/' + other.id, { active: false, version: 1 });
  assert.equal((await summary()).spaces[0].pending_owner_id, null);
});
