import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setup } from './helpers.js';

const { processNextIndex } = await import('../server/indexing.js');

test('仅任务发起者和参与空间所有者可停止 Agent，停止中断模型连接并阻止写入', async t => {
  const { account, call, db } = await setup(t);
  const publisher = account('publisher@example.test', '发布人');
  const tenant = publisher.tenant_id;
  const consumer = account('consumer@example.test', '接收人', tenant);
  const runner = account('runner@example.test', '保密发起者', tenant);
  const admin = account('admin@example.test', '管理员', tenant);
  const outsider = account('outsider@example.test', '外部人员');
  const source = await call(publisher.cookie, 'POST', '/spaces', { name: '资料源' });
  const target = await call(consumer.cookie, 'POST', '/spaces', { name: '使用方' });
  const other = await call(publisher.cookie, 'POST', '/spaces', { name: '无关空间' });
  const root = space => '/spaces/' + space.id;
  const policy = space => root(space) + '/agent-policy';
  const activity = (actor, space, status) => call(actor.cookie, 'GET', root(space) + '/agent-activity', null, status);
  const stop = (actor, space, id, status) =>
    call(actor.cookie, 'POST', root(space) + '/agent-activity/' + id + '/stop', {}, status);

  for (const [owner, space] of [[publisher, source], [consumer, target]]) {
    const members = root(space) + '/members';
    await call(owner.cookie, 'POST', members, { user_id: runner.id, role: 'editor' });
    await call(owner.cookie, 'POST', members, { user_id: admin.id, role: 'admin' });
    await call(owner.cookie, 'PUT', policy(space), { version: 0, allow_model: true, concurrent: 1 });
  }
  const local = { space_id: source.id };
  const hub = await call(publisher.cookie, 'POST', '/hubs', { ...local, name: '联合协作' });
  const join = '/hubs/' + hub.id + '/spaces/' + target.id;
  await call(consumer.cookie, 'POST', join + '/apply');
  await call(publisher.cookie, 'POST', join + '/approve', { version: 1 });
  const shared = { space_id: target.id, shared_id: hub.id };
  const create = (kind, name, agent) => call(publisher.cookie, 'POST', '/resources',
    { ...local, kind, name, content: '', agent });
  const kb = await create('kb', '内部政策');
  await call(publisher.cookie, 'POST', '/resources/' + kb.id + '/documents',
    { ...local, name: '资料.md', content: '机密检索词对应的原文', version: 1 });
  assert.equal(processNextIndex(), true);
  const agent = await create('agent', '检索助手', {
    engine: 'model', instructions: '保密系统指令', sources: [{ id: kb.id, version: 2 }], outputs: ['file', 'app'],
  });
  const runs = '/resources/' + agent.id + '/runs';
  for (const [resource, version] of [[kb, 2], [agent, 1]]) {
    await call(publisher.cookie, 'POST', '/resources/' + resource.id + '/grants', {
      shared_id: hub.id, role: 'editor', access: 'read', can_run: resource.id === agent.id, resource_version: version,
    });
  }

  // Hold the provider response until cancellation has actually closed its socket.
  // A status change alone must not pass, and test failures must not leave a pending request.
  let gate;
  let calls = 0;
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls++;
    const current = gate;
    if (current) {
      res.once('close', () => current.closed.resolve(!res.writableEnded));
      current.started.resolve(true);
      await current.release.promise;
    }
    const content = JSON.parse(body).max_tokens === 160 ? '["机密检索词"]' : '保密模型答复';
    res.end(JSON.stringify({ choices: [{ message: { content } }],
      usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } }));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  process.env.AGENT_MODEL_URL = 'http://127.0.0.1:' + model.address().port + '/model';
  process.env.AGENT_MODEL_TENANT_ID = tenant;
  process.env.AGENT_MODEL_NAME = 'test-model';
  process.env.AGENT_MODEL_KEY = 'test-provider-secret';

  const input = { version: 1, confirm_model: true, task: '保密任务说明', q: '机密检索词', name: '保密产物名', output: 'file' };
  const history = path => call(runner.cookie, 'GET', runs + '?' + new URLSearchParams(path));
  const usage = async (owner, space) => (await call(owner.cookie, 'GET', policy(space))).usage;
  const hidden = /保密|机密检索词|runner@example|test-provider-secret/;
  async function visible(actor, space, id, side) {
    const response = await activity(actor, space);
    assert.doesNotMatch(JSON.stringify(response), hidden);
    assert.ok(!JSON.stringify(response).includes(runner.id));
    assert.equal(response.runs.length, 1);
    const [row] = response.runs;
    // The receiving owner can stop their space's outgoing run but isn't in the editor-only audience.
    assert.ok(row.created_at);
    assert.deepEqual(row, { id, created_at: row.created_at, agent_version: 1, name: actor === consumer ? null : '检索助手',
      engine: 'model', own: actor === runner, side, model_calls: 1 });
  }

  async function interrupt(path, stopper, space, extra = {}) {
    const localRun = path === local;
    const origin = localRun ? source : target;
    const before = calls;
    gate = { started: Promise.withResolvers(), closed: Promise.withResolvers(), release: Promise.withResolvers() };
    const pending = call(runner.cookie, 'POST', runs, { ...path, ...input, ...extra }, 409);
    const timeout = () => delay(5000, false, { ref: false });
    try {
      assert.equal(await Promise.race([gate.started.promise, pending, timeout()]), true, '模型没有收到请求');
      const [running] = await history(path);
      assert.equal(running.status, 'running');
      const { id } = running;
      await visible(runner, origin, id, localRun ? 'local' : 'outgoing');
      await visible(publisher, source, id, localRun ? 'local' : 'incoming');
      if (!localRun) {
        await visible(consumer, target, id, 'outgoing');
        assert.deepEqual((await activity(runner, source)).runs, []);
        await stop(runner, source, id, 403);
        await stop(admin, source, id, 403);
        assert.equal((await usage(consumer, target)).running, 1);
      }
      assert.equal((await usage(publisher, source)).running, 1);
      await call(runner.cookie, 'POST', runs, { ...path, ...input }, 429);
      assert.deepEqual((await activity(admin, origin)).runs, []);
      await stop(admin, origin, id, 403);
      await activity(outsider, origin, 403);
      await stop(outsider, origin, id, 403);
      await stop(consumer, source, id, 403);
      await stop(publisher, other, id, 404);
      await stop(publisher, source, 'missing', 404);

      await stop(stopper, space, id);
      assert.equal(await Promise.race([gate.closed.promise, timeout()]), true, '模型 HTTP 连接仍在等待响应');
      const result = await Promise.race([pending, timeout()]);
      assert.ok(result?.error, '原始执行请求未及时结束');
      assert.doesNotMatch(JSON.stringify(result), hidden);
      await stop(stopper, space, id, 409);
      assert.equal((await history(path)).find(row => row.id === id).status, 'stopped');
      assert.deepEqual((await activity(publisher, source)).runs, []);
      assert.deepEqual((await activity(runner, origin)).runs, []);
      assert.equal((await usage(publisher, source)).running, 0);
      assert.equal((await usage(consumer, target)).running, 0);
      assert.equal(db.prepare('SELECT output_id FROM agent_runs WHERE id=?').get(id).output_id, null);
      assert.equal(calls, before + 1);
    } finally {
      gate.release.resolve();
      gate = null;
      await pending.catch(() => {});
    }
  }

  await interrupt(local, runner, source);
  await interrupt(shared, publisher, source, { output: 'app' });
  await interrupt(shared, consumer, target, { q: '' }); // Cancel while planning search terms.
  await call(consumer.cookie, 'PUT', policy(target), { version: 1, daily_model_calls: 3 });
  const result = await call(runner.cookie, 'POST', runs, { ...shared, ...input, output: 'preview' });
  assert.equal(result.answer, '保密模型答复');
  await stop(consumer, target, result.id, 409);
  await call(runner.cookie, 'POST', runs, { ...shared, ...input }, 429); // Stopped calls still count.
  assert.equal(calls, 4);
  assert.deepEqual((await activity(publisher, source)).today, { model_calls: 4, reported_calls: 1, tokens: 19 });
  assert.deepEqual((await activity(consumer, target)).today, { model_calls: 3, reported_calls: 1, tokens: 19 });
  assert.equal(db.prepare("SELECT count(*) n FROM resources WHERE tenant_id=? AND kind IN ('file','app')").get(tenant).n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
