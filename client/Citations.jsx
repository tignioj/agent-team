import React, { useEffect, useRef, useState } from 'react';
import { api, Modal } from './ui.jsx';
import DocumentEditor from './DocumentEditor.jsx';

function Original({ reference, spaceId, close }) {
  const [doc, setDoc] = useState(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const mark = useRef(null);
  const path = '/resources/' + reference.kb_id + '/documents/' + reference.document_id;
  const context = { space_id: spaceId, version: reference.version };
  if (reference.shared_id) context.shared_id = reference.shared_id;
  const url = path + '?' + new URLSearchParams(context);
  useEffect(() => {
    let controller;
    async function check() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      try {
        const row = await api(url, { signal });
        if (signal.aborted) return;
        setError('');
        setDoc(row);
        if (!row.can_propose) setEditing(false);
      } catch (err) {
        if (signal.aborted) return;
        if ([401, 403, 404].includes(err.status)) { setDoc(null); setEditing(false); }
        setError(err.message);
      }
    }
    check();
    window.addEventListener('focus', check);
    return () => { controller?.abort(); window.removeEventListener('focus', check); };
  }, [url]);
  const at = reference.offset;
  useEffect(() => { mark.current?.scrollIntoView({ block: 'center' }); }, [doc?.revision, at, editing]);
  async function propose(fields) {
    try {
      await api(path, { method: 'PUT', body: { ...context, ...fields } });
      setEditing(false);
      setSubmitted(true);
    } catch (err) {
      if ([403, 404].includes(err.status)) { setDoc(null); setEditing(false); setError(err.message); }
      throw err;
    }
  }
  if (editing && doc?.can_propose) return <DocumentEditor mode="edit" item={doc} shared
    baseVersion={reference.version} version={reference.version} save={propose} close={() => setEditing(false)} />;
  return <Modal title={reference.name + ' · v' + reference.version} wide onClose={close}>
    {error && <p className="error">{error}</p>}
    {!doc && !error && <p role="status">正在读取原文…</p>}
    {doc && <pre className="agent-text">{at == null ? doc.content : <>
      {doc.content.slice(0, at)}<mark ref={mark}>{doc.content.slice(at, at + reference.length)}</mark>
      {doc.content.slice(at + reference.length)}</>}</pre>}
    {doc && (submitted ? <p role="status">已提交审核，可在共享知识库的「我的修订」查看进度。</p>
      : doc.can_propose && <div className="modal-actions">
        <button className="btn primary" onClick={() => setEditing(true)}>发起文档修订</button>
      </div>)}
  </Modal>;
}

function SourceAction({ reference, open }) {
  if (reference.extra) return null;
  if (reference.can_read) return <button type="button" className="text-btn" onClick={open}>
    {reference.offset == null ? '查看原文' : '定位原文'}</button>;
  if (!reference.snippet) return <span className="muted small-text">无原文权限</span>;
  return <details className="citation-excerpt">
    <summary>查看片段</summary><p>{reference.snippet}</p>
  </details>;
}

export function Citations({ references, spaceId }) {
  const [selected, setSelected] = useState(null);
  if (!references?.length) return null;
  const reference = references[selected];
  return <div className="agent-citations">
    <strong>资料来源</strong>
    {references.map((ref, i) => <div className="row between" key={i}>
      <span>[{i + 1}] {ref.name} · {ref.extra ? { attachment: '临时附件', space: '空间记忆', personal: '个人记忆', tool: '工具结果' }[ref.extra]
        : '知识库 v' + ref.version + ' · 修订 ' + ref.revision}
        {ref.cited != null && !ref.cited && <small className="muted"> · 命中未引用</small>}</span>
      <SourceAction reference={ref} open={() => setSelected(i)} />
    </div>)}
    {reference?.can_read && <Original key={[spaceId, reference.shared_id, reference.version, reference.document_id, reference.revision].join('/')}
      reference={reference} spaceId={spaceId} close={() => setSelected(null)} />}
  </div>;
}
