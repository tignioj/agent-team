import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskCsv } from '../server/task-export.ts';
import { compareTasks } from '../shared/task-comparison.ts';
import { compareRounds, readRound } from '../scripts/pilot-rounds.js';

const event = (kind, at_ms, extra) => ({ kind, at_ms, ...extra });
const manual = (duration, retry = false) => ({ label: '不进入文件', events: [
  event('create', 0, { planned: 0 }), event('submit', 5),
  ...(retry ? [event('return', 7, { return_category: 'evidence' }), event('submit', 8)] : []),
  event('approve', duration),
] });
const model = (reported, tokens) => ({ label: '不进入文件', events: [
  event('create', 0, { planned: 1 }), event('start', 2, { calls: 2, reported, tokens }),
  event('ready', 18), event('approve', 20),
] });
const pending = { label: '不进入文件', events: [event('create', 0, { planned: 2 })] };
const exportRound = (rows, at = 0, options) =>
  taskCsv({ ...compareTasks(rows), days: 30, limit: 200, truncated: false, ...options }, true, at);
const left = exportRound([manual(45, true), manual(35), manual(50), model(2, 0), pending]);
const right = exportRound([manual(20), model(1, 42)], 10000);
function edit(csv, key, value, n = 1) {
  const lines = csv.slice(1).split('\r\n');
  const i = lines[0].split(',').indexOf(key);
  assert.notEqual(i, -1);
  const fields = lines[n].split(',');
  fields[i] = value;
  lines[n] = fields.join(',');
  return lines.join('\r\n');
}

test('两轮对比按初始流程匹配，分别保留计时样本和分母，缺失、零与没有任务含义不同', () => {
  const [header, a, b, c] = right.slice(1).split('\r\n');
  const report = compareRounds(readRound(left), readRound([header,c,b,a].join('\n')));
  const [m, s, u] = report.groups;
  assert.equal(report.baseline.total, 5);
  assert.equal(report.current.total, 2);
  assert.ok(report.notes.some(s => s.includes('时间窗重叠')));
  assert.ok(compareRounds(readRound(left), readRound(left)).notes.some(s => s.includes('重复选择')));
  assert.equal(m.baseline.decided, 3);
  assert.equal(m.current.decided, 1);
  assert.equal(m.baseline.completion_samples, 3);
  assert.equal(m.baseline.return_reasons.evidence, 1);
  assert.equal(m.baseline.rework_p50_ms, 1);
  assert.deepEqual(m.delta, { first_rate_pp: 33.33, completion_p50_ms: -25, completion_p95_ms: -30, tokens_per_task: 0 });
  assert.equal(s.baseline.complete_tokens, 0);
  assert.equal(s.current.reported_tokens, 42);
  assert.equal(s.current.complete_tokens, null);
  assert.equal(s.delta.tokens_per_task, null);
  assert.equal(u.baseline.pending, 1);
  assert.equal(u.baseline.first_rate, null);
  assert.equal(u.current.tasks, 0);
  assert.equal(u.current.decided, null);
  assert.ok(Object.values(u.delta).every(v => v === null));
  assert.doesNotMatch(JSON.stringify(report), /不进入文件/);
});

test('用量按所有创建任务计算，提示截断与口径变化，互不重叠的时间窗独立展示', () => {
  const previous = readRound(exportRound([model(2, 48), model(2, 72)]));
  const current = readRound(exportRound([model(2, 20)], 40 * 86400000, { days: 7, limit: 1, truncated: true }));
  const report = compareRounds(previous, current);
  assert.equal(report.groups[1].delta.tokens_per_task, -40);
  assert.ok(report.notes.some(s => s.includes('已截断')));
  assert.ok(report.notes.some(s => s.includes('周期')));
  assert.ok(report.notes.every(s => !s.includes('重叠')));
  const zero = readRound(exportRound([manual(1)]));
  assert.equal(zero.groups.manual.completion_samples, 0);
  assert.equal(zero.groups.manual.approved, 1);
});

test('拒绝篡改的汇总、异常数值、缺行、跨批次混合和重复流程，错误不回显内容', () => {
  for (const bad of [
    left.replace('首轮通过', '标签'), left.replace('1970-', '0000!'), left.split('\r\n').slice(0, 3).join('\n'),
    edit(left, '初始流程', '多步'), edit(left, '周期（天）', '90'), edit(left, '已取消', '1'),
    edit(left, '已完成', '=不进入错误'), edit(left, '创建任务', '-1'), edit(left, '已完成', '1e2'),
    edit(left, '退回次数 / 依据不足', '0'), edit(left, '完成 P95（毫秒）', '1'),
    edit(left, '首轮通过率（%）', '99'), edit(left, '完成样本', '0'), edit(left, '已报 Token', '', 2),
    edit(right, '完整总 Token', '42', 2), edit(right, '模型请求', '1', 3),
    exportRound([manual(30)], 0, { truncated: true }), exportRound([]),
  ]) assert.throws(() => readRound(bad, 2), e => /第 2 份/.test(e.message) && !e.message.includes('不进入错误'));
});

test('试点命令只读本地原件，提供中文或 JSON 对比，文件无效时整批中止', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-compare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = join(dir, '内部批次-甲.csv'), b = join(dir, '内部批次-乙.csv');
  const run = (...args) => spawnSync(process.execPath, ['scripts/compare-pilot.js', ...args, a, b], { encoding: 'utf8' });
  writeFileSync(a, left);
  writeFileSync(b, right);
  const result = run('--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), compareRounds(readRound(left), readRound(right)));
  const display = run();
  assert.match(display.stdout, /首轮通过率（百分点） \+33.33/);
  assert.match(display.stdout, /未报用量 1 · 完整总 Token —/);
  assert.doesNotMatch(display.stdout, /内部批次|不进入文件/);
  assert.equal(readFileSync(a, 'utf8'), left);
  assert.equal(readFileSync(b, 'utf8'), right);
  for (const data of [Buffer.alloc(16385), Buffer.of(255), '保密数据']) {
    writeFileSync(b, data);
    const rejected = run('--json');
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
    assert.match(rejected.stderr, /第 2 份/);
    assert.doesNotMatch(rejected.stderr, /内部批次|保密数据/);
  }
});
