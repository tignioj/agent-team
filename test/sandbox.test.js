import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setup } from './helpers.js';

const { default: providers } = await import('../server/sandbox-providers.js');
const { cleanupSandboxes, startSandboxCleanup } = await import('../server/sandbox.js');

async function fixture(t, prefix) {
  const { call, account, db } = await setup(t);
  const owner = account(prefix + '-owner@example.test', '所有者');
  const editor = account(prefix + '-editor@example.test', '协作者', owner.tenant_id);
  const outsider = account(prefix + '-other@example.test', '另一企业');
  const { id } = await call(owner.cookie, 'POST', '/spaces', { name: '数据组' });
  const path = '/spaces/' + id;
  const url = path + '/sandbox';
  await call(owner.cookie, 'POST', path + '/members', { user_id: editor.id, role: 'editor' });
  const before = process.env;
  process.env = { ...before, SANDBOX_TENANT_ID: owner.tenant_id };
  t.after(() => { process.env = before; });
  const instances = new Set();
  t.mock.method(providers, 'availableProviders', () => ['docker', 'remote-docker', 'cubesandbox']);
  t.mock.method(providers, 'createSandbox', async (provider, key) => {
    instances.add(key);
    return key;
  });
  t.mock.method(providers, 'destroySandbox', async (_, handle) => { instances.delete(handle); });
  t.mock.method(providers, 'runScript', async () => ({ stdout: '临时输出', stderr: '', exitCode: 0 }));
  const script = { space_id: id, version: 1, use_sandbox: true, task: 'print("临时脚本")' };
  const configure = (version = 0, provider = 'docker', extra = {}, status) =>
    call(owner.cookie, 'PUT', url, { version, provider, idle_minutes: 2, ...extra }, status);
  const create = (name, agent = { sources: [] }, status) =>
    call(owner.cookie, 'POST', '/resources', { space_id: id, name, content: '', kind: 'agent', agent }, status);
  const run = (agent, extra = {}, status, actor = owner) =>
    call(actor.cookie, 'POST', '/resources/' + agent.id + '/runs', { ...script, ...extra }, status);
  const leases = () => db.prepare('SELECT * FROM sandbox_instances WHERE space_id=?').all(id);
  t.after(async () => {
    db.prepare('UPDATE sandbox_instances SET expires_at=0 WHERE space_id=?').run(id);
    await cleanupSandboxes();
  });
  return { owner, editor, outsider, call, db, path, url, id, create, run, configure, leases, instances };
}

test('沙箱默认关闭，限制部署企业、空间、单个 Agent、成员及调用方式', async t => {
  const { owner, editor, outsider, call, path, url, id, create, run, configure, db } = await fixture(t, 'policy');
  const get = (actor, status) => call(actor.cookie, 'GET', url, undefined, status);
  assert.equal((await get(owner)).enabled, false);
  assert.equal((await get(editor)).providers, undefined);
  await get(outsider, 403);
  const other = await call(outsider.cookie, 'POST', '/spaces', { name: '其他企业空间' });
  assert.deepEqual((await call(outsider.cookie, 'GET', '/spaces/' + other.id + '/sandbox')).providers, []);
  await call(editor.cookie, 'PUT', url, { provider: 'docker', version: 0 }, 403);
  await configure(0, 'shell', {}, 400);
  await configure(0, 'remote-docker', { host: 'ssh://other' }, 400);
  for (const idle_minutes of [0, -1, 1.5, '3', 61]) await configure(0, 'docker', { idle_minutes }, 400);
  await create('仅脚本', undefined, 400);
  const kb = await call(owner.cookie, 'POST', '/resources', { space_id: id, name: '政策', kind: 'kb', content: '' });
  const agent = await create('助手', { sources: [{ id: kb.id, version: 1 }] });
  await run(agent, {}, 403);
  await run(agent, { script: 'test' }, 400);
  assert.equal(providers.createSandbox.mock.callCount(), 0);
  const settings = await configure();
  assert.equal(settings.enabled, true);
  await configure(0, 'cubesandbox', {}, 409);
  const resource = '/resources/' + agent.id;
  const details = () => call(editor.cookie, 'GET', resource + '?space_id=' + id);
  assert.equal((await details()).agent.sandbox.provider, 'docker');
  for (const patch of [{ q: 'keyword' }, { session_id: 'other' }, { output: 'app' }, { provider: 'docker' },
    { task: 'x'.repeat(8001) }, { use_sandbox: 'yes' }]) await run(agent, patch, 400);
  await run(agent, { sandbox_version: 0 }, 409);
  await run(agent, { use_sandbox: false, q: '无命中' });
  assert.equal(providers.runScript.mock.callCount(), 0);
  await call(owner.cookie, 'PUT', resource + '/agent-limits', { version: 0, allow_script: false });
  assert.equal((await details()).agent.sandbox, undefined);
  await call(owner.cookie, 'PUT', resource, { space_id: id, version: 1, content: '', agent: { sources: [] } }, 403);
  await run(agent, {}, 403);
  await call(owner.cookie, 'PUT', resource + '/agent-limits', { version: 1, allow_script: true });
  await call(owner.cookie, 'PUT', resource + '/members/' + editor.id, { version: 0, access: 'read', can_run: false });
  await run(agent, {}, 403, editor);
  await call(owner.cookie, 'PUT', path + '/agent-policy', { version: 0, enabled: false });
  await run(agent, {}, 403);
  await call(owner.cookie, 'PUT', path + '/agent-policy', { version: 1, enabled: true, per_member: 2 });
  await run(agent);
  await run(agent, {}, 429);
  assert.equal(providers.runScript.mock.callCount(), 1);
  for (const table of ['sandbox_instances', 'agent_runs', 'audit_events']) {
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM ' + table).all()), /临时脚本|临时输出/);
  }
});

