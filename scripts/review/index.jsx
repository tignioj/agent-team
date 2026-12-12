import React, { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BookOpenCheck, Check, Download, FileJson, LockKeyhole, Search } from 'lucide-react';
import { answerFormat, answerSheetError, decisions, reviewBytes, reviewIssues, reviewSummary, sheetError }
  from '../../shared/business-review.ts';
import Entry from './Entry.jsx';
import Answer from './Answer.jsx';

function useGuard(changed) {
  useEffect(() => {
    if (!changed) return;
    const warn = event => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed]);
}

function Header({ title, children }) {
  return <header><div className="row"><BookOpenCheck /><h1>{title}</h1></div>{children}</header>;
}

function ReviewStats({ stats }) {
  const rows = [
    ['事实支持率', stats.supported, stats.supportedFacts, stats.facts],
    ['正确拒答率', stats.correctRefusal, stats.correctRefusals, stats.judgedNegative],
    ['误拒答率', stats.falseRefusal, stats.falseRefusals, stats.judgedPositive],
  ];
  return <details className="stats">
    <summary>复核统计</summary>
    <dl>
      {rows.map(([label, value, count, total]) => <div key={label}>
        <dt>{label}</dt><dd>{total ? <><strong>{(100 * value).toFixed(1)}%</strong>
          <small>{count} / {total}</small></> : '—'}</dd>
      </div>)}
    </dl>
    <small>按全表已确认的事实、不可答题和可答题分别计算。草稿暂不计入。</small>
  </details>;
}

function Board({ initial, close }) {
  const answering = initial.format === answerFormat;
  const action = answering ? '作答' : '复核';
  const done = item => answering ? !!item.answer : !!item.review;
  const Card = answering ? Answer : Entry;
  const [entries, setEntries] = useState(initial.entries);
  const [drafts, setDrafts] = useState(new Map());
  const [changed, setChanged] = useState(false);
  const [notice, setNotice] = useState('');
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [index, setIndex] = useState(() => Math.max(0, entries.findIndex(e => !done(e))));
  const active = entries[index];
  useGuard(changed || drafts.size > 0);
  useEffect(() => {
    const current = document.querySelector('nav [aria-current]');
    if (!current) return;
    const nav = current.parentElement;
    if (nav.scrollWidth > nav.clientWidth) nav.scrollLeft = current.offsetLeft - nav.offsetLeft - 16;
    else current.scrollIntoView({ block: 'nearest' });
  }, [index]);
  const stats = useMemo(() => answering ? null : reviewSummary(entries.map((entry, i) =>
    drafts.has(i) ? { sample: entry.sample, review: null } : entry)), [entries, drafts, answering]);
  const reviewed = stats?.reviewed ?? entries.filter((entry, i) => done(entry) && !drafts.has(i)).length;
  function update(value) {
    const next = new Map(drafts);
    if (value) next.set(index, value);
    else next.delete(index);
    setDrafts(next);
    setNotice('');
  }
  function matches(item, i, scope = filter) {
    const sample = item.prompt ?? item.sample;
    if (scope === 'draft' && !drafts.has(i)) return false;
    if (scope === 'done' && (!done(item) || drafts.has(i))) return false;
    if (scope === 'pending' && done(item) && !drafts.has(i)) return false;
    if (stats?.followUp[scope] && !stats.followUp[scope].includes(sample.id)) return false;
    return (sample.id + ' ' + (sample.q ?? sample.question)).toLowerCase().includes(q.trim().toLowerCase());
  }
  function changeFilter(scope) {
    setFilter(scope);
    setNotice('');
    if (matches(active, index, scope)) return;
    const first = entries.findIndex((entry, i) => matches(entry, i, scope));
    if (first >= 0) setIndex(first);
  }
  function mark(value) {
    const result = entries.slice();
    result[index] = answering ? { prompt: active.prompt, answer: value?.answer ?? null, tokens: value?.tokens ?? null }
      : { ...active, review: value };
    setEntries(result);
    update(null);
    setChanged(true);
    if (!value) return;
    const pending = (item, n) => n !== index && (!done(item) || drafts.has(n)) && matches(item, n);
    let next = result.findIndex((item, i) => i > index && pending(item, i));
    if (next < 0) next = result.findIndex(pending);
    if (next >= 0) setIndex(next);
    else setNotice(result.every(done) && drafts.size <= Number(drafts.has(index))
      ? '全部题目已确认，请导出' + action + '表。' : '当前筛选下没有其他待' + action + '题。');
  }
  function download() {
    if (drafts.size) return;
    const data = answering ? { format: answerFormat, instruction: initial.instruction, entries } : { format: 1, entries };
    const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' });
    if (blob.size > reviewBytes) return setNotice(action + '表超过 32 MiB，请检查内容长度。');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const partial = answering && reviewed < entries.length;
    a.download = !answering ? 'review-checked.json' : partial ? 'answers-progress.json' : 'answers-complete.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    setChanged(false);
    setNotice(partial ? '已请求下载进度。确认文件已保存后，可重新打开继续。全部作答后才能评分。'
      : '已请求下载。关闭前请确认文件保存成功，可用原命令加 ' + (answering ? '--answers-in' : '--review-in') + ' 核对。');
  }
  const visible = entries.map((entry,i) => matches(entry, i) && i).filter(i => i !== false);
  return <>
    <Header title={answering ? '离线作答' : '回答复核'}>
      <div className="row">
        <div className="progress"><span>已确认 {reviewed} / {entries.length}</span>
          <progress aria-label={action + '进度'} value={reviewed} max={entries.length} /></div>
        <button className="outline" disabled={changed || !!drafts.size} onClick={close}>换表</button>
        <button className="primary" onClick={download} disabled={!!drafts.size}><Download />
          {answering && reviewed < entries.length ? '导出进度' : '导出' + action + '表'}</button>
      </div>
    </Header>
    <div className="layout">
      <aside aria-label="题目列表">
        <div className="filters">
          <label className="search"><Search /><input type="search" aria-label="搜索题号或问题" placeholder="搜索题号或问题"
            value={q} onChange={e => setQ(e.target.value)} /></label>
          <select aria-label={action + '状态'} value={filter} onChange={e => changeFilter(e.target.value)}>
            <option value="all">全部题目 · {entries.length}</option>
            <option value="pending">待{action} · {entries.length - reviewed}</option>
            <option value="draft">草稿 · {drafts.size}</option>
            <option value="done">已确认 · {reviewed}</option>
            {stats && <optgroup label="需跟进的判定">
              {Object.entries(reviewIssues).map(([key, label]) =>
                <option key={key} value={key}>{label} · {stats.followUp[key].length}</option>)}
            </optgroup>}
          </select>
          {stats && <ReviewStats stats={stats} />}
          {!visible.includes(index) && <button className="quiet" onClick={() => { setQ(''); setFilter('all'); }}>
            当前题不在列表，清除筛选
          </button>}
        </div>
        <nav>
          {!visible.length && <p className="muted">没有符合条件的题目</p>}
          {visible.map(i => {
            const entry = entries[i], sample = entry.prompt ?? entry.sample;
            return <button key={i} aria-current={i === index ? 'step' : undefined} onClick={() => setIndex(i)}>
              <span className="row spread"><strong>{sample.id}</strong>
                {drafts.has(i) ? <small className="amber">草稿</small> : done(entry) ?
                  <small className="row"><Check />{answering ? '已作答' : decisions[entry.review.decision]}</small> : <small>待{action}</small>}
              </span>
              <span>{sample.q ?? sample.question}</span>
            </button>;
          })}
        </nav>
      </aside>
      <div className="workspace">
        <div className="reminder" role="status">
          {drafts.size ? <button className="quiet" onClick={() => setIndex(drafts.keys().next().value)}>
            还有 {drafts.size} 题草稿，确认或放弃后可导出</button>
            : notice || (changed ? (answering ? '回答' : '判定') + '暂存在本页，请及时导出。' : '仅本地处理 · 关闭页面后仍需用导出的文件继续' + action)}
        </div>
        <Card key={index} {...active} draft={drafts.get(index)} update={update} save={mark}
          undo={() => update(null)} remove={() => mark(null)} />
      </div>
    </div>
  </>;
}

