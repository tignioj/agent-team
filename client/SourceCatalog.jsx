import React, { useEffect, useState } from 'react';
import { BookPlus, KeyRound, Plug, Plus, Server } from 'lucide-react';
import { api, Confirm, Form, Modal, PageHeader } from './ui.jsx';

function Credential({ required }) {
  return <label className="field">{required ? '新 Bearer 令牌' : 'Bearer 令牌（选填）'}
    <input type="password" name="token" autoComplete="new-password" maxLength="4096" required={required}
      placeholder="只填写令牌，无需输入 Bearer 前缀" />
  </label>;
}

export function AddSourceDialog({ kind, close, save }) {
  const mcp = kind === 'mcp';
  return <Modal title={mcp ? '接入 MCP Server' : '接入 API'} onClose={close}>
    <Form submitLabel="接入" onCancel={close} onSave={values => save({
      name: values.name, kind, url: values.url, token: values.token || undefined,
      ttl_minutes: Number(values.ttl_minutes), allow_share: !!values.allow_share,
    })}>
      <p className="muted">{mcp ?
        '通过 Streamable HTTP 同步远程 MCP Server 的文本资源。服务需支持 resources/list 和 resources/read。' :
        '通过 GET 请求同步文档。API 需返回 JSON 文档列表，每条包含 id、name、content。'}</p>
      <label className="field">数据源名称
        <input name="name" required autoComplete="off" maxLength="80" placeholder="例如，产品手册" />
      </label>
      <label className="field">服务地址
        <input name="url" type="url" required maxLength="2048" autoComplete="off"
          placeholder={mcp ? 'https://example.com/mcp' : 'https://example.com/documents'} />
      </label>
      <small className="muted">仅支持公网 HTTPS 地址，不跟随重定向。请使用只读凭据，勿在地址中填写令牌。</small>
      <Credential />
      <small className="muted">同一来源的所有绑定使用同一身份。若上游按成员限制访问，请先划分可共同使用的资料。</small>
      <label className="field">有效期（分钟）
        <input name="ttl_minutes" type="number" required min="1" max="10080" defaultValue="1440" />
      </label>
      <small className="muted">从同步成功时起计算。到期后暂停访问，直至再次同步成功。</small>
      <label className="row"><input type="checkbox" name="allow_share" />允许随知识库共享</label>
    </Form>
  </Modal>;
}

function UpdateCredential({ source, close, save }) {
  const [clear, setClear] = useState(false);
  return <Modal title="更新凭据" onClose={close}>
    <Form submitLabel={clear ? '清除凭据' : '保存凭据'} onCancel={close}
      onSave={values => save(clear ? '' : values.token)}>
      <div><strong>{source.name}</strong><p className="muted">{source.origin}</p></div>
      {!clear && <Credential required />}
      {(source.has_token || source.needs_token) && <label className="row">
        <input type="checkbox" checked={clear} onChange={e => setClear(e.target.checked)} />清除凭据，改用匿名访问
      </label>}
      {source.in_use && <p className="red-text">更新后会取消该数据源的全部定时计划，已同步的文档需重新同步成功后才能访问。</p>}
    </Form>
  </Modal>;
}

export function AddSourceButtons({ add, small = false }) {
  const style = small ? 'btn small' : 'btn';
  return <>
    <button className={style} onClick={() => add('api')}><Plus />接入 API</button>
    <button className={style} onClick={() => add('mcp')}><Plug />接入 MCP Server</button>
  </>;
}

export default function SourceCatalog({ url, sources, libraries, connections, add, bind, createServer, done }) {
  const [modal, setModal] = useState(null);
  const close = () => setModal(null);
  const source = modal?.source;
  useEffect(() => {
    if (!source) return;
    const current = sources.find(item => item.id === source.id);
    if (!current || current.version !== source.version || current.in_use !== source.in_use) setModal(null);
  }, [source, sources]);
  const bound = new Set(connections.map(c => c.source_key + '/' + c.resource_id));
  async function change(method, token) {
    await api(url + '/' + source.id, { method, body: { version: source.version, token } });
    close();
    done(method === 'DELETE' ? '已删除数据源' : '已更新凭据');
  }

  return <>
    <PageHeader title="数据源与 MCP" description="接入外部资料，或将本空间的知识库发布为只读服务。">
      <AddSourceButtons add={add} />
      <button className="btn primary" disabled={!createServer} onClick={createServer}
        title={createServer ? undefined : libraries.length ? '可用的知识库与服务范围均已创建服务' : '请先创建知识库'}>
        <Server />创建 MCP Server</button>
    </PageHeader>
    <section className="panel">
      <div className="list-item">
        <h3>空间数据源</h3>
        <small className="muted">接入后可绑定多个知识库，分别设置同步计划。</small>
      </div>
      {!sources.length && <p className="muted list-item">暂未接入 API 或远程 MCP Server。</p>}
      {sources.map(item => {
        const choices = libraries.filter(kb => !bound.has(item.id + '/' + kb.id));
        return <div className="row between list-item" key={item.id}>
          <div>
            <div className="row"><span className="badge">{item.kind === 'mcp' ? '远程 MCP Server' : 'API'}</span>
              <strong>{item.name}</strong></div>
            <p className="muted small-text">{item.origin} · 有效期 {item.ttl_minutes} 分钟
              {' · '}{item.allow_share ? '可随知识库共享' : '仅本空间'}
              {' · '}{item.needs_token ? <span className="red-text">请更新凭据</span> : item.has_token ? '已配置凭据' : '匿名访问'}</p>
          </div>
          <div className="row">
            {choices.length || !libraries.length ? <button className="btn small" disabled={item.needs_token || !choices.length}
              onClick={() => bind(item, choices)}><BookPlus />绑定知识库</button>
              : <span className="badge green">已全部绑定</span>}
            <button className="btn small" onClick={() => setModal({ type: 'credential', source: item })}>
              <KeyRound />更新凭据</button>
            {!item.in_use && <button className="text-btn red-text"
              onClick={() => setModal({ type: 'delete', source: item })}>删除</button>}
          </div>
        </div>;
      })}
      {!libraries.length && <p className="muted list-item">暂无可管理的知识库。请在「资源库」新建知识库后再绑定数据源或创建 MCP Server。</p>}
    </section>
    {modal?.type === 'credential' && <UpdateCredential {...{ source, close }} save={token => change('PUT', token)} />}
    {modal?.type === 'delete' && <Confirm title="删除数据源" confirmLabel="删除" onClose={close}
      message={'确定删除「' + source.name + '」及其凭据吗？'} onConfirm={() => change('DELETE')} />}
  </>;
}
