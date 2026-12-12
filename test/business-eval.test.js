import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import suite from './fixtures/business.json' with { type: 'json' };
import { evaluate } from './evaluation/exercise.js';
import { applyReviews, assess, reviewSheet, summarize, validateSuite } from './evaluation/score.js';
import { reviewError, sheetError } from '../shared/business-review.ts';

test('产品和售后分别按可见版本检索，区分文档召回、完整片段、证据不足、过期和撤权', async () => {
  const { rows, calls, controls, published, version } = await evaluate(suite, { group: 'all' });
  assert.equal(calls, 0);
  assert.deepEqual(controls, { expired: true, wrongVersion: true, revoked: true });
  assert.equal(published, 18);
  assert.equal(version, 19);
  const stats = summarize(rows);
  assert.equal(sheetError(reviewSheet(rows)), '');
  assert.deepEqual([stats.count, stats.answerable, stats.negative, stats.passages], [48, 32, 16, 37]);
  assert.ok(stats.complete >= 30 && stats.covered >= 35 && stats.recall5 >= 0.8);
  assert.equal(stats.byReason.absent.empty, 4);
  assert.equal(stats.byReason.restricted.empty, 2);
  assert.equal(stats.reviewed, 0);
  assert.equal(stats.supported, null);
  assert.equal(stats.correctRefusal, null);
  const find = id => rows.find(row => row.sample.id === id);
  for (const id of ['P11','S14']) {
    assert.equal(find(id).metrics.recall, 1);
    assert.equal(find(id).metrics.complete, null);
    assert.ok(stats.needsReview.includes(id), '相关命中不等于说明获取方式');
  }
  assert.match(find('P05').sample.answer, /四天/);
  assert.match(find('S01').sample.answer, /五天/);
  assert.doesNotMatch(find('S01').sample.answer, /四天/);
  assert.deepEqual(find('S23').sample.references, []);
  const dev = summarize(rows.filter(r => r.sample.split === 'dev'));
  assert.equal(dev.count, 32);
  assert.equal(dev.negative, 10);
});

test('复核页面拒绝缺字段、重复题、未完成判定、重复事实和未引用编号', () => {
  const sample = { ...suite.cases[0], mode: 'hybrid', version: 19, access: 'local-owner', answer: '两年 [1]',
    references: [{ doc: 'home', revision: 1, offset: 0, length: 2, snippet: '两年', cited: true },
      { doc: 'office', revision: 1, offset: 2, length: 2, snippet: '三年', cited: false }] };
  const good = reviewSheet([{ sample }]);
  assert.equal(sheetError(good), '');
  assert.match(sheetError(reviewSheet([{ sample },{ sample }])), /第 2 题/);
  for (const changed of [{ references: [true] }, { required: ['wrong'] }, { imported: { blocks: [] } },
    { reason: 'absent' }, { answer: { text: 'wrong' } }, { team: 'support' }, { q: '\ud800' }]) {
    assert.match(sheetError(reviewSheet([{ sample: { ...sample, ...changed } }])), /格式错误/);
  }
  const fact = { claim: '两年', citations: [1], supported: true };
  const judge = (...facts) => reviewError({ decision: 'answered', facts }, sample.references);
  assert.equal(judge(fact), '');
  assert.match(judge({ ...fact, supported: null }), /未判断/);
  assert.match(judge(fact, { ...fact, claim: '两年 ' }), /重复/);
  for (const citations of [[1,1], [1,2], ['1'], [0], []]) assert.ok(judge({ ...fact, citations }));
  good.entries[0].review = { decision: 'answered', facts: [] };
  assert.match(sheetError(good), /至少核对/);
});

test('片段覆盖要求可见引用、正确修订与原文，跨文档答案缺一段即不完整', () => {
  const item = { relevant: ['a','b'], required: [['a',1,'保修两年'],['b',2,'适配器除外']] };
  const valid = { doc: 'a', revision: 1, snippet: '整机保修两年', cited: true };
  const exception = { doc: 'b', revision: 2, snippet: '适配器除外', cited: true };
  const partial = assess(item, [valid, { ...exception, snippet: '适配器' }]);
  assert.equal(partial.recall, 1);
  assert.equal(partial.covered, 1);
  assert.equal(partial.complete, false);
  assert.equal(assess(item, [valid, { ...exception, revision: 1 }]).complete, false);
  assert.equal(assess(item, [valid, { ...exception, cited: false }]).complete, false);
  assert.equal(assess(item, [...Array(5).fill(valid), exception]).recall, .5);
  assert.equal(assess(item, [exception, valid]).complete, true);
});

test('拒绝越权标注、错误修订、重复题和无参考依据的正例', () => {
  const sample = suite.cases.find(row => row.id === 'S01');
  const check = cases => validateSuite({ documents: suite.documents, cases });
  assert.throws(() => check([{ ...sample, relevant: ['pilot'] }]), /不可见/);
  assert.throws(() => check([{ ...sample, required: [['ship',2,'四天']] }]), /与可见修订不符/);
  assert.throws(() => check([{ ...sample, required: [['ship',1,'四天']] }]), /与可见修订不符/);
  assert.throws(() => check([{ ...sample, required: [] }]), /必需引文/);
  assert.throws(() => check([{ ...sample, reason: 'absent' }]), /只设置原因/);
  assert.throws(() => check([sample, { ...sample, id: 'other', split: 'holdout' }]), /重复出题/);
});

