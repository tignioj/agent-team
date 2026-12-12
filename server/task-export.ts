import type { compareTasks } from '../shared/task-comparison.ts';
import { returnCategories } from '../shared/task-state.ts';

type Report = Pick<ReturnType<typeof compareTasks>, 'overall'> & {
  days: number; limit: number; truncated: boolean;
};
const modes = { manual: '人工', single: '单步', multi: '多步' };
const categories = { ...returnCategories, unclassified: '未分类' };
type Category = keyof typeof categories;
const average = (total: number, count: number) => count ? Math.round(total / count * 100) / 100 : null;

// Never put user-supplied text, even the filter, into spreadsheet cells.
// Keep a stable column set so multiple downloads can be analysed together.
export function taskCsv({ overall, days, limit, truncated }: Report, filtered: boolean, asOf: number) {
  const header = [
    '统计时间（UTC）','周期（天）','按标签筛选','可见任务上限','已截断','初始流程','创建任务',
    '首次已判定','首轮通过','首轮通过率（%）','已完成','未结束','已取消','改编排任务',
    '送验样本','送验 P50（毫秒）','首次验收样本','验收等待 P50（毫秒）',
    '完成样本','完成 P50（毫秒）','完成 P95（毫秒）',
    '平均处理与等待（毫秒）','平均 Agent 执行（毫秒）','平均待验收（毫秒）',
    '退回任务','退回次数','再送验次数','重做样本','重做 P50（毫秒）',
    ...Object.values(categories).map(title => '退回次数 / ' + title),
    '执行次数','失败次数','模型请求','未报用量请求','已报 Token','完整总 Token',
  ];
  const rows = overall.map(row => {
    const timing = row.completion_intervals;
    const missing = row.calls - row.reported;
    const values = [
      row.decided, row.first_approved, average(100 * row.first_approved, row.decided),
      row.approved, row.pending, row.cancelled, row.replanned,
      row.submit_samples, row.submit_p50_ms, row.review_samples, row.review_p50_ms,
      row.completion_samples, row.completion_p50_ms, row.completion_p95_ms,
      average(timing.other_ms, row.completion_samples), average(timing.agent_ms, row.completion_samples),
      average(timing.review_ms, row.completion_samples),
      row.returned_tasks, row.returns, row.resubmitted, row.rework_samples, row.rework_p50_ms,
      ...Object.keys(categories).map(key => row.return_reasons[key as Category] ?? 0),
      row.attempts, row.failures, row.calls, missing,
      row.reported || !row.calls ? row.tokens : null, missing ? null : row.tokens,
    ];
    return [new Date(asOf).toISOString(), days, filtered ? '是' : '否', limit, truncated ? '是' : '否',
      modes[row.mode], row.tasks, ...values.map(value => row.tasks && Number.isFinite(value) ? value : null)];
  });
  return '\uFEFF' + [header, ...rows].map(row => row.join(',')).join('\r\n') + '\r\n';
}
