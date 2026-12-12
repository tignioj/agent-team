import assert from 'node:assert/strict';
import test from 'node:test';
import { button, fixture, focus } from './fixture.js';

test('空间管理员通过界面接入 API 与远程 MCP、绑定知识库、创建并停用托管服务', { timeout: 45000 }, async t => {
  const { admin, owner, a, api, root, kb, restart } = await fixture(t);
  const page = admin;
  const dialog = page.getByRole('dialog');
  const navigation = button(page.getByRole('navigation'), '数据源与 MCP');
  await page.goto('/');
  await button(page, '查看 产品手册').waitFor();
  assert.equal(await navigation.count(), 0, '企业管理员没有空间管理权限时不显示入口');
  await api(owner, 'PATCH', root + '/members/' + a.id, { role: 'admin', version: 2 });
  await focus(page);
  await navigation.click();

  async function add(action, name, path) {
    await button(page, action).click();
    await dialog.getByLabel('数据源名称').fill(name);
    await dialog.getByLabel('服务地址').fill('https://docs.example.org/' + path);
    await dialog.getByLabel(/Bearer 令牌/).fill('fixture-token');
    await dialog.getByLabel(/有效期/).fill('90');
    await button(dialog, '接入').click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText(name, { exact: true }).waitFor();
  }
  await add('接入 API', '政策订阅', 'policies');
  await add('接入 MCP Server', '远程手册', 'mcp');
  const row = page.locator('.list-item').filter({ hasText: '远程手册' });
  await button(row, '绑定知识库').click();
  assert.equal(await dialog.getByLabel('知识库').inputValue(), kb.id);
  assert.ok(await dialog.getByLabel('设为必需来源').isChecked());
  await button(dialog, '绑定').click();
  await button(page, '设为可选').click();
  await button(dialog, '设为可选').click();
  await button(page, '设为必需').waitFor();
  await button(page, '定时同步').click();
  await dialog.getByLabel(/同步间隔/).fill('100');
  await dialog.getByText(/每轮至少有 10 分钟/).waitFor();
  await button(dialog, '保存计划').click();
  assert.equal((await api(owner, 'GET', root + '/sources')).connections[0].schedule_id, null);
  await dialog.getByLabel(/我接受资料到期/).check();
  await dialog.getByLabel(/同步间隔/).fill('120');
  assert.equal(await dialog.getByLabel(/我接受资料到期/).isChecked(), false);
  await dialog.getByLabel(/同步间隔/).fill('60');
  await button(dialog, '保存计划').click();
  await button(page, '调整计划').waitFor();
  await page.goto(await restart());
  await navigation.click();
  await button(page, '调整计划').waitFor();
  await button(page, '设为必需').waitFor();
  assert.ok((await api(owner, 'GET', root + '/sources')).sources.every(s => s.has_token && !s.needs_token));

  await button(page, '创建 MCP Server').click();
  await dialog.getByLabel('服务名称').fill('产品查询');
  await button(dialog, '创建服务').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await button(page, '复制地址').click();
  const address = await dialog.getByLabel('Streamable HTTP 地址').inputValue();
  await button(dialog, '关闭').click();
  await button(page, '生成令牌').click();
  await dialog.getByLabel('读取原文与列出文档').check();
  await button(dialog, '生成令牌').click();
  const url = await dialog.getByLabel('Streamable HTTP 地址').inputValue();
  assert.equal(url, address);
  const authorization = await dialog.getByLabel('Authorization 请求头').inputValue();
  const list = () => page.request.post(url, {
    headers: { Authorization: authorization }, data: { jsonrpc: '2.0', id: 1, method: 'resources/list' },
  });
  assert.equal((await (await list()).json()).result.resources[0].name, '售后.md');
  await button(dialog, '已保存').click();

  await button(page, '资源库').click();
  await button(page, '查看 产品手册').click();
  await button(page.locator('.kb-tabs'), '数据源与 MCP').click();
  await button(page, '调整计划').waitFor();
  await page.getByText('产品查询', { exact: true }).waitFor();
  await button(page, '停用').click();
  await button(dialog, '停用服务').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal((await list()).status(), 401);

  await navigation.click();
  await button(row, '更新凭据').click();
  assert.equal(await dialog.getByLabel('新 Bearer 令牌').inputValue(), '');
  await dialog.getByLabel('新 Bearer 令牌').fill('new-token');
  await button(dialog, '保存凭据').click();
  await button(page, '定时同步').waitFor();
  await button(page, '断开').click();
  await button(dialog, '断开数据源').click();
  await button(row, '删除').click();
  await button(dialog, '删除').click();
  await row.waitFor({ state: 'hidden' });
  const catalog = await api(owner, 'GET', root + '/sources');
  assert.deepEqual(catalog.sources.map(source => [source.name, source.ttl_minutes]), [['政策订阅', 90]]);
  assert.equal(catalog.connections.length, 0);
  assert.equal(catalog.endpoints.length, 0);

  await api(owner, 'PATCH', root + '/members/' + a.id, { role: 'editor', version: 3 });
  await focus(page);
  await navigation.waitFor({ state: 'hidden' });
  await button(page, '查看 产品手册').click();
  await button(page, 'MCP 服务').click();
  await page.getByText('当前没有可用的服务。').waitFor();
  assert.equal(await button(page, '接入 API').count(), 0);
  await api(page, 'GET', root + '/sources', undefined, 403);
});
