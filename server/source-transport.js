import dns from 'node:dns';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { fail } from './core.js';

// Restrict IPv6 to global unicast, excluding special assignments and tunnels.
// This also rejects mapped IPv4 and translation prefixes.
const unicast6 = new BlockList();
unicast6.addSubnet('2000::', 3, 'ipv6');
const reserved = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) reserved.addSubnet(address, prefix, isIP(address) === 6 ? 'ipv6' : 'ipv4');
reserved.addAddress('168.63.129.16'); // Azure platform virtual IP

function publicAddress(address) {
  if (isIP(address) === 4) return !reserved.check(address);
  return isIP(address) === 6 && unicast6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

function target(value, paged) {
  const text = typeof value === 'string' ? value.trim() : '';
  const url = URL.parse(text);
  if (!url || (!paged && Math.max(text.length, url.href.length) > 2048) || !/^https:\/\/[^/?#@]+(?:[/?]|$)/i.test(text)
    || /[\\#\x00-\x1f\x7f]/.test(text) || url.port === '0'
    || (!paged && url.searchParams.has('cursor'))) {
    fail(400, '请填写公网 HTTPS 地址，不含用户名、密码、片段或 cursor 参数');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host) ? !publicAddress(host) : !host.includes('.') || host.split('.').includes('')
    || /\.(localhost|local|internal|home\.arpa)$/.test(host)) fail(400, '数据源只允许公网地址');
  return url;
}

export function parseSourceUrl(value) {
  return target(value, false);
}

// Validate the addresses handed directly to the socket. A separate DNS check
// before a normal fetch would allow a second lookup to return a private IP.
function lookup(host, options, done) {
  dns.lookup(host, { ...options, all: true }, (err, records) => {
    if (err) return done(err);
    if (!records.length || records.some(record => !publicAddress(record.address))) {
      return done(new Error('数据源只允许公网地址'));
    }
    if (options.all) done(null, records);
    else done(null, records[0].address, records[0].family);
  });
}

export async function fetchSource(input, { headers, signal, method, body }) {
  // Literal IPs skip lookup, so check the target on each request as well.
  const url = target(input instanceof URL ? input.href : input, true);
  const reply = await new Promise((resolve, reject) => {
    const request = https.request(url, {
      agent: false, lookup, headers: { 'Accept-Encoding': 'identity', ...headers }, method, signal,
    }, resolve);
    request.on('error', reject);
    request.end(body);
  });
  const status = reply.statusCode;
  if (status < 200 || status >= 600 || (status >= 300 && status < 400)) {
    reply.destroy();
    fail(422, '数据源响应无效或请求重定向');
  }
  const empty = status === 204 || status === 205;
  if (empty) reply.resume();
  return new Response(empty ? null : Readable.toWeb(reply), { headers: reply.headers, status });
}
