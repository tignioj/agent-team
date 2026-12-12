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
