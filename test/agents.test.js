import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setup } from './helpers.js';

const { processNextIndex } = await import('../server/indexing.js');

async function fixture(t, prefix) {
  const tools = await setup(t);
  const { call, account } = tools;
  const owner = account(prefix + '-owner@example.test', '所有者');
  const member = account(prefix + '-member@example.test', '同事', owner.tenant_id);
  const a = await call(owner.cookie, 'POST', '/spaces', { name: '研发' });
  const space = '/spaces/' + a.id;
  await call(owner.cookie, 'POST', space + '/members', { user_id: member.id, role: 'editor' });
  const local = { space_id: a.id };
  const create = (kind, name, agent, expected) => call(owner.cookie, 'POST', '/resources',
    { ...local, kind, name, content: '公开简介', agent }, expected);
  const kb = await create('kb', '政策');
  const docs = '/resources/' + kb.id + '/documents';
  const first = { name: '基础.md', content: '保修期为两年。' + '内部'.repeat(95) + '只在原文出现' };
  const doc = await call(owner.cookie, 'POST', docs, { ...local, version: 1, ...first });
  await call(owner.cookie, 'POST', docs, { ...local, version: 2, name: '高端.md', content: '保修期为五年。' });
  while (processNextIndex()) {}
  const config = { sources: [{ id: kb.id, version: 3 }], outputs: ['file'] };
  const input = { ...local, version: 1, q: '保修期' };
  const policy = space + '/agent-policy';
  return { ...tools, owner, member, space, policy, local, create, kb, docs, first, doc, config, input };
}

test('Agent 改名保留原配置和历史名称，已共享版本在重新发布后才更新', async t => {
  const { call, owner, member, local, create, config, input } = await fixture(t, 'rename');
  const agent = await create('agent', '售后助手', config);
  const path = '/resources/' + agent.id;
  const hub = await call(owner.cookie, 'POST', '/hubs', { ...local, name: '协作' });
  const shared = { ...local, shared_id: hub.id };
  const grant = await call(owner.cookie, 'POST', path + '/grants', {
    shared_id: hub.id, resource_version: 1, access: 'write',
  });
  const read = scope => call(owner.cookie, 'GET', path + '?' + new URLSearchParams(scope));
  const before = await read(local);
  const update = { ...local, version: 1, name: '  保修顾问  ' };
  for (const name of ['  ', '长'.repeat(81), null]) {
    await call(member.cookie, 'PUT', path, { ...update, name }, 400);
  }
  await call(member.cookie, 'PUT', path, { ...update, ...shared, content: '简介' }, 403);
  await call(owner.cookie, 'PUT', path + '/members/' + member.id, { version: 0, access: 'read' });
  await call(member.cookie, 'PUT', path, update, 403);
  await call(owner.cookie, 'PUT', path, { ...update, agent: { sources: [] } }, 400);
  assert.deepEqual(await call(owner.cookie, 'PUT', path, update), { id: agent.id, version: 2 });
  await call(owner.cookie, 'PUT', path, { ...update, name: '过期修改' }, 409);
  const latest = await read(local);
  assert.equal(latest.name, '保修顾问');
  assert.equal(latest.content, before.content);
  assert.deepEqual(latest.agent.config, before.agent.config);
  assert.equal((await read({ ...local, version: 1 })).name, before.name);
  assert.equal((await read(shared)).name, before.name);
  const search = scope => call(member.cookie, 'GET', '/resources?' + new URLSearchParams({ ...scope, q: latest.name }));
  assert.deepEqual((await search(local)).map(row => row.id), [agent.id]);
  assert.deepEqual(await search(shared), []);
  await call(owner.cookie, 'PUT', '/grants/' + grant.id, { version: grant.version, resource_version: 2 });
  assert.equal((await read(shared)).name, latest.name);
  assert.match((await call(owner.cookie, 'POST', path + '/runs', { ...input, version: 2 })).answer, /保修期/);
});

