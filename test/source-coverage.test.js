import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace, service, enableModel } from './workspace.js';
import { mockSourceHosts } from './fixtures/source-hosts.js';

const { processNextIndex } = await import('../server/indexing.js');

async function mixedLibrary(t, name, share = false) {
  const state = await workspace(t, name);
  const { request, owner, editor, root, kb, local, create, db } = state;
  const remote = { ok: true, calls: 0, documents: [{ id: 'ex', name: '例外.md', content: '样机保修期只有三个月。' }] };
  const upstream = await service(t, async (_, res) => {
    remote.calls++;
    if (remote.pause) {
      remote.pause.started.resolve();
      await remote.pause.finish.promise;
    }
    if (!remote.ok) return res.writeHead(503).end();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(remote.documents));
  });
  mockSourceHosts(t, { 'docs.example.org': upstream.url });
  const source = await request(owner, 'POST', root + '/sources', {
    name: '来源目录名称', kind: 'api', url: 'https://docs.example.org/kb', ttl_minutes: 10, allow_share: share,
  });
  const path = '/resources/' + kb.id + '/connectors';
  const binding = await request(owner, 'POST', path, { ...local, source_key: source.id, version: 2, share });
  const endpoint = path + '/' + binding.id;
  const sync = (version = 3, code = 200) => request(owner, 'POST', endpoint + '/sync', { ...local, version }, code);
  await sync(2);
  while (processNextIndex()) {}
  const config = { sources: [{ id: kb.id, version: 3 }], outputs: ['file', 'app'], search_mode: 'hybrid' };
  const assistant = await create('agent', '售后复核', config);
  const ask = (output = 'preview', code = 200) => request(editor, 'POST', '/resources/' + assistant.id + '/runs',
    { ...local, q: '保修期', version: 1, output, name: '保修规定' }, code);
  function expire() {
    db.prepare('UPDATE data_connections SET expires_at=? WHERE id=?').run(Date.now() - 1, binding.id);
  }
  return { ...state, assistant, remote, endpoint, sync, ask, expire, config };
}

test('混合库在同步、失败和过期时允许带提示预览，必需来源恢复后才保存完整产物', async t => {
  const { sync, ask, remote, expire, request, editor, local, docs, run } = await mixedLibrary(t, 'mixed');
  assert.equal((await ask('file')).references.length, 2);
  remote.pause = { started: Promise.withResolvers(), finish: Promise.withResolvers() };
  remote.ok = false;
  const pending = sync(3, 422);
  try {
    await Promise.race([remote.pause.started.promise, pending.then(() => assert.fail('未进入同步'))]);
    const preview = await ask();
    assert.match(preview.warnings[0], /必需资料不可用/);
    assert.doesNotMatch(JSON.stringify(preview), /来源目录名称|例外.md|三个月|docs.example/);
    assert.equal(preview.references.length, 1);
    await ask('file', 409);
  } finally {
    remote.pause.finish.resolve();
    await pending;
  }
  await ask('app', 409);
  assert.equal((await run(editor, { output: 'file', name: '早期手册' })).references.length, 1,
    '未包含该来源的 v2 不应被阻断');
  remote.ok = true;
  remote.pause = null;
  await sync();
  assert.match((await ask('file')).answer, /三个月/);
  expire();
  const result = await request(editor, 'GET', docs + '/search?' + new URLSearchParams({ ...local, q: '保修期' }));
  assert.equal(result.index.gap, 'required');
  assert.equal(result.results.length, 1);
  await ask('file', 409);
  await sync();
  remote.documents = [];
  await sync();
  await ask('file', 409); // Still bound to v3 with an upstream tombstone.
});

test('来源策略按绑定授权并发校验，可选来源的缺失说明随产物保留，同步间隔过长须确认', async t => {
  const { endpoint, request, owner, editor, local, ask, expire, db, here } = await mixedLibrary(t, 'optional');
  const set = (actor, policy_version, required, code) => request(actor, 'PUT', endpoint + '/requirement',
    { ...local, version: 3, policy_version, required }, code);
  await set(editor, 1, false, 403);
  await set(owner, 1, 'false', 400);
  assert.deepEqual(await set(owner, 1, false), { policy_version: 2, required: false });
  await set(owner, 1, true, 409);
  const plan = (minutes, confirm_gap, code) => request(owner, 'PUT', endpoint + '/schedule',
    { ...local, version: 3, minutes, confirm_gap }, code);
  await plan(10, false, 400);
  await plan(60, 'true', 400);
  await plan(60, true);
  expire();
  const { artifact } = await ask('file');
  const report = await request(editor, 'GET', '/resources/' + artifact.id + here);
  assert.match(report.content, /部分可选资料不可用/);
  assert.doesNotMatch(report.content, /例外.md|三个月|来源目录名称/);
  await set(owner, 2, true);
  await ask('file', 409);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='source.requirement' AND result='allowed' AND user_id=?")
    .get(owner.id).n, 2);
});

