import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, Download } from 'lucide-react';
import { estimateCost } from '../shared/task-comparison.ts';
import { returnCategories } from '../shared/task-state.ts';
import { useWorkspaceData } from './workspace-data.js';
import { api } from './ui.jsx';
import './task-comparison.css';

const labels = { manual: '人工', single: '单步', multi: '多步' };
const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
function duration(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return ms > 0 && ms < 0.1 ? '<0.1 毫秒' : decimal.format(ms) + ' 毫秒';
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
  ['已报 Token', row => row.calls && !row.reported ? '—' : row.tokens.toLocaleString('zh-CN')],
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

const intervals = { other_ms: '处理与等待', agent_ms: 'Agent 执行', review_ms: '待验收' };

function Timing({ rows }) {
  const [percent, setPercent] = useState(false);
  const finished = rows.filter(row => row.approved > 0);
  const samples = finished.reduce((sum, row) => sum + row.completion_samples, 0);
  const skipped = finished.reduce((sum, row) => sum + row.approved, 0) - samples;
  const groups = finished.map(row => {
    const total = Object.values(row.completion_intervals).reduce((a,b) => a+b, 0);
    return { ...row, total, mean: row.completion_samples ? total / row.completion_samples : null };
  });
  const longest = Math.max(0, ...groups.map(row => row.mean ?? 0));
  const counts = [
    ['送验', row => row.submit_samples], ['首次验收', row => row.review_samples],
    ['完成', row => row.completion_samples],
  ];
  return <details className="pilot-detail pilot-timing">
    <summary>耗时样本与阶段对比 · {samples} 个完成样本</summary>
    <Metrics title="可用计时样本数" rows={rows} items={counts} groups={[]} />
    {skipped > 0 && <p className="small-text" role="status">{skipped} 个已完成任务的时间顺序异常，未计入完成耗时。</p>}
    {!!samples && <>
      <div className="row between pilot-time-title">
        <strong>已完成任务 · 平均耗时</strong>
        <label className="row"><input type="checkbox" checked={percent} onChange={e => setPercent(e.target.checked)} />按占比查看</label>
      </div>
      {groups.filter(row => row.mean !== null).map(row => {
        const unit = percent ? row.total : longest * row.completion_samples;
        return <div className="pilot-time-row" role="group" aria-label={labels[row.mode] + '耗时拆分'} key={row.mode}>
          <div className="row between">
            <span>{labels[row.mode]} · {row.completion_samples} 个样本</span>
            <strong>{duration(row.mean)}</strong>
          </div>
          <div className="pilot-bar" aria-hidden="true">{Object.keys(intervals).map(key =>
            <span key={key} className={key} style={{ width: (unit ? row.completion_intervals[key] / unit * 100 : 0) + '%' }} />
          )}</div>
          <div className="pilot-parts">{Object.entries(intervals).map(([key, title]) =>
            <span key={key}><i className={key} />{title} <b>{percent
              ? row.total ? decimal.format(100 * row.completion_intervals[key] / row.total) + '%' : '—'
              : duration(row.completion_intervals[key] / row.completion_samples)}</b></span>
          )}</div>
        </div>;
      })}
      <p className="muted small-text">每段取同一批已完成任务的平均值。Agent 执行含失败和中断，待验收包括每轮送验到决定的时间。
        其余时段包括处理、排队和步骤间等待，无法据此推算人工工时。</p>
    </>}
  </details>;
}

function DownloadSummary({ path, label, data: { days, truncated, limit }, rows, reload }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(null);
  useLayoutEffect(() => {
    setBusy(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [rows, truncated, limit]);
  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const { csv } = await api(path + '/tasks/comparison/export', { method: 'POST',
        body: { days: String(days), pilot: label || undefined, expected: { overall: rows, truncated, limit } },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
      if (controller.signal.aborted) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      link.download = 'pilot-' + days + 'd-' + new Date().toISOString().slice(0, 10) + '.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err.name === 'TimeoutError' ? '导出超时，请重试' : err.message);
      if ([403,404,409].includes(err.status)) reload({ force: true });
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }
  return <div>
    <button className="btn small" type="button" onClick={download} disabled={busy}>
      <Download size={15} />{busy ? '正在核对可见任务…' : '下载汇总 CSV'}
    </button>
    <p className="muted small-text">仅含当前筛选的统计值，不含标签、人员、原文和费用。小样本仍可能被识别，请限制分发。</p>
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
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
    <Timing rows={rows} />
    {total > 0 && <details className="pilot-detail">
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
        <DownloadSummary key={JSON.stringify([path,days,label])} path={path} label={label} data={data}
          rows={group?.summary ?? data.overall} reload={reload} />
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
