import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstAnswerRecord, stoppedRecord } from '../shared/first-answer.ts';
import { summarizeOnboarding } from '../shared/onboarding-summary.ts';

const example = {
  sample: '0'.repeat(24), started: 100, library: 2100, configuring: 5300, asking: 6500, opened: 10100,
  engine: 'local', source: 'original', libraryVersion: 3, agentVersion: 2, revision: 1, attempts: 1,
  kb: '内部标识', question: '私有问题',
};
const another = sample => ({ ...example, sample: sample.repeat(24) });

test('计时记录只保留相对时间，收回的中止记录、缺失判断与多选指导各有口径', () => {
  const records = [
    firstAnswerRecord(example),
    firstAnswerRecord({ ...another('1'), opened: 15100, attempts: 2, engine: 'model', help: [], assessment: 'supported' }),
    firstAnswerRecord({ ...another('2'), opened: 24100, source: 'excerpt', help: ['library','agent'], assessment: 'partial' }),
    stoppedRecord({ ...another('3'), asking: undefined, configuring: undefined, attempts: 0 }, 3300, null),
    stoppedRecord({ ...another('4'), asking: undefined, attempts: 0 }, 8500, 'setup'),
    stoppedRecord(another('5'), 99000, 'evidence'),
  ];
  assert.doesNotMatch(JSON.stringify(records), /内部标识|私有问题|started|opened|asking|configuring/);
  const { completed, stopped, received, groups } = summarizeOnboarding(records);
  assert.equal(received, 6);
  assert.deepEqual([completed.count, stopped.count, completed.retried], [3,3,1]);
  assert.deepEqual(completed.elapsed_ms, { p50: 15000, p95: 24000 });
  assert.deepEqual(completed.steps_ms.question, { p50: 8600, p95: 17600 });
  assert.deepEqual([completed.helpReported, completed.independent, completed.judged], [2,1,2]);
  assert.deepEqual(completed.helped, { library: 1, agent: 1, documents: 0, question: 0 });
  assert.deepEqual(completed.assessment, { supported: 1, partial: 1, unsupported: 0 });
  assert.deepEqual(stopped.stages, { documents: 1, agent: 1, question: 1 });
  assert.deepEqual([stopped.unreported, stopped.reasons.setup, stopped.reasons.evidence], [1,1,1]);
  assert.deepEqual([groups.local.count, groups.model.count, groups.original.count, groups.excerpt.count], [2,1,2,1]);
  assert.deepEqual(summarizeOnboarding(records.slice(3)).completed.elapsed_ms, { p50: null, p95: null });
  assert.deepEqual(summarizeOnboarding(records.toReversed()), summarizeOnboarding(records));
});

test('首次试点拒绝多余字段、计时或版本不符、混入未知分类和重复样本', () => {
  const done = firstAnswerRecord(example);
  const stopped = stoppedRecord(another('1'), 9100, null);
  for (const invalid of [null, {}, [], '私有问题', { ...done, question: '私有问题' },
    { ...done, sample: 'other' }, { ...done, elapsed_ms: done.elapsed_ms + 1 }, { ...done, attempts: 0 },
    { ...done, steps_ms: { ...done.steps_ms, library: -1 } }, { ...done, engine: 'other' },
    { ...done, assessment: 'toString' }, { ...done, source: '其他' }, { ...done, agent_version: 1.2 },
    { ...done, help: ['agent','agent'] }, { ...done, revision: 0 }, { ...done, help: ['__proto__'] },
    { ...stopped, reason: '私有问题' }, { ...stopped, stage: 'documents' }, { ...stopped, stage: 'other' },
    { ...stopped, attempts: -3 }, { ...stopped, elapsed_ms: 1.2 }]) {
    assert.throws(() => summarizeOnboarding([invalid]), /第 1 份试点记录格式或计数无效/);
  }
  assert.throws(() => summarizeOnboarding([done, { ...done, assessment: 'partial' }]), /第 2 份.*重复/);
  assert.throws(() => summarizeOnboarding([done, { ...stopped, sample: done.sample }]), /重复/);
});

test('命令仅输出匿名汇总，错误时不回显文件正文或输出半份汇总', t => {
  const dir = mkdtempSync(join(tmpdir(), 'first-trial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [join(dir, 'first.json'), join(dir, 'second.json')];
  const run = (...args) => spawnSync(process.execPath, ['scripts/summarize-onboarding.js', ...args], { encoding: 'utf8' });
  writeFileSync(files[0], JSON.stringify(firstAnswerRecord(example)));
  writeFileSync(files[1], JSON.stringify(stoppedRecord(another('a'), 16100, 'time')));
  const result = run('--json', ...files);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).received, 2);
  assert.doesNotMatch(result.stdout, /sample|000000000000000000000000|\.json/);
  assert.match(run(...files).stdout, /已打开引用 1 · 中途停止 1/);
  for (const raw of ['{"私有问题":1}', '私有问题', Buffer.alloc(4097), Buffer.from([0xff])]) {
    writeFileSync(files[1], raw);
    const invalid = run('--json', ...files);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /第 2 份/);
    assert.doesNotMatch(invalid.stderr, /私有问题|second\.json|sample/);
  }
});
