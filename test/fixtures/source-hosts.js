import http from 'node:http';
import https from 'node:https';

// Route the public URLs in the space catalog to real local HTTP fixtures.
export function mockSourceHosts(t, hosts) {
  t.mock.method(https, 'request', (url, { headers, signal, method }, callback) => {
    const target = new URL(hosts[url.hostname]);
    target.pathname = url.pathname;
    target.search = url.search;
    return http.request(target, { headers, signal, method }, callback);
  });
}