test('技能版本、配置校验、运行预算和本空间产物的权限继承', async t => {
  const { call, db, owner, member, space, local, create, kb, docs, config, input, policy } = await fixture(t, 'skill');
  const skills = space + '/skills';
  const spec = { name: '对照', format: 'table', instructions: '并排列出命中的条目' };
  const skill = await call(owner.cookie, 'POST', skills, spec);
  const url = skills + '/' + skill.id;
  const ref = { id: skill.id, revision: 1 };
  const agent = await create('agent', '售后助手', { ...config, skill: ref });
  const path = '/resources/' + agent.id;
  const run = (actor, extra = {}, status) => call(actor.cookie, 'POST', path + '/runs', { ...input, ...extra }, status);
  const here = '?' + new URLSearchParams(local);

  await t.test('禁止越权创建或配置，旧文本 Agent 须先配置', async () => {
    await call(member.cookie, 'POST', skills, spec, 403);
    await call(member.cookie, 'PATCH', url, { version: 1, enabled: false }, 403);
    await call(owner.cookie, 'POST', skills, spec, 409);
    await create('agent', '不支持的工具', { ...config, tools: ['shell'] }, 400);
    await create('agent', '不支持的动作', { ...config, outputs: ['deploy'] }, 400);
    await create('agent', '未知技能', { ...config, skill: { id: 'missing', revision: 1 } }, 403);
    await create('agent', '错误的绑定', { sources: [{ id: agent.id, version: 1 }] }, 403);
    await create('agent', '错误版本', { sources: [{ id: kb.id, version: 4 }] }, 403);
    const legacy = await create('agent', '旧版');
    await call(owner.cookie, 'POST', '/resources/' + legacy.id + '/runs', input, 409);
    await run(member, { output: 'app', name: '越权' }, 403);
    await run(member, { sources: [] }, 400);
    await run(member, { space_id: 'other' }, 403);
    assert.equal((await call(owner.cookie, 'GET', '/resources' + here)).length, 3);
  });

  await t.test('升级技能和新增资料不影响已绑定版本，停用立即生效', async () => {
    await call(owner.cookie, 'PUT', url, { ...spec, version: 1, format: 'checklist' });
    await call(owner.cookie, 'PUT', url, { ...spec, version: 1 }, 409);
    const revisions = await call(owner.cookie, 'GET', url + '/versions');
    assert.deepEqual(revisions.map(r => r.format), ['checklist', 'table']);
    await call(owner.cookie, 'POST', docs, { ...local, version: 3, name: '新政策.md', content: '保修期为十年。' });
    assert.ok(processNextIndex());
    const result = await run(member);
    assert.match(result.answer, /^\| 来源/);
    assert.equal(result.references.length, 2);
    assert.doesNotMatch(result.answer, /十年|只在原文出现/);
    assert.equal((await call(owner.cookie, 'GET', path + '/runs' + here)).length, 0);
    assert.equal((await call(member.cookie, 'GET', path + '/runs' + here))[0].id, result.id);
    await call(owner.cookie, 'PATCH', url, { version: 2, enabled: false });
    await run(member, {}, 403);
    await call(owner.cookie, 'PATCH', url, { version: 3, enabled: true });
    await call(owner.cookie, 'PUT', path, { ...local, version: 1, content: '改版', agent: { ...config,
      skill: { ...ref, revision: 2 }, sources: [{ id: kb.id, version: 3, mode: 'read' }] } });
    await run(member, {}, 409);
    const updated = await run(owner, { version: 2 });
    assert.match(updated.answer, /^- \[ \]/);
    assert.match(updated.answer, /只在原文出现/);
  });

  await t.test('编辑、导出和搜索始终受上游文档授权限制', async () => {
    const result = await run(owner, { name: '产物', version: 2, output: 'file' });
    const target = '/resources/' + result.artifact.id;
    await call(member.cookie, 'PUT', target, { ...local, version: 1, content: '编辑后依然受限' });
    const job = await call(member.cookie, 'POST', target + '/exports', local);
    assert.ok(db.prepare('SELECT 1 FROM exports WHERE id=?').get(job.id));
    const acl = '/resources/' + kb.id + '/members/' + member.id;
    await call(owner.cookie, 'PUT', acl, { access: 'read', can_read: false, version: 0 });
    await run(member, { version: 2 }, 403);
    await call(member.cookie, 'GET', target + here, undefined, 403);
    await call(member.cookie, 'GET', target + '/download' + here + '&version=1', undefined, 403);
    await call(member.cookie, 'GET', '/exports/' + job.id, undefined, 403);
    assert.deepEqual(await call(member.cookie, 'GET', '/resources' + here + '&q=依然受限'), []);
    await call(owner.cookie, 'PUT', acl, { access: 'inherit', version: 1 });
    assert.equal((await call(member.cookie, 'GET', target + here)).content, '编辑后依然受限');
  });

  await t.test('所有者可暂停运行、限制写入、引用数和个人每日预算', async () => {
    await call(member.cookie, 'PUT', policy, { enabled: false, version: 0 }, 403);
    await call(owner.cookie, 'PUT', policy, { daily: -1, version: 0 }, 400);
    await call(owner.cookie, 'PUT', policy, { enabled: false, version: 0 });
    await call(owner.cookie, 'PUT', policy, { enabled: true, version: 0 }, 409);
    await run(owner, { version: 2 }, 403);
    await call(owner.cookie, 'PUT', policy, { version: 1, enabled: true, max_results: 1, per_member: 2, allow_file: false });
    await run(member, { version: 2, output: 'file', name: '超限' }, 403);
    assert.equal((await run(member, { version: 2 })).references.length, 1);
    await run(member, { version: 2 }, 429);
    const used = await call(member.cookie, 'GET', policy);
    assert.deepEqual(used.usage, { mine: 2, total: 4, running: 0 });
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  });
});

