import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { backup, DatabaseSync } from 'node:sqlite';
import { workspace } from './workspace.js';
import { instance } from './instance.js';

const exec = promisify(execFile);
const cli = (...args) => exec(process.execPath, ['scripts/database.js', ...args], { env: { DB_PATH: '/dev/null/unused' } });
const review = (...paths) => cli('review', ...paths).then(({ stdout }) => JSON.parse(stdout));

test('恢复清单列出旧快照中会重新出现的对话和记忆，按原版本去重关联对话', async t => {
  const files = await instance(t);
  const { owner, editor, request, db, root, path, local, run } = await workspace(t, 'review-memories');
  const memories = root + '/agent-memories';
  const note = { title: '保密姓名', content: '保修个人电话', scope: 'personal' };
  const mine = await request(editor, 'POST', memories, note);
  const team = await request(owner, 'POST', memories, { ...note, scope: 'space' });
  const unrelated = await request(editor, 'POST', memories, note);
  const create = () => request(editor, 'POST', path + '/conversations', { ...local, version: 1, title: '内部记录' });
  const ask = (conversation, ...refs) => run(editor, { conversation, memory_refs: refs });
  const a = await ask(await create(), mine, team);
  const b = await ask(a.conversation, mine);
  const c = await ask(await create(), team);
  const prior = files.path + '.b', recent = files.path + '.c', output = files.path + '.jsonl';
  await backup(db, prior);
  await request(editor, 'DELETE', '/me/agent-memories/' + mine.id, mine);
  await request(owner, 'PUT', memories + '/' + team.id, { ...note, version: team.version, content: '新的安排' });
  await request(owner, 'PUT', memories + '/' + team.id, { ...note, version: team.version + 1, content: '又一次更改' });
  await request(editor, 'DELETE', '/conversations/' + c.conversation.id, c.conversation);
  await request(editor, 'POST', memories, note);
  await create();
  await backup(db, recent);
  const result = await review(prior, recent, output);
  assert.equal(result.counts.restored_records, 3);
  const raw = await readFile(output, 'utf8');
  assert.doesNotMatch(raw, /保密姓名|保修|电话|内部记录|新的安排|又一次更改|个人记忆/);
  const details = raw.trim().split('\n').map(line => JSON.parse(line));
  const records = details.filter(line => line.kind === 'restored_records');
  assert.equal(records.length, 3);
  assert.ok(records.every(row => !Object.hasOwn(row, 'actor_id') && !Object.hasOwn(row, 'user_id')));
  for (const row of records) {
    const events = details.filter(item => item.kind === 'content' && item.target_id === row.target_id);
    assert.equal(row.event_id, events.at(-1).event_id);
  }
  assert.deepEqual(records.map(r => [r.record_type,r.target_id,r.backup_version,r.latest_version,r.backup_conversations,r.change]), [
    ['conversation',c.conversation.id,2,null,1,'missing'],
    ['personal_memory',mine.id,1,null,1,'missing'],
    ['space_memory',team.id,1,3,2,'revised'],
  ]);
  assert.ok(!records.some(r => r.target_id === b.conversation.id || r.target_id === unrelated.id));
  const withoutEvent = files.path + '.d';
  await backup(db, withoutEvent);
  const copy = new DatabaseSync(withoutEvent);
  try { copy.prepare('DELETE FROM agent_memories WHERE id=?').run(unrelated.id); }
  finally { copy.close(); }
  await review(recent, withoutEvent, output + '.missing');
  const missing = JSON.parse(await readFile(output + '.missing', 'utf8'));
  assert.deepEqual([missing.target_id, missing.event_id, missing.backup_conversations], [unrelated.id, null, 0]);
  const inconsistent = new DatabaseSync(recent);
  try { inconsistent.prepare("UPDATE agent_memories SET content='替换内容' WHERE id=?").run(unrelated.id); }
  finally { inconsistent.close(); }
  await assert.rejects(review(prior, recent, output + '.bad'), /内容历史不一致/);
  await assert.rejects(stat(output + '.bad'), { code: 'ENOENT' });
});

