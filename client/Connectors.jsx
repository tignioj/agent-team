import React, { useEffect, useState } from 'react';
import { Clock3, KeyRound, Plus, RefreshCw } from 'lucide-react';
import { api, Confirm, Form, formatTime, Modal } from './ui.jsx';
import './connectors.css';

function SourcePicker({ sources, close, save }) {
  const [key, setKey] = useState(sources[0].id);
  const source = sources.find(s => s.id === key);
  return <Modal title="接入数据源" onClose={close}>
    <Form submitLabel="接入" onCancel={close} onSave={values => save({ source_key: key, share: !!values.share })}>
      <label className="field">本空间可用的数据源
        <select value={key} onChange={event => setKey(event.target.value)}>
          {sources.map(s => <option key={s.id} value={s.id}>{s.kind.toUpperCase()} · {s.name}</option>)}
        </select>
      </label>
      {source.allow_share && <label key={key} className="row">
        <input type="checkbox" name="share" />允许随知识库发布到共享空间
      </label>}
      <p className="muted">接入后可以立即同步或设置定时同步。文档默认仅本空间可见，内容和移除操作由来源系统管理。</p>
    </Form>
  </Modal>;
}

function ScheduleDialog({ connection, close, save }) {
  const [enabled, setEnabled] = useState(true);
  return <Modal title="定时同步" onClose={close}>
    <Form submitLabel={enabled ? '保存计划' : '停止定时同步'} onCancel={close}
      onSave={values => save(enabled ? Number(values.minutes) : null)}>
      {connection.schedule_id && <label className="row">
        <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用定时同步
      </label>}
      {enabled ? <>
        <label className="field">同步间隔（分钟）
          <input name="minutes" type="number" required min="5" max="10080" step="1"
            defaultValue={connection.minutes ?? 60} />
        </label>
        <p className="muted">首次任务会在一个间隔后执行。计划使用你的所有者权限运行，退出登录后仍然有效。转让空间或停用账号会停止计划。</p>
      </> : <p className="muted">停止后可以手动同步。已有快照按原时效到期，正在运行的定时任务无法写入。</p>}
    </Form>
  </Modal>;
}

function TokenDialog({ resource, close, issue, server }) {
  const [secret, setSecret] = useState(null);
  const url = window.location.origin + '/api/mcp/' + server.id;
  return <Modal title={'个人令牌 · ' + server.name} onClose={close}>
    {secret ? <div className="stack">
      <p className="muted">请将地址和请求头保存到可信的 MCP 客户端。令牌仅显示一次，{formatTime(secret.expires_at)} 到期。</p>
      <label className="field">Streamable HTTP 地址
        <input readOnly value={url} onFocus={e => e.target.select()} />
      </label>
      <label className="field">Authorization 请求头
        <input readOnly value={'Bearer ' + secret.token} onFocus={e => e.target.select()} />
      </label>
      <button className="btn primary" onClick={close}>已保存</button>
    </div> : <Form submitLabel="生成令牌" onCancel={close} onSave={async values => {
      setSecret(await issue({ can_search: !!values.search, can_read: !!values.read }));
    }}>
      <p>令牌有效期 12 小时，调用时仍需具备相应的知识库权限。再次生成会使你在此空间的旧令牌立即失效。</p>
      {resource.can_search && <label className="row"><input type="checkbox" name="search" defaultChecked />检索片段</label>}
      {resource.can_read && <label className="row"><input type="checkbox" name="read"
        defaultChecked={!resource.can_search} />读取原文与列出文档</label>}
    </Form>}
  </Modal>;
}

