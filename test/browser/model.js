import { once } from 'node:events';
import { createServer } from 'node:http';
import { fixture } from './fixture.js';

export async function modelWorkspace(t, respond) {
  const state = await fixture(t);
  const { owner, api, root, restart } = state;
  const calls = [];
  const stub = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    calls.push(body);
    const content = await respond(body, calls.length);
    if (content == null) return res.writeHead(503).end();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 33 } }));
  }).listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const { tenant } = await api(owner, 'GET', '/session');
  const modelUrl = 'http://127.0.0.1:' + stub.address().port;
  const base = await restart({ AGENT_MODEL_TENANT_ID: tenant.id, AGENT_MODEL_NAME: 'mock', AGENT_MODEL_URL: modelUrl });
  await api(owner, 'PUT', root + '/agent-policy', { version: 0, allow_model: true });
  return { ...state, calls, base, modelUrl };
}
