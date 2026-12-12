import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { parseArgs } from 'node:util';
import { categories, modes } from '../server/task-export.ts';
import { compareRounds, readRound } from './pilot-rounds.js';

async function load(path, index) {
  let content;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 16384) throw new Error();
      content = new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile());
    } finally { await file.close(); }
  } catch {
    throw new Error('无法读取第 ' + index + ' 份汇总，请选择原始 CSV 文件（最多 16 KiB）');
  }
  return readRound(content, index);
}

const number = value => value === null ? '—' : String(value);
const diff = value => value > 0 ? '+' + value : number(value);
function summary(label, data) {
  console.log(label, data.at, '·', data.days, '天 ·', data.filtered ? '按标签' : '全部标签',
    '· 可见', data.total, '/', data.limit, data.truncated ? '（已截断）' : '');
}

function group(label, row) {
  if (!row.tasks) return console.log('  ' + label + ' · 无样本');
  const reasons = Object.entries(row.return_reasons).filter(([, n]) => n > 0)
    .map(([key, n]) => categories[key] + ' ' + n).join('、');
  console.log('  ' + label + ' · 创建 ' + row.tasks + ' · 未结束 ' + row.pending + ' · 取消 ' + row.cancelled +
    ' · 首轮通过 ' + (row.decided ? row.first_approved + '/' + row.decided + '（' + row.first_rate + '%）' : '尚无判定'));
  console.log('    已完成 ' + row.approved + ' · 计时样本 ' + row.completion_samples +
    ' · 完成 P50 / P95（毫秒） ' + number(row.completion_p50_ms) + ' / ' + number(row.completion_p95_ms));
  console.log('    退回 ' + row.returned_tasks + ' 项，共 ' + row.returns + ' 次' + (reasons ? ' · ' + reasons : '') +
    ' · 改编排 ' + row.replanned + ' 项 · 执行失败 ' + row.failures + ' 次');
  console.log('    模型请求 ' + row.calls + ' · 未报用量 ' + row.missing +
    ' · 完整总 Token ' + number(row.complete_tokens) + ' · 每项创建任务 Token ' + number(row.tokens_per_task));
}

function display(report) {
  summary('第一轮', report.baseline);
  summary('第二轮', report.current);
  for (const note of report.notes) console.log(note);
  console.log('变化为第二轮减第一轮。— 表示无样本、无判定或用量不完整。');
  for (const { mode, baseline, current, delta } of report.groups) {
    console.log(modes[mode]);
    group('第一轮', baseline);
    group('第二轮', current);
    if (baseline.tasks && current.tasks) console.log('  变化 · 首轮通过率（百分点） ' + diff(delta.first_rate_pp) +
      ' · 完成 P50 / P95（毫秒） ' + diff(delta.completion_p50_ms) + ' / ' + diff(delta.completion_p95_ms) +
      ' · 每项创建任务 Token ' + diff(delta.tokens_per_task));
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help || positionals.length !== 2) {
    console.log('npm run eval:pilot -- [--json] round-1.csv round-2.csv');
    if (!values.help) process.exitCode = 1;
    return;
  }
  const report = compareRounds(await load(positionals[0], 1), await load(positionals[1], 2));
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else display(report);
}

main().catch(error => {
  console.error('试点对比中止 · ' + error.message);
  process.exitCode = 1;
});
