import React, { useEffect, useState } from 'react';
import { Pencil, Plus, Share2, ShieldCheck, UsersRound } from 'lucide-react';
import { api, Avatar, Empty, Form, Modal, roleNames } from './ui.jsx';
import './agents.css';

const permissions = { inherit: '跟随角色', none: '禁止访问', read: '只读', write: '可读写' };

function actionValues(resource, access, values) {
  const actions = { can_download: values.download === 'on' };
  if (resource.kind === 'agent') actions.can_run = values.run === 'on';
  if (resource.kind === 'kb' && ['read', 'write'].includes(access)) {
    actions.can_search = values.search === 'on';
    actions.can_read = values.read === 'on';
  }
  return actions;
}

function ActionFields({ resource, item }) {
  const kb = resource.kind === 'kb';
  return <div className="resource-actions">
    {resource.kind === 'agent' && <>
      <label className="row"><input type="checkbox" name="run" defaultChecked={!!item?.can_run} />允许运行 Agent</label>
      <p className="muted small-text">运行仍需具备所用知识库权限。下载与修订只涉及公开简介。</p>
    </>}
    {kb && <>
      <label className="row"><input type="checkbox" name="search" defaultChecked={!!(item?.can_search ?? true)} />检索片段</label>
      <label className="row"><input type="checkbox" name="read" defaultChecked={!!(item?.can_read ?? true)} />读取文档原文</label>
    </>}
    <label className="row"><input type="checkbox" name="download" defaultChecked={!!item?.can_download} />
      {kb ? '下载文档和导出简介' : '允许下载和导出'}</label>
    {kb && <p className="muted small-text">成员可查看简介和文档列表。检索片段可能包含短文全文，下载权限可单独获取完整原文。</p>}
  </div>;
}

function permissionLabel(resource, item) {
  if (!['read', 'write'].includes(item.access)) return permissions[item.access];
  const labels = [permissions[item.access]];
  if (resource.kind === 'kb') {
    if (item.can_search) labels.push('检索片段');
    if (item.can_read) labels.push('读取原文');
    if (!item.can_search && !item.can_read && !item.can_download) labels.push('无文档读取权限');
  }
  if (resource.kind === 'agent' && item.can_run) labels.push('运行');
  if (item.can_download) labels.push('下载');
  return labels.join('、');
}

