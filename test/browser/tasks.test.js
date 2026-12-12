import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { button, fixture } from './fixture.js';
import { modelWorkspace } from './model.js';

test('任务草稿保留版本与验收人，刷新后先确认 Agent 升版和成员离群', { timeout: 35000 }, async t => {
  const { owner, admin, newPage, a, b, post, root, local, api, kb, base, calls } =
    await modelWorkspace(t, () => '不应自动运行');
  const third = await newPage();
  const invitation = await post(admin, '/invitations', { email: 'third@example.test' });
  const c = await post(third, '/invitations/accept', { token: invitation.token, name: '专员丙', password: 'only-for-test-4321' });
  await post(owner, root + '/members', { user_id: c.id, role: 'editor' });
  const sources = [{ id: kb.id, version: 2 }];
  const agent = await post(owner, '/resources', { ...local, kind: 'agent', name: '核实助手', content: '', agent: { sources } });
  const group = { name: '售后群', member_ids: [a.id, c.id], agent_ids: [agent.id] };
  const room = await post(owner, root + '/chats', group);
  const path = root + '/chats/' + room.id;
  const source = await post(owner, path + '/messages', { content: '保修期是多久？' });
  await owner.goto(base);
  await button(owner, '群聊').click();
  await button(owner, '转任务').click();
  const dialog = owner.getByRole('dialog');
  const submit = button(dialog, '创建任务');
  const refresh = () => owner.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await dialog.getByLabel('任务标题').fill('保修起算');
  await dialog.getByRole('combobox', { name: '负责人', exact: true }).selectOption(a.id);
  await dialog.getByLabel('验收人').selectOption(c.id);
  await button(dialog, '添加 Agent 步骤').click();
  await dialog.getByLabel('检索关键词').fill('保修');
  await dialog.getByLabel('步骤说明').fill('列出期限和依据');
  await api(owner, 'PUT', '/resources/' + agent.id, { ...local, version: 1, content: '核查',
    agent: { sources, engine: 'model' } });
  // When a form wins the race against the browser refresh the server must
  // still reject the submitted old version without creating a task.
  await api(owner, 'POST', path + '/tasks', { chat_version: 1, source_id: source.id, title: '保修起算',
    assignee_id: a.id, reviewer_id: c.id, steps: [{ agent_id: agent.id, version: 1, task: '核查', q: '保修' }] }, 409);
  await refresh();
  await dialog.getByRole('alert').filter({ hasText: /原选 v1 已更新/ }).waitFor();
  assert.ok(await submit.isDisabled());
  assert.equal(await dialog.getByLabel('执行 Agent').inputValue(), '');
  assert.equal(JSON.parse(await dialog.locator('[name=plan]').inputValue())[0].version, 1);
  await button(dialog, '改用 v2 · 模型').click();
  assert.ok(await submit.isEnabled());
  await api(owner, 'PUT', path, { ...group, version: 1, member_ids: [a.id] });
  await refresh();
  await dialog.getByLabel('验收人').locator('option:checked').filter({ hasText: '成员不可用' }).waitFor({ state: 'attached' });
  assert.equal(await dialog.getByLabel('验收人').inputValue(), '');
  assert.ok(await submit.isDisabled());
  await dialog.getByLabel('验收人').selectOption(b.id);
  assert.equal(await dialog.getByLabel('步骤说明').inputValue(), '列出期限和依据');
  await submit.click();
  await dialog.getByText('待处理', { exact: true }).waitFor();
  const { tasks } = await api(owner, 'GET', path);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, '保修起算');
  assert.equal(tasks[0].reviewer_id, b.id);
  assert.equal(tasks[0].assignee_id, a.id);
  assert.equal(tasks[0].steps[0].version, 2);
  assert.equal(tasks[0].steps[0].q, '保修');
  assert.equal(calls.length, 0);
});

