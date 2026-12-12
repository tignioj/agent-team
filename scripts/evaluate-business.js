import { open, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { evaluate } from '../test/evaluation/exercise.js';
import { answerPacket, withAnswers } from '../test/evaluation/answers.js';
import { applyReviews, reviewSheet, summarize } from '../test/evaluation/score.js';
import { parseAliases } from '../shared/search-aliases.ts';
import { reviewBytes } from '../shared/business-review.ts';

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

function report({ rows, ...info }) {
  const groups = {};
  for (const key of ['product', 'support', 'dev', 'holdout']) {
    const matching = rows.filter(row => row.sample.team === key || row.sample.split === key);
    if (matching.length && matching.length < rows.length) groups[key] = summarize(matching);
  }
  return { ...info, overall: summarize(rows), groups };
}

const pct = n => n === null ? '—' : (100 * n).toFixed(1) + '%';
const rate = (a, b) => b ? a + '/' + b : '—';
function line(title, stats) {
  console.log([title + ' ' + stats.count + ' 题', '首条 ' + rate(stats.first, stats.relevant),
    'Recall@5 ' + pct(stats.recall5), 'MRR@5 ' + (stats.mrr5?.toFixed(3) ?? '—'),
    '必需片段 ' + rate(stats.covered, stats.passages), '完整覆盖 ' + rate(stats.complete, stats.answerable),
    '不足题返回空 ' + rate(stats.empty, stats.negative), 'P95 ' + stats.p95ms.toFixed(2) + ' ms'].join(' · '));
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
  console.log('人工复核 ' + overall.reviewed + '/' + overall.count + ' · 事实支持率 ' + pct(overall.supported) +
    '（' + overall.facts + ' 句） · 正确拒答率 ' + pct(overall.correctRefusal) + '（' + overall.judgedNegative +
    ' 题） · 误拒答率 ' + pct(overall.falseRefusal) + '（' + overall.judgedPositive + ' 题）');
}

async function main() {
  const string = { type: 'string' };
  const { values } = parseArgs({ options: { input: string, mode: string, split: string, aliases: string, team: string,
    'packet-out': string, 'answers-in': string, json: { type: 'boolean' },
    'review-in': string, 'review-out': string, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('npm run eval:business -- [--input suite.json] [--mode hybrid|exact] [--split dev|holdout|all]');
    console.log('  [--team product|support|all] [--aliases pairs.json] [--json]');
    console.log('  [--packet-out new.json | --answers-in answers.json] [--review-out new.json | --review-in annotated.json]');
    console.log('作答表只含题目、可见片段和校验信息。请按团队导出。填好后用 --answers-in 配合导出或导入复核表。');
    console.log('指定 --aliases 时，另跑一遍相同题库的组合检索作对照。复核表只记录启用对照的结果。');
    console.log('默认使用合成开发集和组合检索。复核表包含逐题输入和引文，请仅使用获准的脱敏数据。');
    return;
  }
  const read = values['review-in'], write = values['review-out'];
  const packet = values['packet-out'], answers = values['answers-in'];
  if ([read, write, packet, answers].includes('')) throw new Error('请提供文件名');
  if (read && write) throw new Error('请分别执行导出和复核');
  if (packet && (answers || read || write)) throw new Error('请单独导出作答表');
  const suite = await json(values.input ?? new URL('../test/fixtures/business.json', import.meta.url), 8 * 1024);
  const options = { mode: values.mode, group: values.split, team: values.team };
  const aliases = values.aliases === undefined ? [] : parseAliases(await json(values.aliases, 64));
  if (values.aliases !== undefined && !aliases.length) throw new Error('请提供至少一组检索用语');
  const run = await evaluate(suite, { ...options, aliases });
  if (answers) run.rows = withAnswers(run.rows, await json(answers, reviewBytes / 1024));
  if (read) applyReviews(run.rows, await json(read, reviewBytes / 1024));
  const stats = report(run);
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
