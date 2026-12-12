import { once } from 'node:events';
import { createServer } from 'node:http';
import { setup } from './helpers.js';

const { processNextIndex } = await import('../server/indexing.js');

export async function workspace(t, name) {
  const tools = await setup(t);
  const { account, call } = tools;
  const owner = account(name + '-owner@example.com', '所有者');
  const editor = account(name + '-editor@example.com', '协作者', owner.tenant_id);
  const viewer = account(name + '-viewer@example.com', '访客', owner.tenant_id);
  const request = (who, verb, url, data, status) => call(who.cookie, verb, url, data, status);
  const { id } = await request(owner, 'POST', '/spaces', { name: '测试团队' });
  const root = '/spaces/' + id;
  const local = { space_id: id };
  const here = '?' + new URLSearchParams(local);
  for (const [role, actor] of [['editor', editor], ['viewer', viewer]]) {
    await request(owner, 'POST', root + '/members', { user_id: actor.id, role });
  }
  const create = (kind, title, agent, status) => request(owner, 'POST', '/resources',
    { ...local, name: title, kind, content: '', agent }, status);
  const kb = await create('kb', '服务承诺');
  const docs = '/resources/' + kb.id + '/documents';
  const doc = await request(owner, 'POST', docs, { ...local, version: 1, name: '政策.md', content: '保修期两年。运费由卖方承担。' });
  while (processNextIndex()) {}
  const config = { sources: [{ id: kb.id, version: 2 }], outputs: ['file', 'app'] };
  const agent = await create('agent', '售后助手', config);
  const path = '/resources/' + agent.id;
  const input = { ...local, version: 1, q: '保修' };
  const run = (who, data = {}, status) => request(who, 'POST', path + '/runs', { ...input, ...data }, status);
  return { ...tools, owner, editor, viewer, request, root, local, here, create, kb, doc, docs, config, agent, path, input, run };
}

export async function service(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ body, path: req.url, headers: req.headers });
    await handler(req, res, body, requests.length);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { requests, url: 'http://127.0.0.1:' + server.address().port };
}

export async function enableModel(t, state, respond) {
  const mock = await service(t, async (req, res, body, number) => {
    const content = await respond(body, number);
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const { owner, request, root } = state;
  const backup = { ...process.env };
  const env = { AGENT_MODEL_URL: mock.url, AGENT_MODEL_NAME: 'local-stub', AGENT_MODEL_TENANT_ID: owner.tenant_id };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (backup[key] == null) delete process.env[key];
      else process.env[key] = backup[key];
    }
  });
  await request(owner, 'PUT', root + '/agent-policy', { version: 0, allow_model: true });
  return mock.requests;
}