test('手机跨群待办可以直接提交和验收，保留当前群未发送的草稿', { timeout: 40000 }, async t => {
  const { owner, admin, post, a, b, root, api } = await fixture(t);
  const base = root + '/chats';
  const room = await post(owner, base, { name: '政策复核', member_ids: [a.id] });
  const path = base + '/' + room.id;
  const source = await post(owner, path + '/messages', { content: '请确认条款' });
  await post(owner, path + '/tasks', { source_id: source.id, chat_version: 1, title: '核实保修日期',
    assignee_id: a.id, reviewer_id: b.id });
  const current = await post(owner, base, { name: '咨询接待', member_ids: [a.id] });
  await post(owner, base + '/' + current.id + '/messages', { content: '这里是接待群' });
  const open = async page => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await button(page, '打开导航').click();
    await button(page, '群聊').click();
    await page.getByLabel('切换群聊').selectOption(current.id);
    await page.getByText('这里是接待群').waitFor();
    await page.getByLabel('发送群消息').fill('尚未发送的接待信息');
    await button(page, '我的待办 · 1').click();
    return page.getByRole('dialog');
  };
  const work = await open(admin);
  await button(work, '待我验收').click();
  await work.getByText(/暂无符合条件/).waitFor();
  await button(work, '待我处理').click();
  await work.getByText('核实保修日期').waitFor();
  if (process.env.BROWSER_SCREENS) await admin.screenshot({ animations: 'disabled', path: 'output/playwright/inbox.png' });
  await work.getByText('核实保修日期').click();
  await work.getByText('群任务 · 政策复核').waitFor();
  await button(work, '填写核实结果').click();
  await work.getByLabel('核实结果').fill('已与售后核实');
  await button(work, '提交验收').click();
  await work.getByText(/暂无符合条件/).waitFor();
  await button(work, '关闭').click();
  assert.equal(await admin.getByLabel('发送群消息').inputValue(), '尚未发送的接待信息');
  assert.equal(await admin.getByLabel('切换群聊').inputValue(), current.id);
  const review = await open(owner);
  await button(review, '待我验收').click();
  await review.getByText('核实保修日期').click();
  await review.getByText('已与售后核实').waitFor();
  await button(review, '验收通过').click();
  await button(review, '确认通过').click();
  await review.getByText(/暂无符合条件/).waitFor();
  await button(review, '关闭').click();
  assert.equal(await owner.getByLabel('发送群消息').inputValue(), '尚未发送的接待信息');
  assert.equal((await api(owner, 'GET', path)).tasks[0].status, 'done');
  assert.equal((await api(owner, 'GET', base + '/' + current.id)).messages.length, 1);
});

