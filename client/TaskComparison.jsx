import React, { useEffect, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { estimateCost } from '../shared/task-comparison.ts';
import { returnCategories } from '../shared/task-state.ts';
import { useWorkspaceData } from './workspace-data.js';
import './task-comparison.css';

const labels = { manual: '人工', single: '单步', multi: '多步' };
const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
function duration(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return ms + ' 毫秒';
  if (ms < 60000) return decimal.format(ms / 1000) + ' 秒';
  if (ms < 3600000) return decimal.format(ms / 60000) + ' 分';
  if (ms < 86400000) return decimal.format(ms / 3600000) + ' 小时';
  return decimal.format(ms / 86400000) + ' 天';
}

function amount(row, price, divisor = 1) {
  const value = estimateCost(row, price);
  if (value === null) return '未知';
  if (value === 0) return '0';
  const result = value / divisor;
  return result < 0.0001 ? '<0.0001' : result.toLocaleString('zh-CN', { maximumFractionDigits: 4 });
}

const figures = [
  ['创建任务', row => row.tasks, true],
  ['首轮通过率', row => row.decided ? <strong>{decimal.format(100 * row.first_approved / row.decided)}%</strong> : '—'],
  ['通过 / 已判定', row => row.first_approved + ' / ' + row.decided],
  ['已完成', row => row.approved],
  ['未结束 / 已取消', row => row.pending + ' / ' + row.cancelled],
  ['退回次数', row => row.returns],
  ['改编排任务', row => row.replanned],
  ['送验 P50', row => duration(row.submit_p50_ms)],
  ['验收等待 P50', row => duration(row.review_p50_ms)],
  ['完成 P50', row => duration(row.completion_p50_ms)],
  ['完成 P95', row => duration(row.completion_p95_ms)],
  ['执行 / 失败', row => row.attempts + ' / ' + row.failures],
  ['模型请求', row => row.calls],
  ['已报 Token', row => row.tokens.toLocaleString('zh-CN')],
  ['未报用量请求', row => row.calls - row.reported],
];

function Metrics({ title, rows, items, groups }) {
  return <table className="pilot-table" aria-label={title}>
    <thead><tr><th scope="col">指标</th>
      {rows.map(row => <th key={row.mode} scope="col">{labels[row.mode]}</th>)}</tr></thead>
    <tbody>{items.map(([heading, read, showEmpty], i) => <tr key={heading} className={groups.includes(i) ? 'group' : undefined}>
      <th scope="row">{heading}</th>
      {rows.map(row => <td key={row.mode}>{row.tasks || showEmpty ? read(row) : '—'}</td>)}
    </tr>)}</tbody>
  </table>;
}

function Results({ rows, price }) {
  const items = price && Number(price) >= 0 ? [...figures,
    ['估算模型费用', row => amount(row, price)], ['每任务估算', row => amount(row, price, row.tasks)]] : figures;
  const total = rows.reduce((n, row) => n + row.returns, 0);
  const categories = Object.entries({ ...returnCategories, unclassified: '未分类' })
    .filter(([key]) => rows.some(row => row.return_reasons[key]));
  const rework = [
    ['退回任务数', row => row.returned_tasks],
    ['再送验 / 退回', row => row.resubmitted + ' / ' + row.returns],
    ['重做 P50', row => duration(row.rework_p50_ms)],
    ['计时样本', row => row.rework_samples],
    ...categories.map(([key, label]) => [label, row => row.return_reasons[key] ?? 0]),
  ];
  return <>
    <Metrics title="试点指标对比" rows={rows} items={items} groups={[1,7,12,15]} />
    {total > 0 && <details className="pilot-rework">
      <summary>退回原因与重做耗时 · {total} 次退回</summary>
      <Metrics title="退回情况对比" rows={rows} items={rework} groups={[4]} />
      <p className="muted small-text">按每次退回记录验收人选择的主要原因。同一任务可多次退回。
        重做从退回计至下一次送验，包含等待和失败重试。未再送验或时间顺序异常的记录不计入耗时。</p>
    </details>}
  </>;
}

export default function TaskComparison({ room, path, close }) {
  const [days, setDays] = useState(30);
  const [label, setLabel] = useState('');
  const [exact, setExact] = useState(false);
  const [price, setPrice] = useState('');
  const revision = room.tasks.map(task => task.id + '/' + task.version + '/' + task.restricted).join(',');
  const query = new URLSearchParams({ days, ...(exact && { pilot: label }) });
  const { data, error, reload } = useWorkspaceData(path + '/tasks/comparison?' + query, 30000, revision);
  const group = label && data?.groups.find(row => row.label === label);
  const clipped = !exact && !!label && !!data?.truncated;
  // A previously complete sample may cross the cap during a refresh. Do
  // not briefly show a partial cohort or silently fall back to all tasks.
  useEffect(() => { if (clipped) setExact(true); }, [clipped]);
  function select(value) {
    setLabel(value);
    setExact(!!value && !!data?.truncated);
  }
  function lookup(event) {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get('pilot').trim().normalize('NFC');
    if (value) select(value);
  }
  return <section className="stack pilot" aria-label="群任务试点对比">
    <div className="row between">
      <button className="text-btn" type="button" onClick={close}><ChevronLeft size={16} />返回群任务</button>
      <button className="text-btn" type="button" onClick={reload}>刷新指标</button>
    </div>
    <div><h3>试点对比</h3>
      <p className="muted">按创建时的 Agent 步骤数分组。选同一标签比较相似工作。</p></div>
    <div className="pilot-filters">
      <label className="field">创建时间<select value={days} onChange={e => {
        select(''); setDays(Number(e.target.value));
      }}>{[7,30,90].map(n => <option key={n} value={n}>近 {n} 天</option>)}</select></label>
      {exact ? <div className="pilot-scope">
        <span>{group ? '试点标签 · ' + group.label : '按完整标签筛选'}</span>
        <button className="text-btn" onClick={() => select('')}>清除标签筛选</button>
      </div> : <label className="field">试点标签<select value={group ? label : ''} disabled={!data?.groups.length}
        onChange={e => select(e.target.value)}>
        <option value="">全部可见任务</option>
        {data?.groups.map(item => <option key={item.label} value={item.label}>
          {item.label}{!data.truncated && ' · ' + item.total}
        </option>)}
      </select></label>}
    </div>
    {error ? <p className="error" role="alert">{error}</p> : !data || clipped ? <p role="status">正在核对可见任务…</p>
      : label && !group ? <div role="status">本周期内没有可比较的同标签任务。
        {!exact && <button className="text-btn" onClick={() => select('')}>查看全部</button>}</div>
      : !data.total ? <p className="chat-guard">这个周期内还没有可比较的任务。创建任务时可填写同一个试点标签。</p> : <>
        {data.truncated && <p role="status">{exact ? '此标签下' : '当前'}仅统计最新的 {data.limit} 个可见任务。
          {exact ? '可缩短时间范围。' : '选择标签可单独统计该组。找不到标签时可输入完整名称。'}</p>}
        {data.truncated && !exact && <form className="pilot-lookup" onSubmit={lookup}>
          <input name="pilot" maxLength={32} required pattern=".*\S.*" placeholder="输入完整标签" aria-label="完整试点标签" />
          <button className="btn small" type="submit">按标签查找</button>
        </form>}
        <Results rows={group?.summary ?? data.overall} price={price} />
        <label className="field">每百万 Token 综合单价（选填）
          <input type="number" min="0" step="any" value={price} onChange={e => setPrice(e.target.value)}
            placeholder="仅在本页估算，不保存" />
        </label>
        {Number(price) < 0 && <p className="error" role="alert">单价不能为负数。</p>}
        <p className="muted small-text">费用沿用输入单价的货币单位，缺少用量时显示未知。估算仅含模型请求，不含人工和基础设施。</p>
        <details>
          <summary>如何计算这些指标</summary>
          <ul>
            <li>统计创建时间在范围内、有完整记录且所有关联消息仍可见的任务。调整编排后仍归入最初分组。</li>
            <li>首轮通过率只统计已作首次验收决定的任务。退回后再通过不计入首轮通过。</li>
            <li>送验从创建算到首次提交，验收等待从首次提交算到首次决定，完成从创建算到最终通过。包含人工等待时间。</li>
            <li>执行包含失败和中断。模型请求包括规划和回答。每任务估算用全组费用除以创建任务数，含未结束和已取消任务。</li>
          </ul>
        </details>
      </>}
  </section>;
}