test('沙箱按个人会话、成员、Agent 和群聊隔离，过期重建并清理，断开即失效', async t => {
  const { owner, editor, call, db, path, create, run, configure, leases, instances } = await fixture(t, 'session');
  await configure(0, 'remote-docker');
  const agent = await create('助手');
  const second = await create('另一个助手');
  const first = await run(agent);
  assert.equal(first.exit_code, 0);
  const session = { session_id: first.session_id };
  const old = leases()[0];
  assert.notEqual(first.session_id, old.handle);
  assert.equal((await run(agent, session)).session_id, first.session_id);
  assert.equal(instances.size, 1);
  assert.equal(providers.createSandbox.mock.calls[0].arguments[2], 120);
  await run(agent, session, 200, editor);
  await run(second, session);
  await run(agent);
  assert.equal(instances.size, 4);
  const createChat = async name => path + '/chats/' + (await call(owner.cookie, 'POST', path + '/chats',
    { name, agent_ids: [agent.id], member_ids: [editor.id] })).id;
  const chat = await createChat('核对');
  const send = (room, actor, status) => call(actor.cookie, 'POST', room + '/messages',
    { agent_id: agent.id, version: 1, use_sandbox: true, content: 'print(123)' }, status);
  await send(chat, owner);
  await send(chat, owner);
  await send(chat, editor);
  await send(await createChat('对照'), owner);
  assert.equal(instances.size, 7);
  await call(owner.cookie, 'PUT', chat + '/access', { version: 1, agent_id: agent.id, user_id: editor.id, allowed: false });
  await send(chat, editor, 403);
  assert.match((await call(editor.cookie, 'GET', chat)).messages.at(-1).content, /临时输出/);
  db.prepare('UPDATE sandbox_instances SET expires_at=0 WHERE id=?').run(old.id);
  await run(agent, session);
  assert.notEqual(providers.runScript.mock.calls.at(-1).arguments[1], old.handle);
  await cleanupSandboxes();
  assert.equal(instances.has(old.handle), false);
  assert.equal(leases().length, 7);
  await configure(1, 'cubesandbox');
  await cleanupSandboxes();
  assert.equal(instances.size, 0);
  await run(agent, session);
  assert.equal(leases()[0].provider, 'cubesandbox');
  await configure(2, null);
  await cleanupSandboxes();
  await run(agent, session, 403);
  assert.equal(instances.size, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('并发会话加锁，运行中不会被空闲回收，停止、撤权与断开阻止返回结果', async t => {
  const { owner, editor, path, call, configure, run, create, db, leases } = await fixture(t, 'abort');
  await configure();
  const agent = await create('批处理');
  const acl = '/resources/' + agent.id + '/members/' + editor.id;
  for (const action of ['stop', 'revoke', 'disconnect']) {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const session = { session_id: randomUUID() };
    providers.runScript.mock.mockImplementationOnce(async (_, handle, script, signal) => {
      started.resolve();
      signal.addEventListener('abort', () => finish.reject(new Error('internal error')), { once: true });
      return finish.promise;
    });
    const pending = run(agent, session, action === 'revoke' ? 403 : 409, editor);
    await Promise.race([pending, started.promise]);
    await run(agent, session, 409, editor);
    await cleanupSandboxes();
    const row = leases()[0];
    assert.ok(row.run_id);
    if (action === 'stop') {
      await call(owner.cookie, 'POST', path + '/agent-activity/' + row.run_id + '/stop');
    } else if (action === 'revoke') {
      await call(owner.cookie, 'PUT', acl, { version: 0, access: 'read', can_run: false });
      finish.resolve({ stdout: '不能看到', stderr: '', exitCode: 0 });
    } else await configure(1, null);
    assert.doesNotMatch(JSON.stringify(await pending), /不能看到|internal error/);
    if (action === 'revoke') await call(owner.cookie, 'PUT', acl, { version: 1, access: 'inherit' });
    await cleanupSandboxes();
    assert.equal(leases().length, 0);
    assert.equal(db.prepare('SELECT status FROM agent_runs WHERE id=?').get(row.run_id).status, 'failed');
  }
});

test('仅确认的沙箱任务执行模型脚本，生成失败保留原会话，额度耗尽时不会执行', async t => {
  const { owner, path, call, configure, create, run, leases } = await fixture(t, 'model');
  let content = JSON.stringify({ python: 'print(6 * 7)' });
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  Object.assign(process.env, { AGENT_MODEL_TENANT_ID: owner.tenant_id, AGENT_MODEL_NAME: 'test',
    AGENT_MODEL_URL: 'http://127.0.0.1:' + server.address().port });
  await configure();
  const agent = await create('脚本助手', { sources: [], engine: 'model' });
  const task = { task: '请算出 6 乘 7', confirm_model: true };
  await run(agent, task, 403);
  await call(owner.cookie, 'PUT', path + '/agent-policy', { version: 0, allow_model: true, daily_model_calls: 2 });
  await run(agent, { ...task, confirm_model: false }, 400);
  await run(agent, { ...task, use_sandbox: false }, 400);
  assert.equal(requests.length, 0);
  const result = await run(agent, task);
  assert.equal(requests[0].messages[1].content, task.task);
  assert.equal(providers.runScript.mock.calls[0].arguments[2], 'print(6 * 7)');
  assert.equal(result.artifact, null);
  assert.deepEqual(result.references, []);
  const first = leases();
  content = '{"command":"unexpected"}';
  const next = { ...task, session_id: result.session_id };
  await run(agent, next, 424);
  await run(agent, next, 429);
  assert.equal(requests.length, 2);
  assert.equal(providers.runScript.mock.callCount(), 1);
  assert.deepEqual(leases(), first);
});

test('脚本错误包含退出码，服务异常不泄露内部信息，清理失败可重试，重启回收残留', async t => {
  const { db, configure, run, create, instances, leases } = await fixture(t, 'cleanup');
  await configure();
  const agent = await create('测试');
  providers.runScript.mock.mockImplementationOnce(async () => ({ stdout: '', stderr: 'ValueError', exitCode: 1 }));
  const result = await run(agent);
  assert.equal(result.exit_code, 1);
  assert.match(result.answer, /ValueError/);
  const status = key => db.prepare('SELECT status FROM agent_runs WHERE id=?').get(key).status;
  assert.equal(status(result.id), 'failed');
  const retired = leases()[0].id;
  providers.runScript.mock.mockImplementationOnce(async () => { throw Error('private-credentials'); });
  providers.destroySandbox.mock.mockImplementationOnce(async () => { throw Error('private-credentials'); });
  t.mock.method(console, 'warn', () => {});
  const error = await run(agent, { session_id: result.session_id }, 424);
  assert.doesNotMatch(JSON.stringify(error), /private-credentials/);
  assert.equal(leases()[0].session_key, null);
  const latest = await run(agent, { session_id: result.session_id });
  assert.equal(instances.size, 2);
  await cleanupSandboxes();
  assert.equal(instances.has(retired), false);
  assert.equal(instances.size, 1);
  db.prepare("UPDATE agent_runs SET status='running' WHERE id=?").run(latest.id);
  db.prepare('UPDATE sandbox_instances SET run_id=? WHERE id=?').run(latest.id, leases()[0].id);
  const { recoverInterruptedRuns } = await import('../server/agent-activity.js');
  recoverInterruptedRuns();
  const timer = startSandboxCleanup();
  clearInterval(timer);
  await cleanupSandboxes();
  assert.equal(status(latest.id), 'failed');
  assert.equal(instances.size, 0);
  assert.equal(leases().length, 0);
});
