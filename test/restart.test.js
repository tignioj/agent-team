import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer, request as send } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { instance } from './instance.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { symlink, stat, link, unlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const exec = promisify(execFile);

function blockedStart(path, reason = /同一数据库已有服务实例运行/) {
  return assert.rejects(exec(process.execPath, ['server/index.js'], {
    env: { DB_PATH: path, HOST: '127.0.0.1', PORT: '0' }, timeout: 5000, killSignal: 'SIGKILL',
  }), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, reason);
    assert.doesNotMatch(error.stdout, /同域已启动/);
    return true;
  });
}

test('真实重启释放普通模型任务的并发，保留实际用量，不自动重发或保存旧产物', { timeout: 30000 }, async t => {
  const start = await instance(t);
  let base = await start();
  let cookie = '';
  async function request(method, path, body) {
    const res = await fetch(base + '/api' + path, {
      method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
    });
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  }
  const get = path => request('GET', path);
  const post = (path, data) => request('POST', path, data);
  await post('/register', { name: '用户', tenant: '测试', email: 'restart@example.test', password: 'test-only-1234' });
  const { tenant } = await get('/session');
  const modelStarted = Promise.withResolvers();
  let count = 0;
  const provider = createServer((req, res) => {
    req.resume();
    if (++count === 1) modelStarted.resolve();
    else res.end(JSON.stringify({ choices: [{ message: { content: '答复 [1]' } }] }));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const config = { AGENT_MODEL_TENANT_ID: tenant.id, AGENT_MODEL_NAME: 'test',
    AGENT_MODEL_URL: 'http://127.0.0.1:' + provider.address().port };
  base = await start(config);
  const space = await post('/spaces', { name: '试点' });
  const local = { space_id: space.id };
  const query = '?' + new URLSearchParams(local);
  const root = '/spaces/' + space.id;
  await request('PUT', root + '/agent-policy', { version: 0, concurrent: 1, allow_model: true });
  const kb = await post('/resources', { ...local, kind: 'kb', name: '资料', content: '' });
  const docs = '/resources/' + kb.id + '/documents';
  await post(docs, { ...local, version: 1, name: '条款.md', content: '保修期三年' });
  while ((await get(docs + query)).documents[0].status === 'queued') await wait(50, null, { signal: t.signal });
  const agent = await post('/resources', { ...local, kind: 'agent', name: '助手', content: '',
    agent: { engine: 'model', sources: [{ id: kb.id, version: 2 }], outputs: ['file'] } });
  const path = '/resources/' + agent.id + '/runs';
  const input = { ...local, version: 1, q: '保修期', confirm_model: true };
  const pending = post(path, { ...input, output: 'file', name: '不应写入' }).catch(e => e);
  await Promise.race([modelStarted.promise, pending]);
  const [run] = (await get(root + '/agent-activity')).runs;
  assert.ok(run);
  await blockedStart(start.path);
  assert.equal((await get(root + '/agent-policy')).usage.running, 1);
  assert.equal((await get(path + query))[0].status, 'running');
  await start.stop('SIGKILL');
  base = await start(config);
  assert.ok(await pending instanceof Error);
  assert.equal((await get(root + '/agent-policy')).usage.running, 0);
  const [interrupted] = await get(path + query);
  assert.equal(interrupted.id, run.id);
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.interrupted, 1);
  assert.equal(interrupted.model_calls, 1);
  assert.equal(count, 1);
  assert.equal((await post(path, input)).answer, '答复 [1]');
  assert.equal(count, 2);
  assert.deepEqual(await get('/resources' + query + '&q=不应写入'), []);
  base = await start(config);
  const events = (await get('/audit')).events;
  assert.equal(events.filter(e => e.action === 'agent.interrupted' && e.target_id === run.id).length, 1);
  assert.equal((await get(path + query))[0].status, 'completed');
});

test('服务锁按真实路径生效，在线备份可用，关闭和异常退出后能再次启动', { timeout: 20000 }, async t => {
  const start = await instance(t);
  const base = await start();
  assert.equal((await fetch(base + '/healthz')).status, 200);
  const file = start.path + '.service-lock.sqlite';
  assert.equal((await stat(file)).mode & 0o077, 0);
  const alias = start.path + '.alias';
  await symlink(start.path, alias);
  await blockedStart(alias);
  const copy = start.path + '.backup';
  await exec(process.execPath, ['scripts/database.js', 'backup', copy], { env: { DB_PATH: start.path } });
  await exec(process.execPath, ['scripts/database.js', 'verify', copy], { env: {} });
  assert.deepEqual(await start.stop('SIGINT'), [0, null]);
  const hard = start.path + '.hard';
  await link(start.path, hard);
  await blockedStart(hard, /硬链接/);
  await unlink(hard);
  await start();
  await start.stop('SIGKILL');
  const next = await start();
  assert.equal((await fetch(next + '/healthz')).status, 200);
});

test('正常停机等待已接收的请求完成并持有实例锁，成功落库后退出', { timeout: 20000 }, async t => {
  const start = await instance(t);
  const base = await start();
  const payload = JSON.stringify({ tenant: '测试', name: '所有者', email: 'drain@example.test', password: 'test-only-1234' });
  const req = send(base + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Expect: '100-continue' },
  });
  const accepted = once(req, 'continue');
  const response = once(req, 'response');
  req.flushHeaders();
  await accepted;
  const closed = start.stop();
  try {
    await blockedStart(start.path);
  } finally { req.end(payload); }
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(await closed, [0, null]);
  const db = new DatabaseSync(start.path, { readOnly: true });
  try { assert.equal(db.prepare('SELECT email FROM users').get().email, 'drain@example.test'); }
  finally { db.close(); }
});
