import React, { useEffect, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import { api, formatTime } from './ui.jsx';
import './operations.css';

function metrics(value, tenant) {
  if (tenant) {
    const ms = time => time == null ? '—' : time + ' ms';
    return [
      ['最近请求数', value.count + ' / ' + value.limit], ['窗口起点', value.since ? formatTime(value.since) : '—'],
      ['接口耗时 P95', ms(value.p95_ms)], ['开启事务耗时 P95', ms(value.begin_p95_ms)],
      ['服务端错误', value.server_errors, true], ['数据库繁忙', value.busy, true],
    ];
  }
  return [
    ['排队索引', value.index.queued], ['当前索引失败', value.index.failed, true],
    ['历史索引失败', value.index.historical, true], ['失效数据源', value.connections.expired, true],
    ['Agent 运行中', value.agents.running], ['执行失败 · 24h', value.agents.failed, true],
    ['重启中断 · 24h', value.agents.interrupted, true], ['待审工具请求', value.tools.pending],
    ['写入待核对', value.tools.uncertain, true], ['排队导出', value.exports.queued],
    ['在线部署记录', value.apps.active], ['应用待清理', value.apps.retired, true],
    ['占用沙箱', value.sandboxes.allocated],
  ];
}

function Totals({ totals }) {
  if (!totals?.count) return null;
  const rows = [
    ['服务端错误', totals.server_errors, totals.last_error_at],
    ['数据库繁忙', totals.busy, totals.last_busy_at],
  ];
  return <div className="operations-totals" role="group" aria-label="累计接口指标">
    <span>自 {formatTime(totals.since)} 起累计 <strong>{totals.count.toLocaleString('zh-CN')}</strong> 次请求</span>
    {rows.map(([label, count, time]) => <span key={label} className={count ? 'red-text' : ''}>
      {label} <strong>{count}</strong> 次{time != null && '，最近 ' + formatTime(time)}
    </span>)}
  </div>;
}

export default function Operations({ tenant, space, data }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(null);
  const [tick, setTick] = useState(0);
  const [error, setError] = useState('');
  const path = tenant ? '/operations' : '/spaces/' + space.id + '/health';
  useEffect(() => {
    if (!open) return;
    let valid = true;
    setValue(null); setError('');
    api(path).then(row => { if (valid) setValue(row); })
      .catch(err => { if (valid) setError(err.message); });
    return () => { valid = false; };
  }, [path, open, tick, data]);
  return <section className="panel operations">
    <div className="toolbar between">
      <button className="text-btn row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Activity size={16} />{tenant ? '企业接口指标' : '空间运行概况'}
      </button>
      {open ? <button className="icon-btn" aria-label="刷新运行指标" onClick={() => setTick(n => n+1)}><RefreshCw size={15} /></button>
        : <small className="muted">{tenant ? '查看延迟和服务错误' : '查看索引、Agent、工具和部署'} </small>}
    </div>
    {open && (error ? <p className="error">{error}</p> : !value ? <p role="status">正在加载…</p> : <>
      <dl>{metrics(value, tenant).map(([title, count, warn]) =>
        <div key={title}><dt>{title}</dt><dd className={warn && count ? 'red-text' : ''}>{count}</dd></div>)}</dl>
      {tenant && <Totals totals={value.totals} />}
      <p className="muted small-text">{tenant
        ? '上方卡片按最近的请求计算，95% 的耗时不超过对应 P95。数据库繁忙也计入服务端错误。累计值会在重启或企业记录被淘汰后重置。'
        : '索引失败可在对应知识库重试。写入结果不确定时，请先在外部系统核对，避免重复操作。'}</p>
    </>)}
  </section>;
}
