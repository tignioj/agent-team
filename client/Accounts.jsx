import React, { useState } from 'react';
import { Check, Copy, UserPlus } from 'lucide-react';
import { api, Avatar, Confirm, Form, formatTime, Modal, PageHeader } from './ui.jsx';
import { OidcButton } from './SignIn.jsx';
import Ownership, { Handoffs } from './Ownership.jsx';
import AdminHandoff from './AdminHandoff.jsx';
import PersonalData from './PersonalData.jsx';
import './governance.css';

function InviteForm({ onClose, refresh, oidc }) {
  const [link, setLink] = useState('');
  const [copied, setCopied] = useState(false);
  async function create(body) {
    const invite = await api('/invitations', { method: 'POST', body });
    setLink(location.origin + '/#join=' + invite.token);
    await refresh();
  }
  return <Modal title={link ? '邀请链接已生成' : '邀请企业成员'} onClose={onClose}>
    {link ? <div className="stack">
      <p>请将链接发送给受邀人。链接仅在此处展示一次，7 天内有效，注册后失效。</p>
      {oidc && <p className="muted">受邀人可打开链接，使用邮箱与邀请一致的企业账号单点登录。</p>}
      <textarea readOnly value={link} aria-label="邀请链接" onFocus={event => event.target.select()} rows="3" />
      <div className="row">
        <button className="btn primary" onClick={async () => {
          try { await navigator.clipboard.writeText(link); setCopied(true); }
          catch { document.querySelector('[aria-label="邀请链接"]').select(); }
        }}>{copied ? <Check /> : <Copy />}{copied ? '已复制' : '复制链接'}</button>
        <button className="btn" onClick={onClose}>完成</button>
      </div>
    </div> : <Form onSave={create} submitLabel="生成邀请链接" onCancel={onClose}>
      <label className="field">成员邮箱<input name="email" type="email" autoFocus required placeholder="name@company.com" /></label>
      <p className="muted">成员通过邀请链接注册后，可在「空间成员」中加入指定空间。</p>
    </Form>}
  </Modal>;
}

export function UsersPage({ data, refresh, notify }) {
  const [personal, setPersonal] = useState(false);
  const [invite, setInvite] = useState(false);
  const [ownership, setOwnership] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const { users, invites, user } = data;
  function enable(member) {
    setConfirm({
      title: '启用企业成员', confirmLabel: '启用',
      message: '启用后「' + member.name + '」可重新登录并使用现有空间权限。等待确认的应急交接将自动撤销。',
      onConfirm: async () => {
        await api('/users/' + member.id, {
          method: 'PATCH', body: { active: true, version: member.version },
        });
        await refresh();
        notify('成员已启用');
      },
    });
  }
  return <>
    <PageHeader title="企业成员" description={data.tenant.name + ' · ' + users.length + ' 位成员'}>
      <button className="btn" onClick={() => setPersonal(true)}>个人对话与记忆</button>
      {!!user.is_admin && <button className="btn primary" onClick={() => setInvite(true)}><UserPlus />邀请成员</button>}
    </PageHeader>
    <div className="stack">
      <Handoffs {...{ data, refresh, notify }} />
      <AdminHandoff {...{ data, refresh, notify }} />
      {data.oidc && <div className="panel list-item row between">
        <div><strong>我的企业单点登录</strong><div className="muted small-text">
          {data.oidc.linked ? '已绑定 ' + user.email : '请使用已验证邮箱为 ' + user.email + ' 的企业账号。'}
        </div></div>
        {data.oidc.linked ? <span className="badge green">已绑定</span>
          : <OidcButton link onError={message => notify(message, 'error')} />}
      </div>}
      {invites.length > 0 && <div className="panel">
        <h3 className="panel-title">待接受的邀请</h3>
        {invites.map(item => <div className="list-item row between" key={item.id}>
          <div>{item.email}<div className="muted small-text">{formatTime(item.expires_at)} 到期</div></div>
          <button className="btn small" onClick={() => setConfirm({
            title: '撤销邀请', message: '撤销后，发送给 ' + item.email + ' 的链接将立即失效。',
            confirmLabel: '撤销邀请', onConfirm: async () => {
              await api('/invitations/' + item.id, { method: 'DELETE' });
              await refresh();
              notify('邀请已撤销');
            },
          })}>撤销邀请</button>
        </div>)}
      </div>}
      <div className="panel table-wrap"><table>
        <thead><tr><th>成员</th><th>企业角色</th><th>状态</th><th>加入时间</th><th /></tr></thead>
        <tbody>{users.map(member => <tr key={member.id}>
          <td><div className="row"><Avatar name={member.name} /><div>
            <strong>{member.name}</strong><div className="muted small-text">{member.email}</div>
          </div></div></td>
          <td>{member.is_admin ? '企业管理员' : '成员'}</td>
          <td><span className={member.active ? 'badge green' : 'badge'}>{member.active ? '正常' : '已停用'}</span></td>
          <td className="muted">{formatTime(member.created_at)}</td>
          <td>{!!user.is_admin && member.id !== user.id && <div className="gov-actions">
            {!member.active && <button className="btn small" onClick={() => setOwnership(member)}>空间交接</button>}
            <button className="btn ghost small" onClick={() => member.active ? setOwnership(member) : enable(member)}>
              {member.active ? '停用' : '启用'}</button>
          </div>}</td>
        </tr>)}</tbody>
      </table></div>
      {!!user.is_admin && <small className="muted">企业 ID　{data.tenant.id}</small>}
    </div>
    {personal && <PersonalData close={() => setPersonal(false)} />}
    {!!user.is_admin && invite && <InviteForm onClose={() => setInvite(false)} refresh={refresh} oidc={data.oidc} />}
    {!!user.is_admin && ownership && <Ownership member={ownership} {...{ data, refresh, notify }} onClose={() => setOwnership(null)} />}
    {!!user.is_admin && confirm && <Confirm {...confirm} onClose={() => setConfirm(null)} />}
  </>;
}
