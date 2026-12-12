import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setup } from './helpers.js';

const { processNextIndex } = await import('../server/indexing.js');
const question = '请汇总售后年限与适用条件';
const search = { q: '保修期' };
const plan = '["保修期"]';
const answer = '保修期限是三年 [1]';
const today = (model_calls, reported_calls, tokens) => ({ model_calls, reported_calls, tokens });

async function fixture(t, prefix) {
  const { call, account, db } = await setup(t);
  const owner = account(prefix + '-owner@usage.test', '来源所有者');
  const editor = account(prefix + '-editor@usage.test', '来源协作者', owner.tenant_id);
  const partner = account(prefix + '-partner@usage.test', '外部团队', owner.tenant_id);
  const source = await call(owner.cookie, 'POST', '/spaces', { name: '产品' });
  const local = { space_id: source.id };
  const root = '/spaces/' + source.id;
  await call(owner.cookie, 'POST', root + '/members', { user_id: editor.id, role: 'editor' });

  const requests = [];
  const replies = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const reply = replies.shift();
    if (!reply) return res.writeHead(500).end('unexpected request');
    if (reply.wait) {
      reply.wait.arrived.resolve();
      await reply.wait.release.promise;
    }
    if (reply.status) return res.writeHead(reply.status).end('private provider error');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { content: reply.content ?? answer } }],
      usage: reply.tokens === undefined ? undefined : { total_tokens: reply.tokens },
    }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = {
    AGENT_MODEL_TENANT_ID: owner.tenant_id, AGENT_MODEL_KEY: 'private-model-key',
    AGENT_MODEL_NAME: 'usage-fixture', AGENT_MODEL_URL: 'http://127.0.0.1:' + server.address().port + '/chat',
  };
  const original = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.close();
  });

  const create = (kind, name, agent) => call(owner.cookie, 'POST', '/resources', { ...local, name, kind, agent, content: '' });
  const kb = await create('kb', '合同');
  await call(owner.cookie, 'POST', '/resources/' + kb.id + '/documents', {
    ...local, version: 1, name: '服务条款.md', content: '合同约定保修期为三年，须出示购买凭证。',
  });
  while (processNextIndex()) {}
  const definition = { sources: [{ id: kb.id, version: 2 }], outputs: ['file'] };
  const agent = await create('agent', '模型助手', { ...definition, engine: 'model' });
  const input = { ...local, version: 1, confirm_model: true, task: question };
  const run = (user, fields, status = 200) => call(user.cookie, 'POST', '/resources/' + agent.id + '/runs',
    { ...input, ...fields }, status);
  const activity = (user = owner, space = source, status = 200) =>
    call(user.cookie, 'GET', '/spaces/' + space.id + '/agent-activity', undefined, status);
  const policy = (version, daily_model_calls, status = 200, user = owner, space = source) =>
    call(user.cookie, 'PUT', '/spaces/' + space.id + '/agent-policy', { version, allow_model: true, daily_model_calls }, status);
  return { call, account, db, owner, editor, partner, source, local, root, requests, replies, create, kb, definition,
    agent, run, activity, policy };
}

test('模型请求配额仅限所有者配置，空间内可查累计用量，其他空间和租户无法读取', async t => {
  const { call, account, owner, editor, partner, source, root, policy, activity, requests } = await fixture(t, 'quota');
  const outsider = account('other-tenant@usage.test', '另一企业管理员');
  const current = () => call(owner.cookie, 'GET', root + '/agent-policy');
  assert.equal((await current()).policy.daily_model_calls, 20000);
  for (const value of [0, -1, 1.5, '2', null, 20001]) await policy(0, value, 400);
  await policy(0, 100, 403, editor);
  await policy(0, 100, 403, outsider);
  await policy(0, 1);
  await policy(0, 20000, 409);
  assert.equal((await current()).policy.daily_model_calls, 1);
  await policy(1, 20000);
  assert.equal((await current()).policy.daily_model_calls, 20000);
  assert.deepEqual((await activity(editor)).today, today(0, 0, 0));
  await activity(partner, source, 403);
  await activity(outsider, source, 403);
  await activity({ cookie: null }, source, 401);
  assert.equal(requests.length, 0);
});

