import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { setup } from './helpers.js';

const redirect = 'http://127.0.0.1:3100/api/oidc/callback';
const email = 'member@example.test';
const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');

// Exercise discovery, code redemption, PKCE and JWKS over real loopback HTTP.
async function identityProvider(t) {
  const provider = express();
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const codes = new Map();
  const mock = { changes: {}, redemptions: 0 };
  const server = provider.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const issuer = 'http://127.0.0.1:' + server.address().port;
  provider.get('/.well-known/openid-configuration', (_, res) => res.json({
    issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
    jwks_uri: issuer + '/keys', id_token_signing_alg_values_supported: ['RS256'],
  }));
  provider.get('/keys', (_, res) => res.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] }));
  provider.get('/authorize', (req, res) => {
    const params = req.query;
    if (params.response_type !== 'code' || params.redirect_uri !== redirect || params.client_id !== 'team' ||
        params.code_challenge_method !== 'S256' || !params.nonce || !params.state) return res.sendStatus(400);
    const code = randomUUID();
    codes.set(code, params);
    res.redirect(redirect + '?' + new URLSearchParams({ code, state: params.state }));
  });
  provider.post('/token', express.urlencoded({ extended: false }), (req, res) => {
    mock.redemptions++;
    const params = codes.get(req.body.code);
    codes.delete(req.body.code);
    const challenge = createHash('sha256').update(req.body.code_verifier || '').digest('base64url');
    if (!params || params.code_challenge !== challenge || req.body.redirect_uri !== redirect ||
        req.get('authorization') !== 'Basic ' + Buffer.from('team:secret').toString('base64')) return res.sendStatus(400);
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: issuer, sub: 'member', aud: 'team', iat: now, exp: now + 180, nonce: params.nonce,
      email, email_verified: true, name: '企业成员', ...mock.changes,
    };
    const data = b64({ alg: 'RS256', kid: 'test' }) + '.' + b64(claims);
    const signed = sign('sha256', Buffer.from(data + (mock.corrupt ? 'bad' : '')), privateKey);
    res.json({ token_type: 'Bearer', access_token: 'test-token', id_token: data + '.' + signed.toString('base64url') });
  });
  process.env.OIDC_ISSUER = issuer;
  process.env.OIDC_CLIENT_ID = 'team';
  process.env.OIDC_CLIENT_SECRET = 'secret';
  process.env.OIDC_TENANT_ID = 'tenant';
  process.env.OIDC_REDIRECT_URI = redirect;
  return mock;
}

