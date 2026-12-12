import assert from 'node:assert/strict';
import test from 'node:test';
import { button, fixture } from './fixture.js';
import { modelWorkspace } from './model.js';

test('群聊空闲复查不重传，临时断网及翻页保留输入，移出群后清除旧消息和草稿', { timeout: 35000 }, async t => {
  const { owner, admin, a, root, api, post } = await fixture(t);
  const group = await post(owner, root + '/chats', { name: '内部沟通', agent_ids: [], member_ids: [a.id] });
  const path = root + '/chats/' + group.id;
  for (let i = 1; i <= 51; i++) await post(owner, path + '/messages', { content: '内部记录第 ' + i + ' 份' });
  await admin.clock.install();
  await admin.goto('/');
  await button(admin, '群聊').click();
  const draft = admin.getByRole('textbox', { name: '发送群消息' });
  const latest = admin.getByText('内部记录第 51 份', { exact: true });
  await latest.waitFor();
  await draft.fill('保留我的输入');
  const refresh = async status => {
    const response = admin.waitForResponse(r => r.url().endsWith('/api' + path));
    await admin.clock.fastForward(4100);
    const result = await response;
    assert.equal(result.status(), status);
    if (status === 304) assert.match(result.request().headers()['if-none-match'], /^"[a-f0-9]{64}"$/);
    await result.finished();
  };
  await refresh(304);
  await button(admin, '查看更早消息').click();
  await admin.getByText('内部记录第 1 份', { exact: true }).waitFor();
  await button(admin, '返回最新消息').click();
  await latest.waitFor();
  assert.equal(await draft.inputValue(), '保留我的输入');
  await admin.route('**/api' + path, route => route.abort('failed'), { times: 1 });
  await admin.clock.fastForward(4200);
  await button(admin, '重试').waitFor();
  assert.equal(await draft.inputValue(), '保留我的输入');
  await post(owner, path + '/messages', { content: '断网后新增' });
  await button(admin, '重试').click();
  await admin.getByText('断网后新增').waitFor();
  assert.equal(await draft.inputValue(), '保留我的输入');
  await refresh(304);
  await api(owner, 'PUT', path, { version: 1, name: '内部沟通', agent_ids: [], member_ids: [] });
  await latest.waitFor({ state: 'visible' });
  await admin.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await latest.waitFor({ state: 'detached' });
  assert.equal(await draft.count(), 0);
  await api(owner, 'PUT', path, { version: 2, name: '内部沟通', agent_ids: [], member_ids: [a.id] });
  await admin.evaluate(() => window.dispatchEvent(new Event('focus')));
  await latest.waitFor();
  assert.equal(await draft.inputValue(), '');
});

test('引用来源失效后阻止降级为普通消息，恢复权限需主动重选引用', { timeout: 25000 }, async t => {
  const { owner, admin, root, a, api, post, local, kb } = await fixture(t);
  const agent = await post(owner, '/resources', { ...local, name: '保修政策', content: '', kind: 'agent',
    agent: { sources: [{ id: kb.id, version: 2 }] } });
  const room = await post(owner, root + '/chats', { name: '政策核实', member_ids: [a.id], agent_ids: [agent.id] });
  const path = root + '/chats/' + room.id;
  await post(owner, path + '/messages', { content: '保修', version: 1, agent_id: agent.id });
  await admin.goto('/');
  await button(admin, '群聊').click();
  await button(admin, '引用').last().click();
  const draft = admin.getByLabel('发送群消息');
  await draft.fill('涉及引用的补充说明');
  const send = button(admin, '发送');
  const update = async (version, access) => {
    await api(owner, 'PUT', '/resources/' + kb.id + '/members/' + a.id, { version, access });
    await admin.evaluate(() => window.dispatchEvent(new Event('focus')));
  };
  await update(0, 'none');
  await admin.getByRole('log').getByText(/没有权限|不可见|受限/).waitFor();
  assert.equal(await send.isDisabled(), true);
  await admin.getByText(/引用已失效/).waitFor();
  assert.equal(await draft.inputValue(), '涉及引用的补充说明');
  await draft.press('Control+Enter');
  await update(1, 'inherit');
  await admin.getByRole('log').getByText(/保修期两年/).first().waitFor();
  assert.equal(await send.isDisabled(), true);
  assert.equal((await api(owner, 'GET', path)).messages.length, 2);
  await button(admin, '引用').last().click();
  await send.click();
  await admin.getByRole('log').getByText('涉及引用的补充说明', { exact: true }).waitFor();
  const messages = (await api(owner, 'GET', path)).messages;
  assert.equal(messages.length, 3);
  assert.equal(messages[2].quote.id, messages[1].id);
});

test('群内调用授权撤销后取消模型与引用确认，同一版本恢复也需重新勾选', { timeout: 25000 }, async t => {
  const { owner, admin, root, a, api, post, local, kb, calls, base } = await modelWorkspace(t, () => '保修期两年 [1]');
  const agent = await post(owner, '/resources', { ...local, name: '政策问答', content: '', kind: 'agent',
    agent: { engine: 'model', sources: [{ id: kb.id, version: 2 }] } });
  const room = await post(owner, root + '/chats', { name: '政策核实', member_ids: [a.id], agent_ids: [agent.id] });
  const path = root + '/chats/' + room.id;
  const source = await post(owner, path + '/messages', { content: '仅用作群内引用' });
  await admin.goto(base);
  await button(admin, '群聊').click();
  await button(admin, '引用').click();
  await admin.getByLabel('发送方式').selectOption({ label: '@政策问答' });
  await admin.getByLabel('输入任务说明').fill('核对权益');
  await admin.getByLabel('检索关键词').fill('保修');
  const include = admin.getByLabel(/同时把引用的消息/);
  const consent = admin.getByLabel(/允许将本次任务/);
  await include.check();
  await consent.check();
  const change = async (version, allowed) => {
    await api(owner, 'PUT', path + '/access', { version, agent_id: agent.id, user_id: a.id, allowed });
    await admin.evaluate(() => window.dispatchEvent(new Event('focus')));
  };
  await change(1, false);
  await admin.getByText(/当前无法调用/).waitFor();
  for (const control of [include, consent]) {
    assert.equal(await control.isDisabled(), true);
    assert.equal(await control.isChecked(), false);
  }
  await change(2, true);
  await admin.getByText(/当前无法调用/).waitFor({ state: 'detached' });
  const run = button(admin, '发送并运行');
  assert.equal(await run.isDisabled(), true);
  assert.equal(await include.isChecked(), false);
  assert.equal(calls.length, 0);
  await consent.check();
  const sent = admin.waitForRequest(r => r.url().endsWith(path + '/messages'));
  await run.click();
  const body = (await sent).postDataJSON();
  assert.equal(body.chat_version, 3);
  assert.equal(body.reply_to, source.id);
  assert.equal(body.include_quote, undefined);
  await admin.getByRole('log').getByText(/保修期两年/).first().waitFor();
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /仅用作群内引用/);
});
