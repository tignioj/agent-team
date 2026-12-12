import React, { useEffect, useState } from 'react';
import { Clock3, Copy, KeyRound, Plus, RefreshCw } from 'lucide-react';
import { api, Confirm, Form, formatTime, Modal } from './ui.jsx';
import SourceCatalog, { AddSourceButtons, AddSourceDialog } from './SourceCatalog.jsx';
import { useWorkspaceData } from './workspace-data.js';
import { intervalGap, sourceStates } from '../shared/source-status.ts';
import './connectors.css';

function LibraryPicker({ libraries, value, select }) {
  return <label className="field">知识库
    <select value={value} onChange={event => select(event.target.value)}>
      {libraries.map(kb => <option key={kb.id} value={kb.id}>{kb.name}</option>)}
    </select>
  </label>;
}

function BindDialog({ sources, libraries, space, close, save }) {
  const [key, setKey] = useState(sources[0].id);
  const [library, setLibrary] = useState(libraries[0].id);
  const source = sources.find(s => s.id === key);
  return <Modal title={space ? '绑定知识库' : '绑定数据源'} onClose={close}>
    <Form submitLabel="绑定" onCancel={close} onSave={values =>
      save(libraries.find(kb => kb.id === library), {
        source_key: key, source_version: source.version, share: !!values.share, required: !!values.required,
      })}>
      {space ? <>
        <p>{source.kind.toUpperCase()} · {source.name}</p>
        <LibraryPicker libraries={libraries} value={library} select={setLibrary} />
      </> : <label className="field">本空间可用的数据源
        <select value={key} onChange={event => setKey(event.target.value)}>
          {sources.map(s => <option key={s.id} value={s.id}>{s.kind.toUpperCase()} · {s.name}</option>)}
        </select>
      </label>}
      {source.allow_share && <label key={key} className="row">
        <input type="checkbox" name="share" />允许随知识库发布到共享空间
      </label>}
      <label className="row"><input type="checkbox" name="required" defaultChecked />设为必需来源</label>
      <small className="muted">对已包含这些文档的版本，必需来源失效时只能预览。可选来源失效时仍能生成产物，并标注资料不完整。</small>
      <p className="muted">同步使用空间统一身份，不会逐人核对上游权限。请确认资料可供所选范围共同使用。绑定后可手动或定时同步。</p>
    </Form>
  </Modal>;
}

function ServerDialog({ libraries, space, close, save }) {
  const [library, setLibrary] = useState(libraries[0].id);
  const kb = libraries.find(item => item.id === library);
  return <Modal title="创建 MCP Server" onClose={close}>
    <Form submitLabel="创建服务" onCancel={close} onSave={values =>
      save(kb, { name: values.name, hub_id: values.hub || null })}>
      {space && <LibraryPicker libraries={libraries} value={library} select={setLibrary} />}
      <label className="field">服务名称<input key={kb.id} name="name" required maxLength="80" defaultValue={kb.name} /></label>
      <label className="field">服务范围<select key={kb.id} name="hub">
        {kb.audiences.map(([id, name]) => <option key={id || 'local'} value={id || ''}>{name}</option>)}
      </select></label>
      <p className="muted">每个范围可创建一个只读服务。如需跨空间使用，请先由所有者在「授权管理」发布知识库。获授权的成员可在对应共享资源中生成个人令牌。</p>
    </Form>
  </Modal>;
}

