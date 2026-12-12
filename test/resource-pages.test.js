import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace } from './workspace.js';

test('资源翻页与原列表一致，跳过受限产物，筛选和游标均复核实时授权', async t => {
  const { create, request, owner, editor, run, here, local, kb } = await workspace(t, 'pages');
  const a = await create('file', '资料 · 甲');
  const derived = await run(owner, { output: 'file', name: '资料 · 派生' });
  const b = await create('file', '资料 · 乙');
  const c = await create('file', '资料 · 丙');
  const list = (user, extra, code) => request(user, 'GET', '/resources' + here + extra, undefined, code);
  const page = (user, after, code) => list(user, '&kind=file&limit=2' + (after ? '&after=' + after : ''), code);
  const all = await list(editor, '&kind=file');
  assert.deepEqual(all.map(item => item.id), [c.id,b.id,derived.artifact.id,a.id]);
  const first = await page(editor);
  const second = await page(editor, first.next);
  assert.deepEqual([...first.items,...second.items], all);
  assert.equal(second.next, null);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id, { version: 0, access: 'none' });
  assert.deepEqual((await page(editor, first.next)).items.map(x => x.id), [a.id]);
  assert.equal((await list(editor, '&limit=3&kind=file')).next, null);
  assert.equal((await list(editor, '&limit=1&q=派生')).items.length, 0);
  assert.equal((await list(owner, '&limit=1&q=派生')).items[0].id, derived.artifact.id);
  await page(editor, derived.artifact.id + ':1', 409);
  await request(owner, 'PUT', '/resources/' + b.id, { ...local, version: 1, content: '版本变化' });
  await page(editor, first.next, 409);
  for (const invalid of ['&limit=101','&limit=0','&limit=-1','&after=1','&limit=2&after=abc','&kind=wrong','&limit=2&limit=4']) {
    await list(editor, invalid, 400);
  }
});

test('报告批量读取按知识库版本和访问方式分别核对，个人权限不跨请求复用', async t => {
  const { owner, editor, request, create, run, kb, doc, docs, local, here } = await workspace(t, 'report-revisions');
  const first = await run(owner, { name: '早期摘录', output: 'file' });
  await request(owner, 'PUT', docs + '/' + doc.id, { ...local, version: 2, name: '新版.md', content: '保修期三年。' });
  const { processNextIndex } = await import('../server/indexing.js');
  while (processNextIndex()) {}
  const reports = [first.artifact.id];
  for (const mode of ['search', 'read']) {
    const agent = await create('agent', '复核' + mode, { sources: [{ id: kb.id, version: 3, mode }], outputs: ['file'] });
    const result = await request(owner, 'POST', '/resources/' + agent.id + '/runs',
      { ...local, version: 1, name: '修订报告' + mode, output: 'file', q: '保修' });
    reports.push(result.artifact.id);
  }
  const all = async actor => (await request(actor, 'GET', '/resources' + here + '&kind=file&limit=20')).items.map(row => row.id);
  assert.deepEqual(await all(editor), reports.toReversed());
  const read = id => request(editor, 'GET', '/resources/' + id + here);
  assert.equal((await read(reports[0])).references[0].revision, 1);
  assert.equal((await read(reports[1])).references[0].revision, 2);
  const acl = '/resources/' + kb.id + '/members/' + editor.id;
  await request(owner, 'PUT', acl, { version: 0, access: 'read', can_search: true, can_read: false });
  assert.deepEqual(await all(editor), reports.slice(0, 2).reverse());
  assert.equal((await read(reports[1])).references[0].can_read, false);
  await request(owner, 'PUT', acl, { version: 1, access: 'none' });
  assert.deepEqual(await all(editor), []);
  assert.deepEqual(await all(owner), reports.toReversed());
});

test('产物摘要覆盖片段位置，旧版产物无摘要时核对运行命中数，手写文件互不影响', async t => {
  const { create, request, owner, run, here, db } = await workspace(t, 'report-digest');
  const normal = await create('file', '普通记录');
  const { artifact } = await run(owner, { output: 'file', name: '带依据的报告' });
  const path = '/resources/' + artifact.id + here;
  const visible = status => request(owner, 'GET', path, undefined, status);
  const saved = await visible(200);
  assert.equal(saved.evidence_digest, undefined);
  db.prepare('UPDATE artifact_citations SET offset=offset+1 WHERE output_id=?').run(artifact.id);
  await visible(403);
  db.prepare('UPDATE artifact_citations SET offset=offset-1 WHERE output_id=?').run(artifact.id);
  db.prepare('UPDATE resources SET evidence_digest=NULL WHERE id=?').run(artifact.id);
  await visible(200);
  db.prepare('DELETE FROM artifact_citations WHERE output_id=?').run(artifact.id);
  db.prepare('DELETE FROM artifact_inputs WHERE output_id=?').run(artifact.id);
  await visible(403);
  assert.equal((await request(owner, 'GET', '/resources/' + normal.id + here)).name, '普通记录');
});
