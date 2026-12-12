import { backup, DatabaseSync } from 'node:sqlite';
import { chmod, link, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { interruptRuns } from '../server/recovery.js';

process.umask(0o077);

async function ensureNew(file) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const present = await lstat(file + suffix).catch(err => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (present) throw new Error('目标文件或 SQLite 辅助文件已存在，请指定全新路径');
  }
}

// A read-only connection plus the SQLite online backup API includes committed
// WAL frames, even while a service is running. Never copy a live database file.
async function snapshot(source, target) {
  if (source === ':memory:') throw new Error('无法从独立进程备份内存数据库');
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000;');
    const tables = db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type='table'
      AND name IN ('tenants','resources','document_search','audit_events','agent_runs')`).get();
    if (tables.n !== 5) throw new Error('文件不是受支持的同域数据库');
    await backup(db, target, { rate: 256 });
  } finally { db.close(); }
  await chmod(target, 0o600);
}

function verify(file) {
  const db = new DatabaseSync(file);
  try {
    // Only operate on a private scratch copy. FTS5 rank=1 checks the index
    // against its external content, including otherwise invisible stale rows.
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON;');
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error('SQLite 完整性校验未通过');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('外键校验未通过');
    db.exec("INSERT INTO document_search(document_search,rank) VALUES('integrity-check',1)");
  } finally { db.close(); }
}

async function restore(file) {
  // Import only after pointing core at the disposable working file. Migrations
  // and cleanup must never run against DB_PATH or the supplied snapshot.
  process.env.DB_PATH = file;
  const { db, initialize } = await import('../server/core.js');
  try {
    initialize();
    db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE;');
    try {
      interruptRuns(db);
      db.exec(`DELETE FROM sessions;
        DELETE FROM invitations;
        DELETE FROM admin_handoffs;
        UPDATE spaces SET pending_owner_id=NULL,recovery_by=NULL,version=version+1
          WHERE pending_owner_id IS NOT NULL OR recovery_by IS NOT NULL;
        DELETE FROM oidc_flows;
        DELETE FROM mcp_tokens;
        DELETE FROM skill_offers;
        DELETE FROM source_schedules;
        UPDATE space_sources SET token=X'' WHERE token IS NOT NULL;
        UPDATE data_connections SET syncing_until=NULL, sync_id=NULL, expires_at=NULL;
        DELETE FROM sandbox_instances;
        UPDATE sandbox_settings SET provider=NULL,version=version+1 WHERE provider IS NOT NULL;
        DELETE FROM app_deployments;
        UPDATE agent_policies SET allow_model=0,version=version+1 WHERE allow_model=1;
        UPDATE agent_tools SET enabled=0,version=version+1 WHERE enabled=1;
        UPDATE tool_calls SET status='cancelled', arguments=NULL,updated_at=CURRENT_TIMESTAMP WHERE status='pending';
        UPDATE exports SET status='cancelled',content=NULL WHERE status<>'cancelled';
        INSERT INTO audit_events(tenant_id,executor,action,result,detail)
          SELECT id,'worker','database.restore','allowed','已离线恢复，已清理登录会话并暂停外部执行' FROM tenants;
        COMMIT;`);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  } finally { db.close(); }
}

async function main([operation, ...args]) {
  if (!Object.hasOwn({ backup: 1, restore: 1, verify: 1 }, operation) ||
      args.length !== (operation === 'restore' ? 2 : 1) || args.some(x => !x.trim() || x === ':memory:')) {
    throw new Error('用法  db:backup -- 新备份文件  |  db:verify -- 备份文件  |  db:restore -- 备份文件 新数据库');
  }
  const source = operation === 'backup' ? (process.env.DB_PATH || 'data/team.sqlite') : args[0];
  const target = operation === 'verify' ? null : resolve(args.at(-1));
  const parent = target ? dirname(target) : tmpdir();
  if (target) {
    await ensureNew(target);
    await mkdir(parent, { recursive: true, mode: 0o700 });
  }
  const dir = await mkdtemp(join(parent, '.agent-team-snapshot-'));
  const temp = join(dir, 'snapshot.sqlite');
  try {
    await snapshot(source, temp);
    verify(temp);
    if (operation === 'restore') {
      await restore(temp);
      verify(temp);
    }
    if (target) {
      const file = await open(temp, 'r');
      try { await file.sync(); } finally { await file.close(); }
      await ensureNew(target);
      // Same directory filesystem. link() publishes atomically and cannot
      // overwrite a concurrent operator's file, unlike an ordinary rename.
      await link(temp, target);
    }
    console.log({ backup: '备份成功', verify: '校验通过', restore: '已恢复至新文件，启用前请复核账号、授权与外部配置' }[operation]);
    console.log('SQLite、外键与全文索引校验通过' + (target ? ' · ' + target : ''));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

main(process.argv.slice(2)).catch(err => {
  console.error('数据库操作失败 · ' + err.message);
  process.exitCode = 1;
});
