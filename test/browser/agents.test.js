import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, button } from './fixture.js';

test('个人会话仅主动保存，附件可查，恢复历史、沿用关键词和撤权清除', { timeout: 35000 }, async t => {
  const { owner, admin, post, local, api, kb, a } = await fixture(t);
  await post(owner, '/resources', { ...local, name: '问答助手', content: '', kind: 'agent',
    agent: { sources: [{ id: kb.id, version: 2 }], outputs: ['file'], search_mode: 'hybrid' } });
  async function open() {
    await admin.goto('/');
    await button(admin, '查看 问答助手').click();
  }
  await open();
  const select = admin.getByLabel('选择个人对话');
  await button(admin, '新建对话').click();
  await admin.getByLabel('对话名称').fill('客户服务');
  await button(admin, '创建对话').click();
  await admin.getByText('此对话尚无记录。').waitFor();
  const threadId = await select.inputValue();
  assert.ok(threadId);
  assert.equal(await admin.getByLabel('输出方式').count(), 0);
  await button(admin, '记忆').click();
  await button(admin, '添加记忆').click();
  await admin.getByLabel('记忆名称').fill('补充约定');
  await admin.getByLabel('记忆内容').fill('保修期电话回访');
  await button(admin, '保存记忆').click();
  await admin.getByLabel(/补充约定/).check();
  await button(admin, '完成选择').click();
  await admin.getByLabel('添加临时附件').setInputFiles({ name: '记录.txt', mimeType: 'text/plain', buffer: Buffer.from('保修期联络人') });
  await admin.getByText(/记录.txt · 核对附件/).waitFor();
  const question = admin.getByLabel('检索关键词');
  await question.fill('保修期');
  await button(admin.locator('form.agent-run'), '运行 Agent').click();
  await admin.getByText('保修期联络人', { exact: true }).waitFor();
  await admin.getByText(/补充约定 · 个人记忆/).waitFor();
  await open();
  await select.selectOption(threadId);
  await admin.getByText('保修期电话回访', { exact: true }).waitFor();
  await question.fill('继续');
  await button(admin.locator('form.agent-run'), '运行 Agent').click();
  await admin.getByText('第 2 轮 · 继续').waitFor();
  await button(admin, '定位原文').click();
  assert.equal(await admin.getByRole('dialog').locator('mark').innerText(), '保修期');
  await api(owner, 'PUT', '/resources/' + kb.id + '/members/' + a.id, { version: 0, access: 'none' });
  await admin.evaluate(() => window.dispatchEvent(new Event('focus')));
  await admin.getByRole('dialog').waitFor({ state: 'detached' });
  assert.doesNotMatch(await admin.locator('body').innerText(), /保修期电话回访|保修期联络人/);
});

test('临时预览在仅撤销原文时也会关闭，离开 Agent 后可清理本人对话', { timeout: 32000 }, async t => {
  const { owner, admin, a, local, post, api, kb } = await fixture(t);
  const agent = await post(owner, '/resources', { ...local, name: '查询助手', content: '', kind: 'agent',
    agent: { sources: [{ id: kb.id, version: 2 }], outputs: [] } });
  await post(admin, '/resources/' + agent.id + '/conversations', { ...local, title: '我的演练', version: 1 });
  await admin.goto('/');
  await button(admin, '查看 查询助手').click();
  await admin.getByLabel('检索关键词').fill('保修期');
  await button(admin.locator('form.agent-run'), '运行 Agent').click();
  await button(admin, '定位原文').click();
  await admin.getByRole('dialog').locator('mark').waitFor();
  await api(owner, 'PUT', '/resources/' + kb.id + '/members/' + a.id, { version: 0, access: 'read', can_search: true, can_read: false });
  await admin.evaluate(() => window.dispatchEvent(new Event('focus')));
  await admin.getByRole('dialog').waitFor({ state: 'detached' });
  await admin.getByText(/已关闭预览/).waitFor();
  await button(admin, '企业成员').click();
  await button(admin, '个人对话与记忆').click();
  await button(admin, '删除 我的演练').click();
  await button(admin, '确认删除').click();
  await admin.getByText('暂无个人记录').waitFor();
});
