import React, { useEffect, useState } from 'react';
import { Boxes, ChevronDown, Network, Pencil, Plus, Search, UserPlus, Users } from 'lucide-react';
import { api, Avatar, Confirm, Empty, Form, Modal, PageHeader, roleNames } from './ui.jsx';
import './governance.css';

function NoSpace({ openSpaceForm }) {
  return (
    <Empty icon={Boxes} title="先创建一个空间" description="创建空间后，可以添加成员或申请加入共享空间。">
      <button className="btn primary" onClick={openSpaceForm}><Plus size={16} />新建空间</button>
    </Empty>
  );
}

function useChanges(refresh, notify) {
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);

  async function save(path, body, message, method = 'POST') {
    if (busy) return;
    setBusy(true);
    try {
      await api(path, { method, body });
      setDialog(null);
      notify(message);
      await refresh();
    } catch (error) {
      if ([403, 404, 409].includes(error.status)) {
        setDialog(null);
        await refresh();
      } else if (dialog) {
        throw error;
      }
      notify(error.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  function confirm(title, message, confirmLabel, onConfirm) {
    setDialog({ type: 'confirm', title, message, confirmLabel, onConfirm });
  }

  return { dialog, setDialog, close: () => setDialog(null), confirm, busy, save };
}

function ActionForm({ title, onSubmit, changes, submitLabel, children }) {
  return (
    <Modal title={title} onClose={changes.close}>
      <Form onSave={onSubmit} onCancel={changes.close} submitLabel={submitLabel}>{children}</Form>
    </Modal>
  );
}

function SearchBox({ query, setQuery, placeholder }) {
  return (
    <label className="gov-search">
      <Search size={16} />
      <input type="search" value={query} onChange={event => setQuery(event.target.value)}
        aria-label={placeholder} placeholder={placeholder} />
    </label>
  );
}

export function MembersPage(props) {
  if (!props.space) return <NoSpace {...props} />;
  return <Members key={props.data.user.id + props.space.id} {...props} />;
}

function Members({ space, data, users, refresh, notify }) {
  const path = `/spaces/${space.id}`;
  const [members, setMembers] = useState([]);
  const [rejoins, setRejoins] = useState([]);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const changes = useChanges(refresh, notify);
  const { save, dialog, setDialog, confirm, busy } = changes;
  const owner = space.role === 'owner';
  const manages = owner || space.role === 'admin';
  const roles = owner ? ['admin', 'editor', 'viewer'] : ['editor', 'viewer'];
  const transfer = data.transfers.find(item => item.space_id === space.id);

  useEffect(() => {
    let current = true;
    api(`${path}/members`).then(result => {
      if (current) {
        setMembers(result.members);
        setRejoins(result.owner_rejoins);
        setError('');
      }
    }).catch(reason => {
      if (current) {
        setMembers([]);
        setRejoins([]);
        setError(reason.message);
      }
    });
    return () => { current = false; };
  }, [path, data]);

  const memberIds = new Set(members.map(member => member.user_id));
  const ownerOnly = new Map(rejoins.map(item => [item.user_id, item]));
  const prior = ownerOnly.get(dialog?.userId);
  const available = users.filter(user => user.active && !memberIds.has(user.id));
  const filtered = members.filter(member =>
    `${member.name} ${member.email}`.toLowerCase().includes(query.trim().toLowerCase())
  );

  function remove(member, self) {
    const label = self ? '退出空间' : '移除成员';
    const whom = self ? '你' : member.name;
    confirm(label, `${whom}将失去通过「${space.name}」获得的资源和共享空间访问权限。`, label, () =>
      save(`${path}/members/${member.user_id}`, { version: member.version },
        self ? '已退出空间' : '成员已移除', 'DELETE'));
  }

  function offerTransfer(member) {
    confirm('转让空间所有权',
      `「${member.name}」接受后将成为「${space.name}」的所有者，并接管该空间发起的共享空间。`,
      '发起转让', () => save(`${path}/transfer`, {
        to_user_id: member.user_id, version: space.version,
      }, '已发起所有权转让'));
  }

  function respond(decision, message) {
    save(`${path}/transfer/${decision}`, { version: transfer.version }, message);
  }

  function changeMember({ user_id, role, agent_access }) {
    const member = dialog.member;
    if (member) {
      return save(`${path}/members/${member.user_id}`, { role, agent_access, version: member.version },
        '成员权限已更新', 'PATCH');
    }
    return save(`${path}/members`, { user_id, role, agent_access }, '成员已添加');
  }

  return (
    <>
      <PageHeader title="空间成员" description={`${space.name} · ${space.member_count} 位成员`}>
        {owner && <button className="btn" onClick={() => setDialog({ type: 'rename', version: space.version })}>
          <Pencil size={15} />重命名
        </button>}
        {manages && <button className="btn primary" disabled={!members.length}
          onClick={() => setDialog({ type: 'add' })}><UserPlus size={16} />添加成员</button>}
      </PageHeader>
      <div className="stack">
        {transfer && <div className="gov-notice">
          {owner ? <>
            <span>正等待 {members.find(item => item.user_id === transfer.to_user_id)?.name || '接收人'} 确认接管空间</span>
            <button className="btn small" disabled={busy} onClick={() => respond('cancel', '已撤销转让')}>撤销转让</button>
          </> : <>
            <span>{transfer.recovery_by ? '企业管理员发起应急交接，邀请你接管' : '空间所有者邀请你接管'}「{space.name}」</span>
            <div className="row">
              <button className="btn small" disabled={busy} onClick={() => respond('reject', '已拒绝转让')}>拒绝</button>
              <button className="btn primary small" disabled={busy} onClick={() => respond('accept', '已接管空间')}>接受转让</button>
            </div>
          </>}
        </div>}
        <SearchBox query={query} setQuery={setQuery} placeholder="搜索成员姓名或邮箱" />
        <div className="panel table-wrap">
          {error ? <Empty icon={Users} title="成员列表加载失败" description={error}>
            <button className="btn" onClick={() => refresh()}>重试</button>
          </Empty> : <table className="gov-members">
            <thead><tr><th>成员</th><th>空间角色</th><th>操作</th></tr></thead>
            <tbody>
              {filtered.map(member => {
                const self = member.user_id === data.user.id;
                const editable = !self && manages && roles.includes(member.role);
                return <tr key={member.user_id}>
                  <td>
                    <div className="row">
                      <Avatar name={member.name} />
                      <div className="gov-identity">
                        <div>{member.name}{self && <span className="muted">（你）</span>}
                          {!member.active && <span className="badge red">已停用</span>}
                        </div>
                        <small className="muted">{member.email}</small>
                      </div>
                    </div>
                  </td>
                  <td><span className={member.role === 'owner' ? 'badge green' : 'badge'}>
                    {roleNames[member.role]}
                  </span>{member.role !== 'owner' && member.agent_access !== 'inherit' &&
                    <div className="muted small-text">{member.agent_access === 'deny' ? '禁止运行 Agent' : '允许运行 Agent'}</div>}</td>
                  <td><div className="gov-actions">
                    {editable && !!member.active && <button className="btn small ghost"
                      onClick={() => setDialog({ type: 'role', member })}>调整角色</button>}
                    {editable && !!member.active && owner && !transfer &&
                      <button className="btn small ghost" onClick={() => offerTransfer(member)}>转让所有权</button>}
                    {(editable || (self && !owner)) &&
                      <button className="btn small ghost gov-danger" onClick={() => remove(member, self)}>
                        {self ? '退出空间' : '移除'}
                      </button>}
                  </div></td>
                </tr>;
              })}
              {!filtered.length && <tr><td colSpan="3" className="gov-blank muted">
                {members.length ? '没有匹配的成员' : '正在加载成员…'}
              </td></tr>}
            </tbody>
          </table>}
        </div>
      </div>

      {dialog?.type === 'confirm' && <Confirm {...dialog} onClose={changes.close} />}
      {dialog?.type === 'rename' && <ActionForm title="重命名空间" changes={changes} submitLabel="保存"
        onSubmit={({ name }) => save(path, { name, version: dialog.version }, '空间名称已更新', 'PATCH')}>
        <label className="field">空间名称
          <input name="name" defaultValue={space.name} autoFocus required maxLength={80} />
        </label>
      </ActionForm>}
      {dialog?.type === 'add' && !available.length && <Modal title="添加成员" onClose={changes.close}>
        <Empty icon={Users} title="所有可用的企业成员都已加入" description="企业管理员可以在企业成员页面邀请新用户。" />
      </Modal>}
      {(dialog?.type === 'role' || (dialog?.type === 'add' && available.length > 0)) &&
        <ActionForm title={dialog.member ? '调整角色' : '添加成员'} changes={changes}
          submitLabel={dialog.member ? '保存' : '添加'} onSubmit={changeMember}>
          {dialog.member ? <div className="row"><Avatar name={dialog.member.name} />{dialog.member.name}</div> :
            <label className="field">企业成员
              <select name="user_id" defaultValue="" required autoFocus
                onChange={event => setDialog({ type: 'add', userId: event.target.value })}>
                <option value="" disabled>选择要添加的成员</option>
                {available.map(user => <option key={user.id} value={user.id} disabled={!owner && ownerOnly.has(user.id)}>
                  {user.name} · {user.email}{!owner && ownerOnly.has(user.id) ? '（仅所有者可重新添加）' : ''}
                </option>)}
              </select>
              {owner && prior && <small className="muted">该成员离开前有单独限制。重新加入后按本次设置授权，原资源权限例外已清除。</small>}
            </label>}
          <label className="field">空间角色
            <select name="role" defaultValue={dialog.member?.role || 'viewer'}>
              {roles.map(role => <option key={role} value={role}>{roleNames[role]}</option>)}
            </select>
          </label>
          {owner && <label className="field">Agent 运行权限
            <select name="agent_access" key={dialog.userId}
              defaultValue={dialog.member?.agent_access || (prior?.agent_denied ? 'deny' : 'inherit')}>
              <option value="inherit">跟随角色（访客默认关闭）</option>
              <option value="allow">允许使用已授权的 Agent</option>
              <option value="deny">禁止在本空间及共享空间运行</option>
            </select>
            <small className="muted">禁止运行优先于单项授权。开启后仍需满足资源和知识库权限。</small>
          </label>}
        </ActionForm>}
    </>
  );
}

const statusLabels = {
  active: '已加入', pending: '申请中', invited: '收到邀请', rejected: '已结束', left: '已退出',
};
const decisions = {
  apply: '已提交加入申请', approve: '已通过申请', reject: '已拒绝申请', cancel: '已撤回',
  accept: '已加入共享空间', decline: '已拒绝邀请', leave: '已退出共享空间',
  remove: '已移除参与空间', invite: '已发出邀请',
};

function Participation({ row, name, host, manager, decide, changes }) {
  const { busy, confirm } = changes;
  return (
    <div className="gov-participant">
      <div className="row">
        <span className="gov-name">{name}</span>
        {host && <span className="badge green">发起空间</span>}
        {row.status === 'pending' && <span className="badge orange">申请加入</span>}
        {row.status === 'invited' && <span className="badge">已邀请</span>}
      </div>
      {manager && !host && <div className="gov-actions">
        {row.status === 'pending' && <>
          <button className="btn small" disabled={busy} onClick={() => decide(row, 'reject')}>拒绝</button>
          <button className="btn small primary" disabled={busy} onClick={() => decide(row, 'approve')}>通过申请</button>
        </>}
        {row.status === 'invited' && <button className="btn small ghost" disabled={busy}
          onClick={() => decide(row, 'cancel')}>撤回邀请</button>}
        {row.status === 'active' && <button className="btn small ghost gov-danger" onClick={() =>
          confirm('移除参与空间', `「${name}」的成员将失去通过该空间获得的访问权限，该空间发布的共享授权也会撤回。`,
            '移除空间', () => decide(row, 'remove'))}>移除</button>}
      </div>}
    </div>
  );
}

function HubRow({ hub, space, names, changes, openResources }) {
  const [expanded, setExpanded] = useState(false);
  const { setDialog, confirm, busy, save } = changes;
  const isOwner = space.role === 'owner';
  const { own, manager, participants, requests } = hub;
  const joined = own.status === 'active';
  const path = `/hubs/${hub.id}`;

  function decide(row, decision) {
    return save(`${path}/spaces/${row.space_id}/${decision}`, { version: row.version }, decisions[decision]);
  }

  function dissolve() {
    confirm('解散共享空间', `「${hub.name}」的所有参与空间将退出，已发布到这里的资源授权会一并撤回。`,
      '解散共享空间', () => save(path, { version: hub.version }, '共享空间已解散', 'DELETE'));
  }

  function leave() {
    confirm('退出共享空间', `「${space.name}」的成员将失去通过「${hub.name}」获得的访问权限。本空间发布到这里的授权也会撤回。`,
      '退出共享空间', () => decide(own, 'leave'));
  }

  return (
    <section className="gov-hub">
      <div className="gov-hub-main">
        <div className="gov-hub-title">
          <span className={joined ? 'gov-logo joined' : 'gov-logo'}><Network size={19} /></span>
          <div>
            <div className="row">
              <strong className="gov-name">{hub.name}</strong>
              {joined && <span className="badge green">{manager ? '我管理的' : '已加入'}</span>}
              {!joined && own.status && <span className={own.status === 'invited' ? 'badge orange' : 'badge'}>
                {statusLabels[own.status]}
              </span>}
            </div>
            <div className="muted">由 {names.get(hub.host_space_id)} 发起</div>
          </div>
        </div>
        <div className="gov-actions">
          {joined && <>
            <button className="btn small" onClick={() => openResources(hub.id)}>查看资源</button>
            <button className={requests ? 'btn small primary' : 'btn small ghost'}
              aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {requests ? `待审批 ${requests}` : manager ? '管理' : '参与空间'}
              <ChevronDown size={15} className={expanded ? 'gov-up' : ''} />
            </button>
          </>}
          {isOwner && own.status === 'pending' &&
            <button className="btn small" disabled={busy} onClick={() => decide(own, 'cancel')}>撤回申请</button>}
          {isOwner && own.status === 'invited' && <>
            <button className="btn small" disabled={busy} onClick={() => decide(own, 'decline')}>拒绝</button>
            <button className="btn small primary" disabled={busy} onClick={() => decide(own, 'accept')}>接受邀请</button>
          </>}
          {isOwner && !['active', 'pending', 'invited'].includes(own.status) &&
            <button className="btn small" disabled={busy} onClick={() => decide(own, 'apply')}>申请加入</button>}
        </div>
      </div>
      {joined && expanded && <div className="gov-hub-body">
        {participants.map(row => <Participation key={row.space_id} row={row} manager={manager}
          host={row.space_id === hub.host_space_id} name={names.get(row.space_id)}
          decide={decide} changes={changes} />)}
        {isOwner && <div className="gov-actions gov-options">
          {manager && <button className="btn small" onClick={() => setDialog({ type: 'invite', hub })}>
            <Plus size={15} />邀请空间</button>}
          <button className="btn small ghost gov-danger" onClick={manager ? dissolve : leave}>
            {manager ? '解散共享空间' : '退出共享空间'}
          </button>
        </div>}
      </div>}
    </section>
  );
}

function InviteSpace({ changes, directory }) {
  const { hub } = changes.dialog;
  const options = directory.filter(space =>
    !hub.participants.some(row => row.space_id === space.id));
  if (!options.length) {
    return <Modal title="邀请空间" onClose={changes.close}>
      <Empty icon={Boxes} title="暂无可邀请的空间" description="现有空间均已加入，或正在等待确认。" />
    </Modal>;
  }
  return (
    <ActionForm title="邀请空间" changes={changes} submitLabel="发送邀请"
      onSubmit={({ space_id }) => changes.save(`/hubs/${hub.id}/spaces/${space_id}/invite`,
        { version: hub.rows.find(row => row.space_id === space_id)?.version }, decisions.invite)}>
      <label className="field">邀请加入「{hub.name}」
        <select name="space_id" defaultValue="" required autoFocus>
          <option value="" disabled>选择要邀请的空间</option>
          {options.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
        </select>
      </label>
      <span className="muted">对方空间所有者接受邀请后生效。</span>
    </ActionForm>
  );
}

export function HubsPage(props) {
  if (!props.space) return <NoSpace {...props} />;
  return <Hubs key={props.data.user.id + props.space.id} {...props} />;
}

function Hubs({ space, data, refresh, notify, openResources }) {
  const [query, setQuery] = useState('');
  const changes = useChanges(refresh, notify);
  const { save, dialog, setDialog } = changes;
  const isOwner = space.role === 'owner';
  const names = new Map(data.directory.map(item => [item.id, item.name]));
  const hubs = data.hubs.map(hub => {
    const rows = data.participation.filter(row => row.hub_id === hub.id);
    const own = rows.find(row => row.space_id === space.id) || { space_id: space.id };
    const manager = isOwner && hub.host_space_id === space.id;
    const requests = manager ? rows.filter(row => row.status === 'pending').length : 0;
    const participants = rows.filter(row => row.status === 'active' ||
      (manager && ['invited', 'pending'].includes(row.status)));
    const priority = requests || own.status === 'invited' ? 0 : own.status === 'active' ? 1 : 2;
    return { ...hub, own, manager, requests, participants, rows, priority };
  }).filter(hub => hub.name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => a.priority - b.priority);

  return (
    <>
      <PageHeader title="共享空间" description={isOwner
        ? `以「${space.name}」的身份加入共享空间，成员可访问获授权的资源。`
        : `当前空间为「${space.name}」，由空间所有者申请加入或接受邀请。`}>
        {isOwner && <button className="btn primary" onClick={() => setDialog({ type: 'create' })}>
          <Plus size={16} />新建共享空间
        </button>}
      </PageHeader>
      <div className="stack">
        {data.hubs.length > 0 && <SearchBox query={query} setQuery={setQuery} placeholder="搜索共享空间" />}
        <div className="panel gov-hubs">
          {hubs.map(hub => <HubRow key={hub.id} hub={hub} space={space}
            names={names} changes={changes} openResources={openResources} />)}
          {!hubs.length && (data.hubs.length ?
            <Empty icon={Search} title="没有匹配的共享空间" /> :
            <Empty icon={Network} title="暂无共享空间"
              description="空间所有者可以新建共享空间，并邀请其他空间加入。" />)}
        </div>
      </div>
      {dialog?.type === 'confirm' && <Confirm {...dialog} onClose={changes.close} />}
      {dialog?.type === 'invite' && <InviteSpace changes={changes} directory={data.directory} />}
      {dialog?.type === 'create' &&
        <ActionForm title="新建共享空间" changes={changes} submitLabel="创建"
          onSubmit={({ name }) => save('/hubs', { name, space_id: space.id }, '共享空间已创建')}>
          <label className="field">共享空间名称
            <input name="name" autoFocus placeholder="例如，客户协作" required maxLength={80} />
          </label>
          <span className="muted">「{space.name}」将作为发起空间加入，由你审批其他空间的加入申请。</span>
        </ActionForm>}
    </>
  );
}
