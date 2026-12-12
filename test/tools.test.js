import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { workspace, service } from './workspace.js';

async function fixture(t, prefix, respond) {
  const state = await workspace(t, prefix);
  const { url, requests } = await service(t, respond);
  const { owner, local, root, editor, config, create, request } = state;
  const base = { tenant_id: owner.tenant_id, space_id: local.space_id, url, token_env: 'STUB_TOOL_TOKEN', kind: 'api' };
  const entries = [
    { ...base, id: 'lookup', mode: 'read', name: '查询', parameters: [{ name: 'region', type: 'choice', choices: ['华东','华北'] }] },
    { ...base, id: 'create', mode: 'write', name: '提单', parameters: [{ name: 'quantity', type: 'number', min: 1, max: 5 }] },
    { ...base, id: 'notes', kind: 'mcp', mode: 'read', operation: 'list_notes' },
    { ...base, id: 'invisible', space_id: 'other', mode: 'read' },
    { ...base, id: 'bad-schema', mode: 'write', parameters: [{ type: 'other' }] },
    { ...base, id: 'extra', mode: 'read', parameters: [{ name: 'label', type: 'text', private: 'hidden' }] },
  ];
  const saved = process.env.AGENT_TOOLS;
  const token = process.env.STUB_TOOL_TOKEN;
  process.env.AGENT_TOOLS = JSON.stringify(entries);
  process.env.STUB_TOOL_TOKEN = 'test-credential';
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_TOOLS;
    else process.env.AGENT_TOOLS = saved;
    if (token === undefined) delete process.env.STUB_TOOL_TOKEN;
    else process.env.STUB_TOOL_TOKEN = token;
  });
  const consolePath = root + '/agent-tools';
  const list = actor => request(actor, 'GET', consolePath);
  const { tools } = await list(owner);
  assert.equal(tools.length, 3);
  assert.doesNotMatch(JSON.stringify(tools), /STUB_TOOL_TOKEN|test-credential|127\.0\.0\.1/);
  const set = (who, tool, enabled, expected) => request(who, 'PUT', consolePath + '/' + tool.id,
    { enabled, definition: tool.definition, version: tool.version }, expected);
  await set(editor, tools[0], true, 403);
  const refs = tools.map(({ id, definition }) => ({ id, definition }));
  await create('agent', '未启用', { ...config, tools: refs }, 403);
  for (const tool of tools) await set(owner, tool, true);
  const active = (await list(editor)).tools;
  const agent = await create('agent', '集成助手', { ...config, tools: refs });
  const endpoint = '/resources/' + agent.id;
  function invoke(actor, index, args, expected, extras = {}) {
    const tool = active[index];
    return request(actor, 'POST', endpoint + '/tool-calls',
      { ...local, version: 1, tool_id: tool.id, tool_version: tool.version, definition: tool.definition,
        request_key: randomUUID(), arguments: args, confirm: true, ...extras }, expected);
  }
  const decide = (actor, record, action, expected, extra) => request(actor, 'POST', consolePath + '/calls/' + record.id,
    { action, confirm: true, ...extra }, expected);
  return { ...state, invoke, decide, list, set, entries, active, endpoint, requests };
}

test('API 领域参数、权限、请求去重与一次性私有结果', async t => {
  const state = await fixture(t, 'tool-api', (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ result: '华东保修编号 123' })));
  const { invoke, editor, viewer, owner, list, requests, input, endpoint, request, entries } = state;
  const args = { region: '华东' };
  await invoke(viewer, 0, args, 403);
  await invoke(editor, 0, { region: '其他' }, 400);
  await invoke(editor, 0, { ...args, extra: 1 }, 400);
  await invoke(editor, 0, args, 400, { confirm: false });
  await invoke(editor, 0, args, 400, { url: 'not-selectable' });
  assert.equal(requests.length, 0);
  const request_key = randomUUID();
  const read = await invoke(editor, 0, args, 200, { request_key });
  assert.match(read.result, /华东保修/);
  assert.equal(requests[0].headers.authorization, 'Bearer test-credential');
  assert.deepEqual(requests[0].body.arguments, args);
  await invoke(editor, 0, args, 409, { request_key });
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify((await list(editor)).calls), /华东|test-credential/);
  const preview = (actor, extra, status) => request(actor, 'POST', endpoint + '/runs', { ...input, tool_result: read.id, ...extra }, status);
  await preview(owner, {}, 403);
  await preview(editor, { output: 'file', name: '测试' }, 400);
  assert.equal((await preview(editor)).references.at(-1).extra, 'tool');
  await preview(editor, {}, 403);
  entries[0].mode = 'write';
  process.env.AGENT_TOOLS = JSON.stringify(entries);
  await invoke(editor, 0, args, 403);
  assert.equal(requests.length, 1);
});

