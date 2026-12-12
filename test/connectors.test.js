import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { mockSourceHosts } from './fixtures/source-hosts.js';
import { setup } from './helpers.js';

test('同步受控来源和发布只读 MCP 服务', async t => {
  const { base, call, account, db } = await setup(t);
  const { processNextIndex } = await import('../server/indexing.js');
  const owner = account('kb@connect.org', '产品');
  const member = account('reader@connect.org', '客服', owner.tenant_id);
  const outside = account('outside@connect.org', '其他企业');
  const here = owner.cookie;
  const there = member.cookie;
  const source = await call(here, 'POST', '/spaces', { name: '产品支持' });
  const target = await call(there, 'POST', '/spaces', { name: '客服' });
  await call(here, 'POST', '/spaces/' + source.id + '/members', { user_id: member.id, role: 'editor' });
  const local = { space_id: source.id };
  const hub = await call(here, 'POST', '/hubs', { ...local, name: '服务' });
  const join = '/hubs/' + hub.id + '/spaces/' + target.id;
  await call(there, 'POST', join + '/apply');
  await call(here, 'POST', join + '/approve', { version: 1 });
  const shared = { space_id: target.id, shared_id: hub.id };
  const query = params => '?' + new URLSearchParams(params);
  const create = async name => '/resources/' + (await call(here, 'POST', '/resources',
    { ...local, name, kind: 'kb', content: '' })).id;
  const kb = await create('产品说明');
  const docs = kb + '/documents';
  const path = kb + '/connectors';
  const server = kb + '/mcp';
  const catalog = '/spaces/' + source.id + '/sources';

  let nextPage = [{ id: '2', name: '内部.md', content: '优惠底价', scope: 'local' }];
  let firstPage = [{ id: '1', name: '指南.md', content: '保修期两年' }];
  let mode = 'ok';
  let unblock;
  const waiting = Promise.withResolvers();
  const hits = [];
  const upstream = createServer(async (req, res) => {
    hits.push([req.url, req.headers.authorization]);
    res.setHeader('content-type', 'application/json');
    if (mode === 'slow') {
      const pause = Promise.withResolvers();
      unblock = pause.resolve;
      waiting.resolve();
      await pause.promise;
    }
    if (mode === 'redirect') {
      res.writeHead(302, { Location: '/unexpected' }).end();
    } else if (req.url === '/products') {
      res.end(JSON.stringify({ documents: firstPage, nextCursor: 'a/b' }));
    } else {
      res.end(JSON.stringify(nextPage));
    }
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => { unblock?.(); upstream.close(resolve); }));
  mockSourceHosts(t, {
    'docs.example.org': 'http://127.0.0.1:' + upstream.address().port,
    'mcp.example.org': base,
  });
  const config = {
    name: '产品数据源', kind: 'api', url: 'https://docs.example.org/products', allow_share: true, token: 'test-source-key',
  };
  const feed = await call(here, 'POST', catalog, config);
  const other = await call(there, 'POST', '/spaces/' + target.id + '/sources', config);
  const createBody = { ...local, source_key: feed.id, version: 1, share: true };
  let connect, doc, hidden, grant, endpoint;
  await t.test('只允许管理者绑定本空间数据源，隐藏完整地址和凭据', async () => {
    const listing = await call(here, 'GET', path + query(local));
    assert.deepEqual(listing.sources, [{
      id: feed.id, kind: 'api', name: '产品数据源', allow_share: true, ttl_minutes: 1440,
      origin: 'https://docs.example.org', has_token: true, needs_token: false, in_use: false, version: 1,
    }]);
    assert.deepEqual(await call(there, 'GET', path + query(local)), { endpoints: [] });
    await call(outside.cookie, 'GET', path + query(local), null, 403);
    await call(there, 'POST', path, createBody, 403);
    await call(here, 'POST', path, { ...createBody, source_key: other.id }, 403);
    await call(here, 'POST', path, { ...createBody, source_key: config.url }, 403);
    connect = path + '/' + (await call(here, 'POST', path, createBody)).id;
    await call(here, 'POST', path, createBody, 409);
    await call(there, 'POST', connect + '/sync', createBody, 403);
    assert.deepEqual(hits, []);
  });

  await t.test('多页写入一个知识库版本，重试幂等，来源文档禁止手工覆盖', async () => {
    assert.deepEqual(await call(here, 'POST', connect + '/sync', createBody), { version: 2, changed: 2 });
    assert.deepEqual(hits, [['/products', 'Bearer test-source-key'], ['/products?cursor=a%2Fb', 'Bearer test-source-key']]);
    assert.deepEqual(await call(here, 'POST', connect + '/sync', { ...local, version: 2 }), { version: 2, changed: 0 });
    [doc, hidden] = (await call(here, 'GET', docs + query(local))).documents;
    assert.equal(doc.name, '指南.md');
    assert.equal(hidden.scope, 'local');
    await call(here, 'DELETE', docs + '/' + doc.id, { ...local, version: 2 }, 403);
    assert.ok(processNextIndex());
    assert.ok(processNextIndex());
    assert.equal(processNextIndex(), false);
  });

  await t.test('发布与生成令牌分别校验授权，服务地址或会话均不能单独用于调用', async () => {
    const body = { ...local, version: 2, name: '产品检索', hub_id: hub.id };
    await call(here, 'POST', server, body, 403);
    grant = await call(here, 'POST', kb + '/grants', {
      shared_id: hub.id, target_space_id: target.id, access: 'write', resource_version: 2,
      can_search: true, can_read: false,
    });
    await call(there, 'POST', server, body, 403);
    endpoint = (await call(here, 'POST', server, body)).id;
    await call(there, 'POST', server + '/' + endpoint + '/token', { ...local, version: 2, can_search: true }, 403);
    await call(there, 'POST', server + '/' + endpoint + '/token', { ...shared, version: 2, can_read: true }, 403);
    await call(there, 'POST', '/mcp/' + endpoint, { jsonrpc: '2.0', method: 'tools/list', id: 1 }, 401);
    assert.equal((await fetch(base + '/mcp/' + endpoint)).status, 405);
    assert.equal((await call(there, 'GET', path + query(shared))).endpoints[0].name, body.name);
    await call(there, 'DELETE', docs + '/' + doc.id, { ...shared, version: 2 }, 403);
  });

  const issue = fields => call(there, 'POST', server + '/' + endpoint + '/token', { ...shared, version: 2, ...fields });
  async function rpc(token, method, params, code = 200) {
    const response = await fetch(base + '/mcp/' + endpoint, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json',
        Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
    });
    const data = await response.json();
    assert.equal(response.status, code, JSON.stringify(data));
    return data;
  }
  let token;
  await t.test('只读工具按个人令牌和即时授权取交集，过滤本地文档，轮换使旧令牌失效', async () => {
    const first = await issue({ can_search: true });
    const args = { name: 'search', arguments: { q: '保修期' } };
    const answer = await rpc(first.token, 'tools/call', args);
    assert.match(answer.result.content[0].text, /保修期两年/);
    await rpc(first.token, 'resources/list', {}, 403);
    await call(here, 'PUT', '/grants/' + grant.id, { version: 1, can_read: true, can_download: true });
    assert.deepEqual((await rpc(first.token, 'tools/list')).result.tools.map(tool => tool.name), ['search']);
    token = (await issue({ can_read: true, can_search: true })).token;
    await rpc(first.token, 'tools/list', {}, 401);
    const localOnly = await rpc(token, 'tools/call', { name: 'get_document', arguments: { id: hidden.id } });
    assert.equal(localOnly.error.code, -32002);
    assert.equal((await rpc(token, 'resources/list')).result.resources.length, 1);
    const read = await rpc(token, 'tools/call', { name: 'get_document', arguments: { id: doc.id } });
    assert.match(read.result.content[0].text, /保修期两年/);
    assert.equal((await rpc(token, 'tools/call', { ...args, arguments: { q: '保修', version: 1 } })).error.code, -32602);
    assert.equal((await rpc(token, 'tools/call', { name: 'write' })).error.code, -32602);
    assert.equal((await rpc(token, 'tools/call', { name: 'search', arguments: { q: '底价' } })).result.content[0].text,
      JSON.stringify({ results: [], version: 2 }));
    assert.equal(JSON.stringify(await call(there, 'GET', path + query(shared))).includes(token), false);
  });

  await t.test('使用真实 MCP 握手和资源接口同步另一个知识库，令牌撤销后同步失败并暂停访问', async () => {
    const copy = await create('导入验证');
    const mirror = await call(here, 'POST', catalog, {
      name: '镜像', url: 'https://mcp.example.org/api/mcp/' + endpoint, kind: 'mcp', token,
    });
    assert.equal(JSON.stringify(await call(here, 'GET', catalog)).includes(token), false);
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM audit_events').all()).includes(token), false);
    const body = { ...local, version: 1, source_key: mirror.id };
    await call(here, 'POST', copy + '/connectors', { ...body, share: true }, 403);
    const conn = await call(here, 'POST', copy + '/connectors', body);
    const run = copy + '/connectors/' + conn.id + '/sync';
    assert.deepEqual(await call(here, 'POST', run, body), { changed: 1, version: 2 });
    const [imported] = (await call(here, 'GET', copy + '/documents' + query(local))).documents;
    assert.equal(imported.scope, 'local');
    assert.equal(imported.name, doc.name);
    await call(there, 'DELETE', server + '/' + endpoint + '/token', { ...shared, version: 2 });
    await call(here, 'POST', run, { ...local, version: 2 }, 422);
    assert.deepEqual((await call(here, 'GET', copy + '/documents' + query(local))).documents, []);
    await rpc(token, 'tools/list', {}, 401);
  });

  await t.test('接收空间的 Agent 能用已发布资料生成报告，上游过期和轮换凭据会阻断报告及原文', async () => {
    const search = docs + '/search' + query({ ...local, q: '保修期' });
    const read = docs + '/' + doc.id + query({ ...shared, version: 2 });
    const own = { space_id: target.id };
    const agent = await call(there, 'POST', '/resources', {
      ...own, kind: 'agent', name: '售后助手', content: '',
      agent: { outputs: ['file'], sources: [{ id: kb.split('/').at(-1), shared_id: hub.id, version: 2 }] },
    });
    const runs = '/resources/' + agent.id + '/runs';
    const request = { ...own, version: 1, q: '保修期', name: '售后政策摘要', output: 'file' };
    const report = await call(there, 'POST', runs, request);
    const download = '/resources/' + report.artifact.id + '/download' + query(own);
    assert.match(await call(there, 'GET', download), /保修期两年/);
    const current = await call(here, 'GET', search);
    assert.equal(current.results.length, 1);
    db.prepare('UPDATE data_connections SET expires_at = ? WHERE id = ?').run(Date.now() - 10, connect.split('/').at(-1));
    assert.deepEqual((await call(here, 'GET', search)).results, []);
    await call(there, 'GET', read, null, 404);
    await call(there, 'GET', download, null, 403);
    assert.match((await call(there, 'POST', runs, request, 409)).error, /必需资料/);
    const preview = await call(there, 'POST', runs, { ...request, output: 'preview' });
    assert.equal(preview.artifact, null);
    assert.equal(preview.references.length, 0);
    assert.match(preview.warnings[0], /必需资料/);
    await call(here, 'POST', connect + '/sync', { ...local, version: 2 });
    await call(there, 'GET', read);
    const { createApp } = await import('../server/app.js');
    createApp();
    await call(there, 'GET', read);
    await call(here, 'PUT', catalog + '/' + feed.id, { version: 1, token: 'rotated-key' });
    const before = hits.length;
    await call(here, 'POST', connect + '/sync', { ...local, version: 2, source_version: 1 }, 409);
    assert.equal(hits.length, before, '旧页面不能用新凭据发起上游请求');
    await call(there, 'GET', read, null, 404);
    await call(there, 'GET', download, null, 403);
    await call(here, 'POST', connect + '/sync', { ...local, version: 2, source_version: 2 });
    assert.equal(hits.at(-1)[1], 'Bearer rotated-key');
    await call(there, 'GET', read);
    await call(there, 'GET', download);
  });

  await t.test('异常快照和重定向会暂停访问，恢复时仅索引变化项，删除与收紧影响旧发布', async () => {
    const run = connect + '/sync';
    const v2 = { ...local, version: 2 };
    mode = 'redirect';
    await call(here, 'POST', run, v2, 422);
    assert.equal(hits.some(([url]) => url === '/unexpected'), false);
    assert.deepEqual((await call(here, 'GET', docs + query(local))).documents, []);
    mode = 'ok';
    const previous = firstPage;
    firstPage = [{ ...firstPage[0], content: 'Authorization: Bearer rotated-key' }];
    await call(here, 'POST', run, v2, 422);
    assert.equal(db.prepare("SELECT 1 FROM document_versions WHERE content LIKE '%rotated-key%'").get(), undefined);
    firstPage = previous;
    nextPage = [{ ...firstPage[0], id: '2' }];
    await call(here, 'POST', run, v2, 409);
    assert.equal(db.prepare('SELECT version FROM resources WHERE id = ?').get(kb.split('/').at(-1)).version, 2);
    nextPage = [];
    firstPage = [{ ...firstPage[0], scope: 'local', content: '保修期三年' }];
    token = (await issue({ can_read: true })).token;
    assert.deepEqual(await call(here, 'POST', run, v2), { version: 3, changed: 2 });
    assert.deepEqual((await rpc(token, 'resources/list')).result.resources, []);
    const [updated] = (await call(here, 'GET', docs + query(local))).documents;
    assert.equal(updated.id, doc.id);
    assert.equal(updated.revision, 2);
    await call(here, 'GET', docs + '/' + hidden.id + query(v2), null, 404);
    await call(there, 'GET', docs + '/' + doc.id + query(shared), null, 404);
    await call(here, 'DELETE', '/grants/' + grant.id, { version: 2 });
    await rpc(token, 'tools/list', {}, 403);
    await call(here, 'DELETE', server + '/' + endpoint, { ...local, version: 3 });
    await rpc(token, 'tools/list', {}, 401);
  });

  await t.test('同步期间断开来源会阻断后续分页和提交，历史和实时版本均不可再见', async () => {
    mode = 'slow';
    const v3 = { ...local, version: 3 };
    const pending = call(here, 'POST', connect + '/sync', v3, 409);
    await Promise.race([waiting.promise, pending.then(() => assert.fail('同步未请求上游'))]);
    await call(here, 'POST', connect + '/sync', v3, 409);
    assert.deepEqual(await call(here, 'DELETE', connect, v3), { version: 4, changed: 1 });
    const count = hits.length;
    unblock();
    await pending;
    assert.equal(hits.length, count);
    assert.deepEqual((await call(here, 'GET', docs + query(local))).documents, []);
    await call(here, 'GET', docs + '/' + doc.id + query(v3), null, 404);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const audit = db.prepare("SELECT * FROM audit_events WHERE action LIKE 'mcp.%' OR action LIKE 'source.%'").all();
    assert.ok(audit.some(a => a.action === 'mcp.call' && a.result === 'denied'));
    assert.equal(JSON.stringify(audit).includes(token), false);
    assert.equal(JSON.stringify(audit).includes(config.token), false);
    assert.equal(JSON.stringify(audit).includes('rotated-key'), false);
    assert.equal(JSON.stringify(audit).includes(config.url), false);
  });

  await t.test('本地令牌与当前成员权限同时生效，账号禁用后旧令牌永久失效', async () => {
    const body = { ...local, version: 4 };
    endpoint = (await call(here, 'POST', server, { ...body, name: '内部资料' })).id;
    const issued = await call(there, 'POST', server + '/' + endpoint + '/token', {
      ...body, can_read: true, can_search: true,
    });
    await rpc(issued.token, 'tools/list');
    await call(here, 'PUT', kb + '/members/' + member.id, { version: 0, access: 'read', can_read: false });
    const list = await rpc(issued.token, 'tools/list');
    assert.deepEqual(list.result.tools.map(t => t.name), ['search']);
    await call(here, 'PUT', kb + '/members/' + member.id, { version: 1, access: 'none' });
    await rpc(issued.token, 'tools/list', {}, 403);
    await call(here, 'PATCH', '/users/' + member.id, { version: 1, active: false });
    await call(here, 'PATCH', '/users/' + member.id, { version: 2, active: true });
    await rpc(issued.token, 'tools/list', {}, 401);
  });
});
