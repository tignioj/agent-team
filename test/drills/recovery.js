import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { parseArgs, promisify } from 'node:util';
import { instance } from '../instance.js';
import { drill, ms, until } from './fixture.js';

const { values } = parseArgs({ options: { json: { type: 'boolean' } } });
const execute = promisify(execFile);
const arrivals = { model: Promise.withResolvers(), write: Promise.withResolvers() };
const calls = { model: 0, writes: [], catalog: 0 };
let credential = randomUUID();

// The fake provider accepts a write but withholds the acknowledgement.
// Its ledger lives outside both service processes and their backups.
function upstream(req, res) {
  req.resume();
  if (req.url === '/catalog' && req.headers.authorization === 'Bearer ' + credential) {
    calls.catalog++;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify([{ id: 'one', name: '时效.md', content: '上游专属条款。' }]));
  }
  if (req.url === '/write') {
    calls.writes.push(req.headers['idempotency-key']);
    arrivals.write.resolve();
    if (calls.writes.length > 1) res.writeHead(204).end();
  } else if (req.url === '/model') {
    calls.model++;
    arrivals.model.resolve();
  } else res.writeHead(404).end();
}

async function sharing({ owner, invite, local, here, idle }, kb, doc) {
  const partner = await invite(2, null);
  const team = await partner.post('/spaces', { name: '产品' });
  const hub = await owner.post('/hubs', { ...local, name: '政策协作' });
  const join = '/hubs/' + hub.id + '/spaces/' + team.id;
  await partner.post(join + '/apply', {});
  const { participation } = await owner.get('/spaces');
  const row = participation.find(p => p.hub_id === hub.id && p.space_id === team.id);
  await owner.post(join + '/approve', { version: row.version });
  const grant = await owner.post(kb + '/grants', { shared_id: hub.id, target_space_id: team.id,
    access: 'read', can_download: false, resource_version: 2 });
  const shared = '?' + new URLSearchParams({ shared_id: hub.id, space_id: team.id });
  const check = async () => {
    const result = await partner.get(kb + '/documents/search' + shared + '&q=保修期');
    assert.equal(result.version, 2);
    assert.equal(result.results[0].name, '政策.md');
    await partner.get(kb + '/download' + shared, 403);
    await partner.get(kb + here, 403);
  };
  const restrict = async () => {
    await owner.api('PUT', kb + '/documents/' + doc.id, { ...local, version: 2,
      name: '政策.md', content: '保修期两年。', scope: 'local' });
    // The grant still selects v2, but a later local-only revision protects
    // older publications immediately, even before the new index is ready.
    const result = await partner.get(kb + '/documents/search' + shared + '&q=保修期');
    assert.equal(result.version, 2);
    assert.deepEqual(result.results, []);
    await partner.get(kb + '/documents/' + doc.id + shared, 404);
    await until(idle, '本地修订索引');
  };
  const revoke = async () => {
    await owner.api('DELETE', '/grants/' + grant.id, { version: grant.version });
    await partner.get(kb + '/documents/search' + shared + '&q=保修期', 403);
  };
  await check();
  return { partner, check, restrict, revoke, grant };
}

// Repeat only the two intentional deletions in the isolated drill. Never
// turn a review file into commands against a real database.
async function personalData({ root, local, here }, editor, path) {
  const memory = await editor.post(root + '/agent-memories', {
    scope: 'personal', title: '演练记忆', content: '保修期需要回访',
  });
  const create = async (title, refs) => {
    const conversation = await editor.post(path + '/conversations', { ...local, version: 1, title });
    const result = await editor.post(path + '/runs', { ...local, version: 1, q: '保修期', conversation, memory_refs: refs });
    return result.conversation;
  };
  const kept = await create('保留对话', [memory]);
  const removed = await create('演练删除', []);
  const url = row => path + '/conversations/' + row.id + here;
  async function erase() {
    const before = await editor.get(url(kept));
    assert.ok(!before.blocked && before.turns.some(turn => turn.answer.includes('回访')));
    assert.equal((await editor.get(url(removed))).version, removed.version);
    await editor.api('DELETE', '/me/agent-memories/' + memory.id, { version: memory.version });
    await editor.api('DELETE', '/conversations/' + removed.id, { version: removed.version });
    const after = await editor.get(url(kept));
    assert.ok(after.blocked && after.turns.every(turn => turn.restricted));
    assert.doesNotMatch(JSON.stringify(after), /回访/);
    await editor.get(url(removed), 404);
  }
  return { memory, removed, erase };
}

