import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { instance } from '../instance.js';

export const ms = start => Number((performance.now() - start).toFixed(2));

export async function until(check, label, timeout = 60000) {
  const start = performance.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (ms(start) > timeout) throw new Error(label + '超时');
    await sleep(60);
  }
}

function client(base, email) {
  let cookie;
  const password = randomUUID();
  async function api(method, path, body, expected = 200) {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.cookie = cookie;
    const res = await fetch(base() + '/api' + path, { method, headers, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : await res.text();
    if (res.status !== expected) {
      throw Object.assign(new Error(method + ' ' + path.split('?')[0] + ' HTTP ' + res.status + ' ' + (data?.error ?? '')),
        { status: res.status });
    }
    return data;
  }
  const post = (path, body, status) => api('POST', path, body, status);
  const get = (path, status) => api('GET', path, undefined, status);
  return { api, post, get, login: status => post('/login', { email, password }, status),
    register: (name, token) => token ? post('/invitations/accept', { name, token, password })
      : post('/register', { tenant: '合成试点', name, email, password }) };
}

// A fresh database and dynamic loopback ports for every run. instance() passes
// only the explicit environment below to the real service and index worker.
export async function drill(scenario, serve) {
  const cleanup = new AsyncDisposableStack();
  const t = { after: fn => cleanup.defer(fn) };
  try {
    const upstream = createServer(serve).listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    t.after(() => { upstream.closeAllConnections(); upstream.close(); });
    const port = upstream.address().port;
    const options = { DRILL_PORT: String(port), NODE_OPTIONS: '--import=' + new URL('loopback.js', import.meta.url).href };
    const start = await instance(t);
    let url = await start(options);
    const base = () => url;
    const restart = async (service, config = {}) => { url = await service({ ...options, ...config }); };
    const owner = client(base, 'owner@example.test');
    owner.id = (await owner.register('负责人')).id;
    const { tenant } = await owner.get('/session');
    const { id } = await owner.post('/spaces', { name: '售后' });
    const root = '/spaces/' + id;
    const local = { space_id: id };
    const here = '?' + new URLSearchParams(local);
    const resource = (kind, name, extra = {}) => owner.post('/resources', { ...local, kind, name, content: '', ...extra });
    async function invite(number, role = 'editor') {
      const email = 'member' + number + '@example.test';
      const account = client(base, email);
      const invite = await owner.post('/invitations', { email });
      account.id = (await account.register('成员' + number, invite.token)).id;
      if (role) await owner.post(root + '/members', { user_id: account.id, role });
      return account;
    }
    async function connect(token = '') {
      const kb = await resource('kb', '上游同步');
      const src = await owner.post(root + '/sources', { kind: 'api', name: '测试上游',
        url: 'https://pilot.example.test/catalog', token });
      const path = '/resources/' + kb.id + '/connectors';
      const binding = await owner.post(path, { ...local, version: 1, source_key: src.id });
      return { kb, source: src.id, endpoint: path + '/' + binding.id };
    }
    const health = () => owner.get(root + '/health');
    async function idle() {
      const state = await health();
      assert.equal(state.index.failed + state.index.historical, 0, '索引失败');
      return state.index.queued + state.exports.queued === 0 && state;
    }
    return await scenario({ t, start, restart, base, origin: 'http://127.0.0.1:' + port,
      owner, invite, tenant, root, local, here, resource, connect, health, idle });
  } finally {
    await cleanup.disposeAsync();
  }
}
