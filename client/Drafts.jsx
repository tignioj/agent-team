import React, { useEffect, useState } from 'react';
import { History } from 'lucide-react';
import { api, Confirm, Empty, Form, formatTime, Modal } from './ui.jsx';
import Changes from './Changes.jsx';

const actions = { create: '新增文档', update: '修订文档', remove: '移除文档' };

function subject(resource, draft) {
  if (draft.document) return actions[draft.document.operation] + ' · ' + draft.document.name;
  return ['kb','agent'].includes(resource.kind) ? '修订简介' : '修订内容';
}

function outcome(draft, current) {
  if (draft.status === 'rejected') return draft.replaced ? '已退回 · 已重提' : '已退回';
  const v = draft.result_version;
  if (v === current) return '已发布 v' + v;
  return '已通过 v' + v + (v > current ? ' · 尚未发布到当前授权' : ' · 当前共享版本更高，请核对');
}

function Compare({ selected, resource, context, close, complete }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [text, setText] = useState();
  const [name, setName] = useState();
  const [discard, setDiscard] = useState(false);
  const root = '/resources/' + resource.id;
  const path = root + '/drafts/' + selected.id + '?' + new URLSearchParams(context);
  const editing = selected.edit;
  const dirty = text !== undefined || name !== undefined;
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    api(path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(err => {
      if (!controller.signal.aborted) { setData(null); setError(err.message); }
    });
    return () => controller.abort();
  }, [path, resource.version]);
  useEffect(() => {
    if (!dirty) return;
    const warn = e => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const cancel = () => dirty ? setDiscard(true) : close();
  const { draft, before, version } = data || {};
  const document = draft?.document;
  const removing = document?.operation === 'remove';
  const content = text ?? draft?.content;
  async function resubmit() {
    const method = removing ? 'DELETE' : document?.operation === 'create' ? 'POST' : 'PUT';
    const endpoint = document ? root + '/documents' + (method === 'POST' ? '' : '/' + document.document_id) : root;
    await api(endpoint, { method, body: { ...context, version, supersedes: draft.id, draft_version: draft.version,
      name: name ?? document?.name, content, revision: before.revision } });
    complete('新修订已提交审核');
  }
  const available = data && (!context.shared_id || version === resource.version);
  return <Modal title={editing ? '合并并重提修订' : '查看修订差异'} wide onClose={cancel}>
    {error ? <p className="error">{error}</p> : !available ?
      <p role="status">正在核对版本，若共享已更新，请刷新资源。</p> : <>
      <p>对照{context.shared_id ? '当前共享' : '提交时的'}版本 v{version} · {subject(resource, draft)}</p>
      {before.name && before.name !== document?.name && <p>原文名称为「{before.name}」</p>}
      <Changes before={before.content} after={content} />
      {editing && <Form onSave={resubmit} onCancel={cancel} submitLabel="提交新修订">
        {document && !removing && <label className="field">文档名称<input required maxLength={120}
          value={name ?? document.name} onChange={e => setName(e.target.value)} /></label>}
        {!removing && <label className="field">合并后的正文<textarea rows={8} required={!!document}
          maxLength={document ? 524288 : 65536} value={content} onChange={e => setText(e.target.value)} /></label>}
        <label className="row"><input type="checkbox" required key={version} />
          我已核对 v{version}，确认{removing ? '申请移除当前文档' : '基于这个版本重提'}。原修订将结束审核。</label>
      </Form>}
    </>}
    {discard && <Confirm title="放弃本次合并" message="未提交的改动会丢失，原修订将保留。"
      confirmLabel="放弃改动" onClose={() => setDiscard(false)} onConfirm={close} />}
  </Modal>;
}

export default function Drafts({ resource, context, reload, notify }) {
  const [review, setReview] = useState(null);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState('');
  const history = resource.draft_history || [];
  const unread = history.filter(d => d.unread);
  const pending = resource.drafts.find(d => d.id === review?.id);
  const active = [...resource.drafts, ...history].find(d => d.id === selected?.id && !d.replaced && d.status !== 'approved');
  function complete(message) {
    setReview(null); setSelected(null); notify(message); reload();
  }
  async function decide({ note }) {
    const { decision } = review;
    await api('/drafts/' + pending.id + '/review', { method: 'POST',
      body: { version: pending.version, decision, note: note || undefined } });
    complete(decision === 'approve' ? '已生成新版本，可在授权管理中更新共享版本' : '已退回修订');
  }
  async function seen() {
    try {
      await api('/resources/' + resource.id + '/drafts/seen', { method: 'POST',
        body: { ...context, version: resource.version, ids: unread.map(d => d.id) } });
      setError(''); reload();
    } catch (err) { setError(err.message); }
  }
  return <div className="stack">
    {!resource.drafts.length && !history.length && <div className="panel"><Empty icon={History} title="暂无待审核修订" /></div>}
    {resource.drafts.map(draft => <section key={draft.id} className="panel">
      <div className="panel-title row between">
        <strong>{draft.author_name} · {draft.space_name}</strong>
        <span className="muted">基于 v{draft.base_version} · {formatTime(draft.created_at)}</span>
      </div>
      <div className="draft-subject row">
        <span className="badge orange">待审核</span><strong>{subject(resource, draft)}</strong>
      </div>
      {draft.document?.operation !== 'remove' && <pre className="resource-content draft-content">{draft.content || '空内容'}</pre>}
      <div className="toolbar">
        <button className="btn small" onClick={() => setSelected({ id: draft.id })}>查看差异</button>
        {draft.base_version !== resource.version && <span className="muted">基准版本已过期，请合并后重新提交。</span>}
        {resource.can_review ? <>
          <button className="btn primary small" disabled={draft.base_version !== resource.version}
            onClick={() => setReview({ id: draft.id, decision: 'approve' })}>通过修订</button>
          <button className="btn small" onClick={() => setReview({ id: draft.id, decision: 'reject' })}>退回修订</button>
        </> : resource.can_write && draft.base_version < resource.version &&
          <button className="btn small" onClick={() => setSelected({ id: draft.id, edit: true })}>合并并重提</button>}
      </div>
    </section>)}
    {!!history.length && <section className="panel">
      <div className="panel-title row between"><strong>我的审核结果</strong>
        {!!unread.length && <button className="btn small" onClick={seen}>标记本页为已读</button>}</div>
      {error && <p className="error">{error}</p>}
      {history.map(d => <div key={d.id} className="review-message stack">
        <div className="row"><span className={d.status === 'approved' ? 'badge green' : 'badge orange'}>{outcome(d, resource.version)}</span>
          {!!d.unread && <strong className="green-text">新消息</strong>}
          <strong>{subject(resource, d)}</strong>
          <span className="muted">基于 v{d.base_version} · {formatTime(d.resolved_at)}</span>
        </div>
        {d.resolution_note && <p>{d.resolution_note}</p>}
        {d.status === 'rejected' && !d.replaced && resource.can_write &&
          <div><button className="btn small" onClick={() => setSelected({ id: d.id, edit: true })}>合并并重提</button></div>}
      </div>)}
      {history.length === 30 && <div className="toolbar muted">优先显示未读结果，最多展示 30 条。</div>}
    </section>}
    {pending && <Modal title={review.decision === 'approve' ? '通过修订' : '退回修订'} onClose={() => setReview(null)}>
      <Form onSave={decide} onCancel={() => setReview(null)} submitLabel={review.decision === 'approve' ? '确认通过' : '确认退回'}>
        {review.decision === 'approve'
          ? <p>{pending.document?.operation === 'remove' ? '通过后将从新版本中移除「' + pending.document.name + '」。'
            : '通过后将生成本空间的新版本。'}共享版本由所有者另行发布。</p>
          : <label className="field">退回原因<textarea rows={4} maxLength={300} required name="note"
            placeholder="写明需调整的内容，提交者可以查看。请勿包含未发布资料。" /></label>}
      </Form>
    </Modal>}
    {active && (!selected.edit || resource.can_write) && <Compare key={active.id}
      {...{ resource, context, selected, complete }} close={() => setSelected(null)} />}
  </div>;
}