async function prepare(state) {
  const { owner, invite, local, root, here, resource, connect, idle, start, restart, tenant, origin } = state;
  const editor = await invite(1);
  const former = await invite(3, 'viewer');
  const source = await connect(credential);
  const sync = version => owner.post(source.endpoint + '/sync', { ...local, version });
  await sync(1);
  await owner.api('PUT', source.endpoint + '/schedule', { ...local, version: 2, minutes: 10 });
  const kb = await resource('kb', '售后政策');
  const library = '/resources/' + kb.id;
  const doc = await owner.post(library + '/documents', { ...local, version: 1, name: '政策.md', content: '保修期两年。' });
  await until(idle, '准备资料');
  const sharingPlan = await sharing(state, library, doc);
  async function offboard() {
    // This account only exists in the disposable fixture. Exercise both
    // controls separately, including a session issued after the rollback.
    const search = library + '/documents/search' + here + '&q=保修期';
    assert.equal((await former.get(search)).results[0].id, doc.id);
    await owner.api('PUT', library + '/members/' + former.id, { access: 'none', version: 0 });
    await former.get(search, 403);
    await owner.api('PATCH', '/users/' + former.id, { active: false, version: 1 });
    assert.equal((await former.get('/session')).user, null);
    await former.get(search, 401);
    await former.login(401);
  }
  const config = { AGENT_MODEL_TENANT_ID: tenant.id, AGENT_MODEL_NAME: 'local-fixture', AGENT_MODEL_URL: origin + '/model',
    AGENT_TOOLS: JSON.stringify([{ ...local, tenant_id: tenant.id, kind: 'api', mode: 'write', id: 'ticket',
      name: '合成工单', url: origin + '/write', parameters: [{ name: 'title', type: 'text' }] }]) };
  await restart(start, config);
  await owner.api('PUT', root + '/agent-policy', { version: 0, allow_model: true });
  const tools = root + '/agent-tools';
  const [descriptor] = (await owner.get(tools)).tools;
  const { id, definition, version } = descriptor;
  const enabled = await owner.api('PUT', tools + '/' + id, { definition, version, enabled: true });
  const sources = [{ id: kb.id, version: 2 }];
  const agent = await resource('agent', '本地核实', { agent: { sources, tools: [{ id, definition }], outputs: ['file'] } });
  const model = await resource('agent', '模拟模型', { agent: { sources, engine: 'model' } });
  const path = '/resources/' + agent.id;
  const personal = await personalData(state, editor, path);
  const answer = await owner.post(path + '/runs', { ...local, version: 1, q: '保修期', output: 'file', name: '核实报告' });
  const report = '/resources/' + answer.artifact.id;
  const job = await owner.post(report + '/exports', { ...local, version: 1 });
  await until(idle, '准备导出');
  assert.equal((await owner.get('/exports/' + job.id)).status, 'ready');
  const chat = await owner.post(root + '/chats', { name: '核实群', member_ids: [editor.id], agent_ids: [agent.id, model.id] });
  const room = root + '/chats/' + chat.id;
  const question = await owner.post(room + '/messages', { content: '保修期多久' });
  const task = await owner.post(room + '/tasks', { chat_version: 1, title: '核实保修', source_id: question.id,
    assignee_id: editor.id, reviewer_id: owner.id, steps: [agent, model].map(a =>
      ({ agent_id: a.id, version: 1, task: '核实条款', q: '保修期' })) });
  const taskPath = room + '/tasks/' + task.id;
  await editor.post(taskPath + '/run', { version: 1 });
  const submit = () => editor.post(path + '/tool-calls', { ...local, version: 1, confirm: true, tool_id: id,
    definition, tool_version: enabled.version, request_key: randomUUID(), arguments: { title: '合成演练' } });
  const denied = await submit(), pending = await submit(), write = await submit();
  const decision = tools + '/calls/' + write.id;
  await owner.post(tools + '/calls/' + denied.id, { action: 'reject' });
  assert.equal(calls.writes.length, 0);
  const imported = '/resources/' + source.kb.id + '/documents/search' + here + '&q=上游专属条款';
  assert.equal((await owner.get(imported)).results.length, 1);
  return { editor, source, sync, doc, sharingPlan, library, job, report, room, taskPath, tools,
    decision, write, pending, denied, imported, submit, personal, former, offboard };
}

