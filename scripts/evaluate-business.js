import { open, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { evaluate } from '../test/evaluation/exercise.js';
import { answerPacket, compareAnswers, withAnswers } from '../test/evaluation/answers.js';
import { applyReviews, reviewSheet, summarize } from '../test/evaluation/score.js';
import { parseAliases } from '../shared/search-aliases.ts';
import { reviewBytes, reviewIssues } from '../shared/business-review.ts';

async function json(path, maxKiB) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    const size = maxKiB >= 1024 ? (maxKiB / 1024) + ' MiB' : maxKiB + ' KiB';
    if (!stat.isFile() || stat.size > maxKiB * 1024) throw new Error('请输入不超过 ' + size + ' 的 JSON 文件');
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile())); }
    catch { throw new Error('无法读取 JSON 文件，请检查编码和格式'); }
  } finally { await file.close(); }
}

// Keep each packet's header and scope checks. Files may be partitioned by
// team or split, but must cover the replay exactly once in aggregate. Never
// merge by position or give a later file precedence over an earlier review.
async function importSheets(rows, paths, type) {
  const answers = type === 'answers';
  const label = answers ? '作答表' : '复核表';
  const retry = answers ? '请重新导出' : '请重新生成复核表';
  const remaining = new Map(rows.map(row => [row.sample.id, row]));
  const matched = new Map();
  for (const path of paths) {
    const sheet = await json(path, reviewBytes / 1024);
    if (!Array.isArray(sheet?.entries) || !sheet.entries.length || sheet.entries.length > rows.length) {
      throw new Error(label + '格式或题数不符，' + retry);
    }
    const subset = sheet.entries.map(entry => {
      const id = answers ? entry?.prompt?.id : entry?.sample?.id;
      const row = remaining.get(id);
      if (!row) throw new Error(label + '存在重复题或不属于当前分组的题目，' + retry);
      remaining.delete(id);
      return { ...row };
    });
    if (!answers) applyReviews(subset, sheet);
    for (const row of answers ? withAnswers(subset, sheet) : subset) matched.set(row.sample.id, row);
  }
  if (remaining.size) throw new Error(label + '缺少 ' + remaining.size + ' 道题，请检查分组和文件列表');
  return rows.map(row => matched.get(row.sample.id));
}

function compare(baseline, rows) {
  const original = new Map(baseline.map(row => [row.sample.id, row.metrics]));
  const ids = predicate => rows.filter(({ sample, metrics }) => predicate(original.get(sample.id), metrics, sample))
    .map(row => row.sample.id);
  return {
    baseline: summarize(baseline),
    retried: ids((_, __, sample) => sample.retried),
    gainedCoverage: ids((before, after) => after.covered > before.covered),
    lostCoverage: ids((before, after) => after.covered < before.covered),
    gainedRecall: ids((before, after) => after.recall > before.recall),
    lostRecall: ids((before, after) => after.recall < before.recall),
    newNeedsReview: ids((before, after, item) => item.reason && before.empty && !after.empty),
  };
}

function report({ rows, ...info }, baseline) {
  const previous = baseline && new Map(baseline.map(row => [row.sample.id, row]));
  const score = selected => {
    const stats = summarize(selected);
    if (previous) stats.answerComparison = compareAnswers(previous, selected);
    return stats;
  };
  const groups = {};
  for (const key of ['product', 'support', 'dev', 'holdout']) {
    const matching = rows.filter(row => row.sample.team === key || row.sample.split === key);
    if (matching.length && matching.length < rows.length) groups[key] = score(matching);
  }
  return { ...info, overall: score(rows), groups };
}

const pct = n => n === null ? '—' : (100 * n).toFixed(1) + '%';
const rate = (a, b) => b ? a + '/' + b : '—';
function line(title, stats) {
  console.log([title + ' ' + stats.count + ' 题', '首条 ' + rate(stats.first, stats.relevant),
    'Recall@5 ' + pct(stats.recall5), 'MRR@5 ' + (stats.mrr5?.toFixed(3) ?? '—'),
    '必需片段 ' + rate(stats.covered, stats.passages), '完整覆盖 ' + rate(stats.complete, stats.answerable),
    '不足题返回空 ' + rate(stats.empty, stats.negative), 'P95 ' + stats.p95ms.toFixed(2) + ' ms'].join(' · '));
}

