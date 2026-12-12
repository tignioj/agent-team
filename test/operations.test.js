import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { workspace } from './workspace.js';
import { instance } from './instance.js';

test('存活检查无敏感内容，企业接口窗口和空间概况隔离，未授权成员看不到指标', async t => {
  const { base, call, request, owner, editor, viewer, account, root, docs, local, db } = await workspace(t, 'monitor');
  const external = account('other@example.com', '其他企业');
  const status = await fetch(new URL('/healthz', base));
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await status.json(), { status: 'ok' });
  const path = root + '/health';
  await call(null, 'GET', path, undefined, 401);
  for (const actor of [viewer, editor, external]) await request(actor, 'GET', path, undefined, 403);
  await request(editor, 'GET', '/operations', undefined, 403);
  assert.equal((await request(external, 'GET', '/operations')).count, 0);
  const sample = () => request(owner, 'GET', '/operations');
  const before = await sample();
  assert.ok(before.count > 0 && before.p95_ms >= 0 && before.begin_p95_ms >= 0);
  await request(external, 'POST', '/spaces', { name: '私有空间' });
  assert.equal((await sample()).count, before.count);
  await request(owner, 'POST', docs, { ...local, version: 2, name: '内部资料.md', content: '资料不得出现在指标里' });
  const result = await request(owner, 'GET', path);
  assert.deepEqual(result.index, { queued: 1, failed: 0, historical: 0 });
  assert.doesNotMatch(JSON.stringify(result), /资料|政策|@/);
  db.prepare("UPDATE members SET role='admin' WHERE user_id=?").run(editor.id);
  assert.deepEqual(await request(editor, 'GET', path), result);
});

test('真实 SQLite 写锁超时返回 503 并记录为当前企业的繁忙样本，锁释放后服务可用', { timeout: 18000 }, async t => {
  const start = await instance(t);
  const base = await start();
  const reg = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '用户', tenant: '企业', email: 'monitor@example.test', password: 'test-only-1234' }),
  });
  assert.equal(reg.status, 200);
  const headers = { Cookie: reg.headers.get('set-cookie').split(';')[0] };
  const created = await fetch(base + '/api/spaces', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '繁忙演练' }) });
  const { id } = await created.json();
  assert.ok(id);
  const db = new DatabaseSync(start.path);
  try {
    db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    const response = await fetch(base + '/api/session', { headers });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /繁忙/);
    // The dashboard should still be able to read committed state while
    // another connection holds a reserved write lock.
    const live = await fetch(base + '/api/operations', { headers });
    assert.equal(live.status, 200);
    assert.equal((await live.json()).busy, 1);
    const health = await fetch(base + '/api/spaces/' + id + '/health', { headers });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).index.queued, 0);
  } finally { db.close(); }
  const metrics = await (await fetch(base + '/api/operations', { headers })).json();
  assert.equal(metrics.busy, 1);
  assert.equal(metrics.server_errors, 1);
  assert.ok(metrics.begin_p95_ms > 4000);
  assert.equal((await fetch(base + '/api/session', { headers })).status, 200);
});
