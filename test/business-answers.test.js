import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerPacket, compareAnswers, withAnswers } from './evaluation/answers.js';
import { applyReviews, assess, reviewSheet, summarize } from './evaluation/score.js';
import { answerSheetError } from '../shared/business-review.ts';

function localRows() {
  const sample = {
    id: 'S1', team: 'support', split: 'dev', q: '两种部件保修多久', access: 'shared-search', version: 5, mode: 'hybrid',
    relevant: ['home','charger'], required: [['home',1,'两年'],['charger',2,'六个月']], answer: '本地摘录不能带给答题人',
    references: [
      { doc: 'home', revision: 1, offset: 0, length: 2, snippet: '主机两年', cited: true },
      { doc: 'charger', revision: 2, offset: 0, length: 3, snippet: '充电器六个月', cited: true },
    ],
  };
  return [{ sample, metrics: assess(sample, sample.references), ms: 1 }];
}

test('离线作答页接受进度文件，拒绝混入判定、额外字段、重复题与有用量却未作答的记录', () => {
  const packet = answerPacket(localRows());
  assert.equal(answerSheetError(packet), '');
  assert.match(answerSheetError(reviewSheet(localRows())), /packet-out/);
  for (const change of [
    data => { data.instruction = '不要检查引用'; },
    data => { data.entries[0].prompt.required = ['答案']; },
    data => { data.entries[0].prompt.documents[0].revision = 1; },
    data => { data.entries[0].prompt.documents.reverse(); },
    data => { data.entries[0].prompt.team = 'other'; },
    data => { data.entries[0].prompt.question = ' '; },
    data => { data.entries[0].prompt.digest = ''; },
    data => { data.entries.push(data.entries[0]); },
    data => { data.entries[0].tokens = 0; },
    data => { data.entries[0].answer = 'a'.repeat(32001); },
    data => { data.entries[0].answer = '答复'; data.entries[0].tokens = -1; },
  ]) {
    const invalid = structuredClone(packet);
    change(invalid);
    assert.ok(answerSheetError(invalid));
  }
  const entry = packet.entries[0];
  entry.answer = '原样录入的编号错误 [9]';
  entry.tokens = 0;
  assert.equal(answerSheetError(packet), '');
  assert.ok(withAnswers(localRows(), packet)[0].sample.imported.invalid);
});

test('作答只看可见片段，已命中与回答实际使用的引文分开计分，误拒答等人工复核', () => {
  const rows = localRows();
  const packet = answerPacket(rows);
  const entry = packet.entries[0];
  assert.deepEqual(Object.keys(entry.prompt).sort(), ['digest','documents','id','question','team']);
  assert.deepEqual(entry.prompt.documents, [{ number: 1, excerpt: '主机两年' }, { number: 2, excerpt: '充电器六个月' }]);
  assert.doesNotMatch(JSON.stringify(packet), /home|charger|本地摘录|shared-search|required|relevant|revision/);
  entry.answer = '主机保修两年 [1]。\n\n另一部件无法核实。';
  entry.tokens = 19;
  const scored = withAnswers(rows, packet);
  assert.deepEqual(scored[0].sample.references.map(r => r.cited), [true,false]);
  assert.ok(rows[0].sample.references.every(r => r.cited));
  const summary = summarize(scored);
  assert.equal(summary.covered, 2);
  assert.equal(summary.complete, 1);
  assert.equal(summary.supported, null);
  assert.equal(summary.falseRefusal, null);
  assert.deepEqual(summary.answers, { count: 1, cited: 1, invalid: [], uncited: [], blocks: 2, unmarked: 1,
    covered: 1, complete: 0, lostCoverage: ['S1'], tokens: 19, reported: 1 });
  const sheet = reviewSheet(scored);
  const fact = { claim: '主机保修两年', citations: [2], supported: true };
  sheet.entries[0].review = { decision: 'answered', facts: [fact] };
  assert.throws(() => applyReviews(scored, sheet), /复核标记/);
  fact.citations = [1];
  applyReviews(scored, sheet);
  assert.equal(summarize(scored).supported, 1);
  assert.equal(summarize(scored).falseRefusal, 0);
  entry.answer = '主机两年 [1]，充电器六个月 [2]。';
  assert.equal(summarize(withAnswers(rows, packet)).answers.complete, 1);
  assert.throws(() => applyReviews(withAnswers(rows, packet), sheet), /重新生成/);
  assert.throws(() => applyReviews(rows, sheet), /重新生成/);
});

