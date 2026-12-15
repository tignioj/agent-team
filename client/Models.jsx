import React, { useState } from 'react';
import { Cpu, KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { api, Confirm, Empty, Form, Modal, PageHeader } from './ui.jsx';
import { useWorkspaceData } from './workspace-data.js';
import './models.css';

function ModelEditor({ entry, close, saved }) {
  const [url, setUrl] = useState(entry.url ?? '');
  const [remove, setRemove] = useState(false);
  const changed = entry.has_key && url.trim() !== entry.url;
  const replace = entry.has_key && (changed || entry.issue);
  async function save({ name, model, key }) {
    const body = { name, model, url, version: entry.version };
    if (remove || key) body.key = remove ? '' : key;
    await api(entry.id ? '/models/' + entry.id : '/models', { method: entry.id ? 'PUT' : 'POST', body });
    saved(entry.id ? '模型配置已更新' : '模型已添加');
    close();
  }
  return <Modal title={entry.id ? '编辑模型' : '添加模型'} wide onClose={close}>
    <Form onSave={save} onCancel={close} submitLabel={entry.id ? '保存更改' : '保存模型'}>
      <div className="form-grid">
        <label className="field">显示名称
          <input name="name" autoFocus required maxLength={48} defaultValue={entry.name} placeholder="例如，客服问答" />
        </label>
        <label className="field">模型标识
          <input name="model" required maxLength={160} defaultValue={entry.model} spellCheck={false} placeholder="服务商提供的 model 值" />
        </label>
      </div>
      <div className="field">
        <label className="field">接口地址
          <input required type="url" maxLength={2048} value={url} onChange={e => setUrl(e.target.value)}
            aria-describedby="model-url-help" spellCheck={false} placeholder="https://api.example.com/v1/chat/completions" />
        </label>
        <small id="model-url-help" className="muted">
          填写完整的 Chat Completions 接口地址，支持公网、内网和本机的 HTTP 或 HTTPS 服务。
          {/^http:\/\//i.test(url.trim()) && <span className="red-text">HTTP 会明文传输 API Key 和请求内容，请仅在可信网络中使用。</span>}
        </small>
      </div>
      <label className="field">API Key
        <input type="password" autoComplete="new-password" name="key" maxLength={4096} disabled={remove}
          required={!!replace && !remove} placeholder={remove ? '保存后移除' : replace ? '请重新填写或移除密钥' :
            entry.has_key ? '留空保留原密钥' : '可选，用于 Bearer 认证'} />
      </label>
      {entry.has_key && <label className="row"><input type="checkbox" checked={remove}
        onChange={e => setRemove(e.target.checked)} />移除已保存的 API Key</label>}
      <p className="muted small-text">{entry.id ? '保存后，所有绑定此模型的 Agent 将使用更新后的配置。' :
        '保存后，已开启模型处理的空间即可选用此模型。'}密钥加密保存，无法在页面查看。</p>
    </Form>
  </Modal>;
}

export default function Models({ data, notify }) {
  const state = useWorkspaceData('/models', 30000, data);
  const [editing, setEditing] = useState(null);
  const [confirm, setConfirm] = useState(null);
  function saved(message) {
    state.reload();
    notify(message);
  }
  function change(entry, remove = false) {
    const action = remove ? '删除' : entry.enabled ? '停用' : '启用';
    const impact = remove ? '删除后无法恢复，已绑定的 Agent 需重新选择模型。' :
      entry.enabled ? '已绑定的 Agent 将暂停模型调用，重新启用即可恢复。' : '允许已开启模型处理的空间使用此模型。';
    setConfirm({ title: action + '模型', confirmLabel: '确认' + action, message: '确定' + action + '「' + entry.name + '」吗？' + impact,
      onConfirm: async () => {
        await api('/models/' + entry.id, { method: remove ? 'DELETE' : 'PATCH',
          body: { version: entry.version, ...(!remove && { enabled: !entry.enabled }) } });
        saved('模型已' + action);
      } });
  }
  const { models = [], deployment } = state.data ?? {};
  const enabled = models.filter(m => m.enabled && !m.issue).length + Number(!!deployment);
  const entries = deployment ? [...models, deployment] : models;
  return <>
    <PageHeader title="模型管理" description="管理企业内各空间可选用的模型。每个 Agent 可独立选择一个模型。">
      <button className="btn primary" disabled={!state.data} onClick={() => setEditing({})}><Plus />添加模型</button>
    </PageHeader>
    {state.error ? <div className="row error" role="alert">
      {state.status === 404 ? '当前服务尚未加载模型管理接口，请重启后端服务后重试。' : state.error}
      <button className="btn small" onClick={state.reload}>重试</button></div>
      : !state.data ? <p className="muted">正在加载模型…</p> :
      <div className="stack">
        <section className="panel">
          <div className="panel-title row between">企业模型<span className="muted small-text">{enabled} / {entries.length} 个可用</span></div>
          {!entries.length && <Empty icon={Cpu} title="还没有模型" description="点击「添加模型」，接入兼容 Chat Completions 的服务。" />}
          {entries.map(entry => <div key={entry.id} className="list-item model-entry">
            <span className="resource-icon agent"><Cpu size={18} /></span>
            <div className="model-info">
              <div className="row"><strong>{entry.name}</strong>
                {entry === deployment ? <span className="badge">环境变量 · 只读</span> :
                  <span className={'badge' + (entry.enabled ? entry.issue ? ' orange' : ' green' : '')}>
                    {!entry.enabled ? '已停用' : entry.issue ? '待修复' : '已启用'}</span>}
              </div>
              <p>{entry.model}</p>
              {entry.url && <p className="muted small-text">{entry.url}</p>}
              {entry.issue && <p className="red-text small-text">{entry.issue}</p>}
            </div>
            {entry !== deployment && <>
              <span className="row muted small-text"><KeyRound size={14} />{entry.has_key ? '已配置密钥' : '无密钥'}</span>
              <div className="row model-actions">
                <button className="btn small" onClick={() => setEditing(entry)}><Pencil />编辑</button>
                <button className="btn small" disabled={!entry.enabled && !!entry.issue}
                  onClick={() => change(entry)}>{entry.enabled ? '停用' : '启用'}</button>
                <button className="icon-btn" aria-label={'删除 ' + entry.name} title="删除模型"
                  onClick={() => change(entry, true)}><Trash2 size={16} /></button>
              </div>
            </>}
          </div>)}
        </section>
        <p className="muted small-text">空间所有者在「技能与配额 → 资源控制」开启「允许模型处理空间资料」后，成员可在新建或编辑 Agent 时选择「模型生成」。</p>
      </div>}
    {editing && <ModelEditor entry={editing} saved={saved} close={() => setEditing(null)} />}
    {confirm && <Confirm {...confirm} onClose={() => setConfirm(null)} />}
  </>;
}
