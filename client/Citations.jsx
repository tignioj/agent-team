import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, Modal } from './ui.jsx';
import DocumentEditor from './DocumentEditor.jsx';
import Report from './Report.jsx';
import './agents.css';

function Original({ reference, spaceId, close, onInspect }) {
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
    const view = {};
    async function check() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      try {
        const row = await api(url, { signal, view });
        if (signal.aborted) return;
        if (row.revision !== reference.revision) {
          setDoc(null);
          setError('原文修订已变化，请重新打开引用。');
          return;
        }
        setError('');
        setDoc(row);
        if (!row.can_propose) setEditing(false);
      } catch (err) {
        if (signal.aborted) return;
        view.current = null;
        if ([401, 403, 404].includes(err.status)) { setDoc(null); setEditing(false); }
        setError(err.message);
      }
    }
    const refresh = () => { if (!document.hidden) check(); };
    refresh();
    const timer = setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      controller?.abort();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [url, reference.revision]);
  const at = reference.offset;
  useEffect(() => {
    if (doc && !error && reference.cited) onInspect?.(reference);
  }, [doc, error, reference, onInspect]);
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

function SourceAction({ reference, open, onInspect }) {
  if (reference.extra) return null;
  if (reference.can_read) return <button type="button" className="text-btn" onClick={open}>
    {reference.offset == null ? '查看原文' : '定位原文'}</button>;
  if (!reference.snippet) return <span className="muted small-text">无原文权限</span>;
  return <details className="citation-excerpt" onToggle={e => {
    if (e.currentTarget.open && reference.cited) onInspect?.(reference);
  }}>
    <summary>查看片段</summary><p>{reference.snippet}</p>
  </details>;
}

function identity(spaceId, ref) {
  return [spaceId, ref.kb_id, ref.shared_id, ref.version, ref.document_id, ref.revision, ref.offset, ref.length,
    ref.can_read ? 'read' : 'search'].join('/');
}

// The Markdown supplies only the displayed number. Access and targets always
// come from the authorized, ordered references returned with this answer.
export function CitedReport({ content, references, spaceId, children, check, onInspect }) {
  const [selected, setSelected] = useState(null);
  const links = useMemo(() => references?.map(ref => ref.extra || ref.cited === false || (!ref.can_read && !ref.snippet)
    ? null : { name: ref.name, open: () => setSelected(identity(spaceId, ref)) }), [references, spaceId]);
  const reference = selected && references?.find(ref => identity(spaceId, ref) === selected);
  useEffect(() => {
    if (selected && !reference) setSelected(null);
  }, [selected, reference]);
  useEffect(() => {
    if (reference?.cited && !reference.can_read && reference.snippet) onInspect?.(reference);
  }, [reference, onInspect]);
  const close = () => setSelected(null);
  return <>
    {content != null && <Report content={content} links={links} check={check} />}
    {children}
    {!!references?.length && <div className="agent-citations">
      <strong>资料来源</strong>
      {references.map((ref, i) => <div className="row between" key={i}>
        <span>[{i + 1}] {ref.name} · {ref.extra ? { attachment: '临时附件', space: '空间记忆', personal: '个人记忆', tool: '工具结果' }[ref.extra]
          : '知识库 v' + ref.version + ' · 修订 ' + ref.revision}
          {ref.cited != null && !ref.cited && <small className="muted"> · 命中未引用</small>}</span>
        <SourceAction reference={ref} open={() => setSelected(identity(spaceId, ref))} onInspect={onInspect} />
      </div>)}
    </div>}
    {reference?.can_read ? <Original key={selected} {...{ reference, spaceId, close, onInspect }} />
      : reference?.snippet && <Modal title={'引用片段 · ' + reference.name} onClose={close}>
        <p className="muted small-text">知识库 v{reference.version} · 修订 {reference.revision} · 仅允许查看检索片段</p>
        <pre className="agent-text">{reference.snippet}</pre>
      </Modal>}
  </>;
}

export function Citations({ references, spaceId }) {
  return <CitedReport {...{ references, spaceId }} />;
}