function reviewLine(title, stats) {
  const fraction = (value, count, total) => total ? pct(value) + '（' + rate(count, total) + '）' : '—';
  console.log(title + '人工复核 ' + rate(stats.reviewed, stats.count) +
    ' · 事实支持率 ' + fraction(stats.supported, stats.supportedFacts, stats.facts) +
    ' · 正确拒答率 ' + fraction(stats.correctRefusal, stats.correctRefusals, stats.judgedNegative) +
    ' · 误拒答率 ' + fraction(stats.falseRefusal, stats.falseRefusals, stats.judgedPositive));
}

function displayPair({ count, passages, answerable, answerComparison }) {
  const { citations: c, tokens, reviews } = answerComparison;
  const list = (label, ids) => { if (ids.length) console.log(label + ' · ' + ids.join('、')); };
  const metric = (key, total) => rate(c.baseline[key], total) + ' → ' + rate(c.current[key], total);
  console.log('回答对照（基线 → 当前） · 必需片段 ' + metric('covered', passages) + ' · 完整覆盖 ' +
    metric('complete', answerable) + ' · 编号或格式无效 ' + metric('invalid', count));
  list('新增必需片段', c.gained);
  list('丢失必需片段', c.lost);
  list('新增编号或格式无效', c.invalidAdded);
  list('不再有编号或格式错误', c.invalidRemoved);
  console.log('两版均填报用量 ' + rate(tokens.paired, count) + (tokens.paired ?
    ' · Token ' + tokens.baseline + ' → ' + tokens.current + ' · 变化 ' + tokens.delta : ' · 用量差未知'));
  console.log('两版均复核 ' + rate(reviews.paired, count));
  list('仅基线已复核', reviews.onlyBaseline);
  list('仅当前已复核', reviews.onlyCurrent);
  if (!reviews.paired) return;
  reviewLine('配对基线', { ...reviews.baseline, count });
  reviewLine('配对当前', { ...reviews.current, count });
  for (const [key, label] of Object.entries(reviewIssues)) {
    list('新增「' + label + '」', reviews.changes[key].added);
    list('不再标为「' + label + '」', reviews.changes[key].removed);
  }
}

function display({ mode, version, published, team, overall, groups, calls, comparison }) {
  const { answers } = overall;
  const path = [team !== 'support' && '产品 v' + version, team !== 'product' && '售后 v' + published].filter(Boolean);
  console.log(['隔离评测', answers ? '本地检索与导入回答' : '本地摘录', mode, ...path, '本次模型请求 ' + calls + ' 次'].join(' · '));
  if (comparison) line('原配置', comparison.baseline);
  line(comparison ? '启用用语对照' : '全部', overall);
  if (comparison) {
    const labels = { retried: '补查', gainedCoverage: '增加必需片段', lostCoverage: '减少必需片段',
      gainedRecall: '召回上升', lostRecall: '召回下降', newNeedsReview: '新增依据不足但有命中' };
    for (const [key, label] of Object.entries(labels)) console.log(label + ' · ' + (comparison[key].join('、') || '无'));
  }
  const labels = { product: '产品', support: '售后', dev: '开发集', holdout: '留出集' };
  for (const [key, stats] of Object.entries(groups)) line(labels[key], stats);
  console.log('访问控制 · 过期来源仅允许警示预览 · 错误发布与撤权均已阻止');
  if (overall.incomplete.length) console.log('缺少必需引文 · ' + overall.incomplete.join('、'));
  if (overall.needsReview.length) console.log('依据不足但仍有命中 · ' + overall.needsReview.join('、'));
  if (answers) {
    console.log('回答引用 · 含有效编号 ' + rate(answers.cited, answers.count) + ' · 必需片段 ' +
      rate(answers.covered, overall.passages) + ' · 完整覆盖 ' + rate(answers.complete, overall.answerable) +
      ' · 未标注段落 ' + rate(answers.unmarked, answers.blocks));
    console.log('填报用量 ' + answers.reported + '/' + answers.count + ' 题 · 已报 Token ' + (answers.tokens ?? '—'));
    if (answers.invalid.length) console.log('编号或格式无效 · ' + answers.invalid.join('、'));
    if (answers.uncited.length) console.log('未标注编号 · ' + answers.uncited.join('、'));
    if (answers.lostCoverage.length) console.log('检索已找到但回答未完整引用 · ' + answers.lostCoverage.join('、'));
  }
  reviewLine('', overall);
  if (overall.reviewed) {
    for (const [key, stats] of Object.entries(groups)) reviewLine(labels[key], stats);
    for (const [key, label] of Object.entries(reviewIssues)) {
      if (overall.followUp[key].length) console.log(label + ' · ' + overall.followUp[key].join('、'));
    }
  }
  if (overall.answerComparison) displayPair(overall);
}

