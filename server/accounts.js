import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { rateLimit } from 'express-rate-limit';
import { audit, checkVersion, db, digest, fail, id, requiredText, route } from './core.js';
import { revokeUserWork } from './resources.js';
import { cancelInvalidTransfers, spaceDirectory } from './spaces.js';
import registerOidc from './oidc.js';
import { pendingAdmin, registerAdminHandoffs } from './admin-handoffs.js';

const derive = promisify(scrypt);
const randomToken = () => randomBytes(32).toString('hex');
const hour = 3600_000;
const cookie = {
  httpOnly: true,
  secure: process.env.SECURE_COOKIE === '1',
  sameSite: 'lax',
  path: '/',
};

function address(value) {
  const email = requiredText(value, '邮箱', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) fail(400, '请输入有效邮箱');
  return email;
}

function checkAdmin(req) {
  if (!req.user.is_admin) fail(403, '此操作需要企业管理员权限');
}

async function key(password, salt) {
  return derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

async function prepareAccount(req, res, next) {
  const { password } = req.body;
  req.accountName = requiredText(req.body.name, '姓名', 40);
  if (typeof password !== 'string' || password.length < 10 || password.length > 256) {
    fail(400, '密码长度须为 10 至 256 个字符');
  }
  const salt = randomToken();
  const hash = await key(password, salt);
  req.passwordHash = salt + ':' + hash.toString('hex');
  next();
}

function startSession(req, userId, tenantId, action, detail) {
  const token = randomToken();
  db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now());
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(digest(token), userId, Date.now() + 12 * hour);
  req.user = { id: userId, tenant_id: tenantId };
  audit(req, action, { detail });
  req.res.cookie('team_sid', token, { ...cookie, maxAge: 12 * hour });
  return { id: userId };
}

function createAccount(req, tenantId, email, admin) {
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) fail(409, '该邮箱已有账号，请直接登录');
  const userId = id();
  db.prepare('INSERT INTO users (id,tenant_id,name,email,password_hash,is_admin) VALUES (?,?,?,?,?,?)')
    .run(userId, tenantId, req.accountName, email, req.passwordHash, Number(admin));
  return startSession(req, userId, tenantId, admin ? 'tenant.create' : 'invite.accept');
}

function invitation(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) fail(400, '邀请链接无效');
  const invite = db.prepare(`SELECT i.*,t.name AS tenant_name FROM invitations i
    JOIN tenants t ON t.id=i.tenant_id WHERE i.digest=? AND i.expires_at>?`)
    .get(digest(token), Date.now());
  if (!invite) fail(410, '邀请已失效，请联系管理员获取新链接');
  return invite;
}

async function verifyPassword(req, res, next) {
  const { password } = req.body;
  const email = address(req.body.email);
  if (typeof password !== 'string' || password.length > 256) fail(400, '请输入密码');
  const account = db.prepare('SELECT id,tenant_id,password_hash,active FROM users WHERE email=?').get(email);
  // Federated-only accounts have no password. Still do the same expensive derivation.
  const local = /^[a-f0-9]{64}:[a-f0-9]{128}$/.test(account?.password_hash);
  const [salt, hex] = local ? account.password_hash.split(':') : [randomToken(), '00'.repeat(64)];
  const match = timingSafeEqual(await key(password, salt), Buffer.from(hex, 'hex'));
  if (!account?.active || !local || !match) {
    if (account) {
      audit({ user: { tenant_id: account.tenant_id } }, 'session.login',
        { target_id: account.id, result: 'denied' });
    }
    fail(401, '邮箱或密码错误，或账号已停用');
  }
  req.account = account;
  next();
}

