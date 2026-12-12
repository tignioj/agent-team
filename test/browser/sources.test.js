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

test('接入后直接绑定，另一位管理员更新凭据时拦下在途提交并收起旧计划', { timeout: 30000 }, async t => {
  const { owner, admin, a, root, api } = await fixture(t);
  await api(owner, 'PATCH', root + '/members/' + a.id, { role: 'admin', version: 2 });
  const dialog = admin.getByRole('dialog');
  await admin.goto('/');
  await button(admin, '查看 产品手册').click();
  await button(admin.locator('.kb-tabs'), '数据源与 MCP').click();
  await button(admin, '接入 API').click();
  await dialog.getByLabel('数据源名称').fill('同步测试');
  await dialog.getByLabel('服务地址').fill('https://docs.example.org/catalog');
  await button(dialog, '接入').click();
  await dialog.getByText(/不会逐人核对上游权限/).waitFor();
  const catalog = () => api(owner, 'GET', root + '/sources');
  const source = (await catalog()).sources[0];
  const rotate = version => api(owner, 'PUT', root + '/sources/' + source.id, { version, token: 'token-' + version });
  await admin.route('**/connectors', async route => {
    await rotate(1);
    await route.continue();
  }, { times: 1 });
  const pending = admin.waitForResponse(r => r.url().endsWith('/connectors') && r.request().method() === 'POST');
  await button(dialog, '绑定').click();
  const response = await pending;
  assert.equal(response.request().postDataJSON().source_version, 1);
  assert.equal(response.status(), 409);
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual((await catalog()).connections, []);
  await button(admin, '绑定数据源').click();
  await button(dialog, '绑定').click();
  await button(admin, '定时同步').click();
  await dialog.getByLabel(/同步间隔/).fill('55');
  await rotate(2);
  await focus(admin);
  await dialog.waitFor({ state: 'hidden' });
  const [row] = (await catalog()).connections;
  assert.equal(row.schedule_id, null);
  assert.equal(row.source_version, 3);
  assert.doesNotMatch(await admin.locator('body').innerText(), /token-[12]/);
});

test('更新凭据前核对影响范围，拒绝取消他人刚替换的计划，撤权后隐藏更新入口', { timeout: 35000 }, async t => {
  const { owner, admin, a, root, api, post, local, kb } = await fixture(t);
  await api(owner, 'PATCH', root + '/members/' + a.id, { role: 'admin', version: 2 });
  const catalog = root + '/sources';
  const source = await post(owner, catalog, { name: '政策订阅', kind: 'api', url: 'https://docs.example.org/catalog' });
  const path = '/resources/' + kb.id + '/connectors';
  const fields = { ...local, version: 2, source_key: source.id };
  const connection = await post(owner, path, fields);
  const plan = path + '/' + connection.id + '/schedule';
  const schedule = await api(owner, 'PUT', plan, { ...fields, minutes: 45 });
  await admin.goto('/');
  await button(admin.getByRole('navigation'), '数据源与 MCP').click();
  const update = button(admin, '更新凭据');
  const dialog = admin.getByRole('dialog');
  await update.click();
  await dialog.getByText('影响 1 个知识库，取消 1 个定时计划').waitFor();
  await dialog.getByText(/产品手册.*每 45 分钟/).waitFor();
  await dialog.getByLabel('新 Bearer 令牌').fill('rotated-test');
  const target = '**/sources/' + source.id;
  await admin.route(target, async route => {
    await api(owner, 'PUT', plan, { ...fields, minutes: 20, schedule_id: schedule.schedule_id });
    await route.continue();
  }, { times: 1 });
  const pending = admin.waitForResponse(target);
  await button(dialog, '保存凭据').click();
  assert.equal((await pending).status(), 409);
  await dialog.waitFor({ state: 'hidden' });
  const data = await api(owner, 'GET', catalog);
  assert.equal(data.sources[0].has_token, false);
  assert.equal(data.connections[0].minutes, 20);
  await update.click();
  await dialog.getByText(/产品手册.*每 20 分钟/).waitFor();
  assert.equal(await dialog.getByLabel('新 Bearer 令牌').inputValue(), '');
  await admin.setViewportSize({ width: 390, height: 844 });
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  if (process.env.BROWSER_SCREENS) await admin.screenshot({ path: 'output/playwright/source-impact-mobile.png' });
  await dialog.getByLabel('新 Bearer 令牌').fill('do-not-keep');
  await api(owner, 'PUT', '/resources/' + kb.id + '/members/' + a.id, { version: 0, access: 'read' });
  await focus(admin);
  await dialog.waitFor({ state: 'detached' });
  await admin.getByText('更新凭据需要管理全部绑定的知识库').waitFor();
  assert.equal(await update.count(), 0);
  assert.equal(await admin.locator('input[name=token]').count(), 0);
});

