import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace, enableModel, service } from './workspace.js';

const definition = { name: '问答', model: 'fast-chat', url: 'https://gateway.example.org/v1/chat/completions' };

// Catalog models must work without a deployment model or its credentials.
for (const key of ['AGENT_MODEL_KEY', 'AGENT_MODEL_URL', 'AGENT_MODEL_NAME', 'AGENT_MODEL_TENANT_ID']) delete process.env[key];

test('无需环境变量即可调用公网 HTTPS 和本机 HTTP 模型，拒绝重定向和凭据回显', async t => {
  const { owner, request, create, config, local, root } = await workspace(t, 'catalog-models');
  const upstream = await service(t, (req, res, body) => {
    if (req.url === '/redirect') return res.writeHead(307, { Location: '/unexpected' }).end();
    const content = req.url === '/echo' ? req.headers.authorization : body.model + ' [1]';
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const { fetch } = globalThis;
  t.mock.method(globalThis, 'fetch', (input, init) => {
    const url = new URL(input);
    return fetch(url.origin === 'https://gateway.example.org' ? upstream.url + url.pathname : input, init);
  });
  const run = async (entry, status) => {
    const model = await request(owner, 'POST', '/models', entry);
    const agent = await create('agent', entry.name, { ...config, engine: 'model', model_id: model.id });
    return request(owner, 'POST', '/resources/' + agent.id + '/runs',
      { ...local, version: 1, q: '保修', confirm_model: true }, status);
  };
  await run({ ...definition, name: '策略未开启' }, 403);
  assert.equal(upstream.requests.length, 0);
  await request(owner, 'PUT', root + '/agent-policy', { version: 0, allow_model: true });
  assert.match((await run({ ...definition, key: 'gateway-key' })).answer, /fast-chat/);
  const second = { name: '分析', model: 'deep-chat', url: upstream.url + '/api/chat' };
  assert.match((await run(second)).answer, /deep-chat/);
  assert.deepEqual(upstream.requests.map(r => [r.path, r.body.model, r.headers.authorization]), [
    ['/v1/chat/completions', 'fast-chat', 'Bearer gateway-key'], ['/api/chat', 'deep-chat', undefined],
  ]);
  for (const entry of [definition, second]) {
    for (const name of ['redirect', 'echo']) {
      const url = new URL('/' + name, entry.url).href;
      const error = await run({ ...entry, name: entry.name + name, url, key: 'gateway-key' }, 424);
      assert.doesNotMatch(JSON.stringify(error), /gateway-key/);
    }
  }
  assert.equal(upstream.requests.length, 6);
});

test('模型管理直接支持局域网域名、内网 IP、回环和公网地址', async t => {
  const { owner, request, root } = await workspace(t, 'private-http');
  const urls = ['http://istoreos.local:3000/v1/chat/completions', 'http://10.0.0.1:8080/v1',
    'http://localhost:11434/v1', 'https://[::1]/chat', 'http://model:8000/chat',
    'https://api.local/chat', 'http://gateway.example.org/chat'];
  for (const [index, url] of urls.entries()) {
    await request(owner, 'POST', '/models', { ...definition, name: '问答' + index, url });
  }
  const { models, deployment } = await request(owner, 'GET', '/models');
  assert.equal(deployment, undefined);
  assert.deepEqual(models.map(row => row.url), urls);
  assert.equal((await request(owner, 'GET', root + '/agent-options')).models.length, urls.length);
});

test('模型管理仅限企业管理员，隔离企业、地址和凭据，绑定仅保存模型 ID', async t => {
  const { db, owner, editor, account, request, create, config, root } = await workspace(t, 'catalog');
  const other = account('other-models@example.test', '另一家企业');
  const add = (payload, status) => request(owner, 'POST', '/models', payload, status);
  for (const url of ['ftp://gateway.example.org', 'https://user:pw@gateway.example.org',
    'http://user:pw@gateway.example.org', 'http://gateway.example.org/?token=secret',
    'https://gateway.example.org/?token=secret', 'https://gateway.example.org/#details',
    'http://@model.local/', 'http:///model', 'http://', 'http://model:0/', 'model.local:3000/chat']) {
    await add({ ...definition, url }, 400);
  }
  await add({ ...definition, key: 'invalid key' }, 400);
  const key = 'private-model-secret';
  const entry = await add({ ...definition, key });
  await add(definition, 409);
  const path = '/models/' + entry.id;
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    await request(editor, method, method === 'GET' || method === 'POST' ? '/models' : path, definition, 403);
  }
  await request(other, 'DELETE', path, { version: 1 }, 404);
  assert.deepEqual((await request(other, 'GET', '/models')).models, []);
  const foreign = await request(other, 'POST', '/models', definition);
  const admin = await request(owner, 'GET', '/models');
  assert.equal(admin.models[0].has_key, true);
  const options = await request(editor, 'GET', root + '/agent-options');
  assert.deepEqual(options.models, [{ ...entry, name: definition.name, model: definition.model }]);
  for (const patch of [{ model_id: foreign.id }, { model_id: 9 }, { model_id: null },
    { model_id: entry.id, engine: 'local' }, { model_id: entry.id, url: definition.url }]) {
    await create('agent', '错误配置', { ...config, engine: 'model', ...patch }, 400);
  }
  const agent = await create('agent', '模型助手', { ...config, engine: 'model', model_id: entry.id });
  const stored = db.prepare('SELECT config FROM agent_versions WHERE resource_id=?').get(agent.id).config;
  assert.equal(JSON.parse(stored).model_id, entry.id);
  assert.doesNotMatch(stored, /gateway|fast-chat|private-model/);
  const row = db.prepare('SELECT token FROM tenant_models WHERE id=?').get(entry.id);
  assert.ok(!Buffer.from(row.token).includes(key));
  assert.doesNotMatch(JSON.stringify([entry, admin, options, await request(owner, 'GET', '/audit')]), /private-model-secret/);
  await request(owner, 'PUT', path, { ...definition, version: 1, url: definition.url.replace('https:', 'http:') }, 400);
  await request(owner, 'PUT', path, { ...definition, version: 1, url: 'https://elsewhere.example.org/chat' }, 400);
  await request(owner, 'PUT', path, { ...definition, version: 1, url: 'https://elsewhere.example.org/chat', key: '' });
  assert.equal((await request(owner, 'GET', '/models')).models[0].has_key, false);
  await request(owner, 'DELETE', path, { version: 1 }, 409);
});

test('按 Agent 版本路由模型和密钥，部署模型独立，失效时不切换其他模型', async t => {
  const state = await workspace(t, 'routing');
  const { owner, request, create, config, local, root, here } = state;
  const calls = await enableModel(t, state, body => body.max_tokens === 160 ? '["保修"]' : body.model + ' [1]');
  const url = process.env.AGENT_MODEL_URL;
  const first = { ...definition, url };
  const second = { name: '分析', model: 'deep-chat', url };
  const a = await request(owner, 'POST', '/models', { ...first, key: 'key-for-a' });
  const b = await request(owner, 'POST', '/models', { ...second, key: 'key-for-b' });
  const spec = model_id => ({ ...config, engine: 'model', model_id });
  const agentPath = async (name, model) => '/resources/' + (await create('agent', name, spec(model))).id;
  const path = await agentPath('智能问答', a.id);
  const legacy = await agentPath('旧助手');
  const analysis = await agentPath('分析助手', b.id);
  const run = (path, extra, status) => request(owner, 'POST', path + '/runs',
    { ...local, version: 1, q: '保修', confirm_model: true, ...extra }, status);
  await run(path, { confirm_model: false }, 400);
  await run(path, { model_id: b.id }, 400);
  const detail = await request(owner, 'GET', path + here);
  assert.equal(detail.agent.model.name, first.name);
  assert.doesNotMatch(JSON.stringify(detail), /127\.0\.0\.1|key-for/);
  await run(path, { task: '保修政策', q: '' });
  await run(analysis);
  await run(legacy);
  assert.deepEqual(calls.map(c => [c.body.model, c.headers.authorization]), [
    ['fast-chat', 'Bearer key-for-a'], ['fast-chat', 'Bearer key-for-a'],
    ['deep-chat', 'Bearer key-for-b'], ['local-stub', undefined],
  ]);
  const target = '/models/' + b.id;
  await request(owner, 'PUT', target, { ...second, name: '深度分析', version: 1 });
  await request(owner, 'PUT', path, { ...local, version: 1, content: '', agent: spec(b.id) });
  await run(path, { version: 2, model_version: 1 }, 409);
  await run(path, { version: 2, model_version: 2 });
  assert.equal(calls.at(-1).headers.authorization, 'Bearer key-for-b');
  await request(owner, 'PUT', target, { ...second, key: 'rotated', version: 2 });
  await run(analysis);
  assert.equal(calls.at(-1).headers.authorization, 'Bearer rotated');
  await request(owner, 'PATCH', target, { enabled: false, version: 3 });
  const entries = (await request(owner, 'GET', root + '/agent-options')).models;
  assert.deepEqual(entries.map(m => m.id), [a.id, 'env']);
  await create('agent', '停用模型', spec(b.id), 400);
  await run(analysis, {}, 424);
  await run(path, { version: 2 }, 424);
  await request(owner, 'PATCH', target, { enabled: true, version: 4 });
  await run(analysis);
  await request(owner, 'DELETE', target, { version: 5 });
  await run(analysis, {}, 424);
  assert.equal(calls.length, 7);
});

test('检索词生成期间更改模型后，中止任务且不把资料发送到新配置', async t => {
  const state = await workspace(t, 'changing-model');
  const { request, create, config, local, owner } = state;
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const calls = await enableModel(t, state, async () => {
    started.resolve();
    await gate.promise;
    return '["保修"]';
  });
  const entry = { ...definition, url: process.env.AGENT_MODEL_URL };
  const { id } = await request(owner, 'POST', '/models', entry);
  const agent = await create('agent', '多步助手', { ...config, engine: 'model', model_id: id });
  const pending = request(owner, 'POST', '/resources/' + agent.id + '/runs',
    { ...local, version: 1, task: '保修政策', confirm_model: true }, 409);
  await Promise.race([started.promise, pending]);
  await request(owner, 'PUT', '/models/' + id, { ...entry, model: 'other', version: 1 });
  gate.resolve();
  await pending;
  assert.equal(calls.length, 1);
});