test('按完整审计前缀核对停用、授权和内容，不复制明文、不覆盖明细、不改两个快照', async t => {
  const { path } = await instance(t);
  const { db, request, owner, editor, viewer, local, kb, root, create } = await workspace(t, 'review');
  const before = path + '.before', latest = path + '.latest';
  await backup(db, before);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { access: 'none', version: 0 });
  await request(editor, 'GET', '/resources/' + kb.id + '?' + new URLSearchParams(local), undefined, 403);
  await request(owner, 'PATCH', '/users/' + viewer.id, { active: false, version: 1 });
  await create('file', '保密文件名');
  await request(owner, 'POST', '/invitations', { email: 'sensitive@example.test' });
  await request(owner, 'POST', root + '/sources', {
    name: '内部来源名', url: 'https://private.example.test/records', kind: 'api', token: 'do-not-share-secret',
  });
  await backup(db, latest);
  const a = await readFile(before), b = await readFile(latest);
  const summary = await review(before, latest);
  assert.equal(summary.details, false);
  assert.equal(summary.additional_events, 6);
  assert.deepEqual(summary.counts, { identities: 1, access: 1, content: 1, execution: 1,
    external_writes: 0, restored_records: 0, restored_publications: 0 });
  assert.deepEqual(await review(before, latest, path), { ...summary, details: true });
  const data = await readFile(path, 'utf8');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify(summary) + data, /detail"|secret|保密|内部来源名|sensitive|@|example|target_name|hash|digest|保修/);
  const records = data.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(row => row.action), ['resource.acl','user.disable','resource.create','source.register']);
  assert.deepEqual([records[0].resource_id, records[0].target_id, records[1].target_id], [kb.id, editor.id, viewer.id]);
  await assert.rejects(review(before, latest, path), /已存在/);
  await assert.rejects(review(latest, before), /审计历史/);
  assert.equal(await readFile(path, 'utf8'), data);
  assert.ok((await readFile(before)).equals(a));
  assert.ok((await readFile(latest)).equals(b));
});

test('拒绝审计行数相同但历史分叉的快照和恢复后另起的审计链', async t => {
  const { path } = await instance(t);
  const { db } = await workspace(t, 'review-branch');
  const before = path + '.before', other = path + '.other', report = path + '.jsonl';
  await backup(db, before);
  await backup(db, other);
  assert.equal((await review(before, other)).additional_events, 0);
  const fork = new DatabaseSync(other);
  try {
    fork.exec(`DROP TRIGGER audit_immutable_update;
      UPDATE audit_events SET detail='无关历史' WHERE id=(SELECT min(id) FROM audit_events)`);
  } finally { fork.close(); }
  await assert.rejects(review(before, other, report), /审计历史/);
  await cli('restore', before, path);
  await assert.rejects(review(before, path, report), /发生过恢复/);
  await assert.rejects(stat(report), { code: 'ENOENT' });
});

test('对账清单保留在途写入、恢复点后的成功写入与新核对结果，忽略未发送和读取', async t => {
  const { path } = await instance(t);
  const { db, owner, agent, local } = await workspace(t, 'review-tools');
  const earlier = path + '.earlier', later = path + '.later';
  const insert = db.prepare(`INSERT INTO tool_calls(id,tenant_id,space_id,agent_id,agent_version,user_id,tool_id,
    definition,tool_version,request_key,mode,status,arguments)
    VALUES(?,?,?,?,1,?,'tool','definition',1,?,?,?,'{"title":"机密参数"}')`);
  const add = (id, status, mode = 'write') => insert.run(id, owner.tenant_id, local.space_id, agent.id, owner.id,
    'private-request-' + id, mode, status);
  add('still-running', 'running');
  add('done', 'completed');
  add('verified', 'uncertain');
  add('approved-later', 'pending');
  await backup(db, earlier);
  db.prepare("INSERT INTO tool_reconciliations(call_id,user_id,outcome) VALUES('verified',?,'applied')").run(owner.id);
  db.exec("UPDATE tool_calls SET status='completed' WHERE id='approved-later'");
  add('new', 'completed');
  add('cancelled', 'cancelled');
  add('read', 'completed', 'read');
  await backup(db, later);
  const result = await review(earlier, later, path);
  assert.equal(result.counts.external_writes, 4);
  const raw = await readFile(path, 'utf8');
  assert.doesNotMatch(raw, /机密参数|private-request|arguments|definition/);
  const rows = raw.trim().split('\n').map(row => JSON.parse(row));
  assert.deepEqual(rows.map(row => row.call_id), ['still-running','verified','approved-later','new']);
  assert.equal(rows[1].latest_outcome, 'applied');
  assert.equal(rows[2].backup_status, 'pending');
  assert.equal(rows[3].backup_status, null);
  db.exec("DELETE FROM tool_calls WHERE id='still-running'");
  await backup(db, later + '.missing');
  await assert.rejects(review(earlier, later + '.missing'), /写入历史不完整/);
});

