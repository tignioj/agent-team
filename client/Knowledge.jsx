import React, { useEffect, useRef, useState } from 'react';
import {
  Download, FilePlus2, FileText, Files, LoaderCircle, LockKeyhole, Pencil, RefreshCw,
  Plug, Search, Trash2, Upload,
} from 'lucide-react';
import { api, Confirm, Empty, formatTime, Modal } from './ui.jsx';
import Connectors from './Connectors.jsx';
import './knowledge.css';

const maxBytes = 512 * 1024;
const supported = /^.+\.(txt|md|markdown)$/i;

function fileSize(bytes) {
  return bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KB';
}

function Editor({ mode, item, shared, canManage, save, close }) {
  const [name, setName] = useState(item?.name ?? '');
  const [content, setContent] = useState(item?.content ?? '');
  const [scope, setScope] = useState(item?.scope ?? 'shared');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState('');
  const size = new TextEncoder().encode(content).length;
  const title = item ? '编辑文档' : mode === 'upload' ? '上传文档' : '新建文档';
  const ready = mode !== 'upload' || !!file;

  async function readFile(event) {
    const selected = event.target.files[0];
    if (!selected) return;
    event.target.value = '';
    setError('');
    setBusy(true);
    try {
      if (!supported.test(selected.name)) throw new Error('请选择 TXT 或 Markdown 文件');
      if (selected.size > maxBytes) throw new Error('文件不能超过 512 KB');
      const bytes = await selected.arrayBuffer();
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      if (!text.trim() || text.includes('\0')) throw new Error('请选择有正文的文本文件');
      if (!item) setName(selected.name);
      setContent(text);
      setFile(selected.name);
    } catch (err) {
      setError(err instanceof TypeError ? '无法解码文件，请另存为 UTF-8 后重试' : err.message);
    } finally { setBusy(false); }
  }

  async function submit(event) {
    event.preventDefault();
    if (busy || !ready) return;
    let filename = name.trim();
    if (!filename || !content.trim()) return setError('请填写文档名称和正文');
    if (!filename.includes('.')) filename += '.txt';
    if (!supported.test(filename)) return setError('文件名须以 .txt、.md 或 .markdown 结尾');
    if (filename.length > 120) return setError('含扩展名的文件名最多 120 个字符');
    if (size > maxBytes) return setError('正文不能超过 512 KB');
    setBusy(true);
    setError('');
    try {
      await save({ name: filename, content, scope });
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return <Modal title={title} wide onClose={() => !busy && close()}>
    <form onSubmit={submit}>
      <div className="stack">
        {mode !== 'create' && <label className="kb-file">
          <Upload size={19} />
          <span><strong>{item || file ? '选择文件替换正文' : '选择文件或拖到此处'}</strong>
            <small>{file || 'TXT 或 Markdown · UTF-8 · 最大 512 KB'}</small></span>
          <input type="file" accept=".txt,.md,.markdown" aria-label="选择文档文件"
            onChange={readFile} disabled={busy} />
        </label>}
        {ready && <>
          <div className={canManage ? 'form-grid' : undefined}>
            <label className="field">文档名称
              <input required autoFocus={mode === 'create'} maxLength="120" value={name}
                onChange={event => setName(event.target.value)} placeholder="例如，产品手册.md" />
            </label>
            {canManage && <label className="field">可见范围
              <select value={scope} onChange={event => setScope(event.target.value)}>
                <option value="shared">跟随知识库授权</option>
                <option value="local">仅本空间</option>
              </select>
            </label>}
          </div>
          {canManage && item && item.scope !== scope && <p className="muted small-text">
            {scope === 'local' ? '保存后，已发布的共享版本也会立即隐藏这份文档。' :
              '重新发布知识库版本后，获授权的空间可以访问这份文档。'}
          </p>}
          <label className="field">
            <span className="row between">文档正文<small className={size > maxBytes ? 'red-text' : 'muted'}>
              {fileSize(size)} / 512 KB</small></span>
            <textarea required rows="10" aria-label="文档正文" value={content} placeholder="输入纯文本或 Markdown 内容"
              onChange={event => setContent(event.target.value)} />
          </label>
        </>}
        {shared && <p className="muted">来源空间审核并发布新版本后，共享文档才会更新。</p>}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
      <div className="modal-actions">
        <button type="button" className="btn" disabled={busy} onClick={close}>取消</button>
        <button className="btn primary" disabled={busy || !ready}>
          {busy ? '处理中…' : shared ? '提交审核' : item ? '保存新版本' : title}
        </button>
      </div>
    </form>
  </Modal>;
}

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
  const [request, setRequest] = useState(null);
  const [hits, setHits] = useState(null);
  const [error, setError] = useState('');
  const indexed = documents.filter(item => item.status === 'ready').map(item => item.id).join(',');
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    setError('');
    setHits(null);
    api(url + '&' + new URLSearchParams({ q: request.term }), { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setHits(result.results); })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [request, url, indexed]);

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
            setHits(null);
            setError('');
          }} />
      </div>
      <button className="btn primary" disabled={!value.trim()}>检索</button>
    </form>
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
              open('read', hit, { ...hit, term: request.term })}>定位原文</button>}
          </div>
          <p><Highlight text={hit.snippet} term={request.term} /></p>
        </article>)}
      </>}
  </div>;
}

