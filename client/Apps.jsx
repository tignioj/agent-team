import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Box, ChevronLeft, ChevronRight, Play, RotateCcw, Search, Square, Table2 } from 'lucide-react';
import { api, Confirm, formatTime } from './ui.jsx';
import './apps.css';

function endpoint(spaceId) {
  return '/spaces/' + spaceId + '/deployments';
}

async function stop(spaceId, token, notify) {
  const result = await api(endpoint(spaceId) + '/' + token, { method: 'DELETE' });
  notify(result.cleanup_pending ? '已停止访问，旧容器等待清理' : '已停止应用');
}

export function Deployments({ space, notify }) {
  const [data, setData] = useState(null);
  const [target, setTarget] = useState(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    api(endpoint(space.id)).then(result => {
      if (current) setData({ ...result, spaceId: space.id });
    }).catch(err => {
      if (current) { setData(null); notify(err.message, 'error'); }
    });
    return () => { current = false; };
  }, [space, revision, notify]);
  if (!data?.items.length || data.spaceId !== space.id) return null;
  return <details className="panel app-deployments">
    <summary>Docker 部署 · {data.items.filter(row => row.state === 'active').length} / {data.limit}</summary>
    {data.items.map(row => <div className="list-item row between" key={row.id}>
      <div>
        <strong>{row.name ? row.name + ' · v' + row.version : '来源授权已失效'}</strong>
        <p className="muted small-text">部署 {row.id.slice(0, 8)} · {formatTime(row.created_at)}</p>
      </div>
      {row.state === 'active' && data.enabled
        ? <button className="btn small" onClick={() => setTarget(row)}><Square />停止部署</button>
        : <span className="badge">{!data.enabled ? '服务未启用' : row.state === 'staged' ? '部署中' : '等待清理'}</span>}
    </div>)}
    {target && <Confirm title="停止部署" confirmLabel="停止部署"
      message={'停止部署 ' + target.id.slice(0, 8) + ' 后，所有成员都将无法继续查询此应用。'}
      onClose={() => setTarget(null)} onConfirm={async () => {
        try { await stop(space.id, target.id, notify); }
        finally { setRevision(n => n + 1); }
      }} />}
  </details>;
}

