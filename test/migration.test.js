import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('已有数据库升级可重复执行，旧知识库内容、授权和版本保持有效', async () => {
  process.env.DB_PATH = ':memory:';
  const { db, initialize } = await import('../server/core.js');
  for (const schema of ['core', 'spaces', 'resources']) {
    db.exec(readFileSync(new URL('../server/' + schema + '.sql', import.meta.url), 'utf8'));
  }
  db.exec(`
    INSERT INTO tenants VALUES ('t','企业');
    INSERT INTO users (id, tenant_id, email, name, password_hash) VALUES ('u','t','a@example.org','所有者','fixture');
    INSERT INTO spaces (id, tenant_id, name, owner_id) VALUES ('s','t','空间','u');
    INSERT INTO members (tenant_id,space_id,user_id,role) VALUES ('t','s','u','owner');
    INSERT INTO hubs (id,tenant_id,name,host_space_id) VALUES ('h','t','共享空间','s');
    INSERT INTO participation (tenant_id,hub_id,space_id,status) VALUES ('t','h','s','active');
    INSERT INTO resources (id,tenant_id,space_id,name,kind) VALUES ('r','t','s','产品知识库','kb');
    INSERT INTO resource_versions (tenant_id,resource_id,version,content,digest,author_id)
      VALUES ('t','r',1,'原有资料','fixture','u');
    INSERT INTO grants (id,tenant_id,shared_id,resource_id,resource_version,role,access,can_download)
      VALUES ('g','t','h','r',1,'all','read',0);
  `);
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
