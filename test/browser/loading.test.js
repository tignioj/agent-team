import assert from 'node:assert/strict';
import test from 'node:test';
import { button, fixture } from './fixture.js';

function assets(page) {
  return page.evaluate(() => performance.getEntriesByType('resource').filter(r => r.name.includes('/assets/'))
    .map(r => ({ name: new URL(r.name).pathname.split('/').at(-1), url: r.name, body: r.encodedBodySize,
      network: r.transferSize })));
}

test('首屏与知识库不预载其他页面，指纹文件重复使用，入口和登录状态保持更新', { timeout: 30000 }, async t => {
  const { owner, base, newPage } = await fixture(t);
  const login = await newPage();
  const entry = await login.goto('/');
  await login.locator('input[type=password]').first().waitFor();
  assert.equal(entry.headers()['cache-control'], 'no-cache');
  assert.match(entry.headers()['content-security-policy'], /frame-ancestors 'none'/);
  const first = await assets(login);
  assert.ok(first.some(f => f.name.startsWith('index-') && f.name.endsWith('.js')));
  assert.ok(first.some(f => f.name.startsWith('ui-runtime-')));
  await owner.goto('/');
  await button(owner, '查看 产品手册').waitFor();
  const list = await assets(owner);
  assert.deepEqual(list.map(r => r.name).sort(), first.map(r => r.name).sort());
  assert.ok(list.every(r => /^(index|ui-runtime)-/.test(r.name)));
  await button(owner, '查看 产品手册').click();
  await owner.getByText('售后.md', { exact: true }).first().waitFor();
  const knowledge = await assets(owner);
  assert.ok(knowledge.some(f => f.name.startsWith('Knowledge-')));
  assert.ok(!knowledge.some(f => /^(Agents|Accounts|Report|Apps|Governance|Permissions|Connectors|pdf-text|office-text)-/.test(f.name)));
  for (const { url } of knowledge) {
    const file = await owner.request.head(url);
    assert.equal(file.status(), 200);
    assert.equal(file.headers()['cache-control'], 'public, max-age=31536000, immutable');
  }
  assert.equal((await owner.request.get(base + '/api/session')).headers()['cache-control'], 'no-store');
  await owner.goto('/');
  await button(owner, '查看 产品手册').waitFor();
  const warm = await assets(owner);
  assert.equal(warm.length, list.length);
  assert.ok(warm.every(r => r.network === 0), JSON.stringify(warm));
  for (const [label, files] of [['首屏', list], ['打开知识库后累计', knowledge]]) {
    const size = suffix => files.reduce((total, r) => total + (r.name.endsWith(suffix) ? r.body : 0), 0);
    t.diagnostic(label + ' · JS ' + size('.js') + ' B · CSS ' + size('.css') + ' B · ' + files.length + ' 个文件');
  }
});

test('Agent 配置模块超时或加载失败，保留弹窗内的输入并禁止提交半份配置', { timeout: 30000 }, async t => {
  const { owner } = await fixture(t);
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  await owner.route(/\/assets\/Agents-[^/]+\.js$/, async route => {
    await gate.promise;
    await route.abort();
  });
  await owner.goto('/');
  await button(owner, '新建 Agent').click();
  const modal = owner.getByRole('dialog');
  await modal.getByText('正在加载 · Agent 配置…').waitFor();
  const name = modal.getByLabel('资源名称');
  const description = modal.getByLabel('公开简介');
  await name.fill('保修助手');
  await description.fill('保留这段说明');
  assert.ok(await button(modal, '创建 Agent').isDisabled());
  gate.resolve();
  await modal.getByRole('alert').filter({ hasText: 'Agent 配置加载失败' }).waitFor();
  assert.equal(await name.inputValue(), '保修助手');
  assert.equal(await description.inputValue(), '保留这段说明');
  assert.ok(await button(modal, '创建 Agent').isDisabled());
  await button(modal, '取消').click();
  await button(owner, '查看 产品手册').click();
  await owner.getByText('售后.md', { exact: true }).first().waitFor();
});
