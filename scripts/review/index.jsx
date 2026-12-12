import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BookOpenCheck, Check, Download, FileJson, LockKeyhole, Search } from 'lucide-react';
import { decisions, reviewBytes, sheetError } from '../../shared/business-review.ts';
import Entry from './Entry.jsx';

function useGuard(changed) {
  useEffect(() => {
    if (!changed) return;
    const warn = event => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed]);
}

function Header({ children }) {
  return <header><div className="row"><BookOpenCheck /><h1>回答复核</h1></div>{children}</header>;
}

function Board({ initial, close }) {
  const [entries, setEntries] = useState(initial.entries);
  const [drafts, setDrafts] = useState(new Map());
  const [changed, setChanged] = useState(false);
  const [notice, setNotice] = useState('');
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [index, setIndex] = useState(() => Math.max(0, entries.findIndex(e => !e.review)));
  const active = entries[index];
  useGuard(changed || drafts.size > 0);
  useEffect(() => {
    const current = document.querySelector('nav [aria-current]');
    if (!current) return;
    const nav = current.parentElement;
    if (nav.scrollWidth > nav.clientWidth) nav.scrollLeft = current.offsetLeft - nav.offsetLeft - 16;
    else current.scrollIntoView({ block: 'nearest' });
  }, [index]);
  const reviewed = entries.filter((entry, i) => entry.review && !drafts.has(i)).length;
  function update(value) {
    const next = new Map(drafts);
    if (value) next.set(index, value);
    else next.delete(index);
    setDrafts(next);
    setNotice('');
  }
  function matches({ sample, review }, i) {
    if (filter === 'draft' && !drafts.has(i)) return false;
    if (filter === 'pending' && review && !drafts.has(i)) return false;
    if (filter === 'done' && (!review || drafts.has(i))) return false;
    return (sample.id + ' ' + sample.q).toLowerCase().includes(q.trim().toLowerCase());
  }
  function mark(review) {
    const result = entries.slice();
    result[index] = { ...active, review };
    setEntries(result);
    update(null);
    setChanged(true);
    if (!review) return;
    const pending = (item, n) => n !== index && (!item.review || drafts.has(n)) && matches(item, n);
    let next = result.findIndex((item, i) => i > index && pending(item, i));
    if (next < 0) next = result.findIndex(pending);
    if (next >= 0) setIndex(next);
    else setNotice(result.every(e => e.review) && drafts.size <= Number(drafts.has(index))
      ? '全部题目已确认，请导出复核表。' : '当前筛选下没有其他待复核题。');
  }
  function download() {
    if (drafts.size) return;
    const blob = new Blob([JSON.stringify({ format: 1, entries }, null, 2) + '\n'], { type: 'application/json' });
    if (blob.size > reviewBytes) return setNotice('复核表超过 32 MiB，请精简备注或事实内容。');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'review-checked.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    setChanged(false);
    setNotice('已请求下载。关闭前请确认文件保存成功，可用原命令加 --review-in 核对。');
  }
  const visible = entries.map((entry,i) => matches(entry, i) && i).filter(i => i !== false);
  return <>
    <Header>
      <div className="row">
        <div className="progress"><span>已确认 {reviewed} / {entries.length}</span>
          <progress aria-label="复核进度" value={reviewed} max={entries.length} /></div>
        <button className="outline" disabled={changed || !!drafts.size} onClick={close}>换表</button>
        <button className="primary" onClick={download} disabled={!!drafts.size}><Download />导出复核表</button>
      </div>
    </Header>
    <div className="layout">
      <aside aria-label="题目列表">
        <div className="filters">
          <label className="search"><Search /><input type="search" aria-label="搜索题号或问题" placeholder="搜索题号或问题"
            value={q} onChange={e => setQ(e.target.value)} /></label>
          <select aria-label="复核状态" value={filter} onChange={e => setFilter(e.target.value)}>
            <option value="all">全部题目 · {entries.length}</option>
            <option value="pending">待复核 · {entries.length - reviewed}</option>
            <option value="draft">草稿 · {drafts.size}</option>
            <option value="done">已确认 · {reviewed}</option>
          </select>
        </div>
        <nav>
          {!visible.length && <p className="muted">没有符合条件的题目</p>}
          {visible.map(i => {
            const { sample, review } = entries[i];
            return <button key={i} aria-current={i === index ? 'step' : undefined} onClick={() => setIndex(i)}>
              <span className="row spread"><strong>{sample.id}</strong>
                {drafts.has(i) ? <small className="amber">草稿</small> : review ?
                  <small className="row"><Check />{decisions[review.decision]}</small> : <small>待复核</small>}
              </span>
              <span>{sample.q}</span>
            </button>;
          })}
        </nav>
      </aside>
      <div className="workspace">
        <div className="reminder" role="status">
          {drafts.size ? <button className="quiet" onClick={() => setIndex(drafts.keys().next().value)}>
            还有 {drafts.size} 题草稿，确认或放弃后可导出</button>
            : notice || (changed ? '判定暂存在本页，请及时导出。' : '仅本地处理 · 关闭页面后仍需用导出的文件继续复核')}
        </div>
        <Entry key={index} {...active} draft={drafts.get(index)} update={update} save={mark}
          undo={() => update(null)} remove={() => mark(null)} />
      </div>
    </div>
  </>;
}

function App() {
  const [sheet, setSheet] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  async function load(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';
    setLoading(true);
    setError('');
    try {
      if (file.size > reviewBytes) return setError('请选择不超过 32 MiB 的复核表');
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
      const issue = sheetError(data);
      if (issue) return setError(issue);
      setSheet(data);
    } catch { setError('无法读取文件，请检查 JSON 格式和 UTF-8 编码。'); }
    finally { setLoading(false); }
  }
  if (sheet) return <Board initial={sheet} close={() => setSheet(null)} />;
  return <>
    <Header><span className="row muted"><LockKeyhole />仅本地处理</span></Header>
    <main className="welcome card">
      <FileJson />
      <h2>打开复核表</h2>
      <p>逐句对照回答和引用原文，记录依据是否充分。可从上次导出的文件继续。</p>
      <label className="primary upload">{loading ? '正在读取…' : '选择复核表'}
        <input type="file" accept=".json,application/json" disabled={loading} onChange={load} /></label>
      {error && <p role="alert" className="error">{error}</p>}
      <small>使用 --review-out 生成的 JSON 文件，最大 32 MiB。<br />内容仅保留在当前页面，离开前请导出。</small>
    </main>
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
