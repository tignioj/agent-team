import React, { useEffect, useRef, useState } from 'react';
import {
  Bot, Download, FilePlus2, FileText, Files, LoaderCircle, LockKeyhole, Pencil, RefreshCw,
  Plug, Search, Trash2, Upload,
} from 'lucide-react';
import { api, Confirm, Empty, formatTime, Modal } from './ui.jsx';
import Connectors from './Connectors.jsx';
import DocumentEditor, { fileSize } from './DocumentEditor.jsx';
import FirstAnswer from './FirstAnswer.jsx';
import { coverageNotice, indexWarning } from '../shared/evidence.ts';
import './knowledge.css';

function Highlight({ text, term, offset, markRef }) {
  if (!term) return text;
  const fold = value => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const start = offset ?? fold(text).indexOf(fold(term));
  if (start < 0) return text;
  const end = start + term.length;
  return <>{text.slice(0, start)}<mark ref={markRef}>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

function Original({ item, hit, download, close }) {
  const mark = useRef(null);
  useEffect(() => { mark.current?.scrollIntoView({ block: 'center' }); }, []);
  return <Modal title={item.name} wide onClose={close}>
    <div className="row between">
      <span className="muted">文档 v{item.revision}{hit && ' · 片段 ' + hit.chunk}</span>
      {download && <a className="btn small" download href={download}><Download />下载原文</a>}
    </div>
    <pre className="kb-original"><Highlight text={item.content} term={hit?.term}
      offset={hit?.offset} markRef={mark} /></pre>
  </Modal>;
}

function SearchPanel({ url, documents, canRead, open }) {
  const [value, setValue] = useState('');
  const [mode, setMode] = useState('hybrid');
  const [request, setRequest] = useState(null);
  const [response, setResponse] = useState(null);
  const hits = response?.results;
  const [error, setError] = useState('');
  const indexed = documents.filter(item => item.status === 'ready').map(item => item.id).join(',');
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    setError('');
    setResponse(null);
    api(url + '&' + new URLSearchParams({ q: request.term, mode }), { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setResponse(result); })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [request, url, indexed, mode]);

  return <div className="kb-search">
    <form className="toolbar" onSubmit={event => {
      event.preventDefault();
      if (value.trim()) setRequest({ term: value.trim() });
    }}>
      <div className="search"><Search size={16} />
        <input type="search" aria-label="检索文档内容" placeholder="输入关键词检索文档内容"
          maxLength="80" autoFocus value={value} onChange={event => {
            setValue(event.target.value);
            setRequest(null);
            setResponse(null);
            setError('');
          }} />
      </div>
      <select aria-label="检索方式" value={mode} onChange={e => setMode(e.target.value)}>
        <option value="exact">精确匹配</option><option value="hybrid">组合检索</option>
      </select>
      <button className="btn primary" disabled={!value.trim()}>检索</button>
    </form>
    {mode === 'hybrid' && <p className="muted small-text">结合原句和词组排序，优先展示不同文档。型号和数字需完整匹配。</p>}
    {response?.index && <p role="status" className="muted small-text">{indexWarning(response.index)}{coverageNotice(response.index)}</p>}
    {response?.truncated && <p className="muted small-text">已对前 512 个候选片段排序，可添加更具体的关键词。</p>}
    {!request ? <p className="muted">检索范围为当前版本中已完成索引的可见文档。</p>
      : error ? <p className="error" role="alert">{error}</p>
      : !hits ? <p className="muted" role="status">正在检索…</p>
      : hits.length === 0 ? <Empty icon={Search} title="未找到匹配片段" description="请尝试其他关键词，或检查文档的索引状态。" />
      : <>
        <p className="muted" role="status">{hits.length === 30 ? '仅显示前 30 个匹配片段' :
          '找到 ' + hits.length + ' 个匹配片段'}</p>
        {hits.map(hit => <article key={hit.id + '-' + hit.chunk} className="kb-hit">
          <div className="row between">
            <div className="row"><FileText size={16} /><strong>{hit.name}</strong>
              <small className="muted">v{hit.revision} · 片段 {hit.chunk}</small></div>
            {canRead && <button className="text-btn" onClick={() =>
              open('read', hit, { ...hit, term: hit.match ?? request.term })}>定位原文</button>}
          </div>
          <p><Highlight text={hit.snippet} term={hit.match ?? request.term} /></p>
        </article>)}
      </>}
  </div>;
}

