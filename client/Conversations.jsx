import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BookMarked, Paperclip, Plus, Trash2 } from 'lucide-react';
import { api, Confirm, Form, formatTime, Modal } from './ui.jsx';
import { extractText, supportedFiles } from './files.js';
import { CitedReport } from './Citations.jsx';
import RetrievalDetails from './RetrievalDetails.jsx';
import { useWorkspaceData } from './workspace-data.js';

function Memories({ path, view, owner, selected, select, needsSelection, close, changed }) {
  const { data: rows, error, reload } = view;
  const [edit, setEdit] = useState(null);
  const [remove, setRemove] = useState(null);
  function saved() {
    changed();
    setEdit(null);
  }
  const outage = error && (!view.status || view.status >= 500);
  const stale = edit?.id && !outage && !rows?.some(row => row.id === edit.id && row.editable && row.version === edit.version);
  return <Modal title="管理记忆" onClose={close}>
    {error && <p className="error">{error} <button className="text-btn" onClick={reload}>重试</button></p>}
    {stale ? <p className="error">这条记忆已更新或无法核对，请重新选择。
      <button className="text-btn" onClick={() => setEdit(null)}>返回列表</button></p>
    : edit ? <Form submitLabel="保存记忆" disabled={!!error} onCancel={() => setEdit(null)} onSave={async values => {
      await api(path + (edit.id ? '/' + edit.id : ''), { method: edit.id ? 'PUT' : 'POST',
        body: { ...values, version: edit.version } });
      saved();
    }}>
      <label className="field">记忆名称<input required maxLength={60} name="title" defaultValue={edit.title} /></label>
      {!edit.id && owner && <label className="field">可见范围<select name="scope">
        <option value="personal">仅自己</option><option value="space">本空间全体成员</option>
      </select></label>}
      {!owner && !edit.id && <input type="hidden" name="scope" value="personal" />}
      <label className="field">记忆内容<textarea required maxLength={1000} name="content" defaultValue={edit.content} rows={5} /></label>
      <p className="muted small-text">请勿填写密钥等敏感信息。{edit.id && '修改后，使用过旧内容的对话将从相关轮次起隐藏。'}</p>
    </Form> : <div className="stack">
      <p className="muted small-text">手动选择本次使用的记忆，最多 3 条。空间记忆由所有者维护，所有成员可见。</p>
      {needsSelection && !error && <p className="error">部分记忆已失效，请按当前列表重新选择。</p>}
      {rows?.map(note => {
        const chosen = selected.some(n => n.id === note.id && n.version === note.version);
        return <div className="memory-row" key={note.id}>
          <div className="row between">
            <label className="row"><input type="checkbox" checked={chosen} disabled={!chosen && selected.length >= 3}
              onChange={() => select([...selected.filter(n => n.id !== note.id),
                ...(!chosen ? [{ id: note.id, version: note.version }] : [])])} />
              {note.title} · {note.scope === 'space' ? '空间' : '个人'}</label>
            {note.editable && <div className="row"><button className="text-btn" onClick={() => setEdit(note)}>编辑</button>
              <button className="text-btn red-text" onClick={() => setRemove(note)}>移除</button></div>}
          </div>
          <p className="muted small-text">{note.content}</p>
        </div>;
      })}
      {rows && !rows.length && <p>尚未添加记忆。</p>}
      <div className="row between">
        <button className="btn" onClick={() => setEdit({})}><Plus />添加记忆</button>
        <button className="btn primary" onClick={close}>完成选择</button>
      </div>
    </div>}
    {remove && <Confirm title="移除记忆" message="使用过此记忆的历史对话会从相关轮次起隐藏。确定移除？"
      confirmLabel="移除" onClose={() => setRemove(null)} onConfirm={async () => {
        await api(path + '/' + remove.id, { method: 'DELETE', body: { version: remove.version } });
        saved();
      }} />}
  </Modal>;
}