function Match({ text, query }) {
  const q = query.trim();
  const start = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (start < 0) return text;
  const end = start + q.length;
  return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

function Dashboard({ page, search, busy }) {
  const { columns, sums, sort, descending, column } = page;
  return <>
    {sums.some(value => value !== null) && <div className="app-sums" aria-label="所有匹配行的合计">
      {sums.map((value, i) => value !== null && <div key={i}>
        <span className="muted">{columns[i] || '列 ' + (i + 1)}合计</span>
        <strong>{value}</strong>
      </div>)}
    </div>}
    <div className="app-table" tabIndex={0} role="region" aria-label="可排序的数据看板">
      <table>
        <thead><tr>{columns.map((name, i) => {
          const active = sort === i;
          const Icon = active ? descending ? ArrowDown : ArrowUp : ArrowUpDown;
          return <th scope="col" key={i} aria-sort={active ? descending ? 'descending' : 'ascending' : 'none'}>
            <button disabled={busy} onClick={() => search(0, { sort: i, descending: active && !descending })}>
              {name || '列 ' + (i + 1)} <Icon size={14} />
            </button></th>;
        })}</tr></thead>
        <tbody>{page.items.map((row, index) => <tr key={index}>
          {row.map((text, i) => <td key={i} className={sums[i] !== null ? 'numeric' : ''}>
            <Match text={text} query={column < 0 || column === i ? page.q : ''} />
          </td>)}
        </tr>)}</tbody>
      </table>
    </div>
    <p className="muted small-text">点击列名排序。合计仅统计筛选结果中纯数字列的非空值。</p>
  </>;
}

function Explorer({ url, request }) {
  const [q, setQuery] = useState('');
  const [page, setPage] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const { view = 'text', section = 0, column = -1, sort = -1, descending = false } = page ?? {};
  const table = view === 'table';
  async function search(offset = 0, changes = {}) {
    setBusy(true);
    setError('');
    try {
      const params = { view, section, column, sort, descending, offset, q, ...changes };
      const result = await api(url + '/app-query', {
        method: 'POST', body: { ...request, ...params, q: params.q.trim() },
      });
      setQuery(params.q);
      setPage({ ...result, ...params });
    } catch (err) {
      setPage(null);
      setError(err.message);
    } finally { setBusy(false); }
  }

  const fresh = page && page.q === q;
  return <div className="app-search">
    {(table || page?.has_table) && <div className="app-switch" role="group" aria-label="应用视图">
      <button disabled={busy} aria-pressed={!table}
        onClick={() => table && search(0, { view: 'text', q: '' })}><Search size={14} />全文检索</button>
      <button disabled={busy} aria-pressed={table}
        onClick={() => !table && search(0, { view: 'table', q: '' })}><Table2 size={14} />数据看板</button>
    </div>}
    {page?.table_issue && <p className="muted small-text">
      {page.table_issue === 'limit' ? '表格超出看板限制，已保留全文检索。' : '表格列数不一致，请修正后重新部署。'}
    </p>}
    <form className="row" onSubmit={e => { e.preventDefault(); search(); }}>
      <div className="search"><Search size={16} />
        <input value={q} onChange={e => setQuery(e.target.value)} aria-label="在应用内搜索"
          maxLength="120" disabled={busy} placeholder={table ? '输入关键词筛选数据行' : '输入关键词，留空浏览全部资料'} />
      </div>
      {table && <select aria-label="筛选列" value={column} disabled={busy}
        onChange={e => search(0, { column: Number(e.target.value) })}>
        <option value="-1">全部列</option>
        {page.columns.map((name, i) => <option key={i} value={i}>{name || '列 ' + (i + 1)}</option>)}
      </select>}
      {!!page?.sections?.length && <select aria-label="按章节筛选" value={section} disabled={busy}
        onChange={e => search(0, { section: Number(e.target.value) })}>
        <option value="0">全部章节</option>
        {page.sections.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>}
      <button className="btn primary" disabled={busy}>{busy ? '查询中…' : q || page ? '查询' : '打开应用'}</button>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
    {fresh && <div className="app-results">
      <div className="row between">
        <span className="muted" role="status">共 {page.count} 行资料 · 匹配 {page.total} 行</span>
        {page.total > 10 && <div className="row">
          <button className="icon-btn" aria-label="上一页" disabled={busy || page.offset === 0}
            onClick={() => search(page.offset - 10)}><ChevronLeft size={16} /></button>
          {page.offset / 10 + 1} / {Math.ceil(page.total / 10)}
          <button className="icon-btn" aria-label="下一页" disabled={busy || page.offset + 10 >= page.total}
            onClick={() => search(page.offset + 10)}><ChevronRight size={16} /></button>
        </div>}
      </div>
      {!page.total && <p className="muted">没有匹配的内容，请调整关键词或筛选范围。</p>}
      {table ? <Dashboard {...{ page, search, busy }} /> : page.items.map(row => <div className="app-line" key={row.line}>
        <span className="muted">{row.line}</span>
        <span className={/^#{1,6}\s/.test(row.text) ? 'app-heading' : ''}>
          <Match text={row.text} query={page.q} />
        </span>
      </div>)}
    </div>}
  </div>;
}

export default function Apps({ resource, context, notify }) {
  const [state, setState] = useState(null);
  const [error, setError] = useState('');
  const [action, setAction] = useState('');
  const [reload, setReload] = useState(0);
  const url = '/resources/' + resource.id;
  const request = { ...context, version: resource.version };
  const status = url + '/deployment?' + new URLSearchParams(request);
  const deployment = state?.deployment;
  const matching = deployment?.version === resource.version;
  const rollback = deployment?.version > resource.version;
  const manage = resource.can_manage && state?.enabled;
  const label = matching ? '重新部署' : (rollback ? '回滚至 v' : '部署 v') + resource.version;

  useEffect(() => {
    let current = true;
    api(status).then(result => {
      if (current) { setState(result); setError(''); }
    }).catch(err => {
      if (current) { setState(null); setError(err.message); }
    });
    return () => { current = false; };
  }, [status, resource, reload]);

  async function submit() {
    try {
      if (action === 'stop') return await stop(context.space_id, deployment.id, notify);
      const result = await api(url + '/deployment', {
        method: 'POST', body: { ...request, deployment_id: deployment?.id },
      });
      notify(result.cleanup_pending ? '已切换访问，旧容器等待清理' : '已部署应用 v' + resource.version);
    } finally {
      setReload(x => x + 1);
    }
  }

  return <section className="app-panel">
    <div className="toolbar between">
      <div>
        <h3 className="row"><Box size={17} />资料检索应用
          {state && <span className={matching && state.enabled ? 'badge green' : 'badge'}>
            {!state.enabled ? '服务未启用' : deployment ? '已部署 v' + deployment.version : '此版本未部署'}
          </span>}
        </h3>
        {state && <p className="muted small-text">
          {!state.enabled ? (resource.can_manage ? '请由平台管理员启用 APP_DOCKER 并准备运行镜像。' : '应用服务暂不可用。')
            : matching ? formatTime(deployment.created_at) + ' 发布 · 支持全文检索，自动识别 Markdown 表格'
              : deployment ? '请在上方切换至 v' + deployment.version + ' 打开已部署的应用。'
                : '以当前版本的文本作为资料。仅部署版本支持交互查询。'}
        </p>}
      </div>
      {manage && <div className="row">
        {deployment && <button className="btn small" onClick={() => setAction('stop')}>
          <Square />停止 v{deployment.version}</button>}
        <button className="btn small" disabled={!resource.content?.trim()} onClick={() => setAction('deploy')}>
          {rollback ? <RotateCcw /> : <Play />}{label}</button>
      </div>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {matching && state.enabled && <Explorer key={status + reload} url={url} request={request} />}
    <details key={String(matching)} open={!matching || !state?.enabled}>
      <summary>应用数据原文 · v{resource.version}</summary>
      <pre className="resource-content">{resource.content || '请先编辑资源，添加文本或 Markdown 资料。'}</pre>
    </details>
    {manage && action === 'deploy' && <Confirm title={label} confirmLabel="确认部署" onClose={() => setAction('')} onConfirm={submit}
      message={<div className="stack">
        <p>使用独立、无外网访问的 Docker 容器运行资料检索。容器限 0.5 CPU 和 128 MiB 内存，每个空间最多部署 {state.limit} 个应用。</p>
        {deployment && <p>健康检查通过后替换当前的 v{deployment.version}。其他版本的共享授权不会自动更新。</p>}
      </div>} />}
    {manage && deployment && action === 'stop' && <Confirm title="停止应用" confirmLabel="停止应用" onClose={() => setAction('')} onConfirm={submit}
      message="停止后所有成员都无法继续查询此应用。原始资源和已有共享授权将保留。" />}
  </section>;
}