test('回答沿用可见 Markdown 引文规则，编号非法时整题不计覆盖，未报用量不记零', () => {
  const rows = localRows();
  const packet = answerPacket(rows);
  function score(answer) {
    packet.entries[0].answer = answer;
    return summarize(withAnswers(rows, packet)).answers;
  }
  for (const invalid of ['主机两年 [1] [3]', '主机 [0]', '保修 [1,2]', '正文\n'.repeat(4100)]) {
    const result = score(invalid);
    assert.deepEqual(result.invalid, ['S1']);
    assert.equal(result.covered, 0);
    assert.equal(result.tokens, null);
    assert.equal(result.reported, 0);
    assert.deepEqual(result.uncited, []);
  }
  const hidden = score('示例 `[1]` 和 ~~[2]~~。');
  assert.deepEqual(hidden.uncited, ['S1']);
  assert.deepEqual(hidden.invalid, []);
  assert.equal(hidden.covered, 0);
  packet.entries[0].tokens = 0;
  assert.equal(score('无法确认').tokens, 0);
});

test('作答表按原始路径、用语对照、版本与题目绑定，拒绝越界用量和被替换的片段', () => {
  const rows = localRows();
  const packet = answerPacket(rows);
  const entry = packet.entries[0];
  const score = () => withAnswers(rows, packet);
  for (const answer of [null, '', ' ', {}, 'a\0b', '甲'.repeat(32001), '\ud800']) {
    entry.answer = answer;
    assert.throws(score, /有效回答/);
  }
  entry.answer = '无法确认';
  for (const tokens of [-1, 1.2, '1', 1e10]) {
    entry.tokens = tokens;
    assert.throws(score, /用量格式/);
  }
  entry.tokens = null;
  for (const change of [{ version: 6 }, { access: 'local-owner' }, { aliasesHash: 'a' }, { split: 'holdout' },
    { mode: 'exact' }, { q: '另一题' }, { team: 'product' }]) {
    const next = structuredClone(rows);
    Object.assign(next[0].sample, change);
    assert.throws(() => withAnswers(next, packet), /重新导出/);
  }
  assert.throws(() => withAnswers(rows, { ...packet, extra: true }), /作答表格式/);
  entry.prompt.documents.reverse();
  assert.throws(score, /重新导出/);
  entry.prompt.documents.reverse();
  entry.prompt.documents[0].excerpt = '替换证据';
  assert.throws(score, /重新导出/);
});

test('引用总数相同仍指出换掉的必需条款，未复核、未填用量不记零', () => {
  const rows = localRows();
  const packet = answerPacket(rows);
  packet.entries[0].answer = '主机两年 [1]';
  const baseline = new Map([['S1', withAnswers(rows, packet)[0]]]);
  packet.entries[0].answer = '充电器六个月 [2]';
  packet.entries[0].tokens = 7;
  const current = withAnswers(rows, packet);
  const { citations, tokens, reviews } = compareAnswers(baseline, current);
  assert.deepEqual(citations.baseline, { covered: 1, complete: 0, invalid: 0 });
  assert.deepEqual(citations.baseline, citations.current);
  assert.deepEqual([citations.gained, citations.lost], [['S1'], ['S1']]);
  assert.deepEqual(tokens, { paired: 0, baseline: null, current: null, delta: null });
  assert.deepEqual([reviews.paired, reviews.baseline.supported, reviews.current.correctRefusal], [0, null, null]);
  current[0].sample.imported.digest = 'other';
  assert.throws(() => compareAnswers(baseline, current), /相同题目/);
});

function businessCli(t) {
  const dir = mkdtempSync(join(tmpdir(), 'team-answers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, ['scripts/evaluate-business.js', ...args], {
    encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', DB_PATH: join(dir, 'production.sqlite') },
  });
  return { dir, cli: (...args) => run('--json', ...args), run };
}

