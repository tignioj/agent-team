import assert from 'node:assert/strict';
import test from 'node:test';
import { backup, DatabaseSync } from 'node:sqlite';
import { copyFile, readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { workspace, service } from './workspace.js';
import { instance } from './instance.js';
import { mockSourceHosts } from './fixtures/source-hosts.js';

const run = promisify(execFile);
const cli = (...args) => run(process.execPath, ['scripts/database.js', ...args], { env: { DB_PATH: '/dev/null/unused' } });

test('新旧快照核对批量导入、更新、移除和重新导入，不把零变更计入其他版本', async t => {
  const { db, owner, local, request, kb, root, doc } = await workspace(t, 'origin');
  const { path } = await instance(t);
  const a = { id: 'a', name: '原资料.md', content: '已撤回的敏感资料' };
  const b = { id: 'b', name: '批次.md', content: '批次摘要' };
  const c = { id: 'c', name: '公告.md', content: '服务时间变更' };
  let records = [a, b];
  const upstream = await service(t, async (_, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(records));
  });
  mockSourceHosts(t, { 'docs.example.org': upstream.url });
  const source = await request(owner, 'POST', root + '/sources', {
    name: '来源', kind: 'api', url: 'https://docs.example.org/upstream', allow_share: true,
  });
  const list = '/resources/' + kb.id + '/connectors';
  const link = await request(owner, 'POST', list, { ...local, version: 2, source_key: source.id, share: true });
  const endpoint = list + '/' + link.id;
  const sync = version => request(owner, 'POST', endpoint + '/sync', { ...local, version });
  assert.deepEqual(await sync(2), { changed: 2, version: 3 });
  assert.deepEqual(await sync(3), { changed: 0, version: 3 });
  const hub = await request(owner, 'POST', '/hubs', { ...local, name: '共享演练' });
  await request(owner, 'POST', '/resources/' + kb.id + '/grants',
    { shared_id: hub.id, resource_version: 3, access: 'read', can_download: false });
  await backup(db, path + '.shared');
  records = [{ ...b, scope: 'local' }, c];
  assert.deepEqual(await sync(3), { changed: 3, version: 4 });
  records.push(a);
  assert.deepEqual(await sync(4), { changed: 1, version: 5 });
  const prior = path + '.prior', good = path + '.good';
  await backup(db, good);
  await cli('verify', good);
  const compared = await cli('review', path + '.shared', good);
  assert.equal(JSON.parse(compared.stdout).counts.restored_publications, 0, '恢复时外部来源会统一暂停');
  await request(owner, 'DELETE', endpoint, { ...local, version: 5 });
  await backup(db, path + '.closed');
  await cli('verify', path + '.closed');

  await copyFile(good, prior);
  const old = new DatabaseSync(prior);
  try { old.exec('ALTER TABLE document_versions DROP COLUMN source_connection_id'); }
  finally { old.close(); }
  const original = await readFile(prior);
  await cli('verify', prior);
  await cli('restore', prior, path);
  assert.deepEqual(await readFile(prior), original);
  const restored = new DatabaseSync(path, { readOnly: true });
  try {
    const origins = restored.prepare('SELECT source_connection_id FROM document_versions WHERE resource_id=? AND document_id<>?')
      .all(kb.id, doc.id);
    assert.deepEqual(origins.map(row => row.source_connection_id), Array(5).fill(link.id));
    assert.equal(restored.prepare('SELECT source_connection_id origin FROM document_versions WHERE document_id=?').get(doc.id).origin, null);
    assert.equal(restored.prepare('SELECT count(*) n FROM imported_documents WHERE connection_id=? AND retired=1').get(link.id).n, 1);
    assert.equal(restored.prepare('SELECT expires_at FROM data_connections WHERE id=?').get(link.id).expires_at, null);
  } finally { restored.close(); }
  for (const [i, [file, sql, expected]] of [
    [good, 'UPDATE document_versions SET source_connection_id=NULL WHERE source_connection_id IS NOT NULL', /来源关联/],
    [good, 'DELETE FROM imported_documents WHERE retired=1', /来源关联/],
    [good, 'UPDATE imported_documents SET retired=1 WHERE retired=0', /来源关联/],
    [prior, 'DELETE FROM imported_documents WHERE retired=1', /同步审计/],
    [prior, 'DELETE FROM imported_documents WHERE retired=0', /同步审计/],
  ].entries()) {
    const bad = path + '.bad-' + i;
    await copyFile(file, bad);
    const altered = new DatabaseSync(bad);
    try {
      assert.ok(altered.prepare(sql).run().changes);
      assert.deepEqual(altered.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(altered.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { altered.close(); }
    const before = await readFile(bad);
    for (const args of [['verify', bad], ['restore', bad, bad + '.out'], ['review', good, bad, bad + '.out']]) {
      await assert.rejects(cli(...args), error => {
        assert.match(error.stderr, expected);
        assert.doesNotMatch(error.stderr, /原资料|批次|敏感|upstream/);
        return true;
      });
    }
    await assert.rejects(stat(bad + '.out'), { code: 'ENOENT' });
    assert.deepEqual(await readFile(bad), before);
  }
});