test('核对会重新公开的旧发布，区分已隐藏、未发布、撤回授权和收紧后再共享', async t => {
  const { path } = await instance(t);
  const { db, owner, local, docs, doc, kb, request } = await workspace(t, 'review-publication');
  const hub = await request(owner, 'POST', '/hubs', { ...local, name: '仅供演练' });
  const grant = async (role, resource_version) => request(owner, 'POST', '/resources/' + kb.id + '/grants', {
    shared_id: hub.id, resource_version, role, access: 'read', can_download: false,
  });
  const mutate = async (id, version, scope) => request(owner, 'PUT', docs + '/' + id,
    { ...local, version, scope, name: '机密政策.md', content: '机密条款第 ' + version + ' 版' });
  const hidden = await grant('viewer', 2);
  await mutate(doc.id, 2, 'local');
  await mutate(doc.id, 3, 'shared');
  const first = await grant('editor', 4);
  const revoked = await grant('owner', 4);
  const extra = await request(owner, 'POST', docs,
    { ...local, version: 4, name: '补充条款.md', content: '未发布说明' });
  await request(owner, 'DELETE', '/grants/' + revoked.id, { version: 1 });
  const before = path + '.before', later = path + '.after';
  await backup(db, before);
  await mutate(doc.id, 5, 'local');
  await mutate(doc.id, 6, 'shared');
  await request(owner, 'PUT', docs + '/' + extra.id,
    { ...local, version: 7, name: '补充条款.md', content: '未发布说明', scope: 'local' });
  await request(owner, 'DELETE', '/grants/' + first.id, { version: 1 });
  await backup(db, later);
  const result = await review(before, later, path);
  assert.equal(result.counts.restored_publications, 1);
  const raw = await readFile(path, 'utf8');
  assert.doesNotMatch(raw, /机密|未发布说明|政策\.md|补充条款/);
  const rows = raw.trim().split('\n').map(line => JSON.parse(line));
  const [row] = rows.filter(item => item.kind === 'restored_publications');
  assert.deepEqual([row.grant_id, row.shared_id, row.resource_id, row.target_id], [first.id, hub.id, kb.id, doc.id]);
  assert.notEqual(row.grant_id, hidden.id);
  assert.deepEqual([row.resource_version, row.backup_revision, row.restricted_at_version], [4, 3, 6]);
  assert.ok(rows.some(item => item.action === 'document.update' && item.event_id === row.event_id && item.version === 6));
  assert.equal((await review(before, before)).counts.restored_publications, 0);

  // Individual snapshots still pass their own body checks. Divergence in
  // historical metadata invalidates the comparison and its partial report.
  const changed = new DatabaseSync(later);
  try { changed.prepare("UPDATE document_versions SET name='另一标题.md' WHERE document_id=? AND revision=1").run(doc.id); }
  finally { changed.close(); }
  await cli('verify', later);
  await assert.rejects(review(before, later, path + '.bad'), /文档修订历史不一致/);
  await assert.rejects(stat(path + '.bad'), { code: 'ENOENT' });
});