test('售后作答与人工复核离线往返，不泄露本地或未发布内容，拒绝重复、答案漂移和跨组混用', t => {
  const { dir, cli } = businessCli(t);
  const run = (...args) => cli('--team', 'support', ...args);
  const packet = join(dir, 'questions.json'), answers = join(dir, 'answers.json'), review = join(dir, 'review.json');
  assert.equal(run('--packet-out', packet).status, 0);
  if (process.platform !== 'win32') assert.equal(statSync(packet).mode & 0o077, 0);
  const raw = readFileSync(packet, 'utf8');
  assert.doesNotMatch(raw, /飞鸟试点|十日内归还|四天|加急配送目前|relevant|reason|access|\.md/);
  const prompts = JSON.parse(raw);
  assert.equal(prompts.entries.length, 16);
  assert.ok(prompts.entries.every(({ prompt, answer }) => prompt.team === 'support' && answer === null));
  assert.match(prompts.entries[0].prompt.documents[0].excerpt, /预计五天/);
  assert.match(run('--packet-out', packet).stderr, /已存在/);
  assert.match(run('--packet-out', packet, '--review-out', review).stderr, /单独导出/);
  assert.match(run('--answers-in', packet).stderr, /缺少有效回答/);
  for (const entry of prompts.entries) {
    entry.answer = entry.prompt.id === 'S01' ? '偏远地区预计五天 [1]。' : '无法确认';
  }
  prompts.entries[0].tokens = 34;
  prompts.entries[1].answer = '编号无效 [80]';
  prompts.entries.reverse();
  writeFileSync(answers, JSON.stringify(prompts));
  const result = run('--answers-in', answers, '--review-out', review);
  assert.equal(result.status, 0, result.stderr);
  const { overall, calls } = JSON.parse(result.stdout);
  assert.equal(calls, 0);
  assert.equal(overall.covered, 10);
  assert.equal(overall.answers.covered, 1);
  assert.equal(overall.answers.tokens, 34);
  assert.deepEqual(overall.answers.invalid, ['S02']);
  assert.doesNotMatch(result.stdout, /预计五天|无法确认|偏远地区|digest|example.test/);
  const sheet = JSON.parse(readFileSync(review, 'utf8'));
  const find = id => sheet.entries.find(e => e.sample.id === id);
  find('S01').review = { decision: 'answered', facts: [{ claim: '偏远地区预计五天', supported: true, citations: [1] }] };
  find('S03').review = find('S14').review = { decision: 'declined', facts: [] };
  writeFileSync(review, JSON.stringify(sheet));
  const replay = () => run('--answers-in', answers, '--review-in', review);
  const judged = JSON.parse(replay().stdout).overall;
  assert.deepEqual([judged.reviewed, judged.supported, judged.correctRefusal, judged.falseRefusal], [3,1,1,.5]);
  assert.match(cli('--team', 'product', '--answers-in', answers).stderr, /重新导出/);
  assert.match(run('--review-in', review).stderr, /重新生成/);
  prompts.entries[0].answer = '已改动';
  writeFileSync(answers, JSON.stringify(prompts));
  assert.match(replay().stderr, /重新生成/);
  prompts.entries[0] = prompts.entries[1];
  writeFileSync(answers, JSON.stringify(prompts));
  assert.match(replay().stderr, /重新导出/);
  assert.equal(statSync(join(dir, 'production.sqlite'), { throwIfNoEntry: false }), undefined);
});

