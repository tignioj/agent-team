import * as oidc from 'openid-client';
import { rateLimit } from 'express-rate-limit';
import { audit, db, digest, fail, id, identify, requiredText, withSession } from './core.js';

const ttl = 5 * 60_000;
const callbackPath = '/api/oidc/callback';

function checkedUrl(value) {
  const url = URL.parse(value);
  const local = url?.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !local) || url.username || url.password || url.search || url.hash) {
    throw new Error('OIDC 地址须使用 HTTPS 或本机回环地址，不能附带凭据、查询或片段');
  }
  return url;
}

function configuration() {
  const {
    OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: secret,
    OIDC_TENANT_ID: tenantId, OIDC_REDIRECT_URI: callback, OIDC_ONLY: only,
  } = process.env;
  if (!issuer && !clientId && !secret && !tenantId && !callback && only !== '1') return null;
  if (!issuer || !clientId || !secret || !tenantId || !callback) throw new Error('OIDC 配置不完整，请检查 docs/oidc.md');
  const server = checkedUrl(issuer);
  const redirect = checkedUrl(callback);
  if (redirect.pathname !== callbackPath || server.pathname.includes('/.well-known/')) {
    throw new Error('请使用 OIDC 发行方地址和 /api/oidc/callback 回调路径');
  }
  if (redirect.protocol === 'https:' && process.env.SECURE_COOKIE !== '1') {
    throw new Error('HTTPS 登录须设置 SECURE_COOKIE=1');
  }
  if (server.protocol === 'http:' && redirect.protocol !== 'http:') {
    throw new Error('HTTP 身份提供方仅限本地开发');
  }
  return { server, clientId, secret, tenantId, redirect, only: only === '1' };
}

async function discover({ server, clientId, secret }) {
  const execute = [oidc.enableNonRepudiationChecks];
  if (server.protocol === 'http:') execute.push(oidc.allowInsecureRequests);
  const config = await oidc.discovery(server, clientId, undefined, oidc.ClientSecretBasic(secret),
    { execute, timeout: 8 });
  const metadata = config.serverMetadata();
  if (new URL(metadata.issuer).href !== server.href) throw new Error('发行方与配置不匹配');
  for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri]) {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' && url.origin !== server.origin) throw new Error('OIDC 端点协议不匹配');
  }
  return config;
}

function resolveUser(req, tenant, flow, claims, address) {
  const { iss, sub, email_verified, name } = claims;
  if (typeof sub !== 'string' || !sub || sub.length > 255 || sub.includes('\0') || email_verified !== true) {
    fail(403, '缺少已验证的账号信息');
  }
  const email = address(claims.email);
  const linked = db.prepare(`SELECT u.* FROM oidc_identities i JOIN users u ON u.id=i.user_id
    WHERE i.issuer=? AND i.subject=?`).get(iss, sub);
  if (linked) {
    if (flow.link_session || flow.invite_id || linked.tenant_id !== tenant || !linked.active || linked.email !== email) {
      fail(403, '企业身份不可用');
    }
    return linked.id;
  }
  let userId;
  if (flow.link_session) {
    const current = identify(req);
    if (!current || req.sessionDigest !== flow.link_session || current.tenant_id !== tenant || current.email !== email) {
      fail(403, '账号绑定失败');
    }
    userId = current.id;
  } else {
    const invitation = db.prepare(`DELETE FROM invitations
      WHERE id=? AND tenant_id=? AND email=? AND expires_at>? RETURNING id`)
      .get(flow.invite_id, tenant, email, Date.now());
    if (!invitation) fail(403, '请使用有效的企业邀请链接');
    if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) fail(409, '已有本地账号，请登录后绑定');
    userId = id();
    const display = requiredText(typeof name === 'string' && name.trim() ? name.slice(0, 40) : email.slice(0, 40), '姓名', 40);
    db.prepare("INSERT INTO users (id, tenant_id, email, name, password_hash) VALUES (?,?,?,?,'!')")
      .run(userId, tenant, email, display);
  }
  db.prepare('INSERT INTO oidc_identities (issuer, subject, tenant_id, user_id) VALUES (?,?,?,?)')
    .run(iss, sub, tenant, userId);
  audit({ user: { id: userId, tenant_id: tenant } }, flow.link_session ? 'oidc.link' : 'oidc.provision');
  return userId;
}