function Documents({ resource, context, reload, notify, base, query, tab, setTab }) {
  const [documents, setDocuments] = useState(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [modal, setModal] = useState(null);
  const shared = !!context.shared_id;
  const body = { ...context, version: resource.version };
  const close = () => setModal(null);
  const download = item => resource.can_download ? '/api' + base + '/' + item.id + '/download?' + query : null;

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function load() {
      try {
        const result = await api(base + '?' + query, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setDocuments(result.documents);
        // A document can become source-only while a share stays pinned to the same version.
        setModal(current => current?.item && !result.documents.some(item => item.id === current.item.id)
          ? null : current);
        setError('');
        if (result.documents.some(item => item.status === 'queued')) timer = setTimeout(load, 1200);
      } catch (err) {
        if (controller.signal.aborted) return;
        setDocuments(null);
        if ([403, 404].includes(err.status)) setModal(null);
        setError(err.message);
      }
    }
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [base, query, resource, refresh]);

  async function open(mode, item, hit) {
    const loading = { mode: 'loading', item };
    setModal(loading);
    try {
      const original = await api(base + '/' + item.id + '?' + query);
      setModal(current => current === loading ? { mode, item: original, hit } : current);
    } catch (err) {
      setModal(current => current === loading ? null : current);
      notify(err.message, 'error');
      reload();
    }
  }

  async function change(fields) {
    const target = modal.item;
    const method = !target ? 'POST' : fields ? 'PUT' : 'DELETE';
    const result = await api(base + (target ? '/' + target.id : ''), { method, body: { ...body, ...fields } });
    close();
    notify(result.status === 'pending' ? '已提交文档修订，等待来源空间审核' :
      fields ? '已保存文档，正在建立索引' : '已从新版本中移除文档');
    reload();
  }

  async function retry(item) {
    try {
      await api(base + '/' + item.id + '/retry', { method: 'POST', body });
      setRefresh(current => current + 1);
      notify('已重新提交索引任务');
    } catch (err) { notify(err.message, 'error'); }
  }

  const edit = resource.can_write && resource.can_read;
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
            <Plug />{resource.can_manage ? '数据源与 MCP' : 'MCP 服务'}</button>}
      </div>
      {resource.can_write && tab !== 'connect' && <div className="row">
        <button className="btn small" onClick={() => setModal({ mode: 'create' })}><FilePlus2 />新建文档</button>
        <button className="btn small primary" onClick={() => setModal({ mode: 'upload' })}><Upload />上传文档</button>
      </div>}
    </div>
    {tab === 'connect' ? <Connectors {...{ resource, context, reload, notify }} />
    : error ? <div className="row list-item"><p className="error" role="alert">{error}</p>
      <button className="btn small" onClick={reload}>重试</button></div>
    : !documents ? <p className="muted list-item" role="status">正在加载文档…</p>
    : tab === 'search' ? <SearchPanel url={base + '/search?' + query} documents={documents}
        canRead={resource.can_read} open={open} />
    : !documents.length ? <Empty icon={Files} title="当前版本暂无文档" description={resource.can_write ?
        '上传 TXT 或 Markdown 文件，也可以直接新建文档。' : undefined} />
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
            {!shared && resource.can_write && <button className="text-btn" onClick={() => retry(item)}>
              <RefreshCw size={13} />重试</button>}</>}
      </div>
      {(resource.can_download || (edit && !item.imported)) && <div className="row kb-actions">
        {resource.can_download && <a className="icon-btn" href={download(item)} download title="下载原文"
          aria-label={'下载 ' + item.name}><Download size={16} /></a>}
        {edit && !item.imported && <>
          <button className="icon-btn" title={shared ? '提交修订' : '编辑文档'} aria-label={'编辑 ' + item.name}
            onClick={() => open('edit', item)}><Pencil size={16} /></button>
          <button className="icon-btn" title={shared ? '申请移除' : '移除文档'} aria-label={'移除 ' + item.name}
            onClick={() => setModal({ mode: 'delete', item })}><Trash2 size={16} /></button>
        </>}
      </div>}
      {item.status === 'failed' && item.error && <small className="red-text">{item.error}</small>}
    </div>)}
    {modal?.mode === 'loading' && <Modal title="读取文档" onClose={close}><p role="status">正在读取原文…</p></Modal>}
    {modal?.mode === 'read' && <Original item={modal.item} hit={modal.hit} download={download(modal.item)} close={close} />}
    {['create', 'upload', 'edit'].includes(modal?.mode) && <Editor {...modal} shared={shared}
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
  const [tab, setTab] = useState('docs');
  const base = '/resources/' + resource.id + '/documents';
  const query = new URLSearchParams({ ...context, version: resource.version }).toString();
  const key = [base, query, resource.grant_id, resource.can_manage, resource.can_write,
    resource.can_read, resource.can_search, resource.can_download].join('|');
  return <Documents key={key} base={base} query={query} tab={tab} setTab={setTab} {...props} />;
}
