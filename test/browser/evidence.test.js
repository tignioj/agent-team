import assert from 'node:assert/strict';
import test from 'node:test';
import { button } from './fixture.js';
import { modelWorkspace } from './model.js';

test('多词问答说明各词遗漏、直接查看引文、填入关键词后需确认才会再次请求', { timeout: 30000 }, async t => {
  const { owner, post, local, kb, calls, base } = await modelWorkspace(t, body => body.max_tokens === 160
    ? '["保修期", "停产条款"]' : '保修期两年 [1]。\n\n停产与否尚无法确认。');
  await post(owner, '/resources', { ...local, kind: 'agent', name: '条款问答', content: '',
    agent: { engine: 'model', sources: [{ id: kb.id, version: 2 }], outputs: ['file'] } });
  await owner.goto(base);
  await button(owner, '查看 条款问答').click();
  const form = owner.locator('form.agent-run');
  const confirm = form.getByLabel(/允许将本次任务/);
  await form.getByLabel('任务说明').fill('保修和停产有何规定');
  await confirm.check();
  await button(form, '运行 Agent').click();
  const result = owner.locator('.agent-result');
  await result.getByText(/1\/2 个词有片段入选/).waitFor();
  await result.getByText('无命中', { exact: true }).waitFor();
  await result.getByText('已引用 [1]').waitFor();
  await button(result, '核对引用 1 · 售后.md').click();
  const dialog = owner.getByRole('dialog');
  assert.equal(await dialog.locator('mark').textContent(), '保修期');
  await button(dialog, '关闭').click();
  await owner.setViewportSize({ width: 390, height: 844 });
  await result.scrollIntoViewIfNeeded();
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/retrieval-mobile.png' });
  assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await form.getByLabel('输出方式').selectOption('file');
  await confirm.check();
  await button(result, '将“停产条款”填为关键词').click();
  assert.equal(await form.getByLabel('输出方式').inputValue(), 'preview');
  assert.equal(await form.getByLabel(/检索关键词/).inputValue(), '停产条款');
  assert.equal(await confirm.isChecked(), false);
  assert.equal(calls.length, 2);
  await confirm.check();
  await button(form, '运行 Agent').click();
  await result.getByText(/未找到可用资料/).waitFor();
  assert.equal(calls.length, 2, '指定无命中的检索词不会再调用模型');
});
