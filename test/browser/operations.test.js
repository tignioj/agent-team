import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, button } from './fixture.js';

test('浏览器翻页、类型筛选、空间概况与企业接口指标', { timeout: 35000 }, async t => {
  const { admin, owner, post, local } = await fixture(t);
  for (let i=1; i<=21; i++) {
    await post(owner, '/resources', { ...local, kind: 'file', name: '产物' + i, content: '' });
  }
  await owner.goto('/');
  await button(owner, '下一页').click();
  await button(owner, '查看 产品手册').waitFor();
  await owner.getByLabel('资源类型', { exact: true }).selectOption('kb');
  await button(owner, '下一页').waitFor({ state: 'detached' });
  await button(owner, '查看 产品手册').waitFor();
  assert.equal(await owner.getByRole('row').count(), 2);
  await button(owner, '审计日志').click();
  await button(owner, '空间运行概况').click();
  await owner.getByText('排队索引', { exact: true }).waitFor();
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/operations.png' });
  await admin.goto('/');
  await button(admin, '审计日志').click();
  await button(admin, '企业接口指标').click();
  await admin.getByText('接口耗时 P95', { exact: true }).waitFor();
  const totals = admin.getByRole('group', { name: '累计接口指标' });
  await totals.getByText(/起累计 .* 次请求/).waitFor();
  await totals.getByText('数据库繁忙 0 次').waitFor();
  const live = await admin.request.get('/api/operations');
  const sample = await live.json();
  await admin.route('**/api/operations', route => route.fulfill({
    json: { ...sample, count: 512, totals: { count: 1634, since: Date.now() - 10000000,
      busy: 1, server_errors: 2, last_busy_at: Date.now() - 720000, last_error_at: Date.now() - 150000 } },
  }));
  await button(admin, '刷新运行指标').click();
  await totals.getByText(/数据库繁忙 1 次，最近/).waitFor();
  await totals.getByText(/服务端错误 2 次，最近/).waitFor();
  await admin.setViewportSize({ width: 390, height: 844 });
  await totals.scrollIntoViewIfNeeded();
  assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.BROWSER_SCREENS) await admin.screenshot({ path: 'output/playwright/operations-totals.png' });
});
