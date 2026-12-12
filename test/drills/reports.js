import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';

// Only an in-memory workspace, loopback HTTP and local extract Agents.
process.env.DB_PATH = ':memory:';
const { workspace } = await import('../workspace.js');
const { visibleResources } = await import('../../server/resource-access.js');
const { values } = parseArgs({ options: { json: { type: 'boolean' } } });
const cleanup = [];
const results = [];

async function measure(view, size, rounds, read, check) {
  const samples = [];
  for (let i = 0; i < rounds + 3; i++) {
    const start = performance.now();
    const page = await read();
    const elapsed = performance.now() - start;
    check(page);
    if (i >= 3) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  const quantile = p => Number(samples[Math.ceil(p * rounds) - 1].toFixed(2));
  results.push({ view, size, rounds, p50_ms: quantile(.5), p95_ms: quantile(.95) });
}

async function benchmark() {
  const { owner, editor, request, root, local, kb, agent, run } = await workspace({ after: fn => cleanup.push(fn) }, 'reports');
  await request(owner, 'PUT', root + '/agent-policy', { version: 0, per_member: 100 });
  const path = { ...local, shared_id: null };
  const files = limit => visibleResources(editor, path, null, '', 'file', { limit });
  for (let i = 0; i < 80; i++) await run(owner, { name: '摘录报告 ' + i, output: 'file' });
  for (const size of [20, 40, 80]) {
    await measure('file_list', size, 60, () => files(size), page => {
      assert.equal(page.items.length, size);
      assert.equal(!!page.next, size < 80);
    });
  }
  const group = await request(owner, 'POST', root + '/chats', { name: '政策核实', member_ids: [editor.id], agent_ids: [agent.id] });
  const chat = root + '/chats/' + group.id;
  const source = await request(owner, 'POST', chat + '/messages', { content: '确认条款' });
  const read = () => request(editor, 'GET', chat);
  let count = 0;
  for (const size of [1, 10, 25, 50]) {
    while (count < size) {
      const task = await request(owner, 'POST', chat + '/tasks', {
        title: '核实任务 ' + count, source_id: source.id, assignee_id: editor.id, reviewer_id: owner.id, chat_version: 1,
        steps: [{ agent_id: agent.id, version: 1, task: '核实', q: '保修' }],
      });
      const url = chat + '/tasks/' + task.id;
      await request(editor, 'POST', url + '/run', { version: 1 });
      await request(owner, 'PUT', url, { version: 3, action: 'approve', name: '验收报告 ' + count, confirm_publish: true });
      count++;
    }
    await measure('room_http', size, 22, read, page => {
      assert.equal(page.tasks.length, size);
      assert.ok(page.tasks.every(task => task.status === 'done' && task.artifact?.id));
    });
  }
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { version: 0, access: 'none' });
  assert.deepEqual(files(80), { items: [], next: null });
  const denied = await read();
  assert.equal(denied.tasks.length, 50);
  assert.ok(denied.tasks.every(task => task.restricted));
  assert.doesNotMatch(JSON.stringify(denied), /验收报告|政策.md|保修期两年/);
  assert.ok((await request(owner, 'GET', chat)).tasks.every(task => task.artifact?.id));
  if (values.json) console.log(JSON.stringify({ results, revocation_checked: true }));
  else {
    for (const { view, size, p50_ms, p95_ms } of results) {
      console.log((view === 'file_list' ? '报告列表' : '群聊 HTTP') + ' · ' + size + ' 份 · P50 ' + p50_ms + ' ms · P95 ' + p95_ms + ' ms');
    }
    console.log('撤权复核通过。成员不再看到报告及受限任务内容，所有者仍可查看。');
  }
}
try { await benchmark(); } finally { for (const fn of cleanup.reverse()) await fn(); }
