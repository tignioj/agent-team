import assert from 'node:assert/strict';
import test from 'node:test';
import { backup, DatabaseSync } from 'node:sqlite';
import { stat, readFile, writeFile, copyFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { instance } from './instance.js';
import { setup } from './helpers.js';
import { workspace } from './workspace.js';
import { legacyDatabase } from './fixtures/legacy-database.js';

const { processNextIndex } = await import('../server/indexing.js');
const run = promisify(execFile);
const cli = (path, ...args) => run(process.execPath, ['scripts/database.js', ...args], { env: { DB_PATH: path } });

test('在线备份含 WAL，恢复到新库保留版本、有效权限、审计与索引，隔离旧凭证和外部任务', async t => {
  const { db, call, request } = await setup(t);
  const start = await instance(t);
  const original = start.path + '.live';
  const file = start.path + '.backup';
  const login = { email: 'restore@example.test', password: 'test-only-1234' };
  const owner = await request(null, 'POST', '/register', { name: '所有者', tenant: '恢复测试', ...login });
  const { tenant } = await call(owner.cookie, 'GET', '/session');
  const post = (path, data) => call(owner.cookie, 'POST', path, data);
  const invite = await post('/invitations', { email: 'member@example.test' });
  const other = { email: 'member@example.test', password: login.password };
  const editor = await call(null, 'POST', '/invitations/accept', { name: '协作者', token: invite.token, ...other });
  await post('/invitations', { email: 'pending@example.test' });
  const { id: space_id } = await post('/spaces', { name: '测试' });
  const scope = { space_id };
  const root = '/spaces/' + space_id;
  await post(root + '/members', { user_id: editor.id, role: 'editor' });
  const create = (kind, agent) => post('/resources', { ...scope, kind, name: kind, content: '原简介', agent });
  const kb = await create('kb');
  const path = '/resources/' + kb.id;
  await post(path + '/documents', { ...scope, version: 1, name: '保修.md', content: '保修两年' });
  while (processNextIndex()) {}
  await call(owner.cookie, 'PUT', path + '/members/' + editor.id, { access: 'none', version: 0 });
  await call(owner.cookie, 'PUT', root + '/agent-policy', { version: 0, allow_model: true });
  const app = await create('app');
  const agent = await create('agent', { sources: [{ id: kb.id, version: 2 }], outputs: ['file'] });
  const info = [tenant.id, space_id];
  db.prepare("INSERT INTO app_deployments(id,tenant_id,space_id,resource_id,version,state) VALUES('legacy',?,?,?,1,'active')").run(...info, app.id);
  db.prepare("INSERT INTO sandbox_settings VALUES(?,?,1,'docker',5)").run(...info);
  db.prepare("INSERT INTO sandbox_instances(id,tenant_id,space_id,provider,handle,expires_at) VALUES('old',?,?,'docker','legacy',1)").run(...info);
  db.prepare("INSERT INTO agent_tools VALUES(?,?,'notify','abc',1,1)").run(...info);
  const feed = await post(root + '/sources', { name: '手册', kind: 'api', url: 'https://docs.example.org/feed', token: 'backup-credential' });
  const model = await post('/models', { name: '文档问答', model: 'chat', url: 'https://api.example.org/chat', key: 'backup-model-secret' });
  const connection = await post(path + '/connectors', { ...scope, version: 2, source_key: feed.id });
  const binding = path + '/connectors/' + connection.id;
  db.prepare('UPDATE data_connections SET expires_at=? WHERE id=?').run(Date.now()+600000, connection.id);
  await call(owner.cookie, 'PUT', binding + '/schedule', { ...scope, version: 2, minutes: 60 });
  const run = await post('/resources/' + agent.id + '/runs', { ...scope, version: 1, q: '保修' });
  const spaceVersion = db.prepare('SELECT version FROM spaces WHERE id=?').get(space_id).version;
  await post(root + '/transfer', { version: spaceVersion, to_user_id: editor.id });
  db.prepare("UPDATE agent_runs SET status='running',finished_at=NULL WHERE id=?").run(run.id);
  for (const status of ['pending','running']) {
    db.prepare(`INSERT INTO tool_calls(id,tenant_id,space_id,agent_id,agent_version,user_id,tool_id,definition,tool_version,request_key,mode,status,arguments)
      VALUES(?,?,?,?,1,?,'notify','abc',1,?,'write',?,'{}')`).run(status, ...info, agent.id, owner.data.id, status, status);
  }
  await backup(db, original);
  const live = new DatabaseSync(original);
  try {
    live.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    live.prepare("INSERT INTO audit_events(tenant_id,executor,action,result) VALUES(?,'worker','test.wal','allowed')").run(tenant.id);
    assert.ok((await stat(original + '-wal')).size > 0);
    await cli(original, 'backup', file);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const bytes = await readFile(file);
    assert.equal(bytes.includes('backup-credential'), false);
    assert.equal(bytes.includes('backup-model-secret'), false);
    await cli(original, 'verify', file);
    await cli(original, 'restore', file, start.path);
    assert.equal((await stat(start.path)).mode & 0o777, 0o600);
    await assert.rejects(cli(original, 'restore', file, original), /已存在/);
    await assert.rejects(cli(original, 'backup', file), /已存在/);
    assert.ok((await readFile(file)).equals(bytes));
    assert.equal(live.prepare('SELECT count(*) AS n FROM sessions').get().n, 2);
    assert.equal(live.prepare('SELECT count(*) AS n FROM app_deployments').get().n, 1);
    assert.equal(live.prepare('SELECT pending_owner_id FROM spaces WHERE id=?').get(space_id).pending_owner_id, editor.id);
  } finally { live.close(); }
  const fresh = new DatabaseSync(start.path, { readOnly: true });
  try {
    for (const table of ['sessions','invitations','mcp_tokens','source_schedules','app_deployments','sandbox_instances']) {
      assert.equal(fresh.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0, table);
    }
    assert.equal(fresh.prepare("SELECT count(*) AS n FROM audit_events WHERE action IN ('test.wal','database.restore','agent.interrupted')").get().n, 3);
    assert.equal(fresh.prepare('SELECT provider FROM sandbox_settings').get().provider, null);
    assert.equal(fresh.prepare('SELECT expires_at FROM data_connections').get().expires_at, null);
    assert.equal(fresh.prepare('SELECT length(token) AS n FROM space_sources WHERE id=?').get(feed.id).n, 0);
    const restoredModel = fresh.prepare('SELECT enabled, length(token) AS n FROM tenant_models WHERE id=?').get(model.id);
    assert.equal(restoredModel.enabled, 0);
    assert.equal(restoredModel.n, 0);
    assert.equal(fresh.prepare('SELECT enabled FROM agent_tools').get().enabled, 0);
    assert.equal(fresh.prepare('SELECT allow_model FROM agent_policies').get().allow_model, 0);
    const restored = fresh.prepare('SELECT * FROM spaces WHERE id=?').get(space_id);
    assert.equal(restored.pending_owner_id, null);
    assert.equal(restored.recovery_by, null);
    assert.equal(restored.owner_id, owner.data.id);
    assert.equal(restored.version, spaceVersion + 2);
    assert.deepEqual(fresh.prepare('SELECT status,arguments FROM tool_calls ORDER BY id').all().map(x => [x.status,x.arguments]),
      [['cancelled',null],['uncertain',null]]);
    assert.deepEqual(fresh.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { fresh.close(); }
  const base = await start() + '/api';
  async function signin(body) {
    const response = await fetch(base + '/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  }
  const query = '?space_id=' + space_id;
  const get = (cookie, url) => fetch(base + path + url, { headers: { Cookie: cookie } });
  assert.equal((await get(owner.cookie, query)).status, 401);
  const cookie = await signin(login);
  const catalog = await (await fetch(base + root + '/sources', { headers: { Cookie: cookie } })).json();
  assert.equal(catalog.sources[0].needs_token, true);
  assert.equal(catalog.connections[0].available, false);
  assert.equal((await fetch(base + binding + '/sync', {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...scope, version: 2 }),
  })).status, 403);
  assert.equal((await (await get(cookie, query)).json()).version, 2);
  const result = await (await get(cookie, '/documents/search' + query + '&q=保修两年')).json();
  assert.equal(result.results[0].name, '保修.md');
  assert.equal((await get(await signin(other), query)).status, 403);
});

test('拒绝空库、非数据库、辅助文件冲突和损坏的全文索引，不留下半成品', async t => {
  const { db } = await setup(t);
  const { path } = await instance(t);
  const file = path + '.bad';
  await writeFile(file, 'invalid');
  await assert.rejects(cli(file, 'restore', file, path));
  await assert.rejects(stat(path), { code: 'ENOENT' });
  await writeFile(file, '');
  await assert.rejects(cli(file, 'verify', file));
  await backup(db, file);
  await writeFile(path + '-wal', 'existing');
  await assert.rejects(cli(file, 'backup', path), /已存在/);
  const invalid = file + '.index';
  await copyFile(file, invalid);
  const connection = new DatabaseSync(invalid);
  connection.exec("INSERT INTO document_search(rowid,body) VALUES(999999,'不属于任何文档的额外索引')");
  connection.close();
  await assert.rejects(cli(file, 'verify', invalid));
  await assert.rejects(cli(file, 'restore', invalid, path + '.second'));
  await assert.rejects(stat(path + '.second'), { code: 'ENOENT' });
});

for (const indexed of [false, true]) {
  test('初期' + (indexed ? '文件检索' : '文本资源') + '库可在升级前离线备份，迁移仅作用于副本', async t => {
    const { path } = await instance(t);
    const source = path + '.legacy', file = path + '.pre-upgrade';
    const original = new DatabaseSync(source);
    try { legacyDatabase(original, indexed); } finally { original.close(); }
    const before = await readFile(source);
    const backup = await cli(source, 'backup', file);
    assert.match(backup.stdout, /临时副本完成迁移校验/);
    if (!indexed) assert.match(backup.stdout, /原版无全文索引/);
    const snapshot = await readFile(file);
    await cli(source, 'verify', file);
    await cli(source, 'restore', file, path);
    assert.deepEqual(await readFile(source), before);
    assert.deepEqual(await readFile(file), snapshot);
    const old = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(old.prepare("SELECT 1 FROM sqlite_schema WHERE name='agent_runs'").get(), undefined);
      assert.equal(old.prepare('SELECT digest FROM sessions').get().digest, 'old-session');
      assert.equal(old.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='document_search'").get().n, Number(indexed));
    } finally { old.close(); }
    const restored = new DatabaseSync(path, { readOnly: true });
    try {
      const version = restored.prepare('SELECT * FROM resource_versions').get();
      assert.equal(version.name, indexed ? '旧产品手册' : '产品知识库');
      assert.equal(version.content, '原有资料');
      assert.equal(restored.prepare('SELECT count(*) n FROM sessions').get().n, 0);
      assert.equal(restored.prepare("SELECT count(*) n FROM audit_events WHERE action='database.restore'").get().n, 1);
      const grant = restored.prepare('SELECT * FROM grants').get();
      assert.equal(grant.resource_version, 1);
      assert.equal(grant.can_run, 0);
      assert.equal(grant.can_download, 0);
      assert.equal(restored.prepare("SELECT count(*) n FROM document_search WHERE document_search MATCH '三年保修'").get().n,
        Number(indexed));
    } finally { restored.close(); }
  });
}

test('缺表、缺列、损坏的旧全文索引不能降级为无索引快照，拒绝发布目标文件', async t => {
  const { path } = await instance(t);
  for (const [i, damage] of [
    'DROP TABLE document_search',
    'DROP TABLE document_chunks',
    'DROP TABLE resource_acl',
    'ALTER TABLE sessions RENAME COLUMN digest TO removed',
    "INSERT INTO document_search(document_search,rowid,body) VALUES('delete',1,'三年保修')",
  ].entries()) {
    const source = path + '.damaged-' + i;
    const db = new DatabaseSync(source);
    try { legacyDatabase(db, true); db.exec(damage); }
    finally { db.close(); }
    const before = await readFile(source);
    await assert.rejects(cli(source, 'backup', path));
    await assert.rejects(cli(source, 'verify', source));
    await assert.rejects(cli(source, 'restore', source, path));
    await assert.rejects(stat(path), { code: 'ENOENT' });
    assert.deepEqual(await readFile(source), before);
  }
});

test('SQLite 与全文索引自身一致时仍能识别原文、分段和资源版本损坏', async t => {
  const { path } = await instance(t);
  for (const [i, [damage, expected]] of [
    ["UPDATE resource_versions SET content='损坏正文'", /资源版本正文/],
    ['UPDATE resources SET version=9', /当前版本缺失/],
    ['UPDATE document_versions SET size=size+1', /大小或摘要/],
    ['UPDATE document_versions SET chunk_count=0', /分段数量/],
    ['DELETE FROM document_chunks', /分段缺失/],
    ['UPDATE document_chunks SET offset=3', /分段与修订原文/],
    [`DELETE FROM document_chunks;
      INSERT INTO document_chunks(version_id,ordinal,offset,body) VALUES(1,1,0,'错位内容')`, /分段与修订原文/],
  ].entries()) {
    const source = path + '.logical-' + i;
    const db = new DatabaseSync(source);
    try {
      legacyDatabase(db, true);
      db.exec(damage);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      db.exec("INSERT INTO document_search(document_search,rank) VALUES('integrity-check',1)");
    } finally { db.close(); }
    const before = await readFile(source);
    for (const args of [['verify', source], ['backup', path], ['restore', source, path]]) {
      await assert.rejects(cli(source, ...args), error => {
        assert.match(error.stderr, expected);
        assert.doesNotMatch(error.stderr, /损坏正文|错位内容|三年保修|原有资料/);
        return true;
      });
    }
    await assert.rejects(stat(path), { code: 'ENOENT' });
    assert.deepEqual(await readFile(source), before);
  }
});

test('校验兼容跨分段的补充字符、历史修订、排队和正常失败中的索引', async t => {
  const { owner, request, local, docs, db } = await workspace(t, 'snapshot-chunks');
  const { path } = await instance(t);
  const extra = await request(owner, 'POST', docs, { ...local, version: 2,
    name: '边界.md', content: '文'.repeat(799) + '😀' + '例'.repeat(79) + '😀结束' });
  while (processNextIndex()) {}
  await request(owner, 'PUT', docs + '/' + extra.id, { ...local, version: 3, name: '边界.md', content: '已修订' });
  await request(owner, 'POST', docs, { ...local, version: 4, name: '待索引.md', content: '正在排队' });
  db.prepare("UPDATE document_versions SET status='failed' WHERE document_id=? AND revision=2").run(extra.id);
  await backup(db, path);
  await cli(path, 'verify', path);
  await cli(path, 'restore', path, path + '.restored');
});

test('快照核对群任务进度、消息归属和执行记录，兼容没有起始事件的旧任务', async t => {
  const { path } = await instance(t);
  const { owner, editor, db, root, agent, request } = await workspace(t, 'snapshot-tasks');
  const create = name => request(owner, 'POST', root + '/chats', { name, member_ids: [editor.id], agent_ids: [agent.id] });
  const first = await create('第一群'), second = await create('第二群');
  const room = root + '/chats/' + first.id;
  const source = await request(owner, 'POST', room + '/messages', { content: '核实政策' });
  const other = await request(owner, 'POST', root + '/chats/' + second.id + '/messages', { content: '隔离消息' });
  const task = await request(owner, 'POST', room + '/tasks', { title: '私有任务标题', chat_version: 1,
    source_id: source.id, assignee_id: editor.id, reviewer_id: owner.id,
    steps: [{ agent_id: agent.id, version: 1, task: '私有步骤说明', q: '保修' }] });
  const endpoint = room + '/tasks/' + task.id;
  await request(editor, 'POST', endpoint + '/run', { version: 1 });
  await request(owner, 'PUT', endpoint, { version: 3, action: 'return', note: '重做' });
  await request(editor, 'POST', endpoint + '/run', { version: 4 });
  await request(owner, 'PUT', endpoint, { version: 6, action: 'approve', confirm_publish: true, name: '报告' });
  const good = path + '.tasks';
  await backup(db, good);
  const result = await cli(good, 'verify', good);
  assert.match(result.stdout, /群任务进度/);
  assert.doesNotMatch(result.stdout, /缺少初始记录/);
  const copy = async (label, sql, ...args) => {
    const file = good + '-' + label;
    await copyFile(good, file);
    const fixture = new DatabaseSync(file);
    try {
      assert.ok(fixture.prepare(sql).run(...args, task.id).changes);
      assert.equal(fixture.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(fixture.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { fixture.close(); }
    return file;
  };
  const damage = [
    ["UPDATE chat_tasks SET steps='{}' WHERE id=?", /进度或步骤/],
    ["UPDATE chat_tasks SET steps=json_set(steps,'$[0].version',88) WHERE id=?", /Agent 版本/],
    ["UPDATE chat_tasks SET source_id=? WHERE id=?", /消息或运行关联/, other.id],
    ["UPDATE chat_task_events SET message_id=? WHERE version=3 AND task_id=?", /执行记录与消息/, other.id],
    ["UPDATE chat_task_events SET kind='cancel' WHERE version=7 AND task_id=?", /执行记录与任务进度/],
    ["DELETE FROM chat_task_events WHERE version=4 AND task_id=?", /执行记录与任务进度/],
    ["DELETE FROM chat_task_events WHERE version IN (1,4) AND task_id=?", /后续执行记录不连续/],
    ['UPDATE artifact_citations SET ordinal=ordinal+10 WHERE output_id=(SELECT artifact_id FROM chat_tasks WHERE id=?)', /产物来源/],
    ['DELETE FROM artifact_citations WHERE output_id=(SELECT artifact_id FROM chat_tasks WHERE id=?)', /产物来源/],
    ['UPDATE resources SET evidence_digest=? WHERE id=(SELECT artifact_id FROM chat_tasks WHERE id=?)', /产物来源/, 'a'.repeat(64)],
    ['UPDATE agent_runs SET output_id=NULL WHERE output_id=(SELECT artifact_id FROM chat_tasks WHERE id=?)', /产物创建记录/],
  ];
  for (const [index, [sql, expected, ...params]] of damage.entries()) {
    const bad = await copy(index, sql, ...params);
    const before = await readFile(bad);
    for (const command of [['verify', bad], ['restore', bad, path]]) {
      await assert.rejects(cli(bad, ...command), error => {
        assert.match(error.stderr, expected);
        assert.doesNotMatch(error.stderr, /私有任务标题|私有步骤说明|隔离消息/);
        return true;
      });
    }
    await assert.rejects(stat(path), { code: 'ENOENT' });
    assert.deepEqual(await readFile(bad), before);
  }
  for (const start of [5,8]) {
    const legacy = await copy('old' + start, 'DELETE FROM chat_task_events WHERE version<? AND task_id=?', start);
    const target = legacy + '.out';
    const restored = await cli(legacy, 'restore', legacy, target);
    assert.match(restored.stdout, /1 个群任务缺少初始记录/);
    const live = new DatabaseSync(target, { readOnly: true });
    try {
      assert.equal(live.prepare('SELECT count(*) n FROM chat_task_events WHERE task_id=?').get(task.id).n, 8 - start);
      assert.equal(live.prepare('SELECT status FROM chat_tasks WHERE id=?').get(task.id).status, 'done');
    } finally { live.close(); }
  }
  const beforeCategories = good + '.pre-category';
  await copyFile(good, beforeCategories);
  const old = new DatabaseSync(beforeCategories);
  try {
    old.exec(`ALTER TABLE chat_task_events DROP COLUMN return_category;
      ALTER TABLE resources DROP COLUMN evidence_digest;
      DROP INDEX runs_by_output;
      DROP INDEX tasks_by_artifact;`);
  } finally { old.close(); }
  const raw = await readFile(beforeCategories);
  const upgraded = await cli(beforeCategories, 'restore', beforeCategories, beforeCategories + '.out');
  assert.match(upgraded.stdout, /旧版数据库已在临时副本完成迁移校验/);
  assert.deepEqual(await readFile(beforeCategories), raw);
  const restored = new DatabaseSync(beforeCategories + '.out', { readOnly: true });
  try {
    const decision = restored.prepare("SELECT return_category FROM chat_task_events WHERE task_id=? AND kind='return'").get(task.id);
    assert.equal(decision.return_category, null);
    assert.equal(restored.prepare('SELECT count(*) n FROM chat_task_events WHERE task_id=?').get(task.id).n, 7);
  } finally { restored.close(); }
});

test('备份逐层核对群引用、原运行和文档修订，跨群同样的空依赖不能混用', async t => {
  const { path } = await instance(t);
  const { owner, editor, db, request, root, agent, kb } = await workspace(t, 'snapshot-quotes');
  const create = async name => root + '/chats/' + (await request(owner, 'POST', root + '/chats',
    { name, member_ids: [editor.id], agent_ids: [agent.id] })).id;
  const first = await create('甲群'), other = await create('乙群');
  const message = body => request(owner, 'POST', first + '/messages', body);
  const outsider = await request(owner, 'POST', other + '/messages', { content: '异群消息' });
  const source = await message({ content: '原始消息' });
  const plain = await message({ content: '人工转述', reply_to: source.id });
  await message({ agent_id: agent.id, version: 1, content: '保修' });
  const answer = (await request(owner, 'GET', first)).messages.at(-1);
  const quoting = await message({ content: '带原文的引用', reply_to: answer.id });
  await message({ content: '另一分支', reply_to: answer.id });
  await message({ content: '深层引用', reply_to: quoting.id });
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { version: 0, access: 'none' });
  const good = path + '.quotes';
  await backup(db, good);
  assert.match((await cli(good, 'verify', good)).stdout, /群消息引用/);
  await cli(good, 'restore', good, good + '.restored');
  const bad = [
    ['UPDATE chat_messages SET reply_to=? WHERE id=?', outsider.id, plain.id],
    ['UPDATE chat_messages SET reply_to=? WHERE id=?', plain.id, plain.id],
    ["UPDATE chat_messages SET lineage='{}' WHERE id=?", quoting.id],
    ["UPDATE chat_messages SET lineage=json_set(lineage,'$.agents',json('[]')) WHERE id=?", quoting.id],
    ["UPDATE chat_messages SET inputs='[]' WHERE id=?", answer.id],
    ["UPDATE chat_messages SET inputs=json_set(inputs,'$[0].revision',24) WHERE id=?", answer.id],
    ["UPDATE chat_messages SET inputs=json_set(inputs,'$[0].mode','read') WHERE id=?", answer.id],
    ['UPDATE chat_messages SET user_id=? WHERE id=?', editor.id, answer.id],
  ];
  for (const [index, [sql, ...args]] of bad.entries()) {
    const file = good + '-damaged-' + index;
    await copyFile(good, file);
    const copy = new DatabaseSync(file);
    try {
      assert.equal(copy.prepare(sql).run(...args).changes, 1);
      assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(copy.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { copy.close(); }
    const before = await readFile(file);
    for (const command of [['verify', file], ['restore', file, path]]) {
      await assert.rejects(cli(file, ...command), err => {
        assert.match(err.stderr, /群消息引用/);
        assert.doesNotMatch(err.stderr, /原始消息|异群消息|带原文的引用|保修期两年/);
        return true;
      });
    }
    await assert.rejects(stat(path), { code: 'ENOENT' });
    assert.deepEqual(await readFile(file), before);
  }
});

test('个人对话的备份和恢复区分合法记忆移除、旧版记录和损坏的问答链', async t => {
  const temp = await instance(t);
  const { owner, editor, root, local, db, request, path, run: ask } = await workspace(t, 'snapshot-turns');
  const notes = root + '/agent-memories';
  const memory = await request(owner, 'POST', notes, { scope: 'space', title: '团队说明', content: '保修电话联系' });
  const create = title => request(editor, 'POST', path + '/conversations', { ...local, version: 1, title });
  const thread = await create('个人记录');
  const first = await ask(editor, { conversation: thread, memory_refs: [memory] });
  const next = await ask(editor, { conversation: first.conversation, q: '继续' });
  const other = await create('其他对话');
  const removed = await ask(editor, { conversation: await create('要删除的记录') });
  await request(editor, 'DELETE', '/conversations/' + removed.conversation.id, removed.conversation);
  await request(owner, 'DELETE', notes + '/' + memory.id, memory);
  const good = temp.path + '.personal';
  await backup(db, good);
  assert.match((await cli(good, 'verify', good)).stdout, /个人对话/);
  await cli(good, 'restore', good, good + '.restored');
  const old = good + '.legacy';
  await copyFile(good, old);
  const before = new DatabaseSync(old);
  try {
    before.exec("ALTER TABLE conversation_turns DROP COLUMN turn_digest");
    before.exec("UPDATE conversation_turns SET evidence=json_remove(evidence,'$.retrieval')");
  } finally { before.close(); }
  const original = await readFile(old);
  assert.match((await cli(old, 'backup', old + '.saved')).stdout, /旧版数据库/);
  await cli(old, 'restore', old + '.saved', old + '.restored');
  assert.deepEqual(await readFile(old), original);
  const restored = new DatabaseSync(old + '.restored', { readOnly: true });
  try {
    assert.equal(restored.prepare('SELECT count(*) n FROM conversation_turns WHERE conversation_id=? AND turn_digest IS NULL')
      .get(thread.id).n, 2);
  } finally { restored.close(); }
  const bad = [
    ['DELETE FROM conversation_turns WHERE run_id=?', first.id],
    ['UPDATE conversation_turns SET ordinal=3 WHERE run_id=?', next.id],
    ['UPDATE agent_conversations SET version=4 WHERE id=?', thread.id],
    ['UPDATE agent_runs SET conversation_id=? WHERE id=?', other.id, first.id],
    ['UPDATE agent_runs SET user_id=? WHERE id=?', owner.id, first.id],
    ["UPDATE agent_runs SET status='failed' WHERE id=?", first.id],
    ['UPDATE agent_runs SET hits=0 WHERE id=?', first.id],
    ["UPDATE conversation_turns SET answer='替换回答' WHERE run_id=?", first.id],
    ["UPDATE conversation_turns SET evidence=json_remove(evidence,'$.memory_refs[0]') WHERE run_id=?", first.id],
    ["UPDATE conversation_turns SET turn_digest=NULL,evidence=json_set(evidence,'$.inputs[0].revision',99) WHERE run_id=?", next.id],
    ["UPDATE conversation_turns SET turn_digest=NULL,evidence=json_set(evidence,'$.inputs[0].mode','read') WHERE run_id=?", next.id],
  ];
  for (const [index, [sql, ...args]] of bad.entries()) {
    const file = good + '-broken-' + index;
    await copyFile(good, file);
    const copy = new DatabaseSync(file);
    try {
      assert.equal(copy.prepare(sql).run(...args).changes, 1);
      assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(copy.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { copy.close(); }
    const bytes = await readFile(file);
    for (const command of [['verify', file], ['restore', file, temp.path]]) {
      await assert.rejects(cli(file, ...command), err => {
        assert.match(err.stderr, /个人对话/);
        assert.doesNotMatch(err.stderr, /保修|团队说明|电话联系|替换回答|个人记录/);
        return true;
      });
    }
    await assert.rejects(stat(temp.path), { code: 'ENOENT' });
    assert.deepEqual(await readFile(file), bytes);
  }
});

test('备份识别丢失的本地限制、历史修订错位、整库删除回退与版本空洞', async t => {
  const { owner, request, local, docs, doc, kb, db, create } = await workspace(t, 'snapshot-scopes');
  const { path } = await instance(t);
  const next = { name: '政策.md', content: '内部补充内容' };
  await request(owner, 'PUT', docs + '/' + doc.id, { ...local, ...next, version: 2, scope: 'local' });
  const other = await request(owner, 'POST', docs, { ...local, version: 3, name: '待移除.md', content: '已移除说明' });
  await request(owner, 'DELETE', docs + '/' + other.id, { ...local, version: 4 });
  const retired = await create('kb', '稍后整库删除');
  await request(owner, 'DELETE', '/resources/' + retired.id, { ...local, version: 1 });
  while (processNextIndex()) {}
  const good = path + '.scopes';
  await backup(db, good);
  await cli(good, 'verify', good);
  await cli(good, 'restore', good, good + '.restored');
  for (const [i, [sql, target, expected]] of [
    ['DELETE FROM document_versions WHERE revision=2 AND document_id=?', doc.id, /文档审计/],
    ["UPDATE document_versions SET scope='shared' WHERE revision=2 AND document_id=?", doc.id, /文档审计/],
    ['UPDATE document_versions SET valid_until=4 WHERE revision=1 AND document_id=?', doc.id, /文档修订历史/],
    ['UPDATE document_versions SET revision=4 WHERE revision=2 AND document_id=?', doc.id, /文档修订历史/],
    ['UPDATE document_versions SET valid_until=NULL WHERE document_id=?', other.id, /文档审计/],
    ['UPDATE resources SET deleted_at=NULL WHERE id=?', retired.id, /知识库删除/],
    ['DELETE FROM resource_versions WHERE resource_id=? AND version=1', kb.id, /资源版本历史/],
  ].entries()) {
    const bad = path + '.bad-scope-' + i;
    await copyFile(good, bad);
    const copy = new DatabaseSync(bad);
    try {
      assert.equal(copy.prepare(sql).run(target).changes, 1);
      assert.deepEqual(copy.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      copy.exec("INSERT INTO document_search(document_search,rank) VALUES('integrity-check',1)");
    } finally { copy.close(); }
    const before = await readFile(bad);
    for (const args of [['verify', bad], ['restore', bad, path]]) {
      await assert.rejects(cli(bad, ...args), error => {
        assert.match(error.stderr, expected);
        assert.doesNotMatch(error.stderr, /内部补充|已移除说明|政策\.md/);
        return true;
      });
    }
    await assert.rejects(stat(path), { code: 'ENOENT' });
    assert.deepEqual(await readFile(bad), before);
  }
});
