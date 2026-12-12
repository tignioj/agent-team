import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import test from 'node:test';

const run = promisify(execFile);
async function report(name, args = []) {
  const result = await run(process.execPath, ['test/drills/' + name + '.js', '--json', ...args], {
    // Even when the parent environment points elsewhere, the child must
    // create its own DB, accounts and local upstream on ephemeral ports.
    env: { DB_PATH: '/dev/null/not-a-database', HOST: 'invalid', AGENT_MODEL_URL: 'invalid' },
    timeout: 45000,
  });
  assert.doesNotMatch(result.stdout, /team_sid|@|https?:|Bearer|\.sqlite/);
  return JSON.parse(result.stdout);
}

test('并发演练启动独立服务，验证每类前台请求、后台索引、同步及导出', async () => {
  const data = await report('concurrent', ['--clients','2','--rounds','2','--documents','4','--imports','2','--exports','2']);
  for (const phase of [data.baseline, data.loaded]) {
    assert.equal(phase.count, 20);
    assert.deepEqual(phase.errors, {});
    assert.equal(phase.server.server_errors + phase.server.busy, 0);
    assert.ok(phase.p50_ms <= phase.p95_ms && phase.p95_ms <= phase.p99_ms && phase.p99_ms <= phase.max_ms);
    for (const name of ['agent','resources','search','write','workbench']) assert.equal(phase.operations[name].count, 4);
  }
  assert.equal(data.baseline.server.count, 20);
  assert.ok(data.loaded.server.count > 20);
  assert.equal(data.window.busy + data.window.server_errors, 0);
  assert.ok(data.jobs.index_drained_ms >= data.jobs.sync_ms);
  assert.ok(data.jobs.exports_drained_ms >= data.jobs.exports_queued_ms);
  await assert.rejects(report('concurrent', ['--imports','33']), /--imports/);
});

test('双团队恢复演练检查快照后变更、任务中断、外部对账与凭据更新', async () => {
  const row = await report('recovery');
  assert.ok(row.snapshot_bytes > 0);
  assert.ok(row.after_backup_ms <= row.backup_start_to_crash_ms);
  assert.ok(row.restore_ms + row.verify_restored_ms <= row.service_ready_ms);
  assert.ok(row.service_ready_ms <= row.business_checked_ms && row.business_checked_ms <= row.source_revalidated_ms);
  assert.equal(row.personal_deletions_reapplied, 2);
  assert.equal(row.restrictions_reapplied, 1);
  assert.deepEqual([row.accounts_disabled, row.local_denials_reapplied], [1, 1]);
  assert.deepEqual([row.missing_markers, row.revocations_reapplied, row.interrupted_steps,
    row.reconciled_writes, row.replayed_requests], [1, 1, 1, 2, 0]);
});