function Documents({ resource, context, reload, notify, base, query, tab, setTab, guided, createAgent }) {
  const [snapshot, setSnapshot] = useState(null);
  const documents = snapshot?.version === resource.version ? snapshot.documents : null;
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [modal, setModal] = useState(null);
  const shared = !!context.shared_id;
  const body = { ...context, version: resource.version };
  const editing = ['create', 'upload', 'edit'].includes(modal?.mode);
  const close = () => setModal(null);
  const download = item => resource.can_download ? '/api' + base + '/' + item.id + '/download?' + query : null;

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function load() {
      try {
        const result = await api(base + '?' + query, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setSnapshot(result);
        // A document can become source-only while a share stays pinned to the same version.
        setModal(current => {
          if (!current?.item) return current;
          if (current.version !== result.version) return current.mode === 'edit' && !shared ? current : null;
          return result.documents.some(item => item.id === current.item.id) ? current : null;
        });
        setError('');
        if (result.documents.some(item => item.status === 'queued')) timer = setTimeout(load, 1200);
      } catch (err) {
        if (controller.signal.aborted) return;
        setSnapshot(null);
        if ([403, 404].includes(err.status)) setModal(null);
        setError(err.message);
      }
    }
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [base, query, resource, refresh, shared]);

  async function open(mode, item, hit) {
    const loading = { mode: 'loading', item, version: resource.version };
    setModal(loading);
    try {
      const original = await api(base + '/' + item.id + '?' + query);
      setModal(current => current === loading ? { ...loading, mode, item: original, hit } : current);
    } catch (err) {
      setModal(current => current === loading ? null : current);
      notify(err.message, 'error');
      reload();
    }
  }

  async function change(fields) {
    const target = modal.item;
    const method = !target ? 'POST' : fields ? 'PUT' : 'DELETE';
    let result;
    try {
      result = await api(base + (target ? '/' + target.id : ''), {
        method, body: { ...context, version: modal.version, ...fields },
      });
    } catch (err) {
      if ([403, 404, 409].includes(err.status)) reload();
      throw err;
    }
    close();
    notify(result.status === 'pending' ? '已提交文档修订，等待来源空间审核' :
      fields ? '已保存文档，正在建立索引' : '已从新版本中移除文档');
    reload();
  }

  async function retry(item) {
    try {
      await api(base + '/' + item.id + '/retry', { method: 'POST', body: { ...body, revision: item.revision } });
      setRefresh(current => current + 1);
      notify('已重新提交索引任务');
    } catch (err) { notify(err.message, 'error'); }
  }

  const edit = resource.can_write && resource.can_read;
  const indexed = documents?.some(item => item.status === 'ready');
  const canStart = indexed && createAgent && tab !== 'connect';
  const guide = guided && createAgent && tab === 'docs' && documents && !error;
  const start = canStart && <button className="btn small" onClick={createAgent}>
    <Bot />用 v{resource.version} 创建问答 Agent</button>;
  return <section className="panel kb-panel">
    <div className="toolbar between">
      <div className="row kb-tabs">
        <button className="btn small ghost" aria-pressed={tab === 'docs'} onClick={() => setTab('docs')}>
          <Files />文档{documents && ' · ' + documents.length}
        </button>
        {resource.can_search && <button className="btn small ghost" aria-pressed={tab === 'search'} onClick={() => setTab('search')}>
          <Search />检索测试</button>}
        {(shared || resource.version === resource.versions[0]?.version) &&
          <button className="btn small ghost" aria-pressed={tab === 'connect'} onClick={() => setTab('connect')}>
            <Plug />{resource.can_manage_connectors ? '数据源与 MCP' : 'MCP 服务'}</button>}
      </div>
      {resource.can_write && tab !== 'connect' && <div className="row">
        <button className="btn small" onClick={() => setModal({ mode: 'create', version: resource.version })}><FilePlus2 />新建文档</button>
        <button className="btn small primary" onClick={() => setModal({ mode: 'upload', version: resource.version })}><Upload />上传文档</button>
      </div>}
    </div>
    {guide && <FirstAnswer step={indexed ? 2 : 1}>
      <p>{indexed ? '已有文档可检索。创建 Agent 后，先用文档中的词语试问。' :
        !documents.length ? '点击「新建文档」输入一段正文，或上传文本、PDF、Word 或 Excel 文件。简介不会参与检索。' :
        documents.some(item => item.status === 'queued') ? '正在建立索引，完成后即可创建问答 Agent。' :
        '尚无可检索的文档。请检查索引状态，重试或添加其他资料。'}</p>
      {start}
    </FirstAnswer>}
    {!guide && canStart && <div className="row between kb-agent-link">
      <small className="muted">{shared ? '在本空间创建，沿用此共享授权路径。' : '用当前查看的知识库版本进行问答。'}</small>{start}
    </div>}
    {tab === 'connect' ? <Connectors key={query} {...{ resource, context, reload, notify }} />
    : error ? <div className="row list-item"><p className="error" role="alert">{error}</p>
      <button className="btn small" onClick={reload}>重试</button></div>
    : !documents ? <p className="muted list-item" role="status">正在加载文档…</p>
    : tab === 'search' ? <SearchPanel url={base + '/search?' + query} documents={documents}
        canRead={resource.can_read} open={open} />
    : !documents.length ? !guide && <Empty icon={Files} title="当前版本暂无文档" description={resource.can_write ?
        '上传文本、PDF、Word 或 Excel 文件，也可以直接新建文档。' : undefined} />
    : documents.map(item => <div className="kb-doc list-item" key={item.id}>
      <span className="resource-icon"><FileText size={18} /></span>
      <div className="kb-title">
        {resource.can_read ? <button className="resource-link" onClick={() => open('read', item)}>
          <strong>{item.name}</strong></button> : <strong>{item.name}</strong>}
        <div className="muted small-text">v{item.revision} · {fileSize(item.size)} · {formatTime(item.created_at)}
          {!!item.imported && <span> · 数据源同步</span>}
          {item.scope === 'local' && <span> · <LockKeyhole size={12} /> 仅本空间</span>}</div>
      </div>
      <div className="row kb-status">
        {item.status === 'ready' ? <span className="badge green">已索引 · {item.chunk_count} 个片段</span>
          : item.status === 'queued' ? <span className="badge orange"><LoaderCircle size={13} className="spin" />正在索引</span>
          : <><span className="badge red">索引失败</span>
            {resource.can_retry && <button className="text-btn" onClick={() => retry(item)}>
              <RefreshCw size={13} />重试</button>}</>}
      </div>
      {(resource.can_download || (edit && !item.imported)) && <div className="row kb-actions">
        {resource.can_download && <a className="icon-btn" href={download(item)} download title="下载原文"
          aria-label={'下载 ' + item.name}><Download size={16} /></a>}
        {edit && !item.imported && <>
          <button className="icon-btn" title={shared ? '提交修订' : '编辑文档'} aria-label={'编辑 ' + item.name}
            onClick={() => open('edit', item)}><Pencil size={16} /></button>
          <button className="icon-btn" title={shared ? '申请移除' : '移除文档'} aria-label={'移除 ' + item.name}
            onClick={() => setModal({ mode: 'delete', item, version: resource.version })}><Trash2 size={16} /></button>
        </>}
      </div>}
      {item.status === 'failed' && item.error && <small className="red-text">{item.error}</small>}
    </div>)}
    {modal?.mode === 'loading' && <Modal title="读取文档" onClose={close}><p role="status">正在读取原文…</p></Modal>}
    {modal?.mode === 'read' && modal.version === resource.version &&
      <Original item={modal.item} hit={modal.hit} download={download(modal.item)} close={close} />}
    {editing && <DocumentEditor mode={modal.mode} item={modal.item} shared={shared}
      baseVersion={modal.version} version={resource.version} reload={reload}
      latestPath={modal.item && base + '/' + modal.item.id + '?' + query}
      rebase={item => setModal({ ...modal, item, version: resource.version })}
      canManage={resource.can_manage} save={change} close={close} />}
    {modal?.mode === 'delete' && <Confirm title={shared ? '申请移除文档' : '移除文档'}
      message={'确定移除「' + modal.item.name + '」吗？' + (shared ? '来源空间审核并发布新版本后生效。' :
        modal.item.scope === 'local' ? '历史版本会保留此文档。' :
        '历史版本和已发布的共享版本仍会保留此文档。如需立即停止共享，所有者可将文档改为「仅本空间」。')}
      confirmLabel={shared ? '提交审核' : '移除'} onClose={close} onConfirm={() => change()} />}
  </section>;
}

export default function Knowledge(props) {
  const { resource, context } = props;
  const [tab, setTab] = useState(props.initialTab === 'connect' && resource.can_manage_connectors ? 'connect' : 'docs');
  const base = '/resources/' + resource.id + '/documents';
  const query = new URLSearchParams({ ...context, version: resource.version }).toString();
  // A local KB revision does not invalidate an in-memory draft. A changed
  // publication or permission boundary must discard previously visible text.
  const key = [base, context.shared_id && query, resource.grant_id, resource.can_manage, resource.can_write,
    resource.can_read, resource.can_search, resource.can_download, resource.can_manage_connectors].join('|');
  return <Documents key={key} base={base} query={query} tab={tab} setTab={setTab} {...props} />;
}
