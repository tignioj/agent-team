import React, { useState } from 'react';
import { History } from 'lucide-react';
import { formatTime } from './ui.jsx';
import { useWorkspaceData } from './workspace-data.js';
import { returnCategories } from '../shared/task-state.ts';

const labels = {
  create: '创建并分派', submit: '提交核实结果', replan: '重新编排', assign: '调整分工',
  return: '退回重做', approve: '验收通过', cancel: '取消任务',
};
export const failures = { failed: '执行失败', stopped: '已停止', interrupted: '服务中断' };

function description(row) {
  const step = n => '第 ' + n + ' 步';
  if (row.kind === 'failed') return step(row.step + 1) + failures[row.reason];
  if (row.kind === 'return' && row.return_category) return labels.return + ' · ' + returnCategories[row.return_category];
  if (row.kind === 'start') return '开始' + step(row.step + 1);
  if (row.kind === 'advance' || row.kind === 'ready') {
    return step(row.step) + '完成' + (row.kind === 'ready' ? '，送交验收' : '');
  }
  const plan = row.planned ? row.planned + ' 步' : '人工核实';
  return labels[row.kind] + (['create', 'replan'].includes(row.kind) ? ' · ' + plan : '');
}

function Events({ url }) {
  const [pages, setPages] = useState([]);
  const before = pages.at(-1);
  const { data, error, reload } = useWorkspaceData(before ? url + '&before=' + before : url);
  if (error) return <div className="row between">
    <p className="error" role="alert">{error}</p>
    <button className="text-btn" type="button" onClick={reload}>重新获取</button>
  </div>;
  if (!data) return <p className="muted" role="status">正在读取记录…</p>;
  return <>
    <ol className="task-events">
      {data.items.map(row => <li key={row.version} className={row.kind === 'failed' ? 'failed' : ''}>
        {row.restricted ? <span className="muted">该次操作的依据已不可见</span> : <>
          <strong>{description(row)}</strong>
          <div className="muted">{[formatTime(row.at_ms), row.actor,
            row.duration_ms == null ? '' : row.duration_ms < 1000 ? row.duration_ms + ' 毫秒'
              : (row.duration_ms / 1000).toFixed(1) + ' 秒'].filter(Boolean).join(' · ')}</div>
        </>}
      </li>)}
    </ol>
    {data.partial && <p className="muted">仅可查看启用执行记录后的操作。</p>}
    {(before || data.next) && <div className="row">
      <button className="text-btn" type="button" disabled={!before}
        onClick={() => setPages(pages.slice(0, -1))}>较新操作</button>
      <button className="text-btn" type="button" disabled={!data.next}
        onClick={() => setPages([...pages, data.next])}>更早操作</button>
    </div>}
  </>;
}

export default function TaskHistory({ task, path }) {
  const [open, setOpen] = useState(false);
  return <div>
    <button className="text-btn" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <History size={15} />{open ? '收起执行记录' : '查看执行记录'}
    </button>
    {open && <Events url={path + '/tasks/' + task.id + '/history?version=' + task.version} />}
  </div>;
}
