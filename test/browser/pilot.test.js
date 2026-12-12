import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { button, fixture, focus } from './fixture.js';

const dialog = page => page.getByRole('dialog');
const resume = page => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
const log = page => page.getByRole('log');
const first = '保修期两年。';
const second = '家用产品自购买日起保修期三年。';

async function prepare(t) {
  const state = await fixture(t);
  const { owner: product, admin: lead, newPage, a, root, api, post, local } = state;
  // No support identity is a member of the publishing space. Enterprise
  // administrators also need a real grant through the receiving space.
  const member = (await api(product, 'GET', root + '/members')).members.find(m => m.user_id === a.id);
  await api(product, 'DELETE', root + '/members/' + a.id, { version: member.version });
  const worker = await newPage();
  const invitation = await post(lead, '/invitations', { email: 'worker@example.test' });
  const person = await post(worker, '/invitations/accept', { token: invitation.token, name: '专员丙', password: 'only-for-test-4321' });
  const { id } = await post(lead, '/spaces', { name: '售后团队' });
  await post(lead, '/spaces/' + id + '/members', { user_id: person.id, role: 'editor' });
  const hub = await post(product, '/hubs', { ...local, name: '政策协作' });
  const membership = '/hubs/' + hub.id + '/spaces/' + id;
  await post(lead, membership + '/apply', {});
  await post(product, membership + '/approve', { version: 1 });
  await product.goto('/');
  await button(product, '查看 产品手册').click();
  await button(product, '授权管理').click();
  await button(product, '发布授权').click();
  const grant = dialog(product);
  await grant.getByLabel('参与空间').selectOption(id);
  await grant.getByLabel('成员角色').selectOption('all');
  await grant.getByLabel('访问权限').selectOption('write');
  await button(grant, '预览授权影响').click();
  await button(grant, '确认发布').click();
  await grant.waitFor({ state: 'hidden' });
  await lead.goto('/');
  await button(lead, '共享资源').click();
  await button(lead, '查看 产品手册').click();
  await button(lead, '用 v2 创建问答 Agent').click();
  const form = dialog(lead);
  await form.getByLabel('资源名称').fill('售后核实');
  await form.getByRole('checkbox', { name: '静态报告' }).check();
  await button(form, '创建 Agent').click();
  await lead.getByText(/售后团队 · Agent · v1/).waitFor();
  await button(lead, '群聊').click();
  await button(lead, '新建群聊').click();
  await form.getByLabel('群聊名称').fill('售后核实群');
  await form.getByRole('checkbox', { name: /专员丙/ }).check();
  await form.getByRole('checkbox', { name: /售后核实/ }).check();
  const response = lead.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/chats'));
  await button(form, '创建群聊').click();
  const room = '/spaces/' + id + '/chats/' + (await (await response).json()).id;
  await log(lead).waitFor();
  await worker.setViewportSize({ width: 390, height: 844 });
  await worker.goto('/');
  await button(worker, '打开导航').click();
  await button(worker, '群聊').click();
  await log(worker).waitFor();
  return { ...state, product, worker, lead, person, space: id, room };
}