test('共享 Agent 与派生报告通过当前空间和同一共享空间逐次授权', async t => {
  const { owner, member, call, create, kb, config, local, doc, docs, first, policy, processNextJob } = await fixture(t, 'sharing');
  const b = await call(member.cookie, 'POST', '/spaces', { name: '服务' });
  const hub = await call(owner.cookie, 'POST', '/hubs', { ...local, name: '共同协作' });
  const join = '/hubs/' + hub.id + '/spaces/' + b.id;
  await call(member.cookie, 'POST', join + '/apply');
  await call(owner.cookie, 'POST', join + '/approve', { version: 1 });
  const shared = { space_id: b.id, shared_id: hub.id };
  const grant = { shared_id: hub.id, access: 'read', resource_version: 1 };
  const agent = await create('agent', '共享助手', config);
  const path = '/resources/' + agent.id;
  const review = await call(owner.cookie, 'POST', path + '/grants/preview', { ...grant, can_run: true });
  assert.equal(review.selected, 3);
  assert.equal(review.runnable, 0);
  await call(member.cookie, 'POST', path + '/grants/preview', { ...grant, can_run: true }, 403);
  await call(owner.cookie, 'POST', path + '/grants', { ...grant, can_run: true });
  const run = status => call(member.cookie, 'POST', path + '/runs',
    { ...shared, version: 1, q: '保修期', name: '共享结果', output: 'file' }, status);
  await run(403);
  const resource = '/resources/' + kb.id;
  const kbGrant = await call(owner.cookie, 'POST', resource + '/grants', { ...grant, resource_version: 2 });
  await run(403);
  const change = body => call(owner.cookie, 'PUT', '/grants/' + kbGrant.id, body);
  await change({ version: 1, resource_version: 3, can_search: false });
  await run(403);
  await change({ version: 2, can_search: true, can_read: false });
  const result = await run();
  const artifact = '/resources/' + result.artifact.id;
  const here = { space_id: b.id };
  const query = '?' + new URLSearchParams(here);
  assert.equal((await call(member.cookie, 'GET', artifact + query)).space_id, b.id);
  assert.equal((await call(owner.cookie, 'GET', policy)).usage.total, 1);
  assert.equal((await call(member.cookie, 'GET', '/spaces/' + b.id + '/agent-policy')).usage.mine, 1);
  const other = await call(member.cookie, 'POST', '/hubs', { ...here, name: '无关团队' });
  await call(member.cookie, 'POST', artifact + '/grants', { ...grant, shared_id: other.id }, 403);
  await call(member.cookie, 'POST', artifact + '/grants', grant);
  const viaHub = '?' + new URLSearchParams({ ...local, shared_id: hub.id });
  assert.equal((await call(owner.cookie, 'GET', artifact + viaHub)).content, result.answer);
  await call(member.cookie, 'POST', artifact + '/exports', here, 403);
  const details = await call(member.cookie, 'GET', artifact + query);
  assert.equal(details.can_download, false);
  assert.equal(details.references[0].can_read, false);
  assert.equal(details.references[1].name, '基础.md');
  assert.equal(details.references[1].snippet, result.references[1].snippet);
  assert.doesNotMatch(JSON.stringify(details.references), /只在原文出现/);
  await change({ version: 3, can_download: true });
  const job = await call(member.cookie, 'POST', artifact + '/exports', here);
  while (processNextJob()) {}
  const url = '/grants/' + kbGrant.id + '/preview';
  await call(owner.cookie, 'POST', url, { version: 3, revoke: true }, 409);
  for (const change of [{ revoke: true }, { resource_version: 2 }, { can_search: false }]) {
    const impact = await call(owner.cookie, 'POST', url, { version: 4, ...change });
    assert.equal(impact.agents.lost, 1);
    assert.equal(impact.artifacts.lost, 2);
    assert.equal(impact.downloads.lost, 1); // Only the local output allows download.
    assert.doesNotMatch(JSON.stringify(impact), /共享结果|基础.md|共享助手/);
  }
  const overridden = await call(owner.cookie, 'POST', resource + '/grants/preview',
    { ...grant, target_space_id: b.id, resource_version: 2 });
  assert.equal(overridden.selected, 1);
  assert.equal(overridden.agents.lost, 1);
  assert.equal(overridden.artifacts.lost, 2);
  assert.equal(await call(member.cookie, 'GET', '/exports/' + job.id + '/download'), result.answer);
  await call(owner.cookie, 'PUT', docs + '/' + doc.id, { ...local, version: 3, ...first, scope: 'local' });
  await call(member.cookie, 'GET', '/exports/' + job.id + '/download', undefined, 403);
  await call(owner.cookie, 'GET', artifact + viaHub, undefined, 403);
  assert.deepEqual(await call(member.cookie, 'GET', '/resources' + query), []);
  assert.equal((await run()).references.length, 1);
  await call(owner.cookie, 'PUT', policy, { version: 0, daily: 2 });
  await run(429);
});

