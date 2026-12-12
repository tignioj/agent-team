import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyDatabase } from './fixtures/legacy-database.js';

test('已有数据库升级可重复执行，旧知识库内容、授权和版本保持有效', async () => {
  process.env.DB_PATH = ':memory:';
  const { db, initialize } = await import('../server/core.js');
  legacyDatabase(db);
  initialize();
  initialize();
  const { requireResource, readVersion } = await import('../server/resource-access.js');
  const actor = { tenant_id: 't', id: 'u' };
  const snapshot = requireResource(actor, { space_id: 's', shared_id: 'h' }, 'r');
  assert.equal(snapshot.name, '产品知识库');
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.can_write, false);
  assert.equal(snapshot.can_download, false);
  assert.equal(snapshot.can_read, true);
  assert.equal(snapshot.can_search, true);
  assert.equal(readVersion(actor, snapshot.id, snapshot.version), '原有资料');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
});
