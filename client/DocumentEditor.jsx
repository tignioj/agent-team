import React, { useEffect, useState } from 'react';
import { Upload } from 'lucide-react';
import { api, Confirm, Modal } from './ui.jsx';

import { extractText, supportedFiles, maxBytes, textDocument } from './files.js';

export function fileSize(bytes) {
  return bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KB';
}

function VersionNotice({ item, baseVersion, version, latestPath, onContinue, reload }) {
  const [latest, setLatest] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!item) return;
    const controller = new AbortController();
    setError('');
    api(latestPath, { signal: controller.signal }).then(row => {
      if (!controller.signal.aborted) setLatest(row);
    }).catch(err => {
      if (controller.signal.aborted) return;
      setError(err.status === 404 ? '此文档已移除。请复制需要保留的草稿，再关闭编辑器。' : err.message);
      if (err.status === 403) reload();
    });
    return () => controller.abort();
  }, [item, latestPath, reload, attempt]);
  const changed = latest && item.revision !== latest.revision;
  return <div className="kb-conflict" role="status">
    <strong>知识库已从 v{baseVersion} 更新到 v{version}，你的草稿已保留。</strong>
    {error ? <p className="error">{error} <button className="text-btn" type="button"
      onClick={() => setAttempt(n => n + 1)}>重新核对</button></p> : item && !latest ? <p>正在核对文档修订…</p> : <>
      {changed ? <>
        <p>同一篇文档也有改动。请对照下面的内容，手动合并到草稿中，再确认基准版本。</p>
        <details open><summary>最新修订 {latest.revision} · {latest.name} · {latest.scope === 'local' ? '仅本空间' : '跟随授权'}</summary>
          <pre>{latest.content}</pre></details>
        <details><summary>原修订 {item.revision} · {item.name}</summary><pre>{item.content}</pre></details>
      </> : <p>{item ? '当前文档未被修改。' : ''}确认后可继续编辑，保存时仍会检查版本。</p>}
      <button type="button" className="btn small" onClick={() => onContinue(latest)}>
        {changed ? '已核对，以' : '以'} v{version} 继续编辑</button>
    </>}
  </div>;
}

export default function DocumentEditor({ mode, item, shared, canManage, save, close,
  baseVersion, version, latestPath, rebase, reload }) {
  const [name, setName] = useState(item?.name ?? '');
  const [content, setContent] = useState(item?.content ?? '');
  const [scope, setScope] = useState(item?.scope ?? 'shared');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState('');
  const [discard, setDiscard] = useState(false);
  const outdated = baseVersion !== version;
  const dirty = name !== (item?.name ?? '') || content !== (item?.content ?? '') || scope !== (item?.scope ?? 'shared');
  useEffect(() => {
    if (!dirty) return;
    const warn = event => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  function cancel() {
    if (busy) return;
    if (dirty) setDiscard(true);
    else close();
  }
  function acceptBase(latest) {
    if (latest) {
      if (name === item.name) setName(latest.name);
      // Do not accidentally undo someone else's scope change while merging text.
      if (latest.scope !== item.scope) setScope(latest.scope);
    }
    setError('');
    rebase(latest);
  }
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
      const result = await extractText(selected);
      if (!item) setName(result.name);
      setContent(result.content);
      setFile(selected.name);
    } catch (err) {
      setError(err.message);
    } finally { setBusy(false); }
  }

  async function submit(event) {
    event.preventDefault();
    if (busy || !ready || outdated) return;
    let filename = name.trim();
    if (!filename || !content.trim()) return setError('请填写文档名称和正文');
    if (!filename.includes('.')) filename += '.txt';
    if (!textDocument.test(filename)) return setError('文件名须以 .txt、.md 或 .markdown 结尾');
    if (filename.length > 120) return setError('含扩展名的文件名最多 120 个字符');
    if (size > maxBytes) return setError('正文不能超过 512 KB');
    setBusy(true);
    setError('');
    try {
      await save({ name: filename, content, scope, revision: item?.revision });
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return <Modal title={title} wide onClose={cancel}>
    <form onSubmit={submit}>
      <div className="stack">
        {outdated && <VersionNotice key={version} {...{ item, baseVersion, version, latestPath, reload }}
          onContinue={acceptBase} />}
        {mode !== 'create' && <label className="kb-file">
          <Upload size={19} />
          <span><strong>{item || file ? '选择文件替换正文' : '选择文件或拖到此处'}</strong>
            <small>{file || 'TXT、Markdown、CSV、TSV · 512 KB 内，PDF、DOCX、XLSX · 12 MB 内'}</small></span>
          <input type="file" accept={supportedFiles} aria-label="选择文档文件"
            onChange={readFile} disabled={busy} />
        </label>}
        {mode !== 'create' && <p className="muted small-text">文件在浏览器中提取为文字，确认后只上传正文。请核对表格、日期和分页，扫描件需要先识别文字。</p>}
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
        {error && !outdated && <p className="error" role="alert">{error}</p>}
      </div>
      <div className="modal-actions">
        <button type="button" className="btn" disabled={busy} onClick={cancel}>取消</button>
        <button className="btn primary" disabled={busy || !ready || outdated}>
          {busy ? '处理中…' : shared ? '提交审核' : item ? '保存新版本' : title}
        </button>
      </div>
    </form>
    {discard && <Confirm title="放弃未保存的草稿" message="草稿仅保留在当前编辑器中，关闭后将无法恢复。"
      confirmLabel="放弃草稿" onClose={() => setDiscard(false)} onConfirm={close} />}
  </Modal>;
}
