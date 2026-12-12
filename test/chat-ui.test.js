import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('群聊按角色和调用权限展示消息与操作', async t => {
  const vite = await createServer({
    root: 'client', configFile: false, logLevel: 'error',
    server: { middlewareMode: true, watch: null, hmr: false }, optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { default: Chats, ChatMessage, ChatComposer } = await vite.ssrLoadModule('/Chats.jsx');
  const render = (component, props) => renderToStaticMarkup(createElement(component, props));
  const home = role => render(Chats, { space: { id: 'space', role }, data: { user: { id: 'me' } } });
  assert.match(home('editor'), /新建群聊/);
  assert.doesNotMatch(home('viewer'), /新建群聊/);

  const room = { agents: [
    { id: 'a', version: 2, name: '销售助手', can_run: true },
    { id: 'b', version: 1, name: '市场助手', can_run: false },
  ] };
  const composer = render(ChatComposer, { room });
  assert.match(composer, /<option value="a\/2">@销售助手<\/option>/);
  assert.match(composer, /<option [^>]*disabled=""[^>]*>@市场助手（不可调用）<\/option>/);
  assert.match(composer, /发送群消息/);
  assert.doesNotMatch(composer, /沙箱执行/);

  const message = { id: 1, name: '我', user_id: 'me', created_at: '2026-12-12T02:00:00.000Z', content: '<img src=x>' };
  const entry = values => render(ChatMessage, { me: 'me', message: { ...message, ...values } });
  const mine = entry({ target_name: '销售助手' });
  assert.match(mine, /chat-message mine/);
  assert.match(mine, /@销售助手/);
  assert.match(mine, /&lt;img src=x&gt;/);
  const answer = entry({ agent_id: 'a', name: '销售助手', content: '**本季度销售额**' });
  assert.doesNotMatch(answer, /chat-message mine/);
  assert.match(answer, /<strong>本季度销售额<\/strong>/);
  assert.match(entry({ agent_id: 'a', use_sandbox: true }), /<pre>&lt;img src=x&gt;<\/pre>/);
  const hidden = entry({ restricted: true, agent_id: null, use_sandbox: true });
  assert.match(hidden, /没有权限查看/);
  assert.doesNotMatch(hidden, /img src=x|chat-message mine/);
});