test('两位成员从引用群消息到 Agent 执行、人工验收、发布，再撤销上游访问', { timeout: 40000 }, async t => {
  const { owner, admin, a, post, root, local, api, kb } = await fixture(t);
  const agent = await post(owner, '/resources', { ...local, kind: 'agent', name: '核实助手', content: '',
    agent: { sources: [{ id: kb.id, version: 2 }], outputs: ['file'] } });
  const room = await post(owner, root + '/chats', { name: '产品协作', member_ids: [a.id], agent_ids: [agent.id] });
  const path = root + '/chats/' + room.id;
  await post(owner, path + '/messages', { content: '请核实保修条款' });
  async function open(page) {
    await page.goto('/');
    if (page.viewportSize().width <= 820) await button(page, '打开导航').click();
    await button(page, '群聊').click();
    await page.getByRole('log').getByText('请核实保修条款', { exact: true }).waitFor();
  }
  await open(owner);
  const dialog = owner.getByRole('dialog');
  await button(owner, '引用').click();
  await owner.getByLabel('发送群消息').fill('由售后核实');
  await button(owner, '发送').click();
  await owner.getByText('由售后核实', { exact: true }).waitFor();
  await button(owner, '转任务').first().click();
  await dialog.getByLabel('任务标题').fill('保修条款核验');
  await dialog.getByLabel('试点标签（可选）').fill('保修核查');
  await button(dialog, '添加 Agent 步骤').click();
  await dialog.getByLabel('检索关键词').fill('保修期');
  await dialog.getByLabel('步骤说明').fill('提取保修规定');
  await button(dialog, '创建任务').click();
  await dialog.getByText('待处理', { exact: true }).waitFor();
  await button(dialog, '关闭').click();
  await admin.setViewportSize({ width: 390, height: 844 });
  await open(admin);
  await button(admin, '群任务 · 1').click();
  const board = admin.getByRole('dialog');
  await board.getByText('保修条款核验').click();
  await board.getByText('试点标签 · 保修核查').waitFor();
  await button(board, '运行第 1 步').click();
  await button(board, '执行本步骤').click();
  await board.getByText('待验收', { exact: true }).waitFor();
  await button(board, '关闭').click();
  await admin.getByText('保修期两年。', { exact: true }).waitFor();
  assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  if (process.env.BROWSER_SCREENS) await admin.screenshot({ path: 'output/playwright/chat-mobile.png' });
  await owner.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await owner.getByText('保修期两年。', { exact: true }).waitFor();
  await button(owner, '群任务 · 1').click();
  await dialog.getByText('保修条款核验').click();
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/chat-review.png' });
  await button(dialog, '验收通过').click();
  await dialog.getByLabel(/同时将最终回答/).check();
  await button(dialog, '确认通过').click();
  await dialog.getByText('已完成', { exact: true }).waitFor();
  await dialog.getByText('保修条款核验').click();
  await button(dialog, '打开报告 · 保修条款核验').click();
  await owner.getByRole('heading', { name: '保修条款核验', exact: true }).waitFor();
  const result = (await api(owner, 'GET', path)).tasks[0].artifact;
  assert.equal(result.name, '保修条款核验');
  await api(owner, 'PUT', '/resources/' + kb.id + '/members/' + a.id, { version: 0, access: 'none' });
  await admin.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await admin.getByText('你没有权限查看此回复。').waitFor();
  assert.equal(await admin.getByText('保修期两年。', { exact: true }).count(), 0);
  await api(admin, 'GET', '/resources/' + result.id + '?' + new URLSearchParams(local), undefined, 403);
});

test('群主分派前看到权限问题，表单保留输入，后续撤权可在任务中修复', { timeout: 30000 }, async t => {
  const { owner, a, post, root, local, api, kb } = await fixture(t);
  const agent = await post(owner, '/resources', { ...local, kind: 'agent', name: '政策复核', content: '',
    agent: { sources: [{ id: kb.id, version: 2 }] } });
  const room = await post(owner, root + '/chats', { name: '复核群', member_ids: [a.id], agent_ids: [agent.id] });
  const path = root + '/chats/' + room.id;
  await post(owner, path + '/messages', { content: '核实售后' });
  const permission = (version, access) => api(owner, 'PUT', '/resources/' + kb.id + '/members/' + a.id, { version, access });
  await permission(0, 'none');
  await owner.goto('/');
  await button(owner, '群聊').click();
  await button(owner, '转任务').click();
  const dialog = owner.getByRole('dialog');
  await dialog.getByLabel('任务标题').fill('保修复核');
  await button(dialog, '添加 Agent 步骤').click();
  await dialog.getByLabel('检索关键词').fill('保修期');
  await dialog.getByLabel('步骤说明').fill('查找保修期');
  await button(dialog, '创建任务').click();
  await dialog.getByText(/负责人无法/).waitFor();
  assert.equal(await dialog.getByLabel('检索关键词').inputValue(), '保修期');
  assert.equal((await api(owner, 'GET', path)).tasks.length, 0);
  await permission(1, 'inherit');
  await button(dialog, '创建任务').click();
  await dialog.getByText('待处理', { exact: true }).waitFor();
  await permission(2, 'none');
  await owner.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await dialog.getByText(/需检查分工/).waitFor();
  await dialog.getByText('保修复核', { exact: true }).click();
  await dialog.getByRole('alert').filter({ hasText: /负责人无法/ }).waitFor();
  await button(dialog, '重新编排').click();
  await button(dialog, '删除步骤 1').click();
  await button(dialog, '重置进度并保存').click();
  await dialog.getByText(/人工核实/).waitFor();
  assert.equal(await dialog.getByText(/需检查分工/).count(), 0);
});