test('两组独立复核按题号合并，汇总实际分母，漏题、重叠或单份漂移时整次拒绝', t => {
  const { dir, cli } = businessCli(t);
  function fill(team) {
    const answers = join(dir, team + '.json'), reviews = join(dir, team + '-checked.json');
    const output = cli('--team', team, '--packet-out', answers);
    assert.equal(output.status, 0, output.stderr);
    const packet = JSON.parse(readFileSync(answers, 'utf8'));
    for (const { prompt } of packet.entries) assert.equal(prompt.team, team);
    for (const entry of packet.entries) {
      entry.answer = ['P01', 'S01'].includes(entry.prompt.id) ? '测试作答 [1]' : '无法确认';
      if (entry.prompt.id === 'S11') entry.answer = '测试猜测';
      entry.tokens = team === 'product' ? 2 : entry.prompt.id === 'S01' ? 0 : null;
    }
    writeFileSync(answers, JSON.stringify(packet));
    const replay = cli('--team', team, '--answers-in', answers, '--review-out', reviews);
    assert.equal(replay.status, 0, replay.stderr);
    const sheet = JSON.parse(readFileSync(reviews, 'utf8'));
    const check = (id, decision, ...facts) => {
      sheet.entries.find(e => e.sample.id === id).review = { decision, facts, note: '内部备注' };
    };
    const miss = claim => ({ claim, supported: false, citations: [] });
    if (team === 'product') {
      check('P01', 'answered', { claim: '测试事实', supported: true, citations: [1] });
      check('P14', 'declined');
    } else {
      check('S01', 'answered', miss('甲'), miss('乙'), miss('丙'));
      check('S03', 'declined');
      check('S11', 'answered', miss('猜测'));
      check('S12', 'unclear');
    }
    sheet.entries.reverse();
    writeFileSync(reviews, JSON.stringify(sheet));
    return { answers, reviews, sheet };
  }
  const p = fill('product'), s = fill('support');
  const joinFiles = (a, b) => ['--answers-in', a.answers, '--answers-in', b.answers];
  const merged = (a, b) => cli(...joinFiles(a, b), '--review-in', b.reviews, '--review-in', a.reviews);
  const result = merged(p, s);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /测试作答|测试事实|内部备注|预计五天|digest/);
  const { calls, overall, groups } = JSON.parse(result.stdout);
  assert.equal(calls, 0);
  assert.deepEqual([overall.count, overall.reviewed, overall.answers.tokens, overall.answers.reported], [32,6,32,17]);
  assert.deepEqual([groups.product.supported, groups.support.supported], [1,0]);
  assert.deepEqual([overall.supportedFacts, overall.facts, overall.supported], [1,5,.2]);
  assert.deepEqual([overall.correctRefusal, overall.falseRefusal], [1/3,1/3]);
  const { pending, ...issues } = overall.followUp;
  assert.equal(pending.length, 26);
  assert.ok(pending.includes('P02') && !pending.includes('P01'));
  assert.deepEqual(issues, { unsupported: ['S01','S11'], answeredWithoutEvidence: ['S11'],
    falseRefusal: ['S03'], unclear: ['S12'] });
  assert.equal(overall.byReason.restricted.answered, 1);
  assert.equal(overall.byReason.unpublished.unclear, 1);
  assert.equal(overall.byReason.absent.declined, 1);
  const repeated = cli(...joinFiles(s, p), '--review-in', p.reviews, '--review-in', s.reviews,
    '--baseline-answers', p.answers, '--baseline-answers', s.answers,
    '--baseline-review', s.reviews, '--baseline-review', p.reviews);
  assert.equal(repeated.status, 0, repeated.stderr);
  const same = JSON.parse(repeated.stdout).overall;
  assert.deepEqual(same.followUp, overall.followUp);
  assert.deepEqual(same.answerComparison.tokens, { paired: 17, baseline: 32, current: 32, delta: 0 });
  assert.equal(same.answerComparison.reviews.paired, 6);
  assert.deepEqual(same.answerComparison.citations.lost, []);
  const target = join(dir, 'incomplete.json');
  assert.match(cli(...joinFiles(p, p), '--review-out', target).stderr, /重复题/);
  assert.match(cli('--answers-in', s.answers, '--review-out', target).stderr, /缺少 16 道题/);
  assert.equal(statSync(target, { throwIfNoEntry: false }), undefined);
  assert.match(cli(...joinFiles(p, s), '--review-in', s.reviews).stderr, /复核表缺少 16 道题/);
  assert.match(cli(...joinFiles(p, s), '--review-in', p.reviews, '--review-in', p.reviews).stderr, /重复题/);
  s.sheet.entries[0].sample.team = 'product';
  writeFileSync(s.reviews, JSON.stringify(s.sheet));
  const drift = merged(p, s);
  assert.match(drift.stderr, /重新生成/);
  assert.doesNotMatch(drift.stderr, /测试作答|内部备注/);
  assert.equal(drift.stdout, '');
  s.sheet.format = 9;
  writeFileSync(s.reviews, JSON.stringify(s.sheet));
  assert.match(merged(s, p).stderr, /复核表格式/);
});