async function verifyBusiness(state, plan, marker, lateWrite) {
  const { owner, root, here, local, health } = state;
  const { editor, doc, library, report, taskPath, room, tools, decision, write, pending, denied, job, sharingPlan } = plan;
  for (const user of [owner, editor, sharingPlan.partner, plan.former]) {
    assert.equal((await user.get('/session')).user, null);
    const session = await user.login();
    assert.equal(session.id, user.id);
  }
  // A later revocation is absent from a point-in-time backup. Reapply it
  // inside the isolated drill before considering the instance usable.
  await plan.offboard();
  await sharingPlan.check();
  await sharingPlan.restrict();
  await sharingPlan.revoke();
  await plan.personal.erase();
  assert.equal((await owner.get('/resources' + here)).some(row => row.id === marker.id), false);
  assert.equal((await editor.get(library + '/documents/search' + here + '&q=保修期')).results[0].id, doc.id);
  const artifact = await editor.get(report + here);
  assert.match(artifact.content, /两年/);
  assert.equal(artifact.references[0].document_id, doc.id);
  assert.equal(artifact.references[0].version, 2);
  assert.equal((await owner.get('/exports/' + job.id)).status, 'cancelled');
  await owner.get('/exports/' + job.id + '/download', 403);
  const task = (await editor.get(room)).tasks[0];
  assert.deepEqual([task.status, task.step, task.retry_reason, task.version], ['active', 1, 'interrupted', 5]);
  const history = await editor.get(taskPath + '/history?version=' + task.version);
  assert.deepEqual(history.items.map(row => row.kind), ['failed', 'start', 'advance', 'start', 'create']);
  const { policy } = await owner.get(root + '/agent-policy');
  assert.equal(policy.allow_model, false);
  const restored = await health();
  assert.equal(restored.agents.running, 0);
  assert.equal(restored.agents.interrupted, 1);
  assert.deepEqual(restored.tools, { pending: 0, uncertain: 1 });
  const records = (await owner.get(tools)).calls;
  assert.deepEqual([write, pending, denied].map(entry => records.find(row => row.id === entry.id).status),
    ['uncertain','cancelled','rejected']);
  assert.ok(records.every(entry => !entry.arguments));
  await owner.post(decision, { action: 'approve', confirm: true }, 409);
  assert.deepEqual(calls.writes, [write.id, lateWrite.id]);
  assert.equal(records.some(row => row.id === lateWrite.id), false);
  await owner.post(decision + '/reconcile', { outcome: 'applied', confirm: true });
  assert.equal((await health()).tools.uncertain, 0);
  const audit = (await owner.get('/audit')).events;
  for (const action of ['database.restore','agent.interrupted','tool.reconcile']) {
    assert.equal(audit.filter(event => event.action === action).length, 1);
  }
  const catalog = await owner.get(root + '/sources');
  assert.equal(catalog.sources[0].needs_token, true);
  assert.equal(catalog.connections[0].schedule_id, null);
  const paused = await owner.get(plan.imported);
  assert.equal(paused.results.length, 0);
  assert.equal(paused.index.gap, 'required');
  await owner.post(plan.source.endpoint + '/sync', { ...local, version: 2 }, 403);
  assert.equal(calls.catalog, 1);
}