function MemberForm({ item, resource, onClose, saved }) {
  const [access, setAccess] = useState(item.access);
  return <Modal title={'设置权限 · ' + item.name} onClose={onClose}>
    <Form submitLabel="保存权限" onCancel={onClose} onSave={async values => {
      await api('/resources/' + resource.id + '/members/' + item.user_id, {
        method: 'PUT', body: { access, ...actionValues(resource, access, values), version: item.version },
      });
      saved('成员权限已更新');
    }}>
      <label className="field">本资源访问权限
        <select value={access} onChange={event => setAccess(event.target.value)}>
          {Object.entries(permissions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      {['read', 'write'].includes(access) && <ActionFields resource={resource} item={item} />}
    </Form>
  </Modal>;
}

function Impact({ data, run }) {
  return <section className="grant-impact stack" aria-live="polite">
    <strong>授权影响预览</strong>
    <div>涉及 {data.audience} 个成员身份，变更后 {data.selected} 个通过本条授权可访问，{data.unavailable} 个失去访问权。</div>
    {run && <div className={data.runnable < data.selected ? 'red-text' : ''}>其中 {data.runnable} 个可运行 Agent。请核对知识库版本、技能及执行策略。</div>}
    {[['agents', 'Agent 运行'], ['artifacts', '产物访问'], ['downloads', '产物下载']].map(([key, label]) =>
      (data[key].lost || data[key].gained) ? <div key={key} className={data[key].lost ? 'red-text' : ''}>
        {label} · {data[key].lost} 条依赖路径将失效，{data[key].gained} 条将生效</div> : null)}
    {data.partial && <div className="red-text">仅抽查了 {data.checked} 个身份、最多 64 个相关资源，影响可能更多。</div>}
    {data.affected?.map((item, i) => <div key={i}>本空间 · {item.name} ·
      {item.lost.map(k => ({ agents: '运行', artifacts: '访问', downloads: '下载' })[k]).join('、')}将受影响</div>)}
    {data.agent_updates?.length > 0 && <div>将同时切换 {data.agent_updates.length} 条 Agent 授权。任何一项校验失败，全部保留原版本。</div>}
    {(data.artifacts.lost > 0 || data.downloads.lost > 0) && <p>如需继续使用历史产物，请保留或恢复原授权版本，或用新版本重新生成。</p>}
    <small className="muted">按当前活跃成员与有效授权估算，同一成员在不同空间分别计算。保存时会重新校验权限。</small>
  </section>;
}

function Revoke({ item, onClose, saved }) {
  const [preview, setPreview] = useState(null);
  const path = '/grants/' + item.id;
  const body = { version: item.version };
  return <Modal title="撤回共享授权" onClose={onClose}>
    <Form onCancel={onClose} submitLabel={preview ? '撤回授权' : '预览撤回影响'} onSave={async () => {
      if (!preview) return setPreview(await api(path + '/preview', { method: 'POST', body: { ...body, revoke: true, include_affected: true } }));
      await api(path, { method: 'DELETE', body });
      saved('已撤回共享授权');
    }}>
      <p>撤回「{item.shared_name}」中的这条授权后，系统会按其他有效授权重新判断成员权限。</p>
      {preview && <Impact data={preview} />}
    </Form>
  </Modal>;
}

function GrantForm({ item, resource, data, hubs, onClose, saved }) {
  const [hub, setHub] = useState(item?.shared_id || hubs[0].id);
  const [preview, setPreview] = useState(null);
  const [version, setVersion] = useState(item?.resource_version || resource.versions[0].version);
  const [audience, setAudience] = useState({ space: item?.target_space_id ?? 'all', role: item?.role });
  const [agents, setAgents] = useState([]);
  const [warning, setWarning] = useState('');
  const pair = item && resource.kind === 'kb' && audience.space === (item.target_space_id ?? 'all') && audience.role === item.role;
  useEffect(() => {
    if (!item || resource.kind !== 'kb') return;
    let active = true;
    api('/grants/' + item.id + '/compatible-agents').then(rows => { if (active) setAgents(rows); })
      .catch(err => { if (active) setWarning(err.message); });
    return () => { active = false; };
  }, [item?.id, resource.kind]);
  const compatible = new Map();
  if (pair) for (const agent of agents) {
    if (agent.kb_version !== version) continue;
    if (!compatible.has(agent.id)) compatible.set(agent.id, { ...agent, bindings: [] });
    compatible.get(agent.id).bindings.push(agent);
  }
  const targets = data.directory.filter(space => data.participation.some(row =>
    row.space_id === space.id && row.hub_id === hub && row.status === 'active'));
  async function save(values) {
    const path = item ? '/grants/' + item.id : '/resources/' + resource.id + '/grants';
    const updates = [...compatible.values()].filter(a => values['agent_' + a.id]).map(a => ({
      grant_id: a.id, version: a.version, resource_version: Number(values['agent_' + a.id]),
    }));
    const body = {
      shared_id: hub, target_space_id: values.space === 'all' ? null : values.space, role: values.role,
      ...actionValues(resource, values.access, values), access: values.access,
      resource_version: Number(values.version), version: item?.version,
      ...(updates.length && { agent_updates: updates }),
    };
    const fingerprint = JSON.stringify(body);
    if (preview?.fingerprint !== fingerprint) {
      const impact = await api(path + '/preview', { method: 'POST', body: { ...body, include_affected: true } });
      setPreview({ fingerprint, impact, run: body.can_run });
      return;
    }
    await api(path, { method: item ? 'PUT' : 'POST', body });
    saved(item ? '共享授权已更新' : '已发布到共享空间');
  }

  return <Modal title={item ? '修改共享授权' : '发布到共享空间'} onClose={onClose}>
    <Form onSave={save} onCancel={onClose} submitLabel={!preview ? '预览授权影响' : item ? '保存授权' : '确认发布'}>
      <div className="stack" onChange={() => setPreview(null)}>
      <div className="form-grid">
        <label className="field">共享空间<select value={hub} disabled={!!item} onChange={e => setHub(e.target.value)}>
          {hubs.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
        </select></label>
        <label className="field">发布版本<select name="version" value={version} onChange={e => setVersion(Number(e.target.value))}>
          {resource.versions.map((v, i) => <option key={v.version} value={v.version}>v{v.version}{i === 0 ? '（最新）' : ''}</option>)}
        </select></label>
        <label className="field">参与空间<select name="space" required key={hub} defaultValue={item ? item.target_space_id ?? 'all' : ''}
          onChange={e => setAudience({ ...audience, space: e.target.value })}>
          <option value="" disabled>请选择参与空间</option>
          <option value="all">全部参与空间</option>
          {targets.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
        </select></label>
        <label className="field">成员角色<select name="role" required defaultValue={item?.role || ''}
          onChange={e => setAudience({ ...audience, role: e.target.value })}>
          <option value="" disabled>请选择角色</option>
          <option value="all">所有角色</option>
          {Object.entries(roleNames).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
        </select></label>
      </div>
      <label className="field">访问权限<select name="access" defaultValue={item?.access || 'read'}>
        <option value="read">只读</option><option value="write">可读写 · 提交修订供审核</option>
      </select></label>
      <ActionFields resource={resource} item={item} />
      {warning && <p className="error">未能读取配套版本 · {warning}</p>}
      {compatible.size > 0 && <div className="stack" key={version}>
        <strong>配套发布 Agent</strong>
        <small className="muted">仅列出同一受众中已授权且绑定知识库 v{version} 的版本，最多同时切换 5 项。请先核对所选 Agent 的配置和简介。</small>
        {[...compatible.values()].map(a => <label key={a.id} className="field">{a.name}<select name={'agent_' + a.id}>
          <option value="">保持 v{a.resource_version} 不变</option>
          {a.bindings.map(b => <option key={b.agent_version} value={b.agent_version}>
            切换至 v{b.agent_version} · {b.mode === 'read' ? '需原文权限' : '需检索权限'}</option>)}
        </select></label>)}
      </div>}
      </div>
      {preview && <Impact data={preview.impact} run={preview.run} />}
      <p className="muted small-text">共享固定在所选版本。{resource.kind === 'kb' && '仅本空间可见的文档不会共享。'}
        {resource.kind === 'agent' && '请在同一共享空间分别授权 Agent 所依赖的知识库版本。'}
        {['file', 'app'].includes(resource.kind) && 'Agent 产物的访问和下载还需每份来源资料的对应授权。'}匹配多条授权时，优先按具体空间、再按具体角色选择。访客不能提交修订。</p>
    </Form>
  </Modal>;
}

const agentLimits = {
  enabled: '允许运行', lock_config: '仅所有者可改能力配置',
  allow_read: '允许读取原文上下文', allow_model: '允许调用模型',
  allow_file: '允许生成静态报告', allow_app: '允许生成动态应用',
  allow_script: '允许在本空间沙箱执行脚本',
};

function LimitForm({ resource, onClose, saved }) {
  const limits = resource.limits;
  return <Modal title="设置 Agent 能力上限" onClose={onClose}>
    <Form submitLabel="保存上限" onCancel={onClose} onSave={async values => {
      const body = { version: limits.version, daily: Number(values.daily) };
      for (const key in agentLimits) body[key] = values[key] === 'on';
      await api('/resources/' + resource.id + '/agent-limits', { method: 'PUT', body });
      saved('已更新全部版本的能力上限');
    }}>
      <p className="muted">对本地和已共享的所有版本即时生效。实际运行还需符合版本配置、空间策略与成员授权。</p>
      <div className="agent-grid">{Object.entries(agentLimits).map(([key, label]) =>
        <label key={key} className="row"><input type="checkbox" name={key} defaultChecked={limits[key]} />{label}</label>)}</div>
      <label className="field">此 Agent 每日运行上限
        <input type="number" min="1" max="10000" required name="daily" defaultValue={limits.daily} />
      </label>
      <p className="muted small-text">本地和共享运行合并计数。关闭某项必需的读取或模型能力后，依赖该能力的版本将无法运行。</p>
    </Form>
  </Modal>;
}

export default function Permissions({ resource, data, hubs, reload, notify, openHubs }) {
  const [modal, setModal] = useState(null);
  const onClose = () => setModal(null);
  function saved(message) {
    onClose();
    notify(message);
    reload();
  }
  const props = { onClose, saved, resource, data, hubs, item: modal?.item };

  return <div className="stack">
    {resource.limits && <div className="panel">
      <div className="panel-title row between">
        <h3 className="row"><ShieldCheck size={17} />Agent 能力上限</h3>
        <button className="btn small" onClick={() => setModal({ type: 'limits' })}><Pencil />设置上限</button>
      </div>
      <div className="list-item row">
        <span className={'badge ' + (resource.limits.enabled ? 'green' : 'orange')}>{resource.limits.enabled ? '已开放' : '已暂停'}</span>
        <span>每日最多 {resource.limits.daily} 次</span>
        <span className="muted">{resource.limits.lock_config ? '仅所有者可改配置' : '本空间有写权限的非访客可改配置'}</span>
      </div>
    </div>}
    <div className="panel">
      <div className="panel-title row between">
        <h3 className="row"><Share2 size={17} />共享授权</h3>
        {!!hubs.length && <button className="btn small primary" onClick={() => setModal({ type: 'grant' })}>
          <Plus />发布授权</button>}
      </div>
      {resource.grants.length > 0 ? <div className="table-wrap"><table>
        <thead><tr><th>共享空间</th><th>发布版本</th><th>授权范围</th><th>权限</th><th>操作</th></tr></thead>
        <tbody>{resource.grants.map(grant => <tr key={grant.id}>
          <td>{grant.shared_name}</td><td>v{grant.resource_version}</td>
          <td>{grant.target_space_name || '全部参与空间'} · {roleNames[grant.role] || '所有角色'}</td>
          <td className="resource-permissions">{permissionLabel(resource, grant)}</td>
          <td><div className="row">
            <button className="btn small" onClick={() => setModal({ type: 'grant', item: grant })}>修改</button>
            <button className="btn small ghost red-text" onClick={() => setModal({ type: 'revoke', item: grant })}>撤回</button>
          </div></td>
        </tr>)}</tbody>
      </table></div> : <Empty icon={ShieldCheck} title="资源仅在本空间可见"
        description={hubs.length ? '发布授权后，符合条件的成员可在共享空间访问指定版本。' : '先创建或加入共享空间，再为这项资源发布授权。'}>
        {!hubs.length && <button className="btn" onClick={openHubs}>前往共享空间</button>}
      </Empty>}
    </div>
    <div className="panel">
      <h3 className="panel-title row"><UsersRound size={17} />本空间成员权限</h3>
      {resource.members.length ? resource.members.map(item => <div key={item.user_id} className="list-item row between">
        <div className="row"><Avatar name={item.name} /><strong>{item.name}</strong><span className="muted">{roleNames[item.role]}</span></div>
        <div className="row"><span>{permissionLabel(resource, item)}</span>
          <button className="icon-btn" aria-label={'设置权限 ' + item.name} onClick={() => setModal({ type: 'member', item })}><Pencil size={15} /></button>
        </div>
      </div>) : <p className="list-item muted">空间目前只有所有者。添加成员后，可在这里调整单项资源的访问权限。</p>}
    </div>
    {modal?.type === 'limits' && <LimitForm {...props} />}
    {modal?.type === 'member' && <MemberForm {...props} />}
    {modal?.type === 'grant' && hubs.length > 0 && <GrantForm {...props} />}
    {modal?.type === 'revoke' && <Revoke {...props} />}
  </div>;
}
