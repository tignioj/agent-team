import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './helpers.js';

test('企业账号、会话和审计范围', async t => {
  const { db, request, call, base } = await setup(t);
  const admin = { name: '企业管理员', email: 'Admin@example.test', password: 'example-test-password', tenant: '云山' };
  const member = { name: '新成员', email: 'member@example.test', password: 'example-member-password' };
  const owner = await request(null, 'POST', '/register', admin);
  const session = await call(owner.cookie, 'GET', '/session');
  assert.equal(session.user.email, admin.email.toLowerCase());
  assert.equal(session.user.is_admin, 1);
  assert.match(owner.headers.get('set-cookie'), /HttpOnly/);
  assert.match(owner.headers.get('set-cookie'), /SameSite=Lax/);
  assert.equal(owner.headers.get('cache-control'), 'no-store');
  assert.ok(!JSON.stringify(session).includes('password'));
  const invite = await call(owner.cookie, 'POST', '/invitations', { email: member.email });
  const credentials = { ...member, token: invite.token };
  const other = await request(null, 'POST', '/invitations/accept', credentials);
  const userId = other.data.id;

  await t.test('邀请绑定企业和邮箱，仅一次有效，过期或撤回后失效', async () => {
    const joined = await call(other.cookie, 'GET', '/session');
    assert.equal(joined.tenant.id, session.tenant.id);
    assert.equal(joined.user.is_admin, 0);
    assert.equal(joined.user.email, member.email);
    await call(null, 'POST', '/invitations/accept', credentials, 410);
    await call(other.cookie, 'POST', '/invitations', { email: 'x@example.test' }, 403);
    const pending = await call(owner.cookie, 'POST', '/invitations', { email: 'x@example.test' });
    assert.ok(!JSON.stringify(await call(owner.cookie, 'GET', '/session')).includes(pending.token));
    await call(owner.cookie, 'DELETE', '/invitations/' + pending.id);
    await call(null, 'POST', '/invitations/inspect', { token: pending.token }, 410);
    const expired = await call(owner.cookie, 'POST', '/invitations', { email: 'y@example.test' });
    db.prepare('UPDATE invitations SET expires_at=0 WHERE id=?').run(expired.id);
    await call(null, 'POST', '/invitations/inspect', { token: expired.token }, 410);
    await call(null, 'POST', '/register', admin, 409);
    assert.equal(db.prepare('SELECT count(*) AS count FROM tenants').get().count, 1);
  });

  await t.test('停用会注销全部会话并取消既有导出，启用后需要重新登录', async () => {
    const second = await request(null, 'POST', '/login', member);
    const space = await call(other.cookie, 'POST', '/spaces', { name: '售后' });
    const resource = await call(other.cookie, 'POST', '/resources', {
      space_id: space.id, kind: 'kb', name: '服务手册', content: '私有资源正文',
    });
    const job = await call(second.cookie, 'POST', '/resources/' + resource.id + '/exports', { space_id: space.id });
    await call(other.cookie, 'PATCH', '/users/' + owner.data.id, { active: false, version: 1 }, 403);
    const update = '/users/' + userId;
    await call(owner.cookie, 'PATCH', update, { active: false, version: 1 });
    for (const cookie of [other.cookie, second.cookie]) {
      await call(cookie, 'GET', '/spaces', undefined, 401);
    }
    await call(null, 'POST', '/login', member, 401);
    await call(owner.cookie, 'PATCH', update, { active: true, version: 1 }, 409);
    await call(owner.cookie, 'PATCH', update, { active: true, version: 2 });
    await call(other.cookie, 'GET', '/spaces', undefined, 401);
    const fresh = await request(null, 'POST', '/login', member);
    const status = await call(fresh.cookie, 'GET', '/exports/' + job.id);
    assert.equal(status.status, 'cancelled');
    await call(fresh.cookie, 'POST', '/logout');
    await call(fresh.cookie, 'GET', '/spaces', undefined, 401);
  });

  await t.test('审计范围按管理权限隔离，拒绝记录隐藏未授权资源信息', async () => {
    const signed = await request(null, 'POST', '/login', member);
    const ownSpace = (await call(signed.cookie, 'GET', '/spaces')).spaces[0];
    const source = await call(owner.cookie, 'POST', '/spaces', { name: '研发' });
    const hidden = await call(owner.cookie, 'POST', '/resources', {
      space_id: source.id, kind: 'agent', name: '保密条目', content: '私有资源正文',
    });
    await call(signed.cookie, 'GET', '/resources/' + hidden.id + '?space_id=' + ownSpace.id, undefined, 403);
    await call(signed.cookie, 'GET', '/audit', undefined, 403);
    await call(signed.cookie, 'GET', '/audit?space_id=' + source.id, undefined, 403);
    const history = await call(signed.cookie, 'GET', '/audit?space_id=' + ownSpace.id);
    assert.ok(history.events.some(row => row.result === 'denied'));
    assert.ok(!JSON.stringify(history).includes('保密条目'));
    assert.ok(!history.events.some(row => row.action === 'user.disable'));
    const events = (await call(owner.cookie, 'GET', '/audit')).events;
    assert.ok(events.some(row => row.action === 'user.disable' && row.target_id === userId));
    assert.ok(events.some(row => row.action === 'session.login' && row.result === 'denied'));
    for (const secret of [admin.password, member.password, invite.token, '私有资源正文']) {
      assert.ok(!JSON.stringify(events).includes(secret));
    }
    assert.throws(() => db.exec('DELETE FROM audit_events'), /immutable/);
    const crossOrigin = await fetch(base + '/spaces', {
      method: 'POST', body: '{}', headers: {
        Cookie: signed.cookie, Origin: 'https://unrelated.example', 'Content-Type': 'application/json',
      },
    });
    assert.equal(crossOrigin.status, 403);
  });
});
