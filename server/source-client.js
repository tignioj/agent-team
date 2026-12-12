import { digest, fail } from './core.js';

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26'];
export { protocols };

// URLs, credential references and the allowed destination space are configured
// by the operator. Never accept a URL or redirect from a user or a source page.
export function catalog(spaceId) {
  let sources;
  try { sources = JSON.parse(process.env.CONNECTOR_SOURCES || '[]'); } catch {}
  if (!Array.isArray(sources)) return [];
  const entries = [];
  for (const entry of sources) {
    if (entry?.space_id !== spaceId || typeof entry.id !== 'string' || !/^[\w.-]{1,64}$/.test(entry.id)
      || !['api', 'mcp'].includes(entry.kind) || typeof entry.url !== 'string') continue;
    const url = URL.parse(entry.url);
    const ttl = entry.ttl_minutes ?? 1440;
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url?.hostname);
    if (!url || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
      || url.username || url.password || url.hash || url.searchParams.has('cursor')
      || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 10080) continue;
    if (entry.token_env !== undefined && (typeof entry.token_env !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(entry.token_env))) continue;
    const ref = digest(JSON.stringify([entry.kind, url.href, entry.token_env, entry.allow_share === true, ttl]));
    entries.push({
      id: entry.id, name: typeof entry.name === 'string' ? entry.name.slice(0, 80) : entry.id,
      kind: entry.kind, url, ref, ttl, tokenEnv: entry.token_env, allow_share: entry.allow_share === true,
    });
  }
  return entries.filter(item => entries.filter(s => s.id === item.id).length === 1);
}

const invalid = () => fail(422, '数据源响应不符合约定，请检查文档格式、分页或 MCP 协议');
const tooLarge = () => fail(422, '单次同步最多 32 份文档、8 页、4 MiB 响应');

export async function readResponse(response, budget, requestId) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const events = type === 'text/event-stream' && requestId !== undefined;
  if (!response.body || (!events && type !== 'application/json')) {
    await response.body?.cancel();
    invalid();
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  for await (const bytes of response.body) {
    budget.left -= bytes.length;
    if (budget.left < 0) tooLarge();
    text += decoder.decode(bytes, { stream: true });
    if (!events) continue;
    // Stop at the matching JSON-RPC response even when the SSE stream stays open.
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(text))) {
      const block = text.slice(0, separator.index);
      text = text.slice(separator.index + separator[0].length);
      const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
      if (data.trim()) {
        const message = JSON.parse(data);
        if (message?.id === requestId) return message;
      }
    }
  }
  if (events) invalid();
  return JSON.parse(text + decoder.decode());
}

export async function fetchSnapshot(source, authorize) {
  const budget = { left: 4 * 1024 * 1024 };
  const signal = AbortSignal.timeout(15_000);
  const headers = { Accept: 'application/json' };
  if (source.tokenEnv) {
    const secret = process.env[source.tokenEnv];
    if (!secret) fail(422, '数据源凭据未配置');
    headers.Authorization = 'Bearer ' + secret;
  }

  let session;
  async function send(url, message) {
    authorize();
    try {
      const response = await fetch(url, {
        headers, signal, redirect: 'error', method: message ? 'POST' : 'GET',
        body: message ? JSON.stringify(message) : undefined,
      });
      if (!response.ok) {
        await response.body?.cancel();
        fail(422, '数据源请求失败，HTTP ' + response.status);
      }
      if (message?.method === 'notifications/initialized') {
        await response.body?.cancel();
        return;
      }
      if (message?.method === 'initialize') session = response.headers.get('mcp-session-id');
      return await readResponse(response, budget, message?.id);
    } catch (error) {
      if (error.status === 422) throw error;
      fail(422, signal.aborted ? '同步超时' : '无法读取数据源，请检查连接和响应格式');
    }
  }

  let sequence = 0;
  async function rpc(method, params) {
    const id = ++sequence;
    const response = await send(source.url, { jsonrpc: '2.0', id, method, params });
    if (response?.jsonrpc !== '2.0' || response.id !== id || response.error || !response.result) invalid();
    return response.result;
  }

  const mcp = source.kind === 'mcp';
  if (mcp) {
    headers.Accept += ', text/event-stream';
    headers['Content-Type'] = 'application/json';
    const init = await rpc('initialize', {
      protocolVersion: protocols[0], capabilities: {}, clientInfo: { name: 'agent-team', version: '1.0' },
    });
    if (!protocols.includes(init.protocolVersion) || !init.capabilities?.resources) invalid();
    headers['MCP-Protocol-Version'] = init.protocolVersion;
    if (session) headers['Mcp-Session-Id'] = session;
    await send(source.url, { jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  const docs = [];
  let cursor;
  for (let page = 0; page < 8; page++) {
    const url = new URL(source.url);
    if (cursor) url.searchParams.set('cursor', cursor);
    const result = mcp ? await rpc('resources/list', { cursor }) : await send(url);
    const items = mcp ? result.resources : Array.isArray(result) ? result : result?.documents;
    if (!Array.isArray(items)) invalid();
    if (docs.length + items.length > 32) tooLarge();
    for (const item of items) {
      if (!item || typeof item.name !== 'string') invalid();
      if (!mcp) {
        // Only a fixed-scope feed is supported. Do not silently drop unknown ACL fields.
        if (Object.keys(item).some(k => !['id', 'name', 'content', 'scope'].includes(k))) invalid();
        docs.push(item);
        continue;
      }
      if (typeof item.uri !== 'string' || !item.uri || item.uri.length > 2048) invalid();
      const { contents } = await rpc('resources/read', { uri: item.uri });
      if (!Array.isArray(contents) || contents.length !== 1 || contents[0]?.uri !== item.uri ||
          typeof contents[0].text !== 'string') invalid();
      const name = /\.(md|markdown|txt)$/i.test(item.name) ? item.name : item.name + '.txt';
      docs.push({ id: item.uri, name, content: contents[0].text });
    }
    cursor = result.nextCursor;
    if (cursor == null) return docs;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 2048) invalid();
  }
  tooLarge();
}