test('知识库版本未变时独立复查同步计划，新计划替换旧弹窗，撤权后不保留管理内容', { timeout: 35000 }, async t => {
  const { owner, admin, root, a, api, post, kb, local } = await fixture(t);
  await api(owner, 'PATCH', root + '/members/' + a.id, { role: 'admin', version: 2 });
  const source = await post(owner, root + '/sources', { name: '政策来源', kind: 'api',
    url: 'https://docs.example.org/schedule', ttl_minutes: 10 });
  const path = '/resources/' + kb.id + '/connectors';
  const conn = await post(owner, path, { ...local, version: 2, source_key: source.id });
  const plan = path + '/' + conn.id + '/schedule';
  const refresh = () => admin.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await admin.goto('/');
  await button(admin, '查看 产品手册').click();
  await button(admin.locator('.kb-tabs'), '数据源与 MCP').click();
  await button(admin, '定时同步').waitFor();
  const scheduled = await api(owner, 'PUT', plan, { ...local, version: 2, minutes: 15, confirm_gap: true });
  await refresh();
  await button(admin, '调整计划').waitFor();
  await admin.getByText(/同步间隔达到或超过有效期/).waitFor();
  await button(admin, '调整计划').click();
  const modal = admin.getByRole('dialog');
  await modal.getByLabel(/同步间隔/).fill('6');
  await api(owner, 'PUT', plan, { ...local, version: 2, minutes: 7, schedule_id: scheduled.schedule_id });
  await refresh();
  await modal.waitFor({ state: 'hidden' });
  await admin.getByText(/每 7 分钟/).waitFor();
  await button(admin, '断开').click();
  await modal.getByText(/必需来源「政策来源」.*每 7 分钟的同步计划将被取消/).waitFor();
  const target = '**/connectors/' + conn.id;
  await admin.route(target, async route => {
    await api(owner, 'PUT', path + '/' + conn.id + '/requirement',
      { ...local, version: 2, required: false, policy_version: 1 });
    await route.continue();
  }, { times: 1 });
  const pending = admin.waitForResponse(target);
  await button(modal, '断开数据源').click();
  const response = await pending;
  assert.equal(response.status(), 409);
  assert.ok(response.request().postDataJSON().schedule_id);
  await modal.waitFor({ state: 'hidden' });
  await button(admin, '设为必需').waitFor();
  await button(admin, '调整计划').click();
  assert.equal(await modal.getByLabel(/同步间隔/).inputValue(), '7');
  await api(owner, 'PUT', '/resources/' + kb.id + '/members/' + a.id, { version: 0, access: 'read' });
  await refresh();
  await modal.waitFor({ state: 'hidden' });
  await button(admin, '调整计划').waitFor({ state: 'detached' });
  assert.equal(await admin.getByText(/政策来源/).count(), 0);
  assert.equal((await api(owner, 'GET', '/resources/' + kb.id + '?' + new URLSearchParams(local))).version, 2);
});

test('个人令牌被其他标签页撤销时，页面复查会收起一次性展示', { timeout: 30000 }, async t => {
  const { owner, post, kb, local, api } = await fixture(t);
  const path = '/resources/' + kb.id + '/mcp';
  const server = await post(owner, path, { ...local, version: 2, name: '查询政策' });
  await owner.goto('/');
  await button(owner, '查看 产品手册').click();
  await button(owner.locator('.kb-tabs'), '数据源与 MCP').click();
  await button(owner, '生成令牌').click();
  const modal = owner.getByRole('dialog');
  await button(modal, '生成令牌').click();
  await modal.getByLabel('Authorization 请求头').waitFor();
  await button(owner, '重置令牌').waitFor({ state: 'attached' });
  await api(owner, 'DELETE', path + '/' + server.id + '/token', { ...local, version: 2 });
  await owner.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await modal.waitFor({ state: 'detached' });
  await button(owner, '生成令牌').waitFor();
  assert.equal(await owner.getByLabel('Authorization 请求头').count(), 0);
});

test('令牌确认后、提交到达前若在另一页换发，撤销和重置均保留最新令牌', { timeout: 35000 }, async t => {
  const { owner, api, post, kb, local } = await fixture(t);
  const path = '/resources/' + kb.id;
  const service = await post(owner, path + '/mcp', { ...local, version: 2, name: '售后服务' });
  const endpoint = path + '/mcp/' + service.id + '/token';
  const issue = token_version => post(owner, endpoint, { ...local, version: 2, can_search: true, token_version });
  let current = await issue(null), changed = 0;
  await owner.goto('/');
  await button(owner, '查看 产品手册').click();
  await button(owner.locator('.kb-tabs'), '数据源与 MCP').click();
  await owner.route('**/api' + endpoint, async route => {
    assert.equal(route.request().postDataJSON().token_version, current.token_version);
    current = await issue(current.token_version);
    changed++;
    await route.continue();
  });
  const modal = owner.getByRole('dialog');
  for (const action of ['撤销令牌', '重置令牌']) {
    await button(owner, action).click();
    const conflict = owner.waitForResponse(r => r.url().endsWith(endpoint) && r.status() === 409);
    await button(modal, action === '撤销令牌' ? action : '生成令牌').click();
    await conflict;
    await modal.waitFor({ state: 'detached' });
    await button(owner, '重置令牌').waitFor();
    const listing = await api(owner, 'GET', path + '/connectors?' + new URLSearchParams(local));
    assert.equal(listing.endpoints[0].token_version, current.token_version);
  }
  assert.equal(changed, 2);
});
