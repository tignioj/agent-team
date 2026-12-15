import { backup, DatabaseSync } from 'node:sqlite';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { interruptRuns } from '../server/recovery.js';
import { snapshotFormat } from './snapshot-format.js';
import { verifyContents } from './snapshot-content.js';
import { verifyMessages } from './snapshot-messages.js';
import { verifyArtifacts } from './snapshot-artifacts.js';
import { verifyConversations } from './snapshot-conversations.js';
import { verifyTasks } from './snapshot-tasks.js';
import { reviewSnapshots } from './snapshot-review.js';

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
    snapshotFormat(db);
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
    const format = snapshotFormat(db);
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error('SQLite 完整性校验未通过');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('外键校验未通过');
    if (format.indexed) db.exec("INSERT INTO document_search(document_search,rank) VALUES('integrity-check',1)");
    verifyContents(db, format);
    verifyConversations(db, format);
    verifyMessages(db, format);
    format.partialTasks = verifyTasks(db, format);
    verifyArtifacts(db, format);
    return format;
  } finally { db.close(); }
}

async function upgrade(file, restore) {
  // Import only after pointing core at the disposable working file. Migrations
  // and cleanup must never run against DB_PATH or the supplied snapshot.
  process.env.DB_PATH = file;
  const { db, initialize } = await import('../server/core.js');
  try {
    initialize();
    if (!restore) return;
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
        UPDATE tenant_models SET enabled=0,version=version+1,token=CASE WHEN token IS NOT NULL THEN X'' END;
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

async function publish(temp, target) {
  const file = await open(temp, 'r');
  try { await file.sync(); } finally { await file.close(); }
  await ensureNew(target);
  // Same directory filesystem. link() publishes atomically and cannot
  // overwrite a concurrent operator's file, unlike an ordinary rename.
  await link(temp, target);
}

async function main([operation, ...args]) {
  const counts = new Map([['backup',[1]], ['verify',[1]], ['restore',[2]], ['review',[2,3]]]);
  if (!counts.get(operation)?.includes(args.length) || args.some(x => !x.trim() || x === ':memory:')) {
    throw new Error('用法  db:backup -- 新备份文件  |  db:verify -- 备份文件  |  db:restore -- 备份文件 新数据库  |  db:review -- 较早备份 较新备份 [新明细文件]');
  }
  const source = operation === 'backup' ? (process.env.DB_PATH || 'data/team.sqlite') : args[0];
  const target = operation === 'verify' || (operation === 'review' && args.length === 2) ? null : resolve(args.at(-1));
  const parent = target ? dirname(target) : tmpdir();
  if (target) {
    await ensureNew(target);
    await mkdir(parent, { recursive: true, mode: 0o700 });
  }
  const dir = await mkdtemp(join(parent, '.agent-team-snapshot-'));
  const temp = join(dir, 'snapshot.sqlite');
  try {
    await snapshot(source, temp);
    const format = verify(temp);
    if (operation === 'review') {
      const newer = join(dir, 'newer.sqlite');
      await snapshot(args[1], newer);
      verify(newer);
      const report = target && join(dir, 'review.jsonl');
      const summary = reviewSnapshots(temp, newer, report);
      if (report) await publish(report, target);
      console.log(JSON.stringify(summary));
      return;
    }
    if (operation === 'restore' || format.legacy) {
      // Exercise migrations without changing the schema of a rollback copy.
      const trial = operation === 'backup' ? join(dir, 'trial.sqlite') : temp;
      if (trial !== temp) await copyFile(temp, trial);
      await upgrade(trial, operation === 'restore');
      if (verify(trial).legacy) throw new Error('数据库结构升级未完成');
      if (format.legacy) console.log('旧版数据库已在临时副本完成迁移校验');
    }
    if (target) await publish(temp, target);
    console.log({ backup: '备份成功', verify: '校验通过', restore: '已恢复至新文件，启用前请复核账号、授权与外部配置' }[operation]);
    const checks = format.indexed || operation === 'restore'
      ? 'SQLite、外键、版本正文、文档历史、索引分段与全文索引' : 'SQLite、外键与版本正文（原版无全文索引）';
    console.log(checks + (format.artifacts ? '、产物来源' : '') + (format.chats ? '、群消息引用' : '') +
      (format.conversations ? '、个人对话' : '') + (format.taskPlans ? '、群任务进度' : '') +
      '校验通过' + (target ? ' · ' + target : ''));
    if (format.partialTasks) console.log(format.partialTasks + ' 个群任务缺少初始记录，仅核对现有进度与可用记录。');
  } finally { await rm(dir, { recursive: true, force: true }); }
}

main(process.argv.slice(2)).catch(err => {
  console.error('数据库操作失败 · ' + err.message);
  process.exitCode = 1;
});
