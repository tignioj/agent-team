import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setup } from './helpers.js';

test('仅按所有者授权定时同步，在每次网络操作和写入时复查授权', async t => {
  const { account, call, db } = await setup(t);
  const { processNextSource } = await import('../server/source-sync.js');
  const owner = account('schedule@owner.example', '所有者');
  const manager = account('manager@owner.example', '管理员', owner.tenant_id);
  const space = await call(owner.cookie, 'POST', '/spaces', { name: '定时同步' });
  const path = '/spaces/' + space.id;
  await call(owner.cookie, 'POST', path + '/members', { user_id: manager.id, role: 'admin' });
  const local = { space_id: space.id };
  const kb = await call(owner.cookie, 'POST', '/resources', { ...local, kind: 'kb', name: '手册', content: '' });
  const directory = '/resources/' + kb.id + '/connectors';
  let requests = 0;
  let mode = 'ok';
  let paused;
  const upstream = createServer(async (req, res) => {
    requests++;
    if (paused) {
      paused.started.resolve();
      await paused.release.promise;
    }
    res.setHeader('content-type', 'application/json');
    if (mode === 'error') return res.writeHead(503).end();
    const row = { name: '指南.md', id: 'a', content: mode };
    res.end(JSON.stringify(paused ? { documents: [row], nextCursor: 'part2' } : [row]));
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const saved = process.env.CONNECTOR_SOURCES;
  t.after(() => new Promise(resolve => {
    paused?.release.resolve();
    if (saved === undefined) delete process.env.CONNECTOR_SOURCES;
    else process.env.CONNECTOR_SOURCES = saved;
    upstream.close(resolve);
  }));
  const source = { id: 'feed', kind: 'api', ...local, url: 'http://127.0.0.1:' + upstream.address().port };
  process.env.CONNECTOR_SOURCES = JSON.stringify([source]);
  const connect = await call(owner.cookie, 'POST', directory, { ...local, version: 1, source_key: 'feed' });
  const endpoint = directory + '/' + connect.id;
  const schedule = endpoint + '/schedule';
  const params = { ...local, version: 1, minutes: 5 };
  const overview = async () => (await call(owner.cookie, 'GET', directory + '?' + new URLSearchParams(local))).connections[0];
  const due = () => db.prepare('UPDATE source_schedules SET next_at = 1 WHERE connection_id = ?').run(connect.id);
  const state = () => db.prepare('SELECT * FROM source_schedules WHERE connection_id = ?').get(connect.id);
  let current;
  await t.test('默认不执行，启用后持久化，变更须校验计划标识', async () => {
    assert.equal(await processNextSource(), false);
    assert.equal((await overview()).schedule_id, null);
    await call(manager.cookie, 'PUT', schedule, params, 403);
    for (const minutes of [0, 4, 5.5, '10', 10081]) {
      await call(owner.cookie, 'PUT', schedule, { ...params, minutes }, 400);
    }
    const first = await call(owner.cookie, 'PUT', schedule, params);
    assert.ok(first.next_at > Date.now() + 290_000);
    assert.equal(await processNextSource(), false);
    assert.equal(requests, 0);
    await call(owner.cookie, 'PUT', schedule, params, 409);
    current = await call(owner.cookie, 'PUT', schedule, { ...params, minutes: 10, schedule_id: first.schedule_id });
    await call(owner.cookie, 'DELETE', schedule, { ...params, schedule_id: first.schedule_id }, 409);
    (await import('../server/core.js')).initialize();
    assert.equal((await overview()).minutes, 10);
    assert.equal(state().id, current.schedule_id);
  });

  await t.test('多次领取只执行一次，失败会暂停访问并延长重试，恢复后重置间隔', async () => {
    due();
    assert.deepEqual(await Promise.all([processNextSource(), processNextSource()]), [true, false]);
    assert.equal(requests, 1);
    params.version = 2;
    assert.equal((await overview()).document_count, 1);
    assert.equal(state().failures, 0);
    assert.equal(await processNextSource(), false);
    const event = db.prepare("SELECT * FROM audit_events WHERE action = 'source.sync'").get();
    assert.equal(event.executor, 'worker');
    assert.equal(event.user_id, owner.id);
    mode = 'error';
    for (const minutes of [20, 40]) {
      due();
      await processNextSource();
      assert.ok(state().next_at > Date.now() + minutes * 60_000 - 2000);
      assert.equal((await overview()).expires_at, 0);
      assert.equal(await processNextSource(), false);
    }
    mode = 'ok';
    due();
    await processNextSource();
    assert.equal(state().failures, 0);
    assert.ok(state().next_at < Date.now() + 601_000);
    assert.ok((await overview()).expires_at > Date.now());
  });

  async function interrupt(change) {
    mode = 'changed';
    paused = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    due();
    const task = processNextSource();
    try {
      await Promise.race([paused.started.promise, task.then(() => assert.fail('应先访问上游'))]);
      const count = requests;
      await call(owner.cookie, 'POST', endpoint + '/sync', params, 409);
      await change();
      paused.release.resolve();
      assert.equal(await task, true);
      assert.equal(requests, count);
      assert.equal(state(), undefined);
      assert.equal(await processNextSource(), false);
      assert.equal(db.prepare('SELECT version FROM resources WHERE id = ?').get(kb.id).version, 2);
    } finally {
      paused.release.resolve();
      paused = null;
    }
  }

  await t.test('运行中停止会阻止下一页读取和提交', async () => {
    await interrupt(() => call(owner.cookie, 'DELETE', schedule, { ...params, schedule_id: current.schedule_id }));
  });

  await t.test('旧所有者的任务不会在所有权转移或账号恢复后重新生效', async () => {
    await call(owner.cookie, 'PUT', schedule, params);
    await interrupt(async () => {
      await call(owner.cookie, 'POST', path + '/transfer', { to_user_id: manager.id, version: 2 });
      await call(manager.cookie, 'POST', path + '/transfer/accept', { version: 3 });
    });
    await call(owner.cookie, 'PUT', schedule, params, 403);
    await call(manager.cookie, 'PUT', schedule, params);
    await call(owner.cookie, 'PATCH', '/users/' + manager.id, { version: 1, active: false });
    await call(owner.cookie, 'PATCH', '/users/' + manager.id, { version: 2, active: true });
    assert.equal(state(), undefined);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  });
});

test('定时同步限制空间计划数和全局并发，来源取消、失效、知识库删除后释放名额', async t => {
  const { account, call, db } = await setup(t);
  const { processNextSource } = await import('../server/source-sync.js');
  const { cookie } = account('schedule@limits.example', '计划');
  const local = { space_id: (await call(cookie, 'POST', '/spaces', { name: '并发控制' })).id };
  const source = { id: 'limited', ...local, kind: 'api', url: 'https://example.invalid/feed' };
  const saved = process.env.CONNECTOR_SOURCES;
  t.after(() => {
    if (saved === undefined) delete process.env.CONNECTOR_SOURCES;
    else process.env.CONNECTOR_SOURCES = saved;
  });
  process.env.CONNECTOR_SOURCES = JSON.stringify([source]);
  const params = { ...local, version: 1, minutes: 60 };
  const bases = [];
  const jobs = [];
  const ids = [];
  for (let i = 0; i < 11; i++) {
    const kb = await call(cookie, 'POST', '/resources', { ...local, kind: 'kb', name: '资料' + i, content: '' });
    const root = '/resources/' + kb.id;
    const source = await call(cookie, 'POST', root + '/connectors', { ...params, source_key: 'limited' });
    const job = root + '/connectors/' + source.id;
    await call(cookie, 'PUT', job + '/schedule', params, i === 10 ? 429 : 200);
    bases.push(root);
    jobs.push(job);
    ids.push(source.id);
  }
  const count = () => db.prepare('SELECT count(*) AS n FROM source_schedules').get().n;
  db.prepare('UPDATE data_connections SET syncing_until = ? WHERE id IN (?,?,?,?)').run(Date.now() + 10000, ...ids.slice(0, 4));
  db.prepare('UPDATE source_schedules SET next_at = 1 WHERE connection_id = ?').run(ids[5]);
  assert.equal(await processNextSource(), false);
  await call(cookie, 'POST', jobs[5] + '/sync', params, 429);
  db.exec('UPDATE data_connections SET syncing_until = NULL');
  delete process.env.CONNECTOR_SOURCES;
  assert.equal(await processNextSource(), false);
  assert.equal(count(), 9);
  await call(cookie, 'DELETE', bases[0], params);
  await call(cookie, 'DELETE', jobs[1], params);
  assert.equal(count(), 7);
  process.env.CONNECTOR_SOURCES = JSON.stringify([source]);
  await call(cookie, 'PUT', jobs[10] + '/schedule', params);
  assert.equal(count(), 8);
});
