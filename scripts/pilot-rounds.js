import { categories, metricKeys, modes, taskCsvHeader } from '../server/task-export.ts';

const rounded = value => Math.round(value * 100) / 100;
const reasons = Object.keys(categories);
const workflows = Object.keys(modes);
const averages = ['other_mean_ms', 'agent_mean_ms', 'review_mean_ms'];
const timings = {
  submit_samples: ['submit_p50_ms'], review_samples: ['review_p50_ms'],
  completion_samples: ['completion_p50_ms', 'completion_p95_ms', ...averages], rework_samples: ['rework_p50_ms'],
};
const nullable = new Set(['first_rate','reported_tokens','complete_tokens', ...Object.values(timings).flat()]);

// Accept only the application's fixed export. There are no user strings,
// quoted fields or locale-specific numbers in this format.
export function readRound(text, number = 1) {
  function check(ok) {
    if (!ok) throw new Error('第 ' + number + ' 份试点汇总格式或计数不符，请使用完整的原始 CSV');
  }
  function numeric(cell, decimal = false) {
    check(/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(cell));
    const value = Number(cell);
    check(value <= Number.MAX_SAFE_INTEGER && (decimal || !cell.includes('.')));
    return value;
  }
  const [header, ...lines] = text.replace(/^\uFEFF/, '').replace(/\r?\n$/, '').split(/\r?\n/);
  check(header === taskCsvHeader.join(',') && lines.length === workflows.length);
  const rows = lines.map(line => line.split(','));
  const [at, days, filtered, limit, truncated] = rows[0];
  check(Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at);
  check(['7','30','90'].includes(days) && ['是','否'].includes(filtered) && ['是','否'].includes(truncated));
  const info = { at, days: Number(days), filtered: filtered === '是', limit: numeric(limit), truncated: truncated === '是' };
  const groups = {};
  let total = 0;
  for (const row of rows) {
    check(row.length === taskCsvHeader.length && row.slice(0, 5).every((field, i) => field === rows[0][i]));
    const mode = workflows.find(key => modes[key] === row[5]);
    check(mode && !Object.hasOwn(groups, mode));
    const tasks = numeric(row[6]);
    total += tasks;
    const data = { tasks };
    for (const [i, key] of metricKeys.entries()) {
      const cell = row[7 + i];
      data[key] = cell === '' ? null : numeric(cell, key === 'first_rate' || averages.includes(key));
    }
    if (!tasks) check(metricKeys.every(key => data[key] === null));
    else {
      check(metricKeys.every(key => nullable.has(key) || data[key] !== null));
      check(data.approved + data.pending + data.cancelled === tasks && data.replanned <= tasks);
      check(data.first_approved <= data.approved && data.approved <= data.decided && data.decided <= tasks);
      check(data.first_rate === (data.decided ? rounded(100 * data.first_approved / data.decided) : null));
      check(data.submit_samples <= tasks && data.review_samples <= data.decided && data.completion_samples <= data.approved);
      check(data.returned_tasks === data.decided - data.first_approved && data.returned_tasks <= data.returns);
      check((data.returned_tasks === 0) === (data.returns === 0));
      check(data.returns === reasons.reduce((sum, key) => sum + data[key], 0));
      check(data.resubmitted <= data.returns && data.rework_samples <= data.resubmitted);
      for (const [samples, fields] of Object.entries(timings)) {
        check(fields.every(key => (data[key] !== null) === (data[samples] > 0)));
      }
      check(!data.completion_samples || data.completion_p50_ms <= data.completion_p95_ms);
      check(data.failures <= data.attempts && data.missing <= data.calls && (!data.calls || data.attempts > 0));
      check((data.reported_tokens === null) === (data.calls > 0 && data.missing === data.calls));
      check(data.complete_tokens === (data.missing ? null : data.reported_tokens));
      check(data.calls || data.reported_tokens === 0);
    }
    data.return_reasons = Object.fromEntries(reasons.map(key => [key, data[key]]));
    for (const key of reasons) delete data[key];
    data.tokens_per_task = data.complete_tokens === null ? null : rounded(data.complete_tokens / tasks);
    groups[mode] = data;
  }
  check(total > 0 && total <= info.limit && (!info.truncated || total === info.limit));
  return { info: { ...info, total }, groups };
}

const start = info => Date.parse(info.at) - info.days * 86400000;
const change = (a, b) => a === null || b === null ? null : rounded(b - a);

export function compareRounds(before, after) {
  const baseline = before.info, current = after.info;
  const notes = ['两份汇总不含群名或标签值，请核对团队、轮次和可见范围。'];
  if (baseline.at === current.at && JSON.stringify(before) === JSON.stringify(after)) {
    notes.push('统计时刻和数据完全相同，请检查是否重复选择了同一份汇总。');
  }
  if (Math.max(start(baseline), start(current)) <= Math.min(Date.parse(baseline.at), Date.parse(current.at))) {
    notes.push('统计时间窗重叠，可能包含相同任务。请核对两轮标签，不要将样本相加。');
  }
  if (baseline.days !== current.days || baseline.limit !== current.limit || baseline.filtered !== current.filtered) {
    notes.push('两份汇总的周期、筛选方式或样本上限不同。');
  }
  if (baseline.truncated || current.truncated) notes.push('至少一轮已截断，仅展示最近的可见样本。');
  const groups = workflows.map(mode => {
    const a = before.groups[mode], b = after.groups[mode];
    const delta = {
      first_rate_pp: change(a.first_rate, b.first_rate),
      completion_p50_ms: change(a.completion_p50_ms, b.completion_p50_ms),
      completion_p95_ms: change(a.completion_p95_ms, b.completion_p95_ms),
      tokens_per_task: change(a.tokens_per_task, b.tokens_per_task),
    };
    return { mode, baseline: a, current: b, delta };
  });
  return { baseline, current, groups, notes };
}
