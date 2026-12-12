import assert from 'node:assert/strict';
import test from 'node:test';

test('仅一次迁移已绑定且摘要匹配的旧来源，暂停计划和快照，不继承部署凭据', async t => {
  process.env.DB_PATH = ':memory:';
  const { db, initialize, digest } = await import('../server/core.js');
  const original = process.env.CONNECTOR_SOURCES;
  t.after(() => {
    if (original === undefined) delete process.env.CONNECTOR_SOURCES;
    else process.env.CONNECTOR_SOURCES = original;
    db.close();
  });
  initialize();
  db.exec(`
    DROP TABLE space_sources;
    INSERT INTO tenants VALUES ('t','企业');
    INSERT INTO users (id,tenant_id,email,name,password_hash) VALUES ('u','t','a@example.org','所有者','fixture');
    INSERT INTO spaces (id,tenant_id,name,owner_id) VALUES ('s','t','产品','u'), ('other','t','服务','u');
    INSERT INTO resources (id,tenant_id,space_id,name,kind)
      VALUES ('a','t','s','目录','kb'), ('b','t','s','手册','kb'), ('c','t','other','服务','kb');
  `);
  const feed = { id: 'feed', space_id: 's', kind: 'api', name: '资料', url: 'https://feed.example' };
  const remote = { ...feed, id: 'remote', kind: 'mcp', url: 'https://docs.example/mcp',
    token_env: 'CONNECTOR_SOURCES', allow_share: true, ttl_minutes: 30 };
  const blocked = { ...feed, id: 'local', url: 'http://127.0.0.1/feed' };
  const conflict = { ...feed, id: 'conflict' };
  const detached = { ...feed, id: 'detached' };
  const changed = { ...feed, id: 'changed' };
  const bind = db.prepare(`INSERT INTO data_connections (id, tenant_id, resource_id, source_key, source_ref, share,
    expires_at, syncing_until, sync_id, disconnected) VALUES (?, 't', ?, ?, ?, 0, 1000, 2000, 'old', ?)`);
  function old(kb, source) {
    const ref = digest(JSON.stringify([source.kind, new URL(source.url).href, source.token_env,
      source.allow_share === true, source.ttl_minutes ?? 1440]));
    bind.run(kb + source.id, kb, source.id, ref, Number(source === detached));
  }
  for (const source of [feed, remote, blocked, conflict, detached, changed]) old('a', source);
  old('b', feed);
  old('c', feed);
  const schedule = "INSERT INTO source_schedules VALUES ('job','t','a','afeed','u',5,123,0)";
  db.exec(schedule);
  process.env.CONNECTOR_SOURCES = JSON.stringify([feed, remote, blocked, conflict, conflict, detached,
    { ...changed, ttl_minutes: 60 }, { ...feed, id: 'unused' }]);
  initialize();

  const sources = db.prepare('SELECT * FROM space_sources ORDER BY kind').all();
  assert.equal(sources.length, 2);
  const [api, mcp] = sources;
  assert.equal(api.space_id, 's');
  assert.notEqual(api.id, feed.id);
  assert.equal(api.url, 'https://feed.example/');
  assert.equal(api.token, null);
  assert.notEqual(api.name, mcp.name);
  assert.equal(mcp.token.byteLength, 0);
  assert.equal(mcp.allow_share, 1);
  assert.equal(mcp.ttl_minutes, 30);
  const bindings = db.prepare("SELECT id, source_key FROM data_connections WHERE source_ref = '1' ORDER BY id").all();
  assert.deepEqual(bindings.map(row => [row.id, row.source_key]), [
    ['afeed', api.id], ['aremote', mcp.id], ['bfeed', api.id],
  ]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM data_connections').get().n, 8);
  assert.equal(db.prepare(`SELECT 1 FROM data_connections
    WHERE expires_at IS NOT 0 OR sync_id IS NOT NULL OR syncing_until IS NOT NULL`).get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM source_schedules').get(), undefined);

  db.exec(schedule);
  process.env.CONNECTOR_SOURCES = JSON.stringify([changed]);
  initialize();
  assert.equal(db.prepare('SELECT count(*) AS n FROM space_sources').get().n, 2);
  assert.equal(db.prepare('SELECT id FROM source_schedules').get().id, 'job');

  // A missing or malformed deployment catalog must not prevent suspension.
  db.exec('DROP TABLE space_sources; UPDATE data_connections SET expires_at = 1234');
  process.env.CONNECTOR_SOURCES = '{';
  initialize();
  assert.equal(db.prepare('SELECT 1 FROM space_sources').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM source_schedules').get(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM data_connections WHERE expires_at IS NOT 0').get(), undefined);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
