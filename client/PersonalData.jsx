import React, { useEffect, useState } from 'react';
import { api, Confirm, formatTime, Modal } from './ui.jsx';

export default function PersonalData({ close }) {
  const [records, setRecords] = useState(null);
  const [pages, setPages] = useState([]);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [remove, setRemove] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    setError(''); setRecords(null);
    api('/me/agent-data' + (pages.length ? '?after=' + encodeURIComponent(pages.at(-1)) : ''),
      { signal: controller.signal }).then(items => {
      if (!controller.signal.aborted) setRecords(items);
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [pages, revision]);
  async function erase() {
    const path = remove.kind === 'memory' ? '/me/agent-memories/' : '/conversations/';
    await api(path + remove.id, { method: 'DELETE', body: { version: remove.version } });
    if (records.items.length === 1 && pages.length) setPages(pages.slice(0,-1));
    setRevision(value => value+1);
  }
  return <Modal title="个人对话与记忆" onClose={close}>
    <p className="muted">这里列出你保存的对话和个人记忆，包括旧版 Agent 和已退出空间中的记录。仅显示你填写的名称，正文仍受原权限限制。</p>
    {error ? <p role="alert" className="error">{error}</p> : !records ? <p role="status">正在加载…</p> : <>
      {!records.items.length && <p>暂无个人记录</p>}
      {records.items.map(row => <div className="list-item row between" key={row.id}>
        <div><strong>{row.title}</strong><div className="muted small-text">{row.kind === 'memory' ? '个人记忆 · v' + row.version
          : 'Agent v' + row.agent_version + ' · ' + (row.version-1) + ' 轮 · ' + formatTime(row.updated_at)}</div></div>
        <button className="btn small red-text" aria-label={'删除 ' + row.title} onClick={() => setRemove(row)}>删除</button>
      </div>)}
      {(!!pages.length || records.next) && <div className="toolbar">
        <button className="btn small" disabled={!pages.length} onClick={() => setPages(pages.slice(0,-1))}>上一页</button>
        <button className="btn small" disabled={!records.next} onClick={() => setPages([...pages, records.next])}>下一页</button>
      </div>}
    </>}
    {remove && <Confirm title={'删除「' + remove.title + '」'} confirmLabel="确认删除" onClose={() => setRemove(null)}
      message={remove.kind === 'memory' ? '删除后，使用这条记忆的对话内容会从相关轮次起隐藏。需要清除对话正文时，请单独删除对话。'
        : '将删除这个对话及全部问答，已产生的运行用量和审计记录会保留。'} onConfirm={erase} />}
  </Modal>;
}