test('模型调用需明确授权，等待期间撤权不返回数据或创建产物，服务异常不泄露密钥', async t => {
  const { call, owner, member, create, config, input, kb, db, policy } = await fixture(t, 'model');
  let received, release;
  const signal = new Promise(resolve => { received = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ authorization: req.headers.authorization, body: JSON.parse(body) });
    received();
    await wait;
    if (requests.length === 3) return res.writeHead(500).end('provider-secret');
    const content = requests.length === 4 ? '归纳政策 [99]' : requests.length > 4 ?
      '未给出依据。~~撤回 [1]~~ ![说明 [2]](broken)' : '归纳政策 [1]';
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { release(); server.close(); });
  process.env.AGENT_MODEL_URL = 'http://127.0.0.1:' + server.address().port + '/generate';
  process.env.AGENT_MODEL_KEY = 'provider-secret';
  process.env.AGENT_MODEL_NAME = 'fixture-model';
  process.env.AGENT_MODEL_TENANT_ID = owner.tenant_id;
  const agent = await create('agent', '模型助手', { ...config, engine: 'model', instructions: '按照范围整理' });
  const path = '/resources/' + agent.id + '/runs';
  const body = { ...input, output: 'file', name: '生成报告', task: '测试归纳', confirm_model: true };
  const run = expected => call(member.cookie, 'POST', path, body, expected);
  await run(403);
  await call(owner.cookie, 'PUT', policy, { version: 0, allow_model: true, concurrent: 1 });
  await call(member.cookie, 'POST', path, { ...body, confirm_model: false }, 400);
  assert.equal(requests.length, 0);
  const pending = run(403);
  await Promise.race([signal, pending]);
  await run(429);
  const acl = '/resources/' + kb.id + '/members/' + member.id;
  await call(owner.cookie, 'PUT', acl, { access: 'none', version: 0 });
  release();
  await pending;
  assert.equal(db.prepare("SELECT count(*) AS n FROM resources WHERE tenant_id=? AND kind='file'").get(owner.tenant_id).n, 0);
  await call(owner.cookie, 'PUT', acl, { access: 'inherit', version: 1 });
  const report = await run();
  assert.equal(report.answer, '归纳政策 [1]');
  assert.deepEqual(report.references.map(r => r.cited), [true, false]);
  assert.equal(db.prepare('SELECT count(*) n FROM artifact_inputs WHERE output_id=?').get(report.artifact.id).n, 2);
  assert.equal(requests[0].authorization, 'Bearer provider-secret');
  assert.match(JSON.stringify(requests[0].body), /测试归纳/);
  assert.doesNotMatch(JSON.stringify(requests[0].body), /provider-secret|只在原文出现/);
  assert.doesNotMatch(JSON.stringify(await run(424)), /provider-secret/);
  const audit = await call(owner.cookie, 'GET', '/audit');
  assert.doesNotMatch(JSON.stringify(audit), /provider-secret|测试归纳|归纳政策/);
  assert.equal(audit.events.filter(row => row.action === 'agent.failed').length, 2);
  assert.match(JSON.stringify(await run(424)), /无效的引用/);
  assert.match(JSON.stringify(await run(424)), /未引用资料/);
  const preview = await call(member.cookie, 'POST', path, { ...body, output: 'preview' });
  assert.match(preview.warnings[0], /有待核实/);
  assert.ok(preview.references.every(ref => !ref.cited));
  assert.equal(db.prepare("SELECT count(*) AS n FROM resources WHERE tenant_id=? AND kind='file'").get(owner.tenant_id).n, 1);
  assert.equal((await call(owner.cookie, 'GET', policy)).usage.running, 0);
});