export default function Connectors({ resource, context, reload, notify }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [modal, setModal] = useState(null);
  const [busy, setBusy] = useState('');
  const [revision, setRevision] = useState(0);
  const root = '/resources/' + resource.id;
  const url = root + '/connectors?' + new URLSearchParams(context);
  const close = () => setModal(null);
  const refresh = () => setRevision(n => n + 1);

  useEffect(() => {
    const controller = new AbortController();
    api(url, { signal: controller.signal })
      .then(value => {
        if (!controller.signal.aborted) { setData(value); setError(''); }
      }).catch(err => {
        if (!controller.signal.aborted) { setError(err.message); setData(null); close(); }
      });
    return () => controller.abort();
  }, [url, resource, revision]);

  useEffect(() => {
    if (modal || busy || !data?.connections?.some(c => c.schedule_id)) return;
    const timer = setTimeout(reload, 30_000);
    return () => clearTimeout(timer);
  }, [data, modal, busy, reload]);

  if (!data) return <p className={'list-item ' + (error ? 'error' : 'muted')}>{error || '正在读取服务…'}</p>;
  const { connections = [], sources = [], endpoints } = data;
  const choices = sources.filter(s => !connections.some(c => c.source_key === s.id));
  const audiences = [...new Map([[null, '仅本空间'], ...resource.grants.map(g => [g.shared_id, g.shared_name])])]
    .filter(([key]) => !endpoints.some(e => e.shared_id === key));
  const mutate = (path, values, method = 'POST') => api(root + path, {
    method, body: { ...context, version: resource.version, ...values },
  });

  function done(message) {
    close();
    notify(message);
    refresh();
  }

  async function sync(connection) {
    setBusy(connection.id);
    try {
      const result = await mutate('/connectors/' + connection.id + '/sync');
      notify('同步成功，' + result.changed + ' 份文档有变动');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setBusy('');
      reload();
      refresh();
    }
  }

  function confirm(title, path, message) {
    setModal({ type: 'confirm', title, message, path });
  }

  return <div className="kb-services">
    {resource.can_manage && <>
      <div className="row between list-item">
        <div><h3>数据源</h3><small className="muted">支持手动或定时同步 API 和 MCP 文档。同步中、失败或过期时暂停访问。</small></div>
        {!!choices.length && <button className="btn small" onClick={() => setModal({ type: 'source' })}>
          <Plus />接入数据源</button>}
      </div>
      {!connections.length && <p className="muted list-item">{choices.length ? '当前知识库尚未接入数据源。' :
        <>暂无可用数据源。请由部署管理员在 CONNECTOR_SOURCES 中登记本空间 ID <code>{context.space_id}</code> 和来源地址。</>}</p>}
      {connections.map(conn => {
        const source = sources.find(s => s.id === conn.source_key);
        const valid = conn.expires_at > Date.now();
        const running = busy === conn.id || conn.syncing_until > Date.now();
        return <div key={conn.id} className="list-item row between">
          <div>
            <strong>{source ? source.kind.toUpperCase() + ' · ' + source.name : conn.source_key}</strong>
            <p className="muted small-text">{conn.share ? '跟随知识库授权' : '仅本空间'} · {conn.document_count} 份文档
              {conn.synced_at && ' · 上次同步 ' + formatTime(conn.synced_at)}</p>
            <small className={valid ? 'muted' : 'red-text'}>{!conn.available ? '配置已变更，请断开重连' :
              running ? '正在同步…' : valid ? '有效至 ' + formatTime(conn.expires_at) :
                conn.expires_at === null ? '等待首次同步' : '访问已暂停，请同步'}</small>
            {conn.schedule_id && <p className="small-text muted">每 {conn.minutes} 分钟
              {!!conn.failures && ' · 连续失败 ' + conn.failures + ' 次'}
              {!running && ' · ' + (conn.failures ? '重试 ' : '下次 ') + formatTime(conn.next_at)}</p>}
          </div>
          <div className="row">
            <button className="btn small" disabled={!conn.available || !!busy || running} onClick={() => sync(conn)}>
              <RefreshCw className={running ? 'spin' : ''} />立即同步</button>
            <button className="btn small" disabled={!conn.available && !conn.schedule_id}
              onClick={() => setModal({ type: 'schedule', connection: conn })}>
              <Clock3 />{conn.schedule_id ? '调整计划' : '定时同步'}</button>
            <button className="text-btn red-text" onClick={() => confirm('断开数据源', '/connectors/' + conn.id,
              '此来源的所有文档会从知识库移除，历史和共享版本也无法访问。')}>断开</button>
          </div>
        </div>;
      })}
    </>}
    <div className="row between list-item">
      <div><h3>只读 MCP 服务</h3><small className="muted">调用者使用个人令牌，服务按当前知识库权限返回片段或原文。</small></div>
      {resource.can_manage && !!audiences.length && <button className="btn small primary" onClick={() => setModal({ type: 'server' })}>
        <Plus />新建 MCP 服务</button>}
    </div>
    {!endpoints.length && <p className="muted list-item">当前没有可用的服务。</p>}
    {endpoints.map(server => <div key={server.id} className="row between list-item">
      <div>
        <strong>{server.name}</strong>
        <p className="small-text muted">{server.shared_name || '仅本空间'}
          {server.expires_at && ' · 令牌到期 ' + formatTime(server.expires_at)}</p>
      </div>
      <div className="row">
        {server.shared_id === (context.shared_id ?? null) && (resource.can_search || resource.can_read) &&
          <button className="btn small" onClick={() => setModal({ type: 'token', server })}>
            <KeyRound />{server.expires_at ? '重置令牌' : '生成令牌'}</button>}
        {server.expires_at && <button className="text-btn" onClick={() => confirm('撤销令牌',
          '/mcp/' + server.id + '/token', '已配置此令牌的客户端将立即失去访问权限。')}>撤销令牌</button>}
        {resource.can_manage && <button className="text-btn red-text" onClick={() => confirm('停用服务',
          '/mcp/' + server.id, '服务地址及所有成员令牌会立即失效。')}>停用</button>}
      </div>
    </div>)}
    {modal?.type === 'source' && !!choices.length && <SourcePicker sources={choices} close={close}
      save={async fields => { await mutate('/connectors', fields); done('已接入，请执行首次同步'); }} />}
    {modal?.type === 'schedule' && <ScheduleDialog connection={modal.connection} close={close} save={async minutes => {
      const { id, schedule_id } = modal.connection;
      await mutate('/connectors/' + id + '/schedule', { minutes, schedule_id }, minutes === null ? 'DELETE' : 'PUT');
      done(minutes === null ? '已停止定时同步' : '已保存同步计划');
    }} />}
    {modal?.type === 'server' && <Modal title="新建 MCP 服务" onClose={close}>
      <Form submitLabel="创建服务" onCancel={close} onSave={async values => {
        await mutate('/mcp', { name: values.name, hub_id: values.hub || null });
        done('已创建只读服务');
      }}>
        <label className="field">服务名称<input name="name" required maxLength="80" defaultValue={resource.name} /></label>
        <label className="field">服务范围<select name="hub">
          {audiences.map(([id, name]) => <option key={id || 'local'} value={id || ''}>{name}</option>)}
        </select></label>
        <p className="muted">如需跨空间使用，请先在「授权管理」发布知识库。获授权的成员可在对应共享资源中生成个人令牌。</p>
      </Form>
    </Modal>}
    {modal?.type === 'token' && <TokenDialog {...{ resource, close }} server={modal.server} issue={async fields => {
      const result = await mutate('/mcp/' + modal.server.id + '/token', fields);
      refresh();
      return result;
    }} />}
    {modal?.type === 'confirm' && <Confirm title={modal.title} message={modal.message} onClose={close}
      confirmLabel={modal.title} onConfirm={async () => {
        await mutate(modal.path, {}, 'DELETE');
        done('操作已完成');
        reload();
      }} />}
  </div>;
}