test('本地引擎、未命中和未确认均不消耗模型配额，自动检索和回答分别计量', async t => {
  const { owner, editor, call, create, definition, local, run, policy, activity, requests, replies } =
    await fixture(t, 'meter');
  await policy(0, 5);
  const plain = await create('agent', '本地助手', definition);
  const result = await call(editor.cookie, 'POST', '/resources/' + plain.id + '/runs', { ...local, version: 1, ...search });
  assert.equal(result.references.length, 1);
  await run(editor, { ...search, confirm_model: false }, 400);
  assert.equal((await run(editor, { q: '不存在的关键词' })).references.length, 0);
  assert.equal(requests.length, 0);
  assert.deepEqual((await activity()).today, today(0, 0, 0));

  replies.push({ content: plan, tokens: 11 }, { tokens: 37 });
  const report = await run(editor, {});
  assert.equal(report.answer, answer);
  assert.deepEqual(report.terms, ['保修期']);
  assert.equal(report.references.length, 1);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[0]), /购买凭证/);
  assert.match(JSON.stringify(requests[1]), /购买凭证/);
  assert.deepEqual((await activity()).today, today(2, 2, 48));

  replies.push({ tokens: 0 }, { content: '["无匹配项"]', tokens: 9 });
  await run(owner, search);
  assert.equal((await run(editor, {})).references.length, 0);
  assert.equal(requests.length, 4);
  for (const member of [owner, editor]) {
    const stats = await activity(member);
    assert.deepEqual(stats.today, today(4, 4, 57));
    assert.ok(Array.isArray(stats.runs));
    assert.doesNotMatch(JSON.stringify(stats), /请汇总售后年限|保修期限是三年|购买凭证|private-model-key/);
  }
});

test('缺失或无效的用量不计入已报告次数，上游失败仍消耗请求配额', async t => {
  const { owner, run, policy, activity, requests, replies } = await fixture(t, 'failure');
  await policy(0, 7);
  for (const tokens of [undefined, null, -1, 1.5, '6']) {
    replies.push({ tokens });
    assert.equal((await run(owner, search)).answer, answer);
  }
  assert.deepEqual((await activity()).today, today(5, 0, 0));
  replies.push({ content: '无效的规划结果', tokens: 13 }, { status: 503 });
  await run(owner, {}, 424);
  assert.deepEqual((await activity()).today, today(6, 1, 13));
  const failed = await run(owner, search, 424);
  assert.doesNotMatch(JSON.stringify(failed), /private provider error/);
  await run(owner, search, 429);
  assert.equal(requests.length, 7);
  assert.deepEqual((await activity()).today, today(7, 1, 13));
});