function ScheduleDialog({ connection, ttl, close, save }) {
  const [enabled, setEnabled] = useState(true);
  const [minutes, setMinutes] = useState(String(connection.minutes ?? Math.min(60, Math.max(5, Math.floor(ttl * 0.8)))));
  const gap = Number(minutes) - ttl;
  const next = Date.now() + Number(minutes) * 60000;
  return <Modal title="定时同步" onClose={close}>
    <Form submitLabel={enabled ? '保存计划' : '停止定时同步'} onCancel={close}
      onSave={values => save(enabled ? Number(values.minutes) : null, !!values.confirm_gap)}>
      {connection.schedule_id && <label className="row">
        <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用定时同步
      </label>}
      {enabled ? <>
        <label className="field">同步间隔（分钟）
          <input name="minutes" type="number" required min="5" max="10080" step="1"
            value={minutes} onChange={e => setMinutes(e.target.value)} />
        </label>
        <div className="small-text muted">来源有效期 {ttl} 分钟
          {connection.expires_at > Date.now() && ' · 当前快照有效至 ' + formatTime(connection.expires_at)}
          {Number(minutes) >= 5 && Number(minutes) <= 10080 && ' · 保存后预计首次同步 ' + formatTime(next)}</div>
        {intervalGap(Number(minutes), ttl) ? <>
          <p className="error" role="alert">{gap > 0 ? '每轮至少有 ' + gap + ' 分钟无法访问来源资料。' : '同步间隔与有效期相同，资料到期时将暂停访问。'}
            {ttl <= 5 ? '最短同步间隔为 5 分钟，请考虑使用更长有效期的来源。' : '建议缩短间隔，为排队与重试留出时间。'}</p>
          <label className="row"><input type="checkbox" required name="confirm_gap" key={minutes} />我接受资料到期后暂时无法访问</label>
        </> : connection.expires_at > Date.now() && connection.expires_at <= next &&
          <p className="muted">首次定时同步前，当前资料会过期。保存后可点「立即同步」。</p>}
        <p className="muted">首次任务会在一个间隔后执行。计划使用你的空间管理权限运行，退出登录后仍然有效。转让空间、失去管理权限或停用账号会停止计划。</p>
      </> : <p className="muted">停止后可以手动同步。已有快照按原时效到期，正在运行的定时任务无法写入。</p>}
    </Form>
  </Modal>;
}

const serverUrl = server => window.location.origin + '/api/mcp/' + server.id;

function ServerAddress({ server }) {
  return <label className="field">Streamable HTTP 地址
    <input readOnly value={serverUrl(server)} onFocus={e => e.target.select()} />
  </label>;
}

