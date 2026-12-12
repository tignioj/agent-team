import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { instance } from '../instance.js';
import { button, fixture } from './fixture.js';

async function screenshot(page, name) {
  if (process.env.BROWSER_SCREENS) await page.screenshot({ animations: 'disabled', path: 'output/playwright/' + name + '.png' });
}

// Deliberately no session cookies, API setup, seeded content or model provider.
test('首次使用全程通过界面注册、建空间、添加知识、创建问答助手并定位原文', { timeout: 40000 }, async t => {
  const start = await instance(t);
  const baseURL = await start();
  const browser = await chromium.launch();
  const page = await browser.newPage({ baseURL, viewport: { width: 1280, height: 840 } });
  page.setDefaultTimeout(7000);
  const errors = [], created = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.status() >= 400) errors.push([response.url(), response.status()]);
  });
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === baseURL + '/api/resources') created.push(request.postDataJSON());
  });
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []); });
  await page.goto('/');
  await button(page, '创建企业').click();
  await page.getByLabel('企业名称').fill('新手试用');
  await page.getByLabel('姓名').fill('李同学');
  await page.getByLabel('邮箱').fill('onboarding@example.test');
  await page.getByLabel('密码').fill('test-only-first-run');
  await button(page, '创建企业').click();
  await button(page, '新建空间').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('空间名称').fill('产品支持');
  await button(dialog, '创建空间').click();
  await page.getByText('从第一份资料开始').waitFor();
  await screenshot(page, 'first-library');
  await button(page, '新建 Agent').click();
  await dialog.getByText('先准备一份可检索的资料').waitFor();
  assert.ok(await button(dialog, '创建 Agent').isDisabled());
  await button(dialog, '先建知识库').click();
  await dialog.getByLabel('知识库名称').fill('产品手册');
  await button(dialog, '创建知识库').click();
  await page.getByText(/简介不会参与检索/).waitFor();
  await button(page, '新建文档').click();
  await dialog.getByLabel('文档名称').fill('售后.md');
  await dialog.getByLabel('文档正文').fill('购买凭证需要保留，样机保修期为三个月。');
  await button(dialog, '新建文档').click();
  const next = button(page, '用 v2 创建问答 Agent');
  await next.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await screenshot(page, 'first-index-mobile');
  await next.click();
  assert.equal(await dialog.getByLabel('资源名称').inputValue(), '产品手册问答');
  const binding = dialog.getByRole('checkbox', { name: /产品手册 · v2/ });
  assert.ok(await binding.isChecked());
  await binding.uncheck();
  await dialog.getByText(/请选择至少一个/).waitFor();
  assert.ok(await button(dialog, '创建 Agent').isDisabled());
  await binding.check();
  await button(dialog, '创建 Agent').click();
  await page.getByLabel('检索关键词').fill('保修期');
  await screenshot(page, 'first-question-mobile');
  await button(page.locator('form.agent-run'), '运行 Agent').click();
  await button(page, '定位原文').waitFor();
  const cite = page.getByRole('button', { name: /核对引用 1/ });
  await cite.scrollIntoViewIfNeeded();
  await screenshot(page, 'first-answer-mobile');
  await cite.click();
  assert.equal(await dialog.locator('mark').textContent(), '保修期');
  assert.match(await dialog.locator('pre').textContent(), /三个月/);
  assert.equal(created.length, 2);
  assert.equal(created[1].agent.engine, 'local');
  assert.equal(created[1].agent.sources.length, 1);
  assert.equal(created[1].agent.sources[0].version, 2);
  assert.equal(created[1].agent.sources[0].mode, 'search');
  assert.deepEqual(created[1].agent.outputs, []);
});

test('查看本地历史知识库可明确绑定所选版本，后续文档不会自动进入回答', { timeout: 30000 }, async t => {
  const { owner, post, docs, local } = await fixture(t);
  await post(owner, docs, { ...local, version: 2, name: '额外说明.md', content: '手册的后续调整' });
  await owner.goto('/');
  await button(owner, '查看 产品手册').click();
  await owner.getByLabel('查看知识库版本').selectOption('2');
  await button(owner, '用 v2 创建问答 Agent').click();
  const dialog = owner.getByRole('dialog');
  assert.ok(await dialog.getByRole('checkbox', { name: /产品手册 · v2/ }).isChecked());
  await button(dialog, '更新至 v3').waitFor();
  await button(dialog, '创建 Agent').click();
  await owner.getByText('产品手册 · v2 · 片段').waitFor();
  await owner.getByLabel('检索关键词').fill('后续调整');
  await button(owner.locator('form.agent-run'), '运行 Agent').click();
  await owner.locator('.agent-result').waitFor();
  assert.doesNotMatch(await owner.locator('.agent-result').textContent(), /额外说明/);
  assert.equal(await button(owner, '定位原文').count(), 0);
});

test('共享知识库试用在接收方建 Agent，仅检索授权沿原共享路径生效', { timeout: 30000 }, async t => {
  const { owner, admin, kb, local, post, api } = await fixture(t);
  const hub = await post(owner, '/hubs', { ...local, name: '跨团队问答' });
  const { id: team } = await post(admin, '/spaces', { name: '咨询团队' });
  const membership = '/hubs/' + hub.id + '/spaces/' + team;
  await post(admin, membership + '/apply', {});
  await post(owner, membership + '/approve', { version: 1 });
  const grant = await post(owner, '/resources/' + kb.id + '/grants', { shared_id: hub.id, target_space_id: team,
    resource_version: 2, access: 'read', can_read: false, can_search: true });
  await admin.goto('/');
  await button(admin, '切换空间').click();
  await button(admin, '咨询团队').click();
  await button(admin, '共享资源').click();
  await button(admin, '查看 产品手册').click();
  await button(admin, '用 v2 创建问答 Agent').click();
  const dialog = admin.getByRole('dialog');
  await dialog.getByText(/跨团队问答 \/ 产品团队/).waitFor();
  assert.ok(await dialog.getByRole('checkbox', { name: /产品手册 · v2/ }).isChecked());
  await button(dialog, '创建 Agent').click();
  await admin.getByText(/咨询团队 · Agent · v1/).waitFor();
  await admin.getByLabel('检索关键词').fill('保修期');
  await button(admin.locator('form.agent-run'), '运行 Agent').click();
  await admin.getByText('查看片段', { exact: true }).click();
  assert.match(await admin.locator('.citation-excerpt').textContent(), /保修期两年/);
  assert.equal(await button(admin, '定位原文').count(), 0);
  const reads = [];
  admin.on('request', req => { if (req.url().includes('/documents/')) reads.push(req.url()); });
  await button(admin, '核对引用 1 · 售后.md').click();
  await dialog.getByText('保修期两年。').waitFor();
  await dialog.getByText(/仅允许查看检索片段/).waitFor();
  assert.deepEqual(reads, [], '仅检索授权点击编号不得请求原文');
  await api(owner, 'DELETE', '/grants/' + grant.id, { version: 1 });
  await admin.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await admin.locator('.citation-excerpt').waitFor({ state: 'detached' });
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await admin.getByText(/保修期两年/).count(), 0);
});