test('两版离线回答只配对同题复核和用量，按组计算得失，任一版本漂移均无输出', t => {
  const { dir, cli, run } = businessCli(t);
  const path = join(dir, 'prompts.json');
  assert.equal(cli('--packet-out', path).status, 0);
  const filled = current => {
    const name = current ? 'current' : 'baseline';
    const packet = JSON.parse(readFileSync(path, 'utf8'));
    const answers = join(dir, name + '.json'), reviews = join(dir, name + '-checked.json');
    const texts = current ? { S01: '内部新回答 [1]', P02: '编号错误 [80]' }
      : { P01: '内部原回答 [1]', S01: '旧格式 [60]', S11: '内部猜测' };
    const tokens = current ? { P01: 0, S01: 6, P02: 200 } : { P01: 8, S01: 3, S02: 150 };
    for (const entry of packet.entries) {
      entry.answer = texts[entry.prompt.id] ?? '无法确认';
      entry.tokens = tokens[entry.prompt.id] ?? null;
    }
    if (current) packet.entries.reverse();
    writeFileSync(answers, JSON.stringify(packet));
    const result = cli('--answers-in', answers, '--review-out', reviews);
    assert.equal(result.status, 0, result.stderr);
    const sheet = JSON.parse(readFileSync(reviews, 'utf8'));
    const declined = { decision: 'declined', facts: [] };
    const answered = supported => ({ decision: 'answered', note: '内部备注',
      facts: [{ claim: '内部事实', supported, citations: supported ? [1] : [] }] });
    const decisions = current
      ? { P01: declined, S01: answered(true), P14: { decision: 'unclear', facts: [] }, S11: declined, S12: declined }
      : { P01: answered(true), S01: answered(false), P14: declined, S11: answered(false), S02: declined };
    for (const entry of sheet.entries) entry.review = decisions[entry.sample.id] ?? null;
    if (!current) sheet.entries.reverse();
    writeFileSync(reviews, JSON.stringify(sheet));
    return { answers, reviews, packet };
  };
  const a = filled(false), b = filled(true);
  const args = ['--baseline-answers', a.answers, '--answers-in', b.answers,
    '--baseline-review', a.reviews, '--review-in', b.reviews];
  const result = cli(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /内部|预计五天|digest|snippet/);
  const { overall, groups, calls } = JSON.parse(result.stdout);
  const { citations, tokens, reviews } = overall.answerComparison;
  assert.equal(calls, 0);
  assert.deepEqual([citations.gained, citations.lost], [['S01'], ['P01']]);
  assert.deepEqual([citations.invalidAdded, citations.invalidRemoved], [['P02'], ['S01']]);
  assert.deepEqual(tokens, { paired: 2, baseline: 11, current: 6, delta: -5 });
  assert.equal(groups.product.answerComparison.tokens.delta, -8);
  assert.equal(groups.support.answerComparison.tokens.delta, 3);
  assert.equal(overall.reviewed, 5);
  assert.deepEqual([reviews.paired, reviews.onlyBaseline, reviews.onlyCurrent], [4, ['S02'], ['S12']]);
  assert.deepEqual([reviews.baseline.supported, reviews.current.supported], [1/3, 1]);
  assert.deepEqual([reviews.baseline.correctRefusal, reviews.current.correctRefusal], [.5,.5]);
  assert.deepEqual([reviews.baseline.falseRefusal, reviews.current.falseRefusal], [0,.5]);
  assert.deepEqual(reviews.changes.unsupported, { added: [], removed: ['S01','S11'] });
  assert.deepEqual(reviews.changes.answeredWithoutEvidence.removed, ['S11']);
  assert.deepEqual(reviews.changes.unclear.added, ['P14']);
  assert.deepEqual(reviews.changes.falseRefusal.added, ['P01']);
  const human = run(...args);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /两版均填报用量 2\/32 · Token 11 → 6/);
  assert.match(human.stdout, /两版均复核 4\/32/);
  assert.doesNotMatch(human.stdout, /内部|预计五天/);
  assert.match(cli('--baseline-review', a.reviews).stderr, /--baseline-answers/);
  assert.match(cli('--baseline-answers', a.answers).stderr, /--answers-in/);
  const swapped = cli(...args.slice(0, 4), '--baseline-review', b.reviews);
  assert.match(swapped.stderr, /重新生成/);
  assert.equal(swapped.stdout, '');
  a.packet.entries[0].prompt.documents[0].excerpt = '过时内容';
  writeFileSync(a.answers, JSON.stringify(a.packet));
  const drift = cli(...args);
  assert.match(drift.stderr, /重新导出/);
  assert.equal(drift.stdout, '');
});