test('外部写入待他人审批，固定参数、重验原权限、撤回、过期与失败不重放', async t => {
  const state = await fixture(t, 'tool-write', (req, res, body) => {
    if (body.arguments.quantity === 5) return res.destroy();
    res.writeHead(204).end();
  });
  const { owner, editor, invoke, decide, requests, db, list, set, active, request, endpoint } = state;
  const submit = (quantity = 1) => invoke(editor, 1, { quantity });
  const first = await submit(3);
  assert.equal(first.status, 'pending');
  await decide(editor, first, 'approve', 403);
  await decide(owner, first, 'approve', 400, { arguments: { quantity: 1 } });
  await decide(owner, first, 'approve', 400, { confirm: false });
  assert.equal(requests.length, 0);
  assert.equal((await list(owner)).calls[0].arguments.quantity, 3);
  const done = await decide(owner, first, 'approve');
  assert.equal(done.status, 'completed');
  assert.deepEqual(requests[0].body.arguments, { quantity: 3 });
  assert.equal(requests[0].headers['idempotency-key'], first.id);
  await decide(owner, first, 'approve', 409);
  assert.equal(db.prepare('SELECT arguments FROM tool_calls WHERE id=?').get(first.id).arguments, null);
  const stale = await submit();
  db.prepare("UPDATE tool_calls SET created_at=datetime('now','-16 minutes') WHERE id=?").run(stale.id);
  assert.equal((await decide(owner, stale, 'approve')).status, 'expired');
  const blocked = await submit();
  const acl = endpoint + '/members/' + editor.id;
  await request(owner, 'PUT', acl, { version: 0, access: 'none' });
  assert.equal((await list(editor)).calls.find(c => c.id === blocked.id).arguments, undefined);
  await decide(owner, blocked, 'approve', 403);
  await decide(editor, blocked, 'cancel');
  await request(owner, 'PUT', acl, { version: 1, access: 'inherit' });
  const unknown = await submit(5);
  await decide(owner, unknown, 'approve', 424);
  assert.equal((await list(editor)).calls.find(c => c.id === unknown.id).status, 'uncertain');
  await decide(owner, unknown, 'approve', 409);
  const reconcile = state.root + '/agent-tools/calls/' + unknown.id + '/reconcile';
  const outcome = { outcome: 'applied', confirm: true };
  const remaining = async () => (await request(owner, 'GET', state.root + '/health')).tools.uncertain;
  assert.equal(await remaining(), 1);
  await request(editor, 'POST', reconcile, outcome, 403);
  await request(owner, 'POST', reconcile, { ...outcome, confirm: false }, 400);
  await request(owner, 'POST', reconcile, outcome);
  await request(owner, 'POST', reconcile, { ...outcome, outcome: 'absent' }, 409);
  assert.equal(await remaining(), 0);
  assert.equal((await list(editor)).calls.find(c => c.id === unknown.id).outcome, 'applied');
  const last = await submit();
  await set(owner, active[1], false);
  await decide(owner, last, 'approve', 409);
  assert.equal(requests.length, 2);
});

test('审批与核对分页优先展示未结项，游标按当前权限隔离并检查状态变化', async t => {
  const { invoke, owner, editor, root, request, decide, requests } = await fixture(t, 'tool-pages', (req, res) => {
    res.writeHead(502).end();
  });
  const submit = actor => invoke(actor, 1, { quantity: 1 });
  const prior = await submit(owner);
  await decide(owner, prior, 'cancel');
  const uncertain = await submit(editor);
  await decide(owner, uncertain, 'approve', 424);
  const pending = await submit(editor);
  const last = await submit(owner);
  const page = (actor, filter = 'all', after, status) => request(actor, 'GET', root + '/agent-tools?' +
    new URLSearchParams({ limit: 1, filter, ...(after && { after }) }), undefined, status);
  const first = await page(owner);
  assert.equal(first.calls[0].id, last.id);
  await page(editor, 'all', first.next, 409);
  const second = await page(owner, 'all', first.next);
  assert.equal(second.calls[0].id, pending.id);
  assert.ok(second.calls[0].reviewable);
  const third = await page(owner, 'all', second.next);
  assert.equal(third.calls[0].id, uncertain.id);
  const fourth = await page(owner, 'all', third.next);
  assert.equal(fourth.calls[0].id, prior.id);
  assert.equal(fourth.next, null);
  assert.equal((await page(editor, 'mine')).calls[0].id, pending.id);
  assert.equal((await page(owner, 'uncertain')).calls[0].id, uncertain.id);
  assert.equal((await page(owner, 'pending', first.next)).next, null);
  await decide(owner, last, 'cancel');
  await page(owner, 'all', first.next, 409);
  await page(owner, 'other', null, 400);
  await page(owner, 'all', 'bad', 400);
  assert.equal(requests.length, 1);
});

test('MCP 协商会话，仅调用绑定的工具名，使用 SSE 文本响应', async t => {
  const state = await fixture(t, 'tool-mcp', (req, res, body) => {
    const response = result => ({ jsonrpc: '2.0', id: body.id, result });
    if (body.method === 'initialize') return res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'session-1' })
      .end(JSON.stringify(response({ protocolVersion: body.params.protocolVersion, capabilities: { tools: {} } })));
    if (body.method === 'notifications/initialized') return res.writeHead(202).end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(response({ content: [{ type: 'text', text: '售后记录' }] })) + '\n\n');
  });
  const { invoke, editor, requests } = state;
  const result = await invoke(editor, 2, {});
  assert.equal(result.result, '售后记录');
  assert.deepEqual(requests.map(r => r.body.method), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.equal(requests[2].headers['mcp-session-id'], 'session-1');
  assert.deepEqual(requests[2].body.params, { name: 'list_notes', arguments: {} });
});
