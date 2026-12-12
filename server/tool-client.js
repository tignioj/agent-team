import { protocols, readResponse } from './source-client.js';
import { fail } from './core.js';

// One bounded call to an operator-selected API or MCP tools/call method.
// Authentication, redirects and session negotiation stay outside the model.
export async function invokeTool(tool, args, key, authorize, dispatched) {
  const { url, tokenEnv, descriptor: { kind } } = tool;
  const secret = tokenEnv && process.env[tokenEnv];
  if (tokenEnv && !secret) fail(424, '工具凭据尚未配置');
  const signal = AbortSignal.timeout(12000);
  const budget = { left: 65536 };
  const headers = { 'Content-Type': 'application/json',
    Accept: kind === 'mcp' ? 'application/json, text/event-stream' : 'application/json' };
  if (secret) headers.Authorization = 'Bearer ' + secret;
  async function send(message, actual = false) {
    authorize();
    if (actual) dispatched();
    try {
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal, body: JSON.stringify(message),
        headers: actual ? { ...headers, 'Idempotency-Key': key } : headers,
      });
      if (!response.ok || message.method === 'notifications/initialized' ||
          (actual && response.status === 204 && tool.descriptor.mode === 'write')) {
        await response.body?.cancel();
        if (!response.ok) throw new Error();
        return null;
      }
      if (message.method === 'initialize') {
        const session = response.headers.get('mcp-session-id');
        if (session && /^[!-~]{1,256}$/.test(session)) headers['Mcp-Session-Id'] = session;
      }
      const body = await readResponse(response, budget, message.id);
      if (kind === 'api') return body;
      if (body?.jsonrpc !== '2.0' || body.id !== message.id || body.error || !body.result) throw new Error();
      return body.result;
    } catch { fail(424, '调用工具失败或响应格式无效，请核对服务状态'); }
  }
  let value;
  if (kind === 'mcp') {
    const init = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: protocols[0], capabilities: {}, clientInfo: { name: 'agent-team', version: '1.0' },
    } });
    if (!protocols.includes(init?.protocolVersion) || !init?.capabilities?.tools) fail(424, 'MCP 服务未提供所需工具能力');
    headers['MCP-Protocol-Version'] = init.protocolVersion;
    await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const result = await send({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: tool.operation, arguments: args } }, true);
    if (result?.isError || !Array.isArray(result?.content) ||
      result.content.some(item => item?.type !== 'text' || typeof item.text !== 'string')) fail(424, 'MCP 未返回有效的文本结果');
    value = result.content.map(item => item.text).join('\n');
  } else {
    const response = await send({ arguments: args }, true);
    if (response === null && tool.descriptor.mode === 'write') return '';
    if (!response || !Object.hasOwn(response, 'result') || response.error) fail(424, 'API 返回的业务结果无效');
    value = typeof response.result === 'string' ? response.result : JSON.stringify(response.result, null, 2);
  }
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') ||
    Buffer.byteLength(value) > 32768 || (secret && value.includes(secret))) fail(424, '工具结果无法安全显示');
  return value;
}