function TokenDialog({ resource, close, issue, server }) {
  const [secret, setSecret] = useState(null);
  return <Modal title={'个人令牌 · ' + server.name} onClose={close}>
    {secret ? <div className="stack">
      <p className="muted">请将地址和请求头保存到可信的 MCP 客户端。令牌仅显示一次，{formatTime(secret.expires_at)} 到期。</p>
      <ServerAddress server={server} />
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

function ConnectionRow({ conn, source, libraryName, busy, sync, schedule, requirement, disconnect }) {
  const valid = conn.state === 'ready' || conn.state === 'gap';
  const running = busy === conn.id || conn.state === 'syncing';
  const available = conn.available && !source?.needs_token;
  return <div className="list-item row between">
    <div>
      <strong>{source ? source.kind.toUpperCase() + ' · ' + source.name : conn.source_key}
        {libraryName && ' → ' + libraryName}</strong>
      <p className="muted small-text">{conn.required ? '必需来源' : '可选来源'} · {conn.share ? '跟随知识库授权' : '仅本空间'} · {conn.document_count} 份文档
        {conn.synced_at && ' · 上次同步 ' + formatTime(conn.synced_at)}</p>
      <small className={valid || conn.state === 'new' || running ? 'muted' : 'red-text'}>
        {source?.needs_token ? '请在空间数据源中更新凭据' : !available ? '无法匹配原来源，请重新接入后断开旧绑定' :
          running ? '正在同步…' : valid ? '有效至 ' + formatTime(conn.expires_at) :
            conn.state === 'new' ? sourceStates.new : (conn.state === 'failed' ? '定时同步失败，' : '') + '访问已暂停，请同步'}</small>
      {conn.schedule_id && <p className="small-text muted">每 {conn.minutes} 分钟
        {!!conn.failures && ' · 连续失败 ' + conn.failures + ' 次'}
        {!running && ' · ' + (conn.failures ? '重试 ' : '下次 ') + formatTime(conn.next_at)}</p>}
      {intervalGap(conn.minutes, source?.ttl_minutes)
        ? <small className="red-text">同步间隔达到或超过有效期，资料会暂时中断。</small>
        : conn.state === 'gap' && <small className="red-text">当前快照将在下次同步前失效，可先点「立即同步」。</small>}
    </div>
    <div className="row">
      <button className="btn small" disabled={!available || !!busy || running} onClick={sync}>
        <RefreshCw className={running ? 'spin' : ''} />立即同步</button>
      <button className="btn small" disabled={!available && !conn.schedule_id} onClick={schedule}>
        <Clock3 />{conn.schedule_id ? '调整计划' : '定时同步'}</button>
      <button className="text-btn" onClick={requirement}>{conn.required ? '设为可选' : '设为必需'}</button>
      <button className="text-btn red-text" onClick={disconnect}>断开</button>
    </div>
  </div>;
}

function pollInterval(data) {
  if (data?.connections?.some(c => c.state === 'syncing')) return 2000;
  let delay = 30000;
  const now = Date.now();
  for (const item of [...(data?.connections ?? []), ...(data?.endpoints ?? [])]) {
    if (item.expires_at > now) delay = Math.min(delay, item.expires_at - now);
  }
  return Math.max(1000, delay);
}

// Keep typed fields on a background refresh. A removed library, newer plan
// or revoked endpoint must not leave a confirmation or credential on screen.
function stillCurrent(modal, data, resource) {
  const libraries = data.libraries ?? [resource];
  const current = kb => libraries.find(item => item?.id === kb.id);
  if (modal.kb && current(modal.kb)?.version !== modal.kb.version) return false;
  if (modal.libraries?.some(kb => !current(kb))) return false;
  if (modal.server) {
    const server = data.endpoints.find(item => item.id === modal.server.id);
    if (!server) return false;
    if (modal.type === 'address' || modal.issuing) return true;
    if (modal.issued) return data === modal.beforeIssue || server.token_version === modal.issued;
    if (modal.type === 'token' || modal.revoke) return server.token_version === modal.server.token_version;
  }
  if (!data.connections) return false;
  if (modal.type === 'bind' && data !== modal.beforeCreation) {
    return modal.sources.every(source => data.sources.some(s => s.id === source.id &&
      s.version === source.version && !s.needs_token) && !data.connections.some(c =>
      c.source_key === source.id && modal.libraries.some(kb => kb.id === c.resource_id)));
  }
  if (modal.connection) {
    const row = data.connections.find(item => item.id === modal.connection.id);
    return row && row.available === modal.connection.available && row.source_version === modal.connection.source_version &&
      row.schedule_id === modal.connection.schedule_id && row.policy_version === modal.connection.policy_version;
  }
  return true;
}

// The space view manages all permitted libraries. Inside a library, the same
// operations target that single resource and preserve its shared access path.
export default function Connectors({ space, resource, context, reload, notify }) {
  const [intent, setModal] = useState(null);
  const [busy, setBusy] = useState('');
  const catalogUrl = '/spaces/' + context.space_id + '/sources';
  const url = space ? catalogUrl : '/resources/' + resource.id + '/connectors?' + new URLSearchParams(context);
  const close = () => setModal(null);
  const { data, error, reload: refresh } = useWorkspaceData(url, pollInterval, space ?? resource);
  const stale = !!intent && (!data || !stillCurrent(intent, data, resource));
  const modal = stale ? null : intent;
  useEffect(() => {
    if (!stale) return;
    setModal(null);
    if (!error) notify('数据源、同步计划、服务、令牌或访问权限已变化，请重新核对', 'error');
  }, [stale, notify, error]);

  if (!data) return <p className={'list-item ' + (error ? 'error' : 'muted')}>{error || '正在读取服务…'}
    {error && <button className="text-btn" onClick={refresh}>重新检查</button>}</p>;
  const { connections = [], sources = [], endpoints } = data;
  const manage = !!data.connections && (!!space || resource.can_manage_connectors);
  const libraries = space ? data.libraries : [{ ...resource, grants: data.grants ?? [] }];
  const byId = new Map(libraries.map(kb => [kb.id, kb]));
  const choices = space ? [] : sources.filter(s => !s.needs_token && !connections.some(c => c.source_key === s.id));
  const publishable = libraries.map(kb => ({
    ...kb, audiences: [[null, '仅本空间'], ...kb.grants.map(g => [g.shared_id, g.shared_name])]
      .filter(([key]) => !endpoints.some(e => e.resource_id === kb.id && e.shared_id === key)),
  })).filter(kb => kb.audiences.length);
  const mutate = (kb, path, values, method = 'POST') => api('/resources/' + kb.id + path, {
    method, body: { ...context, version: kb.version, ...values },
  }).catch(error => {
    if ([403, 404, 409].includes(error.status)) refresh({ force: true });
    throw error;
  });

  function done(message) {
    close();
    notify(message);
    refresh();
  }

  async function sync(kb, connection) {
    setBusy(connection.id);
    try {
      const result = await mutate(kb, '/connectors/' + connection.id + '/sync', { source_version: connection.source_version });
      notify('同步成功，' + result.changed + ' 份文档有变动');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setBusy('');
      refresh();
      reload?.();
    }
  }

  function confirm(kb, title, path, message, subject) {
    setModal({ type: 'confirm', kb, title, message, path, ...subject });
  }

  async function copyAddress(server) {
    try {
      await navigator.clipboard.writeText(serverUrl(server));
      notify('已复制 MCP 服务地址');
    } catch {
      setModal({ type: 'address', server });
    }
  }

  const add = kind => setModal({ type: 'add', kind });
  const createServer = publishable.length ? () => setModal({ type: 'server', libraries: publishable }) : undefined;
  return <div className={space ? 'kb-services space-services' : 'kb-services'}>
    {space && <SourceCatalog url={catalogUrl} {...{ sources, libraries, connections, add, createServer, done, refresh, notify }}
      bind={(source, options) => setModal({ type: 'bind', sources: [source], libraries: options })} />}
    {manage && (!space || !!connections.length) && <section className={space ? 'panel' : undefined}>
      <div className="row between list-item">
        <div><h3>知识库同步</h3><small className="muted">同步中、失败或过期时暂停访问该来源的文档。</small></div>
        {!space && <div className="row">
          <AddSourceButtons add={add} small />
          {!!choices.length && <button className="btn small primary"
            onClick={() => setModal({ type: 'bind', sources: choices, libraries })}><Plus />绑定数据源</button>}
        </div>}
      </div>
      {!connections.length && <p className="muted list-item">当前知识库尚未绑定数据源。</p>}
      {connections.map(conn => {
        const kb = byId.get(conn.resource_id);
        const source = sources.find(s => s.id === conn.source_key);
        return <ConnectionRow key={conn.id} conn={conn} busy={busy} libraryName={space && kb.name}
          source={source} sync={() => sync(kb, conn)}
          schedule={() => setModal({ type: 'schedule', kb, connection: conn,
            ttl: source?.ttl_minutes })}
          requirement={() => setModal({ type: 'requirement', kb, connection: conn })}
          disconnect={() => confirm(kb, '断开数据源', '/connectors/' + conn.id,
            '「' + kb.name + '」将断开' + (conn.required ? '必需' : '可选') + '来源「' + (source?.name ?? conn.source_key) + '」。' +
            (conn.schedule_id ? '每 ' + conn.minutes + ' 分钟的同步计划将被取消。' : '') +
            '此来源的 ' + conn.document_count + ' 份文档会被移除，历史和共享版本也无法访问。', { connection: conn })} />;
      })}
    </section>}
    <section className={space ? 'panel' : undefined}>
      <div className="row between list-item">
        <div><h3>托管 MCP Server</h3><small className="muted">调用者使用个人令牌，服务按当前知识库权限返回片段或原文。</small></div>
        {!space && manage && createServer && <button className="btn small primary" onClick={createServer}>
          <Plus />创建 MCP Server</button>}
      </div>
      {!endpoints.length && <p className="muted list-item">当前没有可用的服务。</p>}
      {endpoints.map(server => {
        const kb = byId.get(server.resource_id);
        return <div key={server.id} className="row between list-item">
          <div>
            <strong>{server.name}</strong>
            <p className="small-text muted">{space && kb.name + ' · '}{server.shared_name || '仅本空间'}
              {server.expires_at && ' · 令牌到期 ' + formatTime(server.expires_at)}</p>
          </div>
          <div className="row">
            <button className="btn small" onClick={() => copyAddress(server)}><Copy />复制地址</button>
            {server.shared_id === (context.shared_id ?? null) && (kb.can_search || kb.can_read) &&
              <button className="btn small" onClick={() => setModal({ type: 'token', kb, server })}>
                <KeyRound />{server.expires_at ? '重置令牌' : '生成令牌'}</button>}
            {server.expires_at && <button className="text-btn" onClick={() => confirm(kb, '撤销令牌',
              '/mcp/' + server.id + '/token', '已配置此令牌的客户端将立即失去访问权限。', { server, revoke: true })}>撤销令牌</button>}
            {manage && <button className="text-btn red-text" onClick={() => confirm(kb, '停用服务',
              '/mcp/' + server.id, '「' + server.name + '」的服务地址及所有成员令牌会立即失效。', { server })}>停用</button>}
          </div>
        </div>;
      })}
    </section>
    {modal?.type === 'add' && <AddSourceDialog kind={modal.kind} close={close} save={async fields => {
      const { id, version } = await api(catalogUrl, { method: 'POST', body: fields });
      if (space) return done('已登记数据源，绑定知识库后可同步');
      const { name, kind, allow_share } = fields;
      refresh();
      setModal({ type: 'bind', libraries, beforeCreation: data, sources: [{ id, version, name, kind, allow_share }] });
    }} />}
    {modal?.type === 'bind' && <BindDialog {...modal} {...{ space, close }} save={async (kb, fields) => {
      await mutate(kb, '/connectors', fields);
      done('已绑定，请执行首次同步');
    }} />}
    {modal?.type === 'requirement' && <Confirm title={modal.connection.required ? '设为可选来源' : '设为必需来源'}
      message={'「' + modal.kb.name + '」中包含此来源资料的版本都会受影响。' + (modal.connection.required
        ? '来源失效时，Agent 仍可基于剩余资料生成产物，并附上提示。' : '来源失效时，将暂停生成正式产物和验收相关任务。')}
      confirmLabel={modal.connection.required ? '设为可选' : '设为必需'} onClose={close} onConfirm={async () => {
        const { id, required, policy_version, source_version } = modal.connection;
        await mutate(modal.kb, '/connectors/' + id + '/requirement', { required: !required, policy_version, source_version }, 'PUT');
        done(required ? '已设为可选来源' : '已设为必需来源');
      }} />}
    {modal?.type === 'schedule' && <ScheduleDialog connection={modal.connection} ttl={modal.ttl} close={close} save={async (minutes, confirm_gap) => {
      const { id, schedule_id, source_version } = modal.connection;
      await mutate(modal.kb, '/connectors/' + id + '/schedule',
        { minutes, schedule_id, confirm_gap, source_version }, minutes === null ? 'DELETE' : 'PUT');
      done(minutes === null ? '已停止定时同步' : '已保存同步计划');
    }} />}
    {modal?.type === 'server' && <ServerDialog libraries={modal.libraries} {...{ space, close }} save={async (kb, fields) => {
      await mutate(kb, '/mcp', fields);
      done('已创建只读服务');
    }} />}
    {modal?.type === 'address' && <Modal title={'服务地址 · ' + modal.server.name} onClose={close}>
      <ServerAddress server={modal.server} />
      <p className="muted">请手动复制地址。调用服务时还需要个人令牌。</p>
    </Modal>}
    {modal?.type === 'token' && <TokenDialog resource={modal.kb} close={close} server={modal.server} issue={async fields => {
      const pending = { ...modal, issuing: true };
      setModal(pending);
      try {
        const result = await mutate(modal.kb, '/mcp/' + modal.server.id + '/token',
          { ...fields, token_version: modal.server.token_version });
        setModal(current => current === pending ? { ...modal, issued: result.token_version, beforeIssue: data } : current);
        return result;
      } catch (error) {
        setModal(current => current === pending ? modal : current);
        throw error;
      } finally { refresh({ force: true }); }
    }} />}
    {modal?.type === 'confirm' && <Confirm title={modal.title} message={modal.message} onClose={close}
      confirmLabel={modal.title} onConfirm={async () => {
        try {
          const fields = modal.revoke ? { token_version: modal.server.token_version } : {};
          if (modal.connection) {
            const { source_version, schedule_id, policy_version } = modal.connection;
            Object.assign(fields, { source_version, schedule_id, policy_version });
          }
          await mutate(modal.kb, modal.path, fields, 'DELETE');
        } catch (error) {
          if (modal.revoke) refresh();
          throw error;
        }
        done('操作已完成');
        reload?.();
      }} />}
  </div>;
}