export default function registerAccounts(app) {
  registerAdminHandoffs(app);
  const oidc = registerOidc(app, { startSession, address, invitation, randomToken, cookie });
  const open = { publicAccess: true };
  const throttle = rateLimit({
    windowMs: 15 * 60_000, limit: 40, skipSuccessfulRequests: true,
    message: { error: '尝试次数过多，请稍后再试' },
  });
  app.post('/api/register', throttle, prepareAccount, route(req => {
    const tenantId = id();
    const name = requiredText(req.body.tenant, '企业名称');
    db.prepare('INSERT INTO tenants (id,name) VALUES (?,?)').run(tenantId, name);
    return createAccount(req, tenantId, address(req.body.email), true);
  }, open));

  app.post('/api/login', throttle, verifyPassword, route(req => {
    const user = db.prepare('SELECT * FROM users WHERE id=? AND active=1').get(req.account.id);
    if (!user || user.password_hash !== req.account.password_hash) fail(401, '邮箱或密码错误，或账号已停用');
    return startSession(req, user.id, user.tenant_id, 'session.login');
  }, open));

  app.post('/api/logout', route(req => {
    db.prepare('DELETE FROM sessions WHERE digest=?').run(req.sessionDigest);
    req.res.clearCookie('team_sid', cookie);
    audit(req, 'session.logout');
  }));

  app.get('/api/session', route(req => {
    if (!req.user) return { user: null };
    const { tenant_id, is_admin } = req.user;
    const tenant = db.prepare('SELECT id,name FROM tenants WHERE id=?').get(tenant_id);
    const users = db.prepare(`SELECT id,name,email,is_admin,active,version,created_at FROM users
      WHERE tenant_id=? AND (active=1 OR ?=1) ORDER BY created_at, name`).all(tenant_id, is_admin);
    const invites = is_admin ? db.prepare(`SELECT id,email,expires_at FROM invitations
      WHERE tenant_id=? AND expires_at>? ORDER BY expires_at DESC`).all(tenant_id, Date.now()) : [];
    const identity = tenant_id === oidc.tenantId ? {
      linked: !!db.prepare('SELECT 1 FROM oidc_identities WHERE user_id=?').get(req.user.id),
      local: oidc.local,
    } : null;
    return { user: req.user, tenant, users, invites, admin_handoff: pendingAdmin(req.user),
      oidc: identity, ...spaceDirectory(req) };
  }, { optionalSession: true }));

  app.post('/api/invitations', route(req => {
    checkAdmin(req);
    const email = address(req.body.email);
    const { tenant_id, id: actor } = req.user;
    if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) fail(409, '该邮箱已有账号');
    db.prepare('DELETE FROM invitations WHERE expires_at<=?').run(Date.now());
    if (db.prepare('SELECT 1 FROM invitations WHERE tenant_id=? AND email=?').get(tenant_id, email)) {
      fail(409, '已有待接受的邀请，可先撤销再重新邀请');
    }
    const token = randomToken();
    const inviteId = id();
    const expiresAt = Date.now() + 7 * 24 * hour;
    db.prepare('INSERT INTO invitations (id,tenant_id,email,digest,expires_at,created_by) VALUES(?,?,?,?,?,?)')
      .run(inviteId, tenant_id, email, digest(token), expiresAt, actor);
    audit(req, 'invite.create', { target_id: inviteId, detail: email });
    return { id: inviteId, token, expires_at: expiresAt };
  }));

  app.delete('/api/invitations/:id', route(req => {
    checkAdmin(req);
    const revoked = db.prepare('DELETE FROM invitations WHERE id=? AND tenant_id=? RETURNING email')
      .get(req.params.id, req.user.tenant_id);
    if (!revoked) fail(404, '邀请已失效');
    audit(req, 'invite.revoke', { target_id: req.params.id, detail: revoked.email });
  }));

  app.post('/api/invitations/inspect', throttle, route(req => {
    const { email, tenant_name, tenant_id } = invitation(req.body.token);
    return { email, tenant_name, oidc: tenant_id === oidc.tenantId };
  }, open));

  app.post('/api/invitations/accept', throttle, prepareAccount, route(req => {
    const invite = invitation(req.body.token);
    db.prepare('DELETE FROM invitations WHERE id=?').run(invite.id);
    return createAccount(req, invite.tenant_id, invite.email, false);
  }, open));

  app.patch('/api/users/:id', route(req => {
    checkAdmin(req);
    const { id: userId } = req.params;
    if (userId === req.user.id) fail(403, '当前管理员账号须保持启用');
    const user = db.prepare('SELECT * FROM users WHERE tenant_id=? AND id=?').get(req.user.tenant_id, userId);
    if (!user) fail(404, '找不到该用户');
    checkVersion(user, req.body.version);
    if (typeof req.body.active !== 'boolean') fail(400, '请指定账号状态');
    const active = Number(req.body.active);
    if (active !== user.active) {
      cancelInvalidTransfers(req, userId, active);
      // A different live audience invalidates stale edits and work that
      // was started for the previous set of recipients, even after re-enable.
      db.prepare(`UPDATE chats SET version=version+1 WHERE tenant_id=? AND id IN
        (SELECT chat_id FROM chat_members WHERE tenant_id=? AND user_id=?)`)
        .run(req.user.tenant_id, req.user.tenant_id, userId);
    }
    db.prepare('UPDATE users SET active=?, version=version+1 WHERE id=?').run(active, userId);
    if (!active) {
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
      revokeUserWork(req, userId);
    }
    audit(req, active ? 'user.enable' : 'user.disable', { target_id: userId, version: user.version + 1 });
  }));
}
