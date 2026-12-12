import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { instance } from './instance.js';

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