function App() {
  const [sheet, setSheet] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  async function load(event, answering) {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';
    setLoading(true);
    setError('');
    try {
      if (file.size > reviewBytes) return setError('请选择不超过 32 MiB 的文件');
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
      const issue = answering ? answerSheetError(data) : sheetError(data);
      if (issue) return setError(issue);
      setSheet(data);
    } catch { setError('无法读取文件，请检查 JSON 格式和 UTF-8 编码。'); }
    finally { setLoading(false); }
  }
  if (sheet) return <Board initial={sheet} close={() => setSheet(null)} />;
  return <>
    <Header title="离线评测"><span className="row muted"><LockKeyhole />仅本地处理</span></Header>
    <main className="welcome card">
      <FileJson />
      <h2>作答与复核</h2>
      <section>
        <p>根据可见片段回答问题，或录入已有回答。</p>
        <small>用 --packet-out 生成</small>
        <label className="primary upload">选择作答表
          <input type="file" accept=".json,application/json" disabled={loading} onChange={e => load(e,true)} /></label>
      </section>
      <section>
        <p>逐句核对回答与引文，记录依据是否充分。</p>
        <small>用 --review-out 生成</small>
        <label className="outline upload">选择复核表
          <input type="file" accept=".json,application/json" disabled={loading} onChange={e => load(e,false)} /></label>
      </section>
      {loading && <p role="status">正在读取…</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <small>支持 32 MiB 以内的 JSON 文件，也可从上次导出继续。<br />内容仅保留在当前页面，离开前请导出。</small>
    </main>
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
