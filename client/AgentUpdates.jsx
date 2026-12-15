import React, { useState } from 'react';
import { ArrowRight, BookOpen, ChevronRight, Play } from 'lucide-react';
import { api, Confirm, Modal } from './ui.jsx';
import WorkPage from './WorkPage.jsx';
import { useWorkspaceData, useWorkspacePage } from './workspace-data.js';
import { usePreview } from './usePreview.js';
import { CitedReport } from './Citations.jsx';
import RetrievalDetails from './RetrievalDetails.jsx';
import { coverageNotice, indexWarning } from '../shared/source-status.ts';

const labels = { changed: '已修订', current: '已发布', added: '新增', removed: '已移除' };
const endpoint = space => '/spaces/' + space.id + '/agent-updates';

function SourceChange({ change, selected, toggle }) {
  const { name, hub, from, to, index, documents, more, count } = change;
  return <div className="binding-change stack">
    <label className="row">
      <input type="checkbox" checked={selected} disabled={!!hub} onChange={toggle} />
      <strong>{name}</strong>
      <span className="version-pair">v{from} <ArrowRight size={14} aria-label="更新为" /> v{to}</span>
    </label>
    <p className="muted small-text">{hub ?? '本空间'} · {change.mode === 'read' ? '检索并读取上下文' : '仅检索片段'}
      {hub ? ' · 原发布版本已不可用，仅展示当前授权的资料。' : ' · 可继续使用原版本。'}</p>
    <details>
      <summary>{hub ? '当前文档' : '文档变更'} · {hub ? count : documents.length + more}</summary>
      {documents.map((d, i) => <div key={i} className="row small-text">
        <span className="badge">{labels[d.change]}</span>{d.name}
      </div>)}
      {!!more && <small className="muted">另有 {more} 项，请在知识库中查看。</small>}
      {!documents.length && <small className="muted">{hub ? '没有可见文档' : '当前可见文档的修订未发生变化'}</small>}
    </details>
    {(indexWarning(index) || coverageNotice(index)) && <p className="muted small-text">
      {indexWarning(index) || coverageNotice(index)}</p>}
  </div>;
}