test('共享路径对仅本空间的暂停来源不提示，已发布范围内的暂停来源只返回通用提示', async t => {
  for (const share of [false, true]) {
    const { owner, editor, request, local, kb, expire, docs } = await mixedLibrary(t, 'scope-' + share, share);
    const hub = await request(owner, 'POST', '/hubs', { ...local, name: '共享手册' });
    await request(owner, 'POST', '/resources/' + kb.id + '/grants', {
      shared_id: hub.id, resource_version: 3, access: 'read', can_search: true,
    });
    expire();
    const query = new URLSearchParams({ ...local, shared_id: hub.id, q: '保修期' });
    const result = await request(editor, 'GET', docs + '/search?' + query);
    assert.equal(result.index?.gap, share ? 'required' : undefined);
    assert.equal(result.results.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /来源目录名称|例外.md|三个月/);
  }
});

test('模型响应期间未命中的必需来源过期，正式产物不落库', async t => {
  const state = await mixedLibrary(t, 'stale-model');
  const { request, owner, create, config, local, expire, db } = state;
  await enableModel(t, state, () => { expire(); return '运费由卖方承担 [1]'; });
  const assistant = await create('agent', '模型助手', { ...config, engine: 'model' });
  const result = await request(owner, 'POST', '/resources/' + assistant.id + '/runs',
    { ...local, version: 1, q: '运费', output: 'file', name: '不可提交', confirm_model: true }, 409);
  assert.match(result.error, /必需资料/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM resources WHERE name='不可提交'").get().n, 0);
});

test('群任务对每个已执行步骤复查必需来源，验收与保存报告均不能绕过', async t => {
  const { request, owner, editor, root, assistant, create, local, expire, sync } = await mixedLibrary(t, 'review');
  const secondLibrary = await create('kb', '配送');
  await request(owner, 'POST', '/resources/' + secondLibrary.id + '/documents',
    { ...local, version: 1, name: '配送.md', content: '运费在发货后结算。' });
  while (processNextIndex()) {}
  const agent = await create('agent', '配送核实', { sources: [{ id: secondLibrary.id, version: 2 }], outputs: ['file'] });
  const room = await request(owner, 'POST', root + '/chats', {
    name: '复核', member_ids: [editor.id], agent_ids: [assistant.id, agent.id],
  });
  const base = root + '/chats/' + room.id;
  const source = await request(owner, 'POST', base + '/messages', { content: '请核实运费' });
  const task = await request(owner, 'POST', base + '/tasks', {
    source_id: source.id, title: '核实', chat_version: 1, assignee_id: editor.id, reviewer_id: owner.id,
    steps: [assistant.id, agent.id].map(agent_id => ({ agent_id, version: 1, task: '核实', q: '运费' })),
  });
  const path = base + '/tasks/' + task.id;
  const run = (version, code) => request(editor, 'POST', path + '/run', { version }, code);
  expire();
  await run(1, 409);
  await sync();
  const first = await run(1);
  const second = await run(first.version);
  const approve = (save, code) => request(owner, 'PUT', path, {
    action: 'approve', version: second.version, ...(save && { confirm_publish: true, name: '运费核实' }),
  }, code);
  expire();
  await approve(true, 409);
  await approve(false, 409);
  await sync();
  assert.ok((await approve(true)).artifact);
});

test('导入关联丢失或串到其他来源时不退回本地文档，引用报告不可读，停止同步与正式发布', async t => {
  const { request, owner, editor, local, here, docs, kb, root, db, expire, ask, sync, remote } = await mixedLibrary(t, 'lost-import');
  const url = docs + '/search' + here + '&q=样机';
  const query = () => request(editor, 'GET', url);
  const imported = (await query()).results[0];
  assert.equal(imported.name, '例外.md');
  const report = '/resources/' + (await ask('file')).artifact.id + here;
  assert.match((await request(editor, 'GET', report)).content, /三个月/);
  const source = await request(owner, 'POST', root + '/sources', {
    name: '另一来源', kind: 'api', url: 'https://docs.example.org/other',
  });
  const binding = await request(owner, 'POST', '/resources/' + kb.id + '/connectors',
    { ...local, source_key: source.id, version: 3, required: false });
  db.prepare('UPDATE data_connections SET expires_at=? WHERE id=?').run(Date.now() + 600000, binding.id);
  expire();
  assert.deepEqual((await query()).results, []);
  const verify = async () => {
    const search = await query();
    assert.deepEqual(search.results, []);
    assert.equal(search.index.gap, 'required');
    const list = await request(editor, 'GET', docs + here);
    assert.deepEqual(list.documents.map(d => d.name), ['政策.md']);
    await request(editor, 'GET', docs + '/' + imported.id + here, undefined, 404);
    await request(editor, 'GET', report, undefined, 403);
    await ask('file', 409);
    await sync(3, 409);
    assert.equal(remote.calls, 1, '关联异常时不再访问外部来源');
  };
  const origin = db.prepare('SELECT connection_id FROM imported_documents WHERE document_id=?').get(imported.id);
  const mark = db.prepare('UPDATE document_versions SET source_connection_id=? WHERE document_id=?');
  mark.run(null, imported.id);
  await verify();
  mark.run(origin.connection_id, imported.id);
  db.prepare('UPDATE imported_documents SET connection_id=? WHERE document_id=?').run(binding.id, imported.id);
  await verify();
  db.prepare('DELETE FROM imported_documents WHERE document_id=?').run(imported.id);
  await verify();
});
