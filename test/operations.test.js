import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { workspace } from './workspace.js';
import { instance } from './instance.js';
import { operationMetrics } from '../server/operation-metrics.ts';

test('累计计数与窗口同企业、同生命周期，读取快照稳定，租户被淘汰后从空重新开始', () => {
  const { read, record } = operationMetrics();
  const clean = { ms: 8.2, wait: 0.1, error: false, busy: false };
  const empty = read('first');
  assert.equal(empty.totals.since, null);
  record('first', { ...clean, error: true });
  const first = read('first');
  record('first', clean);
  assert.equal(first.totals.count, 1);
  assert.equal(first.totals.server_errors, 1);
  assert.equal(first.totals.last_error_at, first.totals.since);
  assert.equal(first.totals.last_busy_at, null);
  assert.deepEqual(read('other'), empty);
  for (let i = 0; i < 255; i++) record('active-' + i, clean);
  assert.equal(read('first').totals.count, 2);
  record('new', clean);
  assert.deepEqual(read('first'), empty);
  record('first', clean);
  assert.equal(read('first').totals.server_errors, 0);
  assert.equal(read('first').totals.count, 1);
});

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
  assert.deepEqual(await sample(), before);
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
  for (let i = 0; i < metrics.limit; i++) {
    const response = await fetch(base + '/api/session', { headers });
    await response.arrayBuffer();
    assert.equal(response.status, 200);
  }
  const after = await (await fetch(base + '/api/operations', { headers })).json();
  assert.deepEqual([after.count, after.busy, after.server_errors], [512, 0, 0]);
  assert.equal(after.totals?.busy, 1);
  assert.equal(after.totals.server_errors, 1);
  assert.equal(after.totals.last_busy_at, after.totals.last_error_at);
  assert.ok(after.totals.last_busy_at >= after.totals.since);
  assert.ok(after.since >= after.totals.last_busy_at);
  assert.equal(after.totals.since, metrics.totals.since);
  assert.equal(after.totals.count, metrics.totals.count + metrics.limit);
});