function Compare({ item, space, saved, openAgent, close }) {
  const [selected, setSelected] = useState(() => item.updates.map(s => s.id));
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const path = endpoint(space) + '/' + item.id;
  const updates = item.updates.filter(s => selected.includes(s.id)).map(s => ({ id: s.id, version: s.to }));
  const payload = { version: item.version, updates };
  const enabled = updates.length > 0 && !item.unavailable;
  const model = item.engine === 'model';
  const version = item.version + 1;
  usePreview({ resource: item, result, ready: enabled, path: '/resources/' + item.id + '/runs',
    query: String(new URLSearchParams({ space_id: space.id })), setResult, setError });

  async function trial(event) {
    event.preventDefault();
    if (!enabled || busy) return;
    const form = event.currentTarget;
    const { q, task, consent } = Object.fromEntries(new FormData(form));
    if (model) form.elements.namedItem('consent').checked = false;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      setResult(await api(path + '/preview', { method: 'POST', body: { ...payload, q, task,
        confirm_model: consent === 'on', model_version: item.model?.version } }));
    } catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }

  return <div className="stack compare-agent">
    <div><h3>{item.name} · v{item.version}</h3>
      <p className="muted small-text">更新所选的知识库版本，保留当前访问路径、操作权限和其他配置。</p></div>
    {item.unavailable && <p className="error" role="alert">有绑定不可用或权限不足。请在 Agent 编辑页检查来源和访问权限。</p>}
    {!item.updates.length && !item.unavailable && <p className="muted">当前没有需要切换的知识库版本。</p>}
    <fieldset disabled={busy} className="binding-choices stack">
      {item.updates.map(change => <SourceChange key={change.id} change={change} selected={selected.includes(change.id)}
        toggle={() => {
          setError('');
          setResult(null);
          setSelected(previous => previous.includes(change.id) ? previous.filter(id => id !== change.id) : [...previous, change.id]);
        }} />)}
    </fieldset>
    {!!item.tasks.length && <details className="binding-tasks">
      <summary>保存后需重新编排的群任务 · {item.tasks.length}{item.more_tasks && '+'}</summary>
      {item.tasks.map(t => <p className="muted" key={t.id}>{t.room} · {t.title}</p>)}
      {item.more_tasks && <small className="muted">这里只列出最近的 10 项。</small>}
    </details>}
    {!item.unavailable && !!item.updates.length && (item.can_run ?
      <form className="stack trial-question" onSubmit={trial}>
        <div><strong>用所选版本试问</strong>
          <p className="muted small-text">计入本人的运行配额。试问不保存回答，不生成产物。</p></div>
        {model && <label className="field">试问任务<input name="task" required maxLength={1000} disabled={busy} /></label>}
        <label className="field">试问关键词{model && '（可选）'}
          <input name="q" required={!model} maxLength={80} placeholder="输入需要核实的词语" disabled={busy} />
        </label>
        {model && <label className="row"><input key={item.model?.version} type="checkbox" name="consent" required disabled={busy} />
          同意将本次任务和命中资料发送至已配置的模型{item.model && '「' + item.model.name + '」'}</label>}
        <div className="row"><button className="btn" disabled={!enabled || busy}>
          <Play />{busy ? '正在试问…' : '试问所选版本'}</button></div>
        {error && <p className="error" role="alert">{error}</p>}
      </form> : <p className="muted">当前没有试问权限。</p>)}
    {result && <section className="stack trial-result" aria-live="polite">
      <strong>试问结果</strong>
      <RetrievalDetails result={result} />
      {result.warnings?.map(message => <p key={message} className="muted">{message}</p>)}
      <CitedReport content={result.answer} references={result.references} spaceId={space.id} check={model} />
    </section>}
    <div className="row between trial-actions">
      <button className="text-btn" onClick={() => openAgent(item.id)} disabled={busy}>打开当前 Agent<ChevronRight size={15} /></button>
      <div className="row">
        <button className="btn" onClick={close}>关闭对比</button>
        <button className="btn primary" disabled={!enabled || busy} onClick={() => setConfirm(true)}>保存为 v{version}</button>
      </div>
    </div>
    {confirm && <Confirm title="确认更新知识库绑定" confirmLabel="确认保存新版本"
      message={<div className="stack"><p>将「{item.name}」保存为 v{version}，本空间的后续运行会使用新版本。</p>
        {item.updates.filter(s => selected.includes(s.id)).map(s => <p key={s.id}>{s.name} · v{s.from} → v{s.to}</p>)}
        <p className="muted">群任务、历史回答、已有报告和对其他空间的发布不会自动更新。</p></div>}
      onClose={() => setConfirm(false)} onConfirm={async () => {
        const response = await api(path, { method: 'PUT', body: { ...payload, confirm: true } });
        saved(response);
      }} />}
  </div>;
}

function UpdateDialog({ space, id, saved, openAgent, close }) {
  const { data: item, error } = useWorkspaceData(endpoint(space) + '/' + id);
  return <Modal wide title="核对知识库版本" onClose={close}>
    {error ? <p className="error" role="alert">{error}</p> : !item ? <p className="muted">正在核对可用版本…</p> :
      <Compare key={JSON.stringify([id, item.version, item.can_run, item.unavailable, item.updates])}
        {...{ item, space, saved, openAgent, close }} />}
  </Modal>;
}

export default function AgentUpdates({ space, initial, refresh, notify, openAgent }) {
  const [selected, setSelected] = useState('');
  const pager = useWorkspacePage(endpoint(space), initial);
  const { page } = pager;
  return <>
    <WorkPage pager={pager}>
      {page && !page.items.length && <p className="muted list-item">可配置的 Agent 暂无待核对版本。</p>}
      {page?.items.map(item => <button className="work-row" key={item.id} onClick={() => setSelected(item.id)}>
        <BookOpen size={17} />
        <span><strong>{item.name} · v{item.version}</strong>
          {item.updates.map(s => <small key={s.id}>{s.name} · v{s.from} → v{s.to}{s.hub && ' · ' + s.hub}</small>)}
          {item.unavailable && <small className="red-text">有绑定不可用</small>}
        </span>
        <span className="work-link">核对版本<ChevronRight size={15} /></span>
      </button>)}
    </WorkPage>
    {selected && <UpdateDialog space={space} id={selected} openAgent={openAgent} close={() => setSelected('')}
      saved={result => {
        setSelected(''); pager.reset(); refresh(); notify('已保存 Agent v' + result.version + '，请核对相关群任务');
      }} />}
  </>;
}