async function runRound({ lead, worker, room, api, person, a, space }, number, text) {
  const name = '核实期限第' + number + '轮';
  await resume(worker);
  const target = worker.getByLabel('发送方式');
  await target.selectOption({ label: '@售后核实' });
  await worker.getByLabel(/输入检索关键词/).fill('保修期多久');
  await button(worker, '发送并运行').click();
  await log(worker).getByText(text, { exact: true }).waitFor();
  await button(log(worker), '定位原文').click();
  assert.equal(await dialog(worker).locator('pre').textContent(), text);
  await button(dialog(worker), '关闭').click();
  await resume(lead);
  const reply = log(lead).locator('.chat-message').filter({ hasText: text });
  await button(reply, '转任务').click();
  const board = dialog(lead);
  await board.getByLabel('任务标题').fill(name);
  await board.getByLabel('试点标签').fill('保修期限');
  assert.equal(await board.locator('[name=assignee_id]').inputValue(), person.id);
  assert.equal(await board.locator('[name=reviewer_id]').inputValue(), a.id);
  const words = number === 1 ? ['保修期'] : ['购买日', '保修期'];
  for (const word of words) {
    await button(board, '添加 Agent 步骤').click();
    await board.getByLabel('检索关键词').last().fill(word);
    await board.getByLabel('步骤说明').last().fill('核实' + word);
  }
  await button(board, '创建任务').click();
  await board.getByText('待处理', { exact: true }).waitFor();
  await button(board, '关闭').click();
  await resume(worker);
  await button(worker, '群任务 · 1').click();
  const work = dialog(worker);
  for (let i = 1; i <= words.length; i++) {
    await work.getByText(name, { exact: true }).click();
    await button(work, '运行第 ' + i + ' 步').click();
    await button(work, '执行本步骤').click();
    await work.getByText(i < words.length ? '进行中' : '待验收', { exact: true }).waitFor();
  }
  await button(work, '关闭').click();
  await resume(lead);
  await button(lead, '群任务 · 1').click();
  await board.getByText('待我验收', { exact: false }).waitFor();
  await board.getByText(name, { exact: true }).click();
  await board.getByText(text, { exact: true }).waitFor();
  await button(board, '验收通过').click();
  await board.getByLabel(/同时将最终回答/).check();
  await button(board, '确认通过').click();
  await board.getByText('已完成', { exact: true }).waitFor();
  await board.getByText(name, { exact: true }).click();
  await button(board, '打开报告 · ' + name).click();
  await lead.getByRole('heading', { name, exact: true }).waitFor();
  await lead.getByText(text, { exact: true }).waitFor();
  const task = (await api(lead, 'GET', room)).tasks.find(t => t.title === name);
  assert.equal(task.status, 'done');
  assert.equal(task.steps.length, number);
  assert.ok(task.steps.every(s => s.version === number));
  const path = '/resources/' + task.artifact.id + '?space_id=' + space;
  const file = await api(worker, 'GET', path);
  assert.equal(file.references[0].version, number + 1);
  assert.equal(file.references[0].revision, number);
  assert.equal(file.content.includes(text), true);
  assert.ok(await worker.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  return { path, name, text };
}

async function revise(t, { worker, product, api, local, docs, room }) {
  await button(log(worker), '定位原文').first().click();
  const proposal = dialog(worker);
  await button(proposal, '发起文档修订').click();
  await proposal.getByLabel('文档正文').fill(second);
  await button(proposal, '提交审核').click();
  await proposal.getByText(/已提交审核/).waitFor();
  await button(proposal, '关闭').click();
  await button(product, '工作台').click();
  await product.getByRole('region', { name: '工作提醒' }).getByText('1 条修订待审核').click();
  await button(product, '查看差异').click();
  const review = dialog(product);
  for (const text of [first, second]) await review.getByText(text, { exact: true }).waitFor();
  await button(review, '关闭').click();
  await button(product, '通过修订').click();
  await button(review, '确认通过').click();
  await product.getByText('暂无待审核修订').waitFor();
  const latest = async () => (await api(product, 'GET', docs + '?' + new URLSearchParams(local))).documents[0];
  while ((await latest()).status === 'queued') await wait(50, null, { signal: t.signal });
  assert.equal((await latest()).status, 'ready');
  // Approval alone cannot change what support can read.
  const snapshot = await api(worker, 'GET', room);
  assert.equal(snapshot.tasks[0].result.references[0].version, 2);
  assert.equal(JSON.stringify(snapshot).includes(second), false);
  await resume(worker);
  await log(worker).getByText(first, { exact: true }).first().waitFor();
  assert.equal(await log(worker).getByText(second, { exact: true }).count(), 0);
  await button(product, '授权管理').click();
  await button(product, '修改').click();
  await review.getByLabel('发布版本').selectOption('3');
  await button(review, '预览授权影响').click();
  await button(review, '保存授权').click();
  await review.waitFor({ state: 'hidden' });
}

async function checkHidden({ lead, worker, room, api }, report) {
  await Promise.all([resume(worker), resume(lead)]);
  await log(worker).getByText(report.text, { exact: true }).first().waitFor({ state: 'detached' });
  await log(worker).getByText('你没有权限查看此回复。').first().waitFor();
  await lead.getByRole('heading', { name: report.name, exact: true }).waitFor({ state: 'detached' });
  for (const page of [worker, lead]) {
    assert.equal(await page.getByText(report.text, { exact: false }).count(), 0);
    await api(page, 'GET', report.path, undefined, 403);
    const data = await api(page, 'GET', room);
    assert.equal(JSON.stringify(data).includes(report.text), false);
    assert.equal(JSON.stringify(data).includes(report.name), false);
  }
}

async function updateAgent({ lead }) {
  await button(lead, '工作台').click();
  await lead.getByRole('region', { name: '知识库版本更新' }).getByText(/产品手册 · v2 → v3/).click();
  const compare = lead.getByRole('dialog', { name: '核对知识库版本' });
  await compare.getByLabel('试问关键词').fill('购买日');
  await button(compare, '试问所选版本').click();
  await compare.getByText(second, { exact: true }).waitFor();
  await button(compare, '保存为 v2').click();
  await button(lead, '确认保存新版本').click();
  await compare.waitFor({ state: 'hidden' });
  await button(lead, '群聊').click();
  await log(lead).waitFor();
}

test('两个独立团队连续两轮提问、派单、验收和保存，改版及撤回后页面恢复可见时收回旧依据', { timeout: 60000 }, async t => {
  const state = await prepare(t);
  const { product, worker } = state;
  const before = await runRound(state, 1, first);
  await revise(t, state);
  await checkHidden(state, before);
  await updateAgent(state);
  const after = await runRound(state, 2, second);
  await button(log(worker), '定位原文').first().click();
  await dialog(worker).locator('mark').waitFor();
  await button(product, '撤回').click();
  await button(dialog(product), '预览撤回影响').click();
  await button(dialog(product), '撤回授权').click();
  await dialog(product).waitFor({ state: 'hidden' });
  await checkHidden(state, after);
  await dialog(worker).waitFor({ state: 'hidden' });
  await focus(worker);
  await button(worker, '群任务').click();
  assert.equal(await dialog(worker).getByText(/来源受限，无法查看此任务/).count(), 2);
});