test('工作台执行失败后刷新版本并重新确认，服务已成功但响应丢失时不会重复执行', { timeout: 35000 }, async t => {
  const { owner, admin, a, b, root, post, api, local, kb, base, calls } =
    await modelWorkspace(t, (_, attempt) => attempt === 1 ? null : '保修期两年 [1]');
  const agent = await post(owner, '/resources', { ...local, name: '复核助手', content: '', kind: 'agent',
    agent: { engine: 'model', sources: [{ id: kb.id, version: 2 }] } });
  const chat = await post(owner, root + '/chats', { name: '复核群', member_ids: [a.id], agent_ids: [agent.id] });
  const path = root + '/chats/' + chat.id;
  const message = await post(owner, path + '/messages', { content: '核对售后条款' });
  const task = await post(owner, path + '/tasks', { title: '客户保修答复', chat_version: 1, source_id: message.id,
    assignee_id: a.id, reviewer_id: b.id, steps: [{ agent_id: agent.id, version: 1, task: '复核时限', q: '保修' }] });
  await admin.goto(base);
  await button(admin, '工作台').click();
  await admin.getByRole('region', { name: '我的待办' }).getByText('客户保修答复').click();
  const dialog = admin.getByRole('dialog');
  await button(dialog, '运行第 1 步').click();
  const confirm = dialog.getByLabel(/同意将原消息/);
  // This request never reaches the server. The next room is identical,
  // but an explicit status check must finish and allow a manual retry.
  await admin.route('**/tasks/' + task.id + '/run', route => route.abort('failed'), { times: 1 });
  await confirm.check();
  await button(dialog, '执行本步骤').click();
  await dialog.getByText(/没有收到执行结果/).waitFor();
  assert.equal(calls.length, 0);
  await button(dialog, '运行第 1 步').click();
  assert.equal(await confirm.isChecked(), false);
  await confirm.check();
  await button(dialog, '执行本步骤').click();
  await dialog.getByText(/模型调用失败/).waitFor();
  await dialog.getByText(/进度已保留/).waitFor();
  await button(dialog, '查看执行记录').click();
  await dialog.getByText('第 1 步执行失败', { exact: true }).waitFor();
  assert.equal(await dialog.locator('.task-events li').count(), 3);
  if (process.env.BROWSER_SCREENS) await admin.screenshot({ path: 'output/playwright/task-retry.png' });
  await button(dialog, '重试第 1 步').click();
  assert.equal(await confirm.isChecked(), false);
  await button(dialog, '确认重试').click();
  assert.equal(calls.length, 1);
  const requests = [];
  await admin.route('**/tasks/' + task.id + '/run', async route => {
    requests.push(route.request().postDataJSON());
    await route.fetch();
    await route.abort('failed');
  }, { times: 1 });
  await confirm.check();
  await button(dialog, '确认重试').click();
  await dialog.getByText(/该步骤已有结果/).waitFor();
  assert.equal(requests[0].version, 3);
  assert.equal(requests[0].confirm_model, true);
  assert.equal(await button(dialog, '重试第 1 步').count(), 0);
  await button(dialog, '查看执行记录').click();
  await dialog.getByText(/第 1 步完成，送交验收/).waitFor();
  const room = await api(owner, 'GET', path);
  assert.equal(calls.length, 2);
  assert.equal(room.tasks[0].status, 'review');
  assert.equal(room.messages.length, 2);
});