async function run(state) {
  const { t, owner, start, restart, base, root, resource } = state;
  const restored = await instance(t);
  const plan = await prepare(state);
  const backup = start.path + '.snapshot';
  async function command(...args) {
    const from = performance.now();
    await execute(process.execPath, ['scripts/database.js', ...args], { env: { DB_PATH: start.path }, timeout: 10000 });
    return ms(from);
  }
  const running = [plan.editor.post(plan.taskPath + '/run', { version: 3, confirm_model: true }),
    owner.post(plan.decision, { action: 'approve', confirm: true })];
  const results = Promise.allSettled(running);
  await Promise.all(running.map((request, i) => Promise.race([i ? arrivals.write.promise : arrivals.model.promise,
    request.then(() => assert.fail('上游未等待中断'))])));
  const checkpoint = performance.now();
  const backup_ms = await command('backup', backup);
  const published = performance.now();
  const verify_ms = await command('verify', backup);
  const snapshot = await readFile(backup);
  assert.equal(snapshot.includes(credential), false);
  assert.equal((await stat(backup)).mode & 0o777, 0o600);
  const marker = await resource('file', '备份后新建的标记');
  await plan.offboard();
  await plan.sharingPlan.restrict();
  await plan.sharingPlan.revoke();
  await plan.personal.erase();
  const lateWrite = await plan.submit();
  const approval = await owner.post(plan.tools + '/calls/' + lateWrite.id, { action: 'approve', confirm: true });
  assert.equal(approval.status, 'completed');
  const crash = performance.now();
  const after_backup_ms = ms(published), backup_start_to_crash_ms = ms(checkpoint);
  assert.deepEqual(await start.stop('SIGKILL'), [null, 'SIGKILL']);
  assert.ok((await results).every(row => row.status === 'rejected' && !row.reason.status));
  const restore_ms = await command('restore', backup, restored.path);
  const verify_restored_ms = await command('verify', restored.path);
  assert.ok((await readFile(backup)).equals(snapshot));
  await restart(restored);
  assert.equal((await fetch(base() + '/healthz', { signal: AbortSignal.timeout(5000) })).status, 200);
  const service_ready_ms = ms(crash);
  const details = backup + '.jsonl';
  const review_ms = await command('review', backup, start.path, details);
  const rows = (await readFile(details, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(rows.some(row => row.action === 'grant.revoke' && row.target_id === plan.sharingPlan.grant.id));
  assert.ok(rows.some(row => row.action === 'resource.create' && row.resource_id === marker.id));
  const access = rows.filter(row => row.kind === 'restored_access');
  assert.deepEqual(access.map(row => [row.access_type, row.change, row.target_id ?? row.grant_id]), [
    ['account','disabled',plan.former.id],
    ['local_rule','denied',plan.former.id],
    ['grant','revoked',plan.sharingPlan.grant.id],
  ]);
  assert.equal('/resources/' + access[1].resource_id, plan.library);
  const exposed = rows.filter(row => row.kind === 'restored_publications');
  assert.equal(exposed.length, 1);
  assert.deepEqual([exposed[0].grant_id, exposed[0].target_id, exposed[0].resource_version, exposed[0].restricted_at_version],
    [plan.sharingPlan.grant.id, plan.doc.id, 2, 3]);
  assert.ok(rows.some(row => row.event_id === exposed[0].event_id && row.action === 'document.update'));
  const personal = rows.filter(row => row.kind === 'restored_records');
  assert.deepEqual(personal.map(row => [row.record_type, row.target_id, row.change, row.backup_conversations]), [
    ['conversation', plan.personal.removed.id, 'missing', 1],
    ['personal_memory', plan.personal.memory.id, 'missing', 1],
  ]);
  assert.ok(personal.every(row => row.event_id > 0));
  assert.doesNotMatch(JSON.stringify(rows), /保留对话|演练记忆|回访|演练删除/);
  const writes = rows.filter(row => row.kind === 'external_writes');
  assert.deepEqual(writes.map(row => row.call_id), calls.writes);
  assert.deepEqual(writes.map(row => row.backup_status), ['running', null]);
  await verifyBusiness(state, plan, marker, lateWrite);
  const business_checked_ms = ms(crash);
  credential = randomUUID();
  await owner.api('PUT', root + '/sources/' + plan.source.source, { version: 1, token: credential });
  assert.equal((await plan.sync(2)).changed, 0);
  assert.equal((await owner.get(plan.imported)).results.length, 1);
  assert.deepEqual(calls, { model: 1, writes: [plan.write.id, lateWrite.id], catalog: 2 });
  return { node: process.version, snapshot_bytes: snapshot.length, backup_ms, verify_ms, after_backup_ms, backup_start_to_crash_ms,
    restore_ms, verify_restored_ms, service_ready_ms, review_ms, business_checked_ms, source_revalidated_ms: ms(crash),
    missing_markers: 1, revocations_reapplied: 1, restrictions_reapplied: exposed.length, personal_deletions_reapplied: personal.length,
    accounts_disabled: 1, local_denials_reapplied: 1,
    interrupted_steps: 1, reconciled_writes: writes.length,
    replayed_requests: calls.model + calls.writes.length - 3 };
}

const outcome = await drill(run, upstream);
if (values.json) console.log(JSON.stringify(outcome));
else {
  console.log('临时双团队恢复演练已通过，时间单位为毫秒。', outcome);
  console.log('旧登录已失效，已补做文档范围收紧、撤权和个人数据删除。中断的群步骤保留进度，已核对模拟写入，已用新凭据重验同步。');
}
