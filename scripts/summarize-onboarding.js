import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { assessments, firstSteps, stopReasons } from '../shared/first-answer.ts';
import { summarizeOnboarding } from '../shared/onboarding-summary.ts';

async function load(path, index) {
  try {
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 4096) throw new Error();
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile()));
    } finally { await file.close(); }
  } catch {
    throw new Error('无法读取第 ' + (index + 1) + ' 份记录，请使用页面导出的 JSON 文件（最多 4 KiB）');
  }
}

const groups = { local: '本地摘录', model: '模型生成', original: '查看原文', excerpt: '查看摘录' };
const times = ({ p50, p95 }) => p50 === null ? '—' : 'P50 ' + (p50 / 1000).toFixed(1) + ' 秒 · P95 ' + (p95 / 1000).toFixed(1) + ' 秒';
const counts = (data, labels) => Object.entries(data).map(([key, n]) => labels[key] + ' ' + n).join(' · ');

function display({ received, completed: done, groups: parts, stopped }) {
  console.log('回收 ' + received + ' 份 · 已打开引用 ' + done.count + ' · 中途停止 ' + stopped.count);
  if (done.count) {
    console.log('完成用时 · ' + times(done.elapsed_ms) + ' · 试问多次 ' + done.retried + ' 份');
    for (const [step, stats] of Object.entries(done.steps_ms)) console.log(firstSteps[step] + ' · ' + times(stats));
    console.log('指导情况已填 ' + done.helpReported + ' 份 · 独立完成 ' + done.independent + ' 份');
    if (done.helpReported) console.log('需要指导（多选） · ' + counts(done.helped, firstSteps));
    console.log('人工判断已填 ' + done.judged + ' 份' + (done.judged ? ' · ' + counts(done.assessment, assessments) : ''));
    for (const [key, row] of Object.entries(parts)) {
      if (row.count) console.log(groups[key] + ' ' + row.count + ' 份 · ' + times(row.elapsed_ms));
    }
  }
  if (stopped.count) {
    console.log('中止步骤 · ' + counts(stopped.stages, firstSteps));
    console.log('中止原因 · ' + counts(stopped.reasons, stopReasons) + ' · 未记录 ' + stopped.unreported);
  }
  console.log('仅统计收到的样本。耗时限已打开引用的记录，打开引用后仍需人工核对回答。');
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help || !positionals.length) {
    console.log('npm run eval:onboarding -- [--json] first-answer-1.json first-answer-2.json ...');
    if (!values.help) process.exitCode = 1;
    return;
  }
  const records = [];
  for (const [index, path] of positionals.entries()) records.push(await load(path, index));
  const report = summarizeOnboarding(records);
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else display(report);
}

main().catch(error => {
  console.error('试点汇总中止 · ' + error.message);
  process.exitCode = 1;
});