export default function registerOidc(app, { startSession, address, invitation, randomToken, cookie }) {
  const config = configuration();
  const local = !config?.only;
  app.get('/api/oidc', (req, res) => res.json({ enabled: !!config, local }));
  if (!config) return {};
  const { tenantId, redirect, server, clientId } = config;
  const flowCookie = { ...cookie, path: callbackPath };
  const flowKey = (browser, state) => digest(JSON.stringify([browser, state, tenantId, server, clientId, redirect]));
  const limit = rateLimit({ windowMs: ttl, limit: 120, message: { error: '尝试次数过多，请稍后再试' } });
  let cached, expires;
  async function provider() {
    if (!cached || expires <= Date.now()) {
      expires = Date.now() + ttl;
      cached = discover(config).catch(() => {
        cached = null;
        fail(502, '企业身份提供方暂不可用');
      });
    }
    return cached;
  }

  app.post('/api/oidc/start', limit, async (req, res) => {
    const { token, link } = req.body;
    if (!db.prepare('SELECT 1 FROM tenants WHERE id=?').get(tenantId)) fail(503, '企业单点登录配置不可用');
    let inviteId = null, linkSession = null;
    if (link === true) {
      const user = identify(req);
      if (!user || user.tenant_id !== tenantId || user.id !== req.get('X-Acting-User') || token) {
        fail(403, '请使用当前企业账号登录后绑定');
      }
      linkSession = req.sessionDigest;
    } else if (token) {
      const invite = invitation(token);
      if (invite.tenant_id !== tenantId) fail(403, '此邀请不支持企业单点登录');
      inviteId = invite.id;
    }
    const client = await provider();
    const verifier = oidc.randomPKCECodeVerifier();
    const nonce = oidc.randomNonce();
    const state = oidc.randomState();
    const browser = randomToken();
    const url = oidc.buildAuthorizationUrl(client, {
      redirect_uri: redirect.href, scope: 'openid email profile', state, nonce,
      code_challenge_method: 'S256', code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    });
    db.prepare('DELETE FROM oidc_flows WHERE expires_at<=?').run(Date.now());
    db.prepare(`INSERT INTO oidc_flows (digest, nonce, verifier, invite_id, link_session, expires_at)
      VALUES (?,?,?,?,?,?)`).run(flowKey(browser, state), nonce, verifier, inviteId, linkSession, Date.now() + ttl);
    res.cookie('team_oidc', browser, { ...flowCookie, maxAge: ttl }).json({ url: url.href });
  });

  app.get(callbackPath, limit, async (req, res) => {
    const browser = req.headers.cookie?.match(/(?:^|;\s*)team_oidc=([a-f0-9]{64})(?:;|$)/)?.[1];
    const state = req.query.state;
    // Consume the browser-bound attempt before network I/O. No transaction spans an await.
    const flow = browser && typeof state === 'string' && db.prepare(
      'DELETE FROM oidc_flows WHERE digest=? AND expires_at>? RETURNING *'
    ).get(flowKey(browser, state), Date.now());
    if (!flow) return res.redirect(303, '/#oidc=failed');
    res.clearCookie('team_oidc', flowCookie);
    try {
      const url = new URL(redirect);
      url.search = new URL(req.originalUrl, redirect).search;
      const tokens = await oidc.authorizationCodeGrant(await provider(), url, {
        expectedNonce: flow.nonce, expectedState: state, pkceCodeVerifier: flow.verifier, idTokenExpected: true,
      });
      withSession(req, () => {
        const userId = resolveUser(req, tenantId, flow, tokens.claims(), address);
        if (flow.link_session) db.prepare('DELETE FROM sessions WHERE digest=?').run(flow.link_session);
        startSession(req, userId, tenantId, 'session.login', 'OIDC');
      }, { publicAccess: true });
    } catch {
      audit({ user: { tenant_id: tenantId } }, 'session.login', { result: 'denied', detail: 'OIDC' });
      return res.redirect(303, '/#oidc=failed');
    }
    res.redirect(303, '/');
  });

  if (!local) {
    app.post(['/api/register', '/api/login', '/api/invitations/accept'], () => fail(403, '请使用企业单点登录'));
  }
  return { tenantId, local };
}
