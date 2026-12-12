import test from 'node:test';
import assert from 'node:assert/strict';
import { backup, DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { instance } from './instance.js';
import { workspace } from './workspace.js';
import { isSqliteBusy, queued, wakeQueue, startQueue } from '../server/job-queue.js';

test('同批唤醒只在同步事务结束后发一次，任务之间让出执行权，停机拒绝新工作', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const advance = ms => t.mock.timers.tick(ms);
  let jobs = 0, completed = 0, calls = 0, signals = 0;
  const queue = startQueue(() => {
    calls++;
    if (!jobs) return false;
    jobs--;
    completed++;
    return true;
  }, 'test');
  const wake = () => { signals++; queue.wake(); };
  queued.on('index', wake);
  t.after(() => queued.off('index', wake));
  advance(1);
  assert.equal(calls, 1);
  jobs = 3;
  for (let i = 0; i < 20; i++) wakeQueue('index');
  assert.equal(signals, 0);
  await Promise.resolve();
  assert.equal(signals, 1);
  advance(1);
  assert.equal(completed, 1);
  queue.wake();
  advance(4);
  assert.equal(completed, 1);
  advance(6);
  assert.equal(completed, 2);
  queue.stop();
  queue.wake();
  advance(5000);
  assert.deepEqual([completed, calls, jobs], [2, 3, 1]);
});

test('后台处理识别扩展写锁错误，退避时忽略唤醒，缺失通知由轮询补领', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const locked = { code: 'ERR_SQLITE_ERROR', errcode: 517 };
  assert.equal(isSqliteBusy(locked), true);
  assert.equal(isSqliteBusy({ ...locked, errcode: 6 }), true);
  assert.equal(isSqliteBusy({ ...locked, errcode: 19 }), false);
  let calls = 0;
  const queue = startQueue(() => {
    if (++calls === 1) throw locked;
    return false;
  }, 'test', 1000);
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  queue.wake();
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  t.mock.timers.tick(100);
  assert.equal(calls, 2);
  t.mock.timers.tick(1000);
  assert.equal(calls, 3);
  queue.stop();
});

test('真实写锁不会误标索引失败，重启领取时复查权限并保留导出版本', async t => {
  const { db, request, kb, docs, local, owner, editor, create } = await workspace(t, 'locked-queue');
  const doc = await request(editor, 'POST', docs, { ...local, version: 2, name: '排队.md', content: '待索引条款' });
  const file = await create('file', '导出');
  const job = await request(owner, 'POST', '/resources/' + file.id + '/exports', { ...local, version: 1 });
  await request(owner, 'PUT', '/resources/' + file.id, { ...local, version: 1, content: '新正文' });
  const start = await instance(t);
  await backup(db, start.path);
  const live = new DatabaseSync(start.path);
  try {
    live.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE');
    const script = `
      import { db } from './server/core.js';
      import { processNextIndex } from './server/indexing.js';
      import { isSqliteBusy } from './server/job-queue.js';
      db.exec('PRAGMA busy_timeout=3');
      try { processNextIndex(); } catch (error) {
        if (!isSqliteBusy(error)) throw error;
        console.log('busy');
      }
    `;
    const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script],
      { env: { DB_PATH: start.path }, timeout: 8000 });
    assert.equal(result.stdout.trim(), 'busy');
    const state = live.prepare('SELECT status, chunk_count FROM document_versions WHERE document_id=?');
    assert.equal(state.get(doc.id).status, 'queued');
    live.prepare("UPDATE members SET role='viewer' WHERE space_id=? AND user_id=?").run(local.space_id, editor.id);
    live.exec('COMMIT');
    const base = await start();
    const headers = { Cookie: owner.cookie };
    const health = base + '/api/spaces/' + local.space_id + '/health';
    for (let i = 0; i < 100; i++) {
      const value = await (await fetch(health, { headers })).json();
      if (value.index.queued + value.exports.queued === 0) break;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.deepEqual({ ...state.get(doc.id) }, { status: 'failed', chunk_count: 0 });
    assert.equal(live.prepare("SELECT count(*) n FROM audit_events WHERE action='document.failed' AND resource_id=?")
      .get(kb.id).n, 1);
    const resultFile = await fetch(base + '/api/exports/' + job.id + '/download', { headers });
    assert.equal(resultFile.status, 200);
    assert.equal(await resultFile.text(), '');
    assert.equal(live.prepare("SELECT count(*) n FROM audit_events WHERE action='export.ready' AND target_id=?")
      .get(job.id).n, 1);
  } finally { live.close(); }
});

test('写锁下空闲清理不会申请写入，到期同步保留计划并在重试时重新检查权限', async t => {
  const { db, request, owner, editor, root, local, kb } = await workspace(t, 'locked-poll');
  db.prepare("UPDATE members SET role='admin' WHERE space_id=? AND user_id=?").run(local.space_id, editor.id);
  const source = await request(owner, 'POST', root + '/sources',
    { name: '仅供演练', kind: 'api', url: 'https://docs.example.org/kb' });
  const path = '/resources/' + kb.id + '/connectors';
  const link = await request(owner, 'POST', path, { ...local, version: 2, source_key: source.id });
  await request(editor, 'PUT', path + '/' + link.id + '/schedule', { ...local, version: 2, minutes: 5 });
  db.prepare('UPDATE source_schedules SET next_at=1 WHERE connection_id=?').run(link.id);
  const start = await instance(t);
  await backup(db, start.path);
  const live = new DatabaseSync(start.path);
  const poll = async () => {
    const script = `
      import assert from 'node:assert/strict';
      import https from 'node:https';
      import { db } from './server/core.js';
      import { processNextSource } from './server/source-sync.js';
      import { expireToolCalls } from './server/tools.js';
      import { cleanupSandboxes } from './server/sandbox.js';
      db.exec('PRAGMA busy_timeout=5');
      let calls = 0;
      https.request = () => { calls++; throw new Error('unexpected request'); };
      expireToolCalls();
      await cleanupSandboxes();
      assert.equal(await processNextSource(), false);
      assert.equal(calls, 0);
      assert.equal(db.isTransaction, false);
      db.close();
    `;
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script],
      { env: { DB_PATH: start.path }, timeout: 5000 });
  };
  try {
    live.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE');
    // This change isn't visible to the first poll. It cannot claim the job.
    live.prepare("UPDATE members SET role='editor' WHERE space_id=? AND user_id=?").run(local.space_id, editor.id);
    const schedule = live.prepare('SELECT next_at,failures FROM source_schedules WHERE connection_id=?');
    await poll();
    assert.deepEqual({ ...schedule.get(link.id) }, { next_at: 1, failures: 0 });
    live.exec('COMMIT');
    await poll();
    assert.equal(schedule.get(link.id), undefined);
    const events = live.prepare("SELECT action FROM audit_events WHERE target_id=? AND action IN ('source.start','source.unschedule')");
    assert.deepEqual(events.all(link.id).map(r => r.action), ['source.unschedule']);
  } finally { live.close(); }
});