test('管理者按试点标签对比三种流程，费用只按本页输入和已报告用量估计', { timeout: 30000 }, async t => {
  const { owner, admin, a, b, root, post, api, local, kb, base } =
    await modelWorkspace(t, () => '已按保修规定核实 [1]');
  const agent = await post(owner, '/resources', { ...local, name: '条款提取', content: '', kind: 'agent',
    agent: { engine: 'model', sources: [{ id: kb.id, version: 2 }] } });
  const chat = await post(owner, root + '/chats', { name: '政策核实', member_ids: [a.id], agent_ids: [agent.id] });
  const path = root + '/chats/' + chat.id;
  const message = await post(owner, path + '/messages', { content: '对照三种处理方式' });
  const step = { agent_id: agent.id, version: 1, q: '保修', task: '核实条款' };
  for (const n of [0,1,2,3]) {
    const task = await post(owner, path + '/tasks', { title: '保修任务 ' + n, chat_version: 1, source_id: message.id,
      pilot: n === 3 ? '例外' : '保修核实', assignee_id: a.id, reviewer_id: b.id, steps: Array(n).fill(step) });
    if (n === 3) continue;
    const url = path + '/tasks/' + task.id;
    let version = task.version;
    if (!n) {
      await api(admin, 'PUT', url, { version: version++, action: 'submit', content: '人工结论' });
      await owner.goto(base);
      await button(owner, '群聊').click();
      await button(owner, '群任务 · 1').click();
      const board = owner.getByRole('dialog');
      await board.getByText('保修任务 0', { exact: true }).click();
      await button(board, '退回').click();
      await board.getByLabel('退回分类（选填）').selectOption({ label: '依据不足' });
      await board.getByLabel('退回原因').fill('核对原件');
      const returned = owner.waitForResponse(r => r.url().endsWith(url) && r.request().method() === 'PUT');
      await button(board, '退回重做').click();
      version = (await (await returned).json()).version;
      await api(admin, 'PUT', url, { version: version++, action: 'submit', content: '已复核原件' });
    }
    for (let i = 0; i < n; i++) version = (await post(admin, url + '/run', { version, confirm_model: true })).version;
    await api(owner, 'PUT', url, { version, action: 'approve' });
  }
  await owner.goto(base);
  await button(owner, '群聊').click();
  await button(owner, '群任务 · 1').click();
  const d = owner.getByRole('dialog');
  await d.getByText('保修任务 0', { exact: true }).click();
  await button(d, '查看执行记录').click();
  await d.getByText('退回重做 · 依据不足', { exact: true }).waitFor();
  assert.equal(await d.getByText('核对原件').count(), 0);
  await button(d, '全部任务').click();
  await button(d, '试点对比').click();
  const table = d.getByRole('table', { name: '试点指标对比' });
  const cells = text => table.getByRole('row').filter({ hasText: text }).locator('td').allTextContents();
  await table.waitFor();
  assert.deepEqual(await cells('创建任务'), ['1','1','2']);
  await d.getByLabel('试点标签').selectOption('保修核实');
  assert.deepEqual(await cells('创建任务'), ['1','1','1']);
  assert.deepEqual(await cells('首轮通过率'), ['0%','100%','100%']);
  assert.deepEqual(await cells('模型请求'), ['0','1','2']);
  assert.deepEqual(await cells('已报 Token'), ['0','33','66']);
  await d.getByLabel(/每百万 Token/).fill('100');
  assert.deepEqual(await cells('估算模型费用'), ['0','0.0033','0.0066']);
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/compare-pilot.png' });
  await owner.setViewportSize({ width: 390, height: 844 });
  await table.scrollIntoViewIfNeeded();
  assert.ok(await d.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/compare-pilot-mobile.png' });
  await d.getByText(/退回原因与重做耗时/).click();
  const rework = d.getByRole('table', { name: '退回情况对比' });
  await rework.scrollIntoViewIfNeeded();
  const counts = text => rework.getByRole('row').filter({ hasText: text }).locator('td').allTextContents();
  assert.deepEqual(await counts('依据不足'), ['1','0','0']);
  assert.deepEqual(await counts('再送验 / 退回'), ['1 / 1','0 / 0','0 / 0']);
  assert.equal(await d.getByText('核对原件').count(), 0);
  assert.ok(await d.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/pilot-rework-mobile.png' });
  await d.getByText(/耗时样本与阶段对比 · 3 个完成样本/).click();
  const timing = d.getByRole('table', { name: '可用计时样本数' });
  assert.deepEqual(await timing.getByRole('row').filter({ hasText: '完成' }).locator('td').allTextContents(), ['1','1','1']);
  const manual = d.getByRole('group', { name: '人工耗时拆分' });
  const multi = d.getByRole('group', { name: '多步耗时拆分' });
  await manual.getByText('Agent 执行 0 毫秒').waitFor();
  await multi.scrollIntoViewIfNeeded();
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/pilot-timing-mobile.png' });
  await d.getByLabel('按占比查看').check();
  await manual.getByText('Agent 执行 0%').waitFor();
  assert.match(await multi.textContent(), /待验收.*%/);
  assert.ok(await d.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const event = owner.waitForEvent('download');
  const issued = owner.waitForRequest(r => r.url().endsWith('/tasks/comparison/export'));
  await button(d, '下载汇总 CSV').click();
  const file = await event;
  assert.deepEqual(Object.keys((await issued).postDataJSON()).sort(), ['days','expected','pilot']);
  assert.match(file.suggestedFilename(), /^pilot-30d-\d{4}-\d{2}-\d{2}\.csv$/);
  const csv = await readFile(await file.path(), 'utf8');
  assert.doesNotMatch(csv, /保修|核对原件|条款|人工结论|例外|费用|单价|负责人|管理员|0\.0033|0\.0066/);
  const [header, ...rows] = csv.slice(1).trimEnd().split('\r\n').map(line => line.split(','));
  const values = name => rows.map(row => row[header.indexOf(name)]);
  assert.deepEqual(values('退回次数 / 依据不足'), ['1','0','0']);
  assert.deepEqual(values('已报 Token'), ['0','33','66']);
  assert.deepEqual(values('创建任务'), ['1','1','1']);
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/pilot-export-mobile.png' });
  await d.getByLabel('试点标签').selectOption('例外');
  assert.equal(await rework.count(), 0);
  assert.equal(await multi.count(), 0);
  await button(d, '返回群任务').click();
  await button(d, '试点对比').click();
  assert.equal(await d.getByLabel(/每百万 Token/).inputValue(), '');
  await admin.goto(base);
  await button(admin, '群聊').click();
  await button(admin, '群任务 · 1').click();
  await admin.getByRole('dialog').getByText('保修任务 3').waitFor();
  assert.equal(await button(admin, '试点对比').count(), 0);
});

test('任务版本未变时撤销群内模型调用，恢复权限也需重开步骤并重新确认', { timeout: 30000 }, async t => {
  const { owner, admin, a, b, root, post, api, local, kb, base, calls } = await modelWorkspace(t, () => '保修期两年 [1]');
  const agent = await post(owner, '/resources', { ...local, name: '政策问答', content: '', kind: 'agent',
    agent: { engine: 'model', sources: [{ id: kb.id, version: 2 }] } });
  const room = await post(owner, root + '/chats', { name: '政策核实群', member_ids: [a.id], agent_ids: [agent.id] });
  const path = root + '/chats/' + room.id;
  const message = await post(owner, path + '/messages', { content: '核实保修期' });
  await post(owner, path + '/tasks', { title: '核验条款', chat_version: 1, source_id: message.id,
    assignee_id: a.id, reviewer_id: b.id, steps: [{ agent_id: agent.id, version: 1, task: '核验', q: '保修' }] });
  await admin.goto(base);
  await button(admin, '群聊').click();
  await button(admin, '群任务 · 1').click();
  const board = admin.getByRole('dialog');
  await board.getByText('核验条款', { exact: true }).click();
  await button(board, '运行第 1 步').click();
  const confirm = board.getByLabel(/同意将原消息/);
  const run = button(board, '执行本步骤');
  await confirm.check();
  const change = async (version, allowed) => {
    await api(owner, 'PUT', path + '/access', { version, agent_id: agent.id, user_id: a.id, allowed });
    const loaded = admin.waitForResponse(r => new URL(r.url()).pathname === '/api' + path && r.status() === 200);
    await admin.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const data = await (await loaded).json();
    assert.equal(data.tasks[0].version, 1);
    assert.equal(data.agents[0].can_run, allowed);
  };
  await change(1, false);
  await board.getByRole('alert').filter({ hasText: /群内已禁止调用/ }).waitFor();
  assert.equal(await run.isDisabled(), true);
  assert.equal(await confirm.isDisabled(), true);
  await change(2, true);
  await admin.getByLabel('发送方式').locator('option').filter({ hasText: /^@政策问答$/ }).waitFor({ state: 'attached' });
  assert.equal(await run.isDisabled(), true);
  await button(board, '核对当前任务').click();
  await button(board, '运行第 1 步').click();
  assert.equal(await confirm.isChecked(), false);
  await run.click();
  assert.equal(calls.length, 0);
  await confirm.check();
  await run.click();
  await board.getByText('待验收', { exact: true }).waitFor();
  assert.equal(calls.length, 1);
});

test('试点标签在近期样本外仍可查，选择已知标签按整组计算，切换周期不沿用旧表', { timeout: 35000 }, async t => {
  const { owner, a, b, post, api, root } = await fixture(t);
  const chat = await post(owner, root + '/chats', { name: '早期试点', member_ids: [a.id], agent_ids: [] });
  const path = root + '/chats/' + chat.id;
  const message = await post(owner, path + '/messages', { content: '核对保修期' });
  const old = '早期 + A&B#保修';
  for (let i = 0; i < 202; i++) {
    const task = await post(owner, path + '/tasks', { title: '核对 ' + i, chat_version: 1, source_id: message.id,
      pilot: i === 0 ? old : i === 1 || i === 201 ? '跨期' : '近期', assignee_id: a.id, reviewer_id: b.id, steps: [] });
    await api(owner, 'PUT', path + '/tasks/' + task.id, { version: 1, action: 'cancel' });
  }
  await owner.setViewportSize({ width: 390, height: 844 });
  await owner.goto('/');
  await button(owner, '打开导航').click();
  await button(owner, '群聊').click();
  await button(owner, '群任务').click();
  const dialog = owner.getByRole('dialog');
  await button(dialog, '试点对比').click();
  const box = dialog.getByRole('textbox', { name: '完整试点标签' });
  const label = dialog.getByRole('combobox', { name: '试点标签', exact: true });
  const table = dialog.getByRole('table', { name: '试点指标对比' });
  const count = async n => {
    await table.getByRole('row').filter({ hasText: '创建任务' }).getByText(String(n), { exact: true }).waitFor();
  };
  await box.waitFor();
  await count(200);
  assert.doesNotMatch(await label.textContent(), /早期/);
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/pilot-lookup.png' });
  await label.selectOption('跨期');
  await count(2);
  await button(dialog, '清除标签筛选').click();
  await box.fill(old);
  await button(dialog, '按标签查找').click();
  await count(1);
  await dialog.getByText('试点标签 · ' + old).waitFor();
  const files = [];
  owner.on('download', file => files.push(file));
  await owner.route('**/tasks/comparison/export', async route => {
    await post(owner, path + '/tasks', { title: '临时补录', chat_version: 1, source_id: message.id,
      pilot: old, assignee_id: a.id, reviewer_id: b.id, steps: [] });
    await route.continue();
  }, { times: 1 });
  await button(dialog, '下载汇总 CSV').click();
  await dialog.getByText(/可见指标已变化/).waitFor();
  await count(2);
  assert.equal(files.length, 0);
  const pending = Promise.withResolvers();
  const ready = Promise.withResolvers();
  await owner.route('**/tasks/comparison/export', async route => {
    const response = await route.fetch();
    ready.resolve(response.status());
    await pending.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  const aborted = owner.waitForEvent('requestfailed', r => r.url().endsWith('/tasks/comparison/export'));
  await button(dialog, '下载汇总 CSV').click();
  assert.equal(await ready.promise, 200);
  await dialog.getByLabel('创建时间').selectOption('7');
  pending.resolve();
  await aborted;
  await count(200);
  assert.equal(files.length, 0);
  assert.equal(await label.inputValue(), '');
  await box.fill('无对应任务');
  await box.press('Enter');
  await dialog.getByText(/本周期内没有可比较/).waitFor();
  assert.equal(await table.count(), 0);
  await button(dialog, '清除标签筛选').click();
  await count(200);
});