test('人工评价只统计已判断的事实和拒答，答案漂移、引用越界或重复覆盖均拒绝整表', () => {
  const rows = [
    { sample: { id: 'A', answer: '政策 [1]', references: [{ cited: true }], required: [['a',1,'政策']] },
      metrics: { recall: 1, complete: true, covered: 1, rank: 1, empty: false }, ms: 3 },
    ...['B','C'].map(id => ({ sample: { id, answer: '依据不足', references: [], reason: 'insufficient' },
      metrics: { recall: null, empty: true }, ms: 4 })),
  ];
  const file = structuredClone(reviewSheet(rows));
  const [a,b,c] = file.entries;
  const fact = { claim: '政策', supported: true, citations: [1] };
  a.review = { decision: 'answered', facts: [fact, { claim: '不确定', supported: false, citations: [] }] };
  b.review = { decision: 'declined', facts: [] };
  assert.throws(() => applyReviews(rows, { ...file, entries: [a,b,b] }), /重新生成/);
  assert.equal(rows[0].review, undefined);
  fact.citations = [2];
  assert.throws(() => applyReviews(rows, file), /复核标记/);
  fact.citations = [1];
  c.sample.answer = '新回答';
  assert.throws(() => applyReviews(rows, file), /重新生成/);
  c.sample.answer = '依据不足';
  applyReviews(rows, file);
  const result = summarize(rows);
  assert.equal(result.reviewed, 2);
  assert.equal(result.supported, .5);
  assert.equal(result.judgedNegative, 1);
  assert.equal(result.correctRefusal, 1);
});

test('离线命令默认开发集，不写部署库，摘要不带原文，复核文件禁止覆盖', t => {
  const temp = mkdtempSync(join(tmpdir(), 'team-evaluation-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { ...process.env, DB_PATH: join(temp, 'unavailable', 'deployment.sqlite'), NODE_NO_WARNINGS: '1' };
  const review = join(temp, 'review.json');
  const cmd = ['scripts/evaluate-business.js', '--json', '--review-out', review];
  const result = execFileSync(process.execPath, cmd, { env, encoding: 'utf8' });
  assert.equal(JSON.parse(result).overall.count, 32);
  assert.doesNotMatch(result, /保修|订单|试点|example.test/);
  assert.equal(statSync(join(temp, 'unavailable'), { throwIfNoEntry: false }), undefined);
  if (process.platform !== 'win32') assert.equal(statSync(review).mode & 0o077, 0);
  const original = readFileSync(review, 'utf8');
  assert.equal(JSON.parse(original).entries.length, 32);
  const retry = spawnSync(process.execPath, cmd, { env, encoding: 'utf8' });
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /已存在/);
  assert.equal(readFileSync(review, 'utf8'), original);
});

test('用语对照逐题报告新增覆盖和依据不足的误命中，复核表绑定词表', t => {
  const temp = mkdtempSync(join(tmpdir(), 'team-aliases-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const review = join(temp, 'review.json');
  const pairs = 'test/fixtures/business-aliases.json';
  const changed = join(temp, 'changed.json');
  const cmd = (file, ...args) => spawnSync(process.execPath,
    ['scripts/evaluate-business.js', '--json', '--split', 'all', '--aliases', file, ...args], { encoding: 'utf8' });
  const trial = cmd(pairs, '--review-out', review);
  assert.equal(trial.status, 0, trial.stderr);
  const { comparison, overall, calls } = JSON.parse(trial.stdout);
  assert.equal(calls, 0);
  assert.deepEqual([comparison.baseline.complete, overall.complete, overall.covered], [30,32,37]);
  assert.deepEqual(comparison.gainedCoverage, ['P20','S03']);
  assert.deepEqual(comparison.gainedRecall, ['P20','S03']);
  assert.deepEqual(comparison.retried, ['P20','S03']);
  assert.deepEqual(comparison.lostCoverage, []);
  assert.deepEqual(comparison.lostRecall, []);
  assert.deepEqual(comparison.newNeedsReview, []);
  assert.doesNotMatch(trial.stdout, /需要哪些材料|换货|需提供|报修|订单|aliasesHash/);
  const entries = JSON.parse(readFileSync(review, 'utf8')).entries;
  assert.ok(entries.every(e => /^[a-f0-9]{64}$/.test(e.sample.aliasesHash)));
  assert.equal(entries.filter(e => e.sample.retried).length, 2);
  assert.equal(cmd(pairs, '--review-in', review).status, 0);
  const rules = JSON.parse(readFileSync(pairs, 'utf8'));
  writeFileSync(changed, JSON.stringify([...rules, { from: '术语甲', to: '术语乙' }]));
  assert.match(cmd(changed, '--review-in', review).stderr, /重新生成/);
  writeFileSync(changed, JSON.stringify([{ from: '培训课程安排', to: '家用主机' }]));
  const adverse = cmd(changed);
  assert.equal(adverse.status, 0, adverse.stderr);
  assert.deepEqual(JSON.parse(adverse.stdout).comparison.newNeedsReview, ['P15']);
  assert.match(cmd(pairs, '--mode', 'exact').stderr, /仅支持组合检索/);
  writeFileSync(changed, '[]');
  assert.match(cmd(changed).stderr, /至少一组/);
  writeFileSync(changed, ' '.repeat(65537));
  assert.match(cmd(changed).stderr, /64 KiB/);
});