test('共享 Agent 对双方逐次扣减，检索后任一空间额度用尽都不再生成回答', async t => {
  const { owner, partner, call, source, local, agent, kb, run, activity, policy, requests, replies } =
    await fixture(t, 'shared');
  const guest = await call(partner.cookie, 'POST', '/spaces', { name: '售后团队' });
  const hub = await call(owner.cookie, 'POST', '/hubs', { ...local, name: '售后协作' });
  const join = '/hubs/' + hub.id + '/spaces/' + guest.id;
  await call(partner.cookie, 'POST', join + '/apply');
  await call(owner.cookie, 'POST', join + '/approve', { version: 1 });
  const grant = { shared_id: hub.id, access: 'read', target_space_id: guest.id };
  await call(owner.cookie, 'POST', '/resources/' + kb.id + '/grants', { ...grant, resource_version: 2 });
  await call(owner.cookie, 'POST', '/resources/' + agent.id + '/grants', { ...grant, resource_version: 1, can_run: true });
  const shared = { space_id: guest.id, shared_id: hub.id };
  const both = async (a, b) => {
    assert.deepEqual((await activity(owner, source)).today, a);
    assert.deepEqual((await activity(partner, guest)).today, b);
  };
  await policy(0, 5);
  await run(partner, shared, 403);
  await policy(0, 3, 200, partner, guest);
  await activity(partner, source, 403);
  assert.equal(requests.length, 0);

  replies.push({ tokens: 5 }, { content: plan, tokens: 10 }, { tokens: 20 });
  await run(owner, search);
  await both(today(1, 1, 5), today(0, 0, 0));
  assert.equal((await run(partner, shared)).answer, answer);
  await both(today(3, 3, 35), today(2, 2, 30));

  // One call remains for the caller. The planner may use it but the
  // generation request and any subsequent attempt must stay local.
  replies.push({ content: plan, tokens: 7 });
  await run(partner, { ...shared, output: 'file', name: '超额报告' }, 429);
  await run(partner, { ...shared, ...search }, 429);
  assert.equal(requests.length, 4);
  await both(today(4, 4, 42), today(3, 3, 37));

  // Raising only the caller's limit leaves one call in the source.
  await policy(1, 10, 200, partner, guest);
  replies.push({ content: plan, tokens: 8 });
  await run(partner, { ...shared, output: 'file', name: '超额报告' }, 429);
  await run(partner, { ...shared, ...search }, 429);
  await run(owner, search, 429);
  assert.equal(requests.length, 5);
  await both(today(5, 5, 50), today(4, 4, 45));
  assert.deepEqual(await call(partner.cookie, 'GET', '/resources?space_id=' + guest.id), []);
});

test('模型请求发出前占用最后一个额度，并发成员不能重复使用', async t => {
  const { owner, editor, run, policy, activity, requests, replies } = await fixture(t, 'race');
  await policy(0, 1);
  const wait = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
  replies.push({ wait, tokens: 19 });
  const pending = run(editor, search);
  try {
    await Promise.race([wait.arrived.promise, pending.then(() => assert.fail('应有在途请求'))]);
    assert.deepEqual((await activity()).today, today(1, 0, 0));
    await run(owner, search, 429);
    assert.equal(requests.length, 1);
  } finally {
    wait.release.resolve();
    await pending;
  }
  assert.deepEqual((await activity()).today, today(1, 1, 19));
});

test('规划期间收紧空间配额，生成前重新校验并保留规划的用量', async t => {
  const { editor, run, policy, activity, requests, replies } = await fixture(t, 'change');
  await policy(0, 2);
  const wait = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
  replies.push({ wait, content: plan, tokens: 6 });
  const pending = run(editor, {}, 429);
  try {
    await Promise.race([wait.arrived.promise, pending.then(() => assert.fail('应先发出规划请求'))]);
    await policy(1, 1);
  } finally {
    wait.release.resolve();
    await pending;
  }
  assert.equal(requests.length, 1);
  assert.deepEqual((await activity()).today, today(1, 1, 6));
});

test('跨日运行以每次外发时间归属额度和用量，昨天的规划不占用今天的预算', async t => {
  const { db, owner, run, policy, activity, requests, replies } = await fixture(t, 'midnight');
  await policy(0, 2);
  replies.push({ content: plan, tokens: 3 }, { tokens: 17 }, { tokens: 5 });
  const report = await run(owner, {});
  assert.deepEqual((await activity()).today, today(2, 2, 20));
  // Simulate a single run crossing midnight without changing the process clock.
  db.prepare("UPDATE agent_runs SET created_at=datetime('now','start of day','-20 seconds') WHERE id=?")
    .run(report.id);
  db.prepare(`UPDATE agent_model_calls SET created_at=datetime('now','start of day','-18 seconds')
    WHERE run_id=? AND step='plan'`).run(report.id);
  db.prepare(`UPDATE agent_model_calls SET created_at=datetime('now','start of day')
    WHERE run_id=? AND step='generate'`).run(report.id);
  assert.deepEqual((await activity()).today, today(1, 1, 17));
  await run(owner, search);
  await run(owner, search, 429);
  assert.equal(requests.length, 3);
  assert.deepEqual((await activity()).today, today(2, 2, 22));
});
