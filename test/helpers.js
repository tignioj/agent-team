import { once } from 'node:events';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.DB_PATH = ':memory:';
const { createApp } = await import('../server/app.js');
const { db, digest, id } = await import('../server/core.js');
const { processNextJob } = await import('../server/resources.js');

export async function setup(t) {
  const { close, ...helpers } = await isolatedServer();
  t.after(close);
  return helpers;
}

export async function isolatedServer() {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const close = () => new Promise(resolve => server.close(resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/api';

  async function request(cookie, method, path, body, expectedStatus = 200) {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(base + path, {
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const data = response.headers.get('content-type')?.includes('application/json')
      ? await response.json() : await response.text();
    assert.equal(response.status, expectedStatus, method + ' ' + path + ': ' + JSON.stringify(data));
    return { data, cookie: response.headers.get('set-cookie')?.split(';')[0], headers: response.headers };
  }

  async function call(...args) {
    return (await request(...args)).data;
  }

  function account(email, name, tenantId) {
    const tenant = tenantId || id();
    if (!tenantId) db.prepare('INSERT INTO tenants VALUES (?,?)').run(tenant, name + ' 企业');
    const user = id();
    db.prepare('INSERT INTO users (id,tenant_id,email,name,password_hash,is_admin) VALUES (?,?,?,?,?,?)')
      .run(user, tenant, email, name, 'fixture', Number(!tenantId));
    const token = randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(digest(token), user, Date.now() + 600_000);
    return { id: user, tenant_id: tenant, cookie: 'team_sid=' + token };
  }

  return { db, call, request, account, processNextJob, base, close };
}