test('OIDC 登录、邀请和绑定', async t => {
  const mock = await identityProvider(t);
  const { base, account, db, call } = await setup(t);
  db.exec("INSERT INTO tenants VALUES ('tenant','同域')");
  const admin = account('admin@example.test', '管理员', 'tenant');
  db.prepare('UPDATE users SET is_admin=1 WHERE id=?').run(admin.id);
  const other = account('other@example.test', '其他企业');
  const invite = await call(admin.cookie, 'POST', '/invitations', { email });
  const invitation = { token: invite.token };
  async function start(body = {}, actor = null) {
    const headers = { 'Content-Type': 'application/json' };
    if (actor) Object.assign(headers, { Cookie: actor.cookie, 'X-Acting-User': actor.id });
    const result = await fetch(base + '/oidc/start', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(result.status, 200);
    const browser = result.headers.get('set-cookie').split(';')[0];
    const { url } = await result.json();
    assert.ok(!url.includes(invite.token) && !url.includes('secret'));
    const auth = await fetch(url, { redirect: 'manual' });
    assert.equal(auth.status, 302);
    const dest = new URL(auth.headers.get('location'));
    assert.equal(dest.origin + dest.pathname, redirect);
    return { cookie: actor ? browser + '; ' + actor.cookie : browser, path: '/oidc/callback' + dest.search };
  }
  async function finish({ path, cookie }, success = false) {
    const response = await fetch(base + path, { headers: { Cookie: cookie }, redirect: 'manual' });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), success ? '/' : '/#oidc=failed');
    const session = response.headers.getSetCookie().find(c => c.startsWith('team_sid='));
    assert.equal(!!session, success);
    return session?.split(';')[0];
  }

  await t.test('每次尝试绑定浏览器、有效期和单次使用的 state', async () => {
    assert.deepEqual(await call(null, 'GET', '/oidc'), { enabled: true, local: true });
    const flow = await start(invitation);
    await finish({ ...flow, cookie: '' });
    await finish({ ...flow, path: flow.path + 'x' });
    assert.equal(mock.redemptions, 0);
    db.exec('UPDATE oidc_flows SET expires_at=0');
    await finish(flow);
    assert.equal(mock.redemptions, 0);
  });

  await t.test('核验签名、发行方、受众、时效、nonce、邮箱、邀请和企业', async () => {
    mock.corrupt = true;
    await finish(await start(invitation));
    mock.corrupt = false;
    for (const changes of [
      { iss: 'https://other.test' }, { aud: 'unknown' }, { nonce: 'other' }, { exp: 1 },
      { email_verified: false }, { email: 'other@example.test' },
    ]) {
      mock.changes = changes;
      await finish(await start(invitation));
    }
    mock.changes = {};
    await finish(await start());
    const foreign = await call(other.cookie, 'POST', '/invitations', { email });
    await call(null, 'POST', '/oidc/start', { token: foreign.token }, 403);
    const pending = await call(admin.cookie, 'POST', '/invitations', { email: 'revoked@example.test' });
    const revoked = await start({ token: pending.token });
    await call(admin.cookie, 'DELETE', '/invitations/' + pending.id);
    mock.changes = { email: 'revoked@example.test' };
    await finish(revoked);
    mock.changes = {};
    assert.equal(db.prepare('SELECT count(*) AS n FROM oidc_identities').get().n, 0);
  });

  await t.test('受邀账号首次登录、重放拦截、后续登录与停用', async () => {
    const flow = await start(invitation);
    const cookie = await finish(flow, true);
    const count = mock.redemptions;
    await finish(flow);
    assert.equal(mock.redemptions, count);
    const { user, oidc } = await call(cookie, 'GET', '/session');
    assert.equal(user.tenant_id, 'tenant');
    assert.equal(user.is_admin, 0);
    assert.equal(user.email, email);
    assert.equal(oidc.linked, true);
    await call(null, 'POST', '/oidc/start', invitation, 410);
    await call(null, 'POST', '/login', { email, password: 'invalid' }, 401);
    const second = await finish(await start(), true);
    assert.equal((await call(second, 'GET', '/session')).user.id, user.id);
    await call(second, 'POST', '/spaces', { name: '我的空间' });
    mock.changes = { sub: 'someone-else' };
    await finish(await start());
    mock.changes = {};
    await call(admin.cookie, 'PATCH', '/users/' + user.id, { active: false, version: 1 });
    await call(cookie, 'GET', '/spaces', undefined, 401);
    await call(second, 'GET', '/spaces', undefined, 401);
    await finish(await start());
  });

  await t.test('同邮箱不能自动接管本地账号，显式绑定须保留原会话', async () => {
    mock.changes = { sub: 'manager', email: 'admin@example.test' };
    await finish(await start());
    await call(null, 'POST', '/oidc/start', { link: true }, 403);
    const flow = await start({ link: true }, admin);
    await finish({ ...flow, cookie: flow.cookie.split(';')[0] + '; ' + other.cookie });
    const cookie = await finish(await start({ link: true }, admin), true);
    await call(admin.cookie, 'GET', '/spaces', undefined, 401);
    assert.equal((await call(cookie, 'GET', '/session')).user.id, admin.id);
    const signed = await finish(await start(), true);
    assert.equal((await call(signed, 'GET', '/session')).user.id, admin.id);
    const events = (await call(signed, 'GET', '/audit')).events;
    assert.ok(events.some(e => e.action === 'oidc.provision'));
    assert.ok(events.some(e => e.action === 'oidc.link'));
    assert.ok(events.some(e => e.result === 'denied' && e.detail === 'OIDC'));
    for (const secret of [invite.token, 'secret', 'test-token']) assert.ok(!JSON.stringify(events).includes(secret));
  });

  await t.test('可禁用密码登录、注册及本地邀请注册', async () => {
    process.env.OIDC_ONLY = '1';
    const strict = await setup(t);
    assert.deepEqual(await strict.call(null, 'GET', '/oidc'), { enabled: true, local: false });
    for (const path of ['/login', '/register', '/invitations/accept']) await strict.call(null, 'POST', path, {}, 403);
  });
});