function Turns({ thread, spaceId, reuse, model, onInspect }) {
  const log = useRef(null);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [thread.id, thread.version]);
  return <div className="conversation-log" ref={log} aria-label="对话记录" role="log" tabIndex={0}>
    {!thread.turns.length && <p className="muted">此对话尚无记录。</p>}
    {thread.turns.map((turn, i) => turn.restricted ?
      <p className="muted" key={turn.ordinal}>第 {turn.ordinal} 轮因资料或记忆权限变化已隐藏。</p>
      : <details className="turn" key={turn.ordinal} open={i === thread.turns.length - 1}>
        <summary>第 {turn.ordinal} 轮 · {turn.question || turn.keywords}</summary>
        <div className="row between"><small className="muted">{formatTime(turn.created_at)}</small>
          <button type="button" className="text-btn" onClick={() => reuse(turn)}>复用提问</button></div>
        {turn.warnings.map(w => <p className="muted" key={w}>{w}</p>)}
        <RetrievalDetails result={turn} reuse={keywords => reuse({ ...turn, keywords })} />
        <CitedReport content={turn.answer} references={turn.references} spaceId={spaceId} check={model} onInspect={onInspect} />
      </details>)}
  </div>;
}

export function useConversation({ resource, context, space, ready, busy, reset, reuse, onInspect }) {
  const root = '/resources/' + resource.id + '/conversations';
  const query = '?' + new URLSearchParams(context);
  const [key, setKey] = useState('');
  const [sentVersion, setSentVersion] = useState(0);
  const [dialog, setDialog] = useState('');
  const [selected, setSelected] = useState([]);
  const [file, setFile] = useState(null);
  const [tool, setTool] = useState(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const notes = '/spaces/' + context.space_id + '/agent-memories';
  const list = useWorkspaceData(ready && root + query);
  const detail = useWorkspaceData(ready && key && root + '/' + key + query);
  const memories = useWorkspaceData(ready && (dialog === 'memory' || !!selected.length) && notes);
  const loadError = detail.error || list.error;
  const thread = [401, 403, 404].includes(list.status) ? null : detail.data;
  const listed = list.data?.find(row => row.id === key);
  const waiting = key && (!thread || thread.version < Math.max(sentVersion, listed?.version ?? 0));
  const { reload: reloadThread } = detail;
  useEffect(() => {
    if (thread && listed?.version > thread.version) reloadThread();
  }, [thread?.version, listed?.version, reloadThread]);
  const active = selected.filter(ref => memories.data?.some(m => m.id === ref.id && m.version === ref.version));
  const stale = active.length !== selected.length;
  const request = useRef(0);
  const change = id => {
    request.current++;
    setKey(id); setSentVersion(0); setReading(false); setFile(null); setTool(null); setSelected([]); setError(''); reset();
  };
  function refresh() {
    list.reload();
    if (key) detail.reload();
    if (dialog === 'memory' || selected.length) memories.reload();
  }
  useEffect(() => {
    if (!ready) {
      request.current++;
      setSelected([]); setFile(null); setTool(null); setReading(false); setKey(''); setDialog(''); setSentVersion(0);
    }
  }, [ready]);
  async function read(event) {
    const input = event.target.files[0];
    if (!input) return;
    event.target.value = '';
    const ticket = ++request.current;
    setReading(true); setError(''); setFile(null);
    try {
      const { name, content } = await extractText(input, 16384);
      if (request.current === ticket) setFile({ name, content });
    } catch (err) { if (request.current === ticket) setError(err.message); }
    finally { if (request.current === ticket) setReading(false); }
  }
  const privateRun = !!(key || file || selected.length || tool || reading);
  // The model checkbox is scoped to this exact payload, including the file
  // instance and validated history. A 304 keeps the same thread object.
  const payload = useMemo(() => ({
    ...(key && thread && { conversation: { id: key, version: thread.version } }),
    ...(file && { attachment: file }),
    ...(tool && { tool_result: tool.id }),
    ...(selected.length && !stale && { memory_refs: selected }),
  }), [key, thread, file, tool, selected, stale]);
  const panel = <section className="conversation stack">
    <div className="row conversation-bar">
      <select aria-label="选择个人对话" disabled={busy || reading} value={key} onChange={e => change(e.target.value)}>
        <option value="">临时问答 · 不保存历史</option>
        {key && !listed && <option disabled value={key}>{loadError ? '原对话暂不可用' : '正在核对对话…'}</option>}
        {list.data?.map(row => <option key={row.id} value={row.id}>{row.title} · {row.version - 1} 轮</option>)}
      </select>
      <button className="btn small" disabled={busy || reading} onClick={() => setDialog('new')}><Plus />新建对话</button>
      {thread && <button className="icon-btn red-text" disabled={busy || waiting} aria-label="删除对话"
        onClick={() => setDialog({ remove: thread.id, version: thread.version })}><Trash2 size={16} /></button>}
      <button className="btn small" disabled={busy || !!tool} onClick={() => setDialog('memory')}><BookMarked />记忆{selected.length ? ' · ' + selected.length : ''}</button>
      <label className="btn small conversation-file"><Paperclip />{reading ? '正在提取' : '临时附件'}
        <input aria-label="添加临时附件" type="file" disabled={busy || reading || !!tool} accept={supportedFiles} onChange={read} />
      </label>
    </div>
    {loadError && <p className="error">{loadError} <button className="text-btn" onClick={refresh}>重新加载对话</button>
      {key && <button className="text-btn" onClick={() => change('')}>返回临时问答</button>}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {tool && <div className="row">工具结果 · {tool.name}
      <button className="text-btn" disabled={busy} onClick={() => setTool(null)}>移除结果</button></div>}
    {thread && <Turns thread={thread} spaceId={context.space_id} reuse={reuse}
      model={resource.agent?.engine === 'model'} onInspect={onInspect} />}
    {thread?.blocked && <p className="error">此对话的历史资料已失效，请新建对话。</p>}
    {file && <details><summary>{file.name} · 核对附件</summary><pre className="agent-text">{file.content}</pre>
      <button className="text-btn" disabled={busy} onClick={() => setFile(null)}>移除附件</button></details>}
    {!!selected.length && <div className="row">{stale
      ? <span className="error">所选记忆已更新或不可用，请重新选择或清空后再运行。</span>
      : '本次记忆 · ' + active.map(n => memories.data.find(m => m.id === n.id).title).join('、')}
      <button className="text-btn" disabled={busy} onClick={() => setSelected([])}>清空选择</button></div>}
    {privateRun && <p className="muted small-text">仅预览，附件和所选记忆本轮有效。{key &&
      (resource.agent.engine === 'model' ? '模型会接收最近 4 轮的有限上下文。' : '输入「继续」可沿用上一轮关键词。')}
      {key && '每个对话最多保存 40 轮。'}</p>}
    {dialog === 'new' && <Modal title="新建个人对话" onClose={() => setDialog('')}>
      <Form submitLabel="创建对话" onCancel={() => setDialog('')} onSave={async values => {
        const row = await api(root, { method: 'POST', body: { ...context, ...values, version: resource.version } });
        change(row.id); list.reload(); setDialog('');
      }}>
        <label className="field">对话名称<input name="title" required maxLength={60} autoFocus /></label>
        <p className="muted">提问、回答和引用将保存在服务器中，仅你能在当前 Agent 版本查看。回答可能包含附件或记忆中的文字。</p>
      </Form>
    </Modal>}
    {dialog === 'memory' && <Memories path={notes} view={memories} selected={active} needsSelection={stale}
      select={setSelected} owner={space.role === 'owner'} close={() => setDialog('')} changed={refresh} />}
    {dialog.remove === key && <Confirm title="删除对话" message="删除全部问答记录，已计入的运行用量将保留。"
      onClose={() => setDialog('')} confirmLabel="删除" onConfirm={async () => {
        await api('/conversations/' + key, { method: 'DELETE', body: { version: dialog.version } });
        change(''); list.reload();
      }} />}
  </section>;
  return { panel, privateRun, refresh, useTool: setTool, payload, disabled: !!(reading || waiting || thread?.blocked || stale),
    sent(conversation) {
      setSelected([]); setFile(null); setTool(null);
      if (key) {
        setSentVersion(conversation.version);
        refresh();
      }
    } };
}
