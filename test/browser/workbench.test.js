import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fixture, button, focus } from './fixture.js';

async function open(page) {
  await page.goto('/');
  if (page.viewportSize().width <= 820) await button(page, '打开导航').click();
  await button(page, '工作台').click();
  await page.getByRole('region', { name: '我的待办' }).waitFor();
}

test('工作台核对更新、手动重新编排、跨账号运行与验收，提醒和最近资源随权限刷新', { timeout: 50000 }, async t => {
  const { owner, admin, a, b, local, root, post, api, kb, docs } = await fixture(t);
  const helper = await post(owner, '/resources', { ...local, kind: 'agent', name: '售后条款助手', content: '核实保修范围',
    agent: { sources: [{ id: kb.id, version: 2 }], outputs: ['file'] } });
  const run = '/resources/' + helper.id + '/runs';
  await post(owner, run, { ...local, version: 1, q: '保修期', output: 'file', name: '保修政策简报' });
  const chat = await post(owner, root + '/chats', { name: '售后复核群', member_ids: [a.id], agent_ids: [helper.id] });
  const path = root + '/chats/' + chat.id;
  const message = await post(owner, path + '/messages', { content: '核实样机政策' });
  await post(owner, path + '/tasks', { chat_version: 1, source_id: message.id, assignee_id: a.id, reviewer_id: b.id, title: '核实样机保修',
    steps: [{ agent_id: helper.id, version: 1, task: '整理样机政策', q: '样机' }] });
  await post(owner, docs, { ...local, version: 2, name: '样机说明.md', content: '样机保修三个月。' });
  while ((await api(owner, 'GET', docs + '?' + new URLSearchParams(local))).documents.some(doc => doc.status === 'queued')) {
    await wait(50, null, { signal: t.signal });
  }
  const source = await post(owner, root + '/sources', { name: '产品政策接口', kind: 'api', url: 'https://docs.example.org/data' });
  await post(owner, '/resources/' + kb.id + '/connectors', { ...local, version: 3, source_key: source.id });
  await open(owner);
  await owner.getByRole('region', { name: '最近使用' }).getByText('保修政策简报').waitFor();
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/workbench.png' });
  await owner.getByText('核对版本', { exact: true }).click();
  const compare = owner.getByRole('dialog', { name: '核对知识库版本' });
  await compare.getByText('文档变更 · 1').click();
  await compare.getByText(/样机说明.md/).waitFor();
  await compare.getByText(/保存后需重新编排/).click();
  await compare.getByText(/售后复核群 · 核实样机保修/).waitFor();
  await compare.getByRole('checkbox').uncheck();
  assert.ok(await button(compare, '保存为 v2').isDisabled());
  await compare.getByRole('checkbox').check();
  await compare.getByLabel('试问关键词').fill('样机');
  await button(compare, '试问所选版本').click();
  await compare.getByText(/样机保修三个月/).waitFor();
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/rebind.png' });
  await button(compare, '保存为 v2').click();
  await button(owner, '确认保存新版本').click();
  await compare.waitFor({ state: 'detached' });
  const notices = owner.getByRole('region', { name: '工作提醒' });
  await notices.getByText('重新编排').click();
  const task = owner.getByRole('dialog');
  await task.getByText('Agent 已更新，请重新编排').waitFor();
  await button(task, '重新编排').click();
  assert.ok(await button(task, '重置进度并保存').isDisabled());
  await button(task, '改用 v2 · 本地摘录').click();
  await button(task, '重置进度并保存').click();
  await task.waitFor({ state: 'detached' });
  await notices.getByText('重新编排').waitFor({ state: 'detached' });
  assert.equal((await api(owner, 'GET', path)).tasks[0].steps[0].version, 2);
  await admin.setViewportSize({ width: 390, height: 844 });
  await open(admin);
  assert.equal(await admin.getByText('产品政策接口').count(), 0);
  assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  if (process.env.BROWSER_SCREENS) await admin.screenshot({ path: 'output/playwright/workbench-mobile.png' });
  await admin.getByText('核实样机保修', { exact: true }).click();
  await button(admin, '运行第 1 步').click();
  await button(admin, '执行本步骤').click();
  await admin.getByRole('dialog').waitFor({ state: 'detached' });
  await focus(owner);
  await owner.getByText('待我验收', { exact: true }).click();
  await task.getByText('样机保修三个月。', { exact: true }).waitFor();
  await button(task, '验收通过').click();
  await button(task, '确认通过').click();
  await task.waitFor({ state: 'detached' });
  assert.equal((await api(owner, 'GET', path)).tasks[0].status, 'done');
  await notices.getByText('管理同步').click();
  await owner.getByRole('heading', { name: '知识库同步' }).waitFor();
  await button(owner, '立即同步').waitFor();
  await focus(admin);
  await admin.getByRole('region', { name: '最近使用' }).getByText('售后条款助手').waitFor();
  await api(owner, 'PUT', '/resources/' + helper.id + '/members/' + a.id, { version: 0, access: 'none' });
  await admin.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await admin.getByText('售后条款助手').waitFor({ state: 'detached' });
});
