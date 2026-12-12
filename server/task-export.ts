import type { compareTasks } from '../shared/task-comparison.ts';
import { returnCategories } from '../shared/task-state.ts';

type Report = Pick<ReturnType<typeof compareTasks>, 'overall'> & {
  days: number; limit: number; truncated: boolean;
};
export const modes = { manual: '人工', single: '单步', multi: '多步' };
export const categories = { ...returnCategories, unclassified: '未分类' };
type Category = keyof typeof categories;
const average = (total: number, count: number) => count ? Math.round(total / count * 100) / 100 : null;

// Share this ordered schema with the offline comparison. Each column is
// selected explicitly, so adding a property to a report cannot export it.
const metrics = {
  decided: '首次已判定', first_approved: '首轮通过', first_rate: '首轮通过率（%）',
  approved: '已完成', pending: '未结束', cancelled: '已取消', replanned: '改编排任务',
  submit_samples: '送验样本', submit_p50_ms: '送验 P50（毫秒）',
  review_samples: '首次验收样本', review_p50_ms: '验收等待 P50（毫秒）',
  completion_samples: '完成样本', completion_p50_ms: '完成 P50（毫秒）', completion_p95_ms: '完成 P95（毫秒）',
  other_mean_ms: '平均处理与等待（毫秒）', agent_mean_ms: '平均 Agent 执行（毫秒）', review_mean_ms: '平均待验收（毫秒）',
  returned_tasks: '退回任务', returns: '退回次数', resubmitted: '再送验次数',
  rework_samples: '重做样本', rework_p50_ms: '重做 P50（毫秒）',
  ...Object.fromEntries(Object.entries(categories).map(([key, title]) => [key, '退回次数 / ' + title])),
  attempts: '执行次数', failures: '失败次数', calls: '模型请求', missing: '未报用量请求',
  reported_tokens: '已报 Token', complete_tokens: '完整总 Token',
};
export const metricKeys = Object.keys(metrics) as (keyof typeof metrics | Category)[];
export const taskCsvHeader = [
  '统计时间（UTC）','周期（天）','按标签筛选','可见任务上限','已截断','初始流程','创建任务',
  ...Object.values(metrics),
];

// Never put user-supplied text, even the filter, into spreadsheet cells.
export function taskCsv({ overall, days, limit, truncated }: Report, filtered: boolean, asOf: number) {
  const rows = overall.map(row => {
    const timing = row.completion_intervals;
    const missing = row.calls - row.reported;
    const values = {
      ...row,
      first_rate: average(100 * row.first_approved, row.decided),
      other_mean_ms: average(timing.other_ms, row.completion_samples),
      agent_mean_ms: average(timing.agent_ms, row.completion_samples),
      review_mean_ms: average(timing.review_ms, row.completion_samples),
      missing, reported_tokens: row.reported || !row.calls ? row.tokens : null,
      complete_tokens: missing ? null : row.tokens,
    };
    const cells = metricKeys.map(key => {
      const value = Object.hasOwn(categories, key) ? row.return_reasons[key as Category] ?? 0
        : values[key as keyof typeof metrics];
      return row.tasks && Number.isFinite(value) ? value : null;
    });
    return [new Date(asOf).toISOString(), days, filtered ? '是' : '否', limit, truncated ? '是' : '否',
      modes[row.mode], row.tasks, ...cells];
  });
  return '\uFEFF' + [taskCsvHeader, ...rows].map(row => row.join(',')).join('\r\n') + '\r\n';
}
