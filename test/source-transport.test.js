import assert from 'node:assert/strict';
import dns from 'node:dns';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import test from 'node:test';
import { promisify } from 'node:util';
import { mockSourceHosts } from './fixtures/source-hosts.js';

process.env.DB_PATH = ':memory:';
const { parseSourceUrl, fetchSource } = await import('../server/source-transport.js');

test('空间数据源只接受公网 HTTPS 地址，保留固定查询条件', () => {
  assert.equal(parseSourceUrl(' HTTPS://Feed.Example:443/docs?lang=zh ').href, 'https://feed.example/docs?lang=zh');
  assert.equal(parseSourceUrl('https://1.1.1.1').hostname, '1.1.1.1');
  assert.equal(parseSourceUrl('https://[2606:4700:4700::1111]').hostname, '[2606:4700:4700::1111]');
  for (const value of [
    null, {}, 'file:///docs', 'http://feed.example', 'https://user:secret@feed.example/', 'https://@feed.example/',
    'https://feed.example/#', 'https://feed.example/?%63ursor=last', 'https://feed.example/' + 'a'.repeat(2048),
    ...['localhost', 'foo.localhost.', 'server.local', 'metadata.google.internal', 'intranet', '127.1', '0x7f000001',
      '0.0.0.0', '10.0.0.1', '100.64.0.1', '169.254.169.254', '172.31.0.1', '192.168.0.1', '203.0.113.1',
      '224.0.0.1', '[::]', '[::1]', '[::ffff:192.168.0.1]', '[64:ff9b::7f00:1]', '[fc00::1]', '[fe80::1]',
      '[2002:7f00:1::]', '[2001:db8::1]'].map(host => 'https://' + host + '/feed'),
  ]) assert.throws(() => parseSourceUrl(value), { status: 400 }, String(value));
});

test('连接时仅使用校验过的 DNS 答案，每次请求重新检查，拒绝混入私网地址', async t => {
  const records = [{ address: '1.1.1.1', family: 4 }];
  const resolver = t.mock.method(dns, 'lookup', (host, options, done) => {
    assert.equal(host, 'feed.example');
    assert.equal(options.all, true);
    process.nextTick(done, null, records);
  });
  const request = t.mock.method(https, 'request', (url, options) => {
    assert.equal(options.agent, false);
    throw new Error('没有实际网络请求');
  });
  await assert.rejects(fetchSource('https://[::1]/', {}), { status: 400 });
  await assert.rejects(fetchSource('http://feed.example/', {}), { status: 400 });
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(fetchSource('https://feed.example', {}), /没有实际网络请求/);
  const lookup = promisify(request.mock.calls[0].arguments[1].lookup);
  assert.deepEqual(await lookup('feed.example', { all: true }), records);
  assert.equal(await lookup('feed.example', {}), '1.1.1.1');
  records.push({ address: '::ffff:127.0.0.1', family: 6 });
  await assert.rejects(lookup('feed.example', { all: true }), /公网/);
  await assert.rejects(lookup('feed.example', {}), /公网/);
  request.mock.restore();
  records.splice(0, records.length, { address: '127.0.0.1', family: 4 });
  await assert.rejects(fetchSource('https://feed.example/', { signal: AbortSignal.timeout(2000) }), /公网/);
  assert.equal(resolver.mock.callCount(), 5);
});

test('保留 API 分页及 MCP 流式响应，拒绝转发凭据到重定向目标', async t => {
  const hits = [];
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    hits.push([req.url, req.method, req.headers.authorization, body]);
    if (req.url === '/redirect') return res.writeHead(307, { location: '/unexpected' }).end();
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'session' });
      res.write('data: 1\n\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  mockSourceHosts(t, { 'feed.example': 'http://127.0.0.1:' + upstream.address().port });
  const headers = { Authorization: 'Bearer demo' };
  const signal = AbortSignal.timeout(3000);
  const reply = await fetchSource(new URL('https://feed.example/?cursor=1'), { headers, signal });
  assert.deepEqual(await reply.json(), []);
  const stream = await fetchSource('https://feed.example/events', { headers, signal, method: 'POST', body: '{}' });
  assert.equal(stream.headers.get('mcp-session-id'), 'session');
  for await (const chunk of stream.body) {
    assert.equal(new TextDecoder().decode(chunk), 'data: 1\n\n');
    break;
  }
  await assert.rejects(fetchSource('https://feed.example/redirect', { headers, signal }), { status: 422 });
  assert.deepEqual(hits, [
    ['/?cursor=1', 'GET', 'Bearer demo', ''], ['/events', 'POST', 'Bearer demo', '{}'],
    ['/redirect', 'GET', 'Bearer demo', ''],
  ]);
});
