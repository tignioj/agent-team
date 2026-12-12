import React, { useEffect, useState } from 'react';
import { Square } from 'lucide-react';
import { api, Confirm, formatTime } from './ui.jsx';

function endpoint(spaceId) {
  return '/spaces/' + spaceId + '/deployments';
}

export async function stopDeployment(spaceId, token, notify) {
  const result = await api(endpoint(spaceId) + '/' + token, { method: 'DELETE' });
  notify(result.cleanup_pending ? '已停止访问，旧容器等待清理' : '已停止应用');
}

export default function Deployments({ space, notify }) {
  const [data, setData] = useState(null);
  const [target, setTarget] = useState(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    api(endpoint(space.id)).then(result => {
      if (current) setData({ ...result, spaceId: space.id });
    }).catch(err => {
      if (current) { setData(null); notify(err.message, 'error'); }
    });
    return () => { current = false; };
  }, [space, revision, notify]);
  if (!data?.items.length || data.spaceId !== space.id) return null;
  return <details className="panel app-deployments">
    <summary>Docker 部署 · {data.items.filter(row => row.state === 'active').length} / {data.limit}</summary>
    {data.items.map(row => <div className="list-item row between" key={row.id}>
      <div>
        <strong>{row.name ? row.name + ' · v' + row.version : '来源授权已失效'}</strong>
        <p className="muted small-text">部署 {row.id.slice(0, 8)} · {formatTime(row.created_at)}</p>
      </div>
      {row.state === 'active' && data.enabled
        ? <button className="btn small" onClick={() => setTarget(row)}><Square />停止部署</button>
        : <span className="badge">{!data.enabled ? '服务未启用' : row.state === 'staged' ? '部署中' : '等待清理'}</span>}
    </div>)}
    {target && <Confirm title="停止部署" confirmLabel="停止部署"
      message={'停止部署 ' + target.id.slice(0, 8) + ' 后，所有成员都将无法继续查询此应用。'}
      onClose={() => setTarget(null)} onConfirm={async () => {
        try { await stopDeployment(space.id, target.id, notify); }
        finally { setRevision(n => n + 1); }
      }} />}
  </details>;
}