test('所有者设定的 Agent 能力上限覆盖已共享的旧版和后续编辑', async t => {
  const { call, create, input, config, local, member, owner, kb } = await fixture(t, 'caps');
  const agent = await create('agent', '专用助手', config);
  const hub = await call(owner.cookie, 'POST', '/hubs', { ...local, name: '联动' });
  const publish = { shared_id: hub.id, access: 'read', resource_version: 1, can_run: true };
  const path = '/resources/' + agent.id;
  const caps = path + '/agent-limits';
  await call(owner.cookie, 'POST', path + '/grants', publish);
  await call(owner.cookie, 'POST', '/resources/' + kb.id + '/grants', { ...publish, resource_version: 3 });
  const shared = { ...input, shared_id: hub.id };
  await call(member.cookie, 'PUT', caps, { version: 0, enabled: false }, 403);
  await call(owner.cookie, 'PUT', caps, { version: 0, allow_file: false, lock_config: true });
  await call(owner.cookie, 'PUT', caps, { version: 0, enabled: false }, 409);
  const next = { ...local, version: 1, agent: { ...config, sources: [{ id: kb.id, version: 3, mode: 'read' }] }, content: '新版' };
  await call(member.cookie, 'PUT', path, next, 403);
  await call(owner.cookie, 'PUT', path, next);
  await call(member.cookie, 'POST', path + '/runs', { ...shared, output: 'file', name: '报告' }, 403);
  await call(owner.cookie, 'PUT', caps, { version: 1, enabled: false });
  await call(member.cookie, 'POST', path + '/runs', shared, 403);
  await call(owner.cookie, 'PUT', caps, { version: 2, enabled: true, allow_read: false, daily: 1 });
  await call(member.cookie, 'POST', path + '/runs', { ...input, version: 2 }, 403);
  await call(member.cookie, 'POST', path + '/runs', shared);
  await call(owner.cookie, 'POST', path + '/runs', shared, 429);
});

test('自然语言任务只允许模型提出有限检索词，复查权限后才读取资料', async t => {
  const { call, owner, create, config, local, policy } = await fixture(t, 'plan');
  const seen = [];
  let plan = '["保修期","五年","保修期"]';
  let interrupt = false;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    seen.push(request);
    if (interrupt) await call(owner.cookie, 'PUT', policy, { version: 1, enabled: false });
    const content = request.max_tokens === 160 ? plan : '整理资料 [1]';
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  process.env.AGENT_MODEL_URL = 'http://127.0.0.1:' + server.address().port + '/chat';
  process.env.AGENT_MODEL_NAME = 'local-test';
  const agent = await create('agent', '协调助手', { ...config, engine: 'model' });
  await call(owner.cookie, 'PUT', policy, { version: 0, allow_model: true });
  const path = '/resources/' + agent.id + '/runs';
  const run = expected => call(owner.cookie, 'POST', path,
    { ...local, version: 1, task: '售后政策有哪些区别？', confirm_model: true }, expected);
  process.env.AGENT_MODEL_TENANT_ID = 'unrelated-tenant';
  await run(424);
  assert.equal(seen.length, 0);
  process.env.AGENT_MODEL_TENANT_ID = owner.tenant_id;
  const result = await run();
  assert.deepEqual(result.terms, ['保修期', '五年']);
  assert.equal(result.references.length, 2);
  assert.equal(result.references[0].length, 3);
  assert.equal(seen.length, 2);
  assert.doesNotMatch(JSON.stringify(seen[0]), /基础.md|保修期为/);
  assert.match(JSON.stringify(seen[1]), /基础.md/);
  assert.doesNotMatch(JSON.stringify(seen[1]), /只在原文出现/);
  plan = '{"command":"extra"}';
  await run(424);
  assert.equal(seen.length, 3);
  plan = '["保修期"]';
  interrupt = true;
  await run(403);
  assert.equal(seen.length, 4);
});