async function main() {
  const string = { type: 'string' };
  const files = { ...string, multiple: true };
  const { values } = parseArgs({ options: { input: string, mode: string, split: string, aliases: string, team: string,
    'packet-out': string, 'answers-in': files, 'baseline-answers': files, 'baseline-review': files, json: { type: 'boolean' },
    'review-in': files, 'review-out': string, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('npm run eval:business -- [--input suite.json] [--mode hybrid|exact] [--split dev|holdout|all]');
    console.log('  [--team product|support|all] [--aliases pairs.json] [--json]');
    console.log('  [--packet-out new.json | --answers-in answers.json] [--review-out new.json | --review-in annotated.json]');
    console.log('  [--baseline-answers earlier.json [--baseline-review earlier-checked.json]]');
    console.log('作答表只含题目、可见片段和校验信息。请按团队导出。填好后用 --answers-in 配合导出或导入复核表。');
    console.log('可重复指定 --answers-in 和 --review-in。每类文件合计须覆盖本次选择的全部题目，每题只出现一次。');
    console.log('对照同一批片段的两版回答时，另提供基线作答表和可选复核表，也可按组重复指定。');
    console.log('指定 --aliases 时，另跑一遍相同题库的组合检索作对照。复核表只记录启用对照的结果。');
    console.log('默认使用合成开发集和组合检索。复核表包含逐题输入和引文，请仅使用获准的脱敏数据。');
    return;
  }
  const read = values['review-in'], write = values['review-out'];
  const packet = values['packet-out'], answers = values['answers-in'];
  const earlier = values['baseline-answers'], checked = values['baseline-review'];
  if ([write, packet, read, answers, earlier, checked].flat().some(value => value?.trim() === '')) throw new Error('请提供文件名');
  if (checked && !earlier) throw new Error('基线复核需要同时提供 --baseline-answers');
  if (earlier && !answers) throw new Error('对照两版作答需要同时提供 --answers-in');
  if (read && write) throw new Error('请分别执行导出和复核');
  if (packet && (answers || read || write)) throw new Error('请单独导出作答表');
  const suite = await json(values.input ?? new URL('../test/fixtures/business.json', import.meta.url), 8 * 1024);
  const options = { mode: values.mode, group: values.split, team: values.team };
  const aliases = values.aliases === undefined ? [] : parseAliases(await json(values.aliases, 64));
  if (values.aliases !== undefined && !aliases.length) throw new Error('请提供至少一组检索用语');
  const run = await evaluate(suite, { ...options, aliases });
  let baseline = earlier && await importSheets(run.rows, earlier, 'answers');
  if (checked) baseline = await importSheets(baseline, checked, 'reviews');
  if (answers) run.rows = await importSheets(run.rows, answers, 'answers');
  if (read) run.rows = await importSheets(run.rows, read, 'reviews');
  const stats = report(run, baseline);
  if (aliases.length) stats.comparison = compare((await evaluate(suite, options)).rows, run.rows);
  if (write || packet) {
    const output = JSON.stringify(packet ? answerPacket(run.rows) : reviewSheet(run.rows), null, 2) + '\n';
    if (Buffer.byteLength(output) > reviewBytes) throw new Error('表格过大，请按团队或分组导出');
    await writeFile(write || packet, output, { flag: 'wx', mode: 0o600 });
  }
  if (values.json) console.log(JSON.stringify(stats, null, 2));
  else display(stats);
}

main().catch(error => {
  const message = error.code === 'EEXIST' ? '输出文件已存在，请另选新文件名'
    : error.code === 'ERR_ASSERTION' ? '接口状态或访问控制与预期不符，请检查脱敏语料和测试'
    : error.message;
  console.error('评测中止 · ' + message);
  process.exitCode = 1;
});
