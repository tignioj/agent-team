import React, { useEffect, useState } from 'react';
import { Check, Copy, FileText, FolderOpen, Share2, UserPlus, UsersRound } from 'lucide-react';
import { api, Avatar, Confirm, Form, formatTime, Logo, Modal, PageHeader } from './ui.jsx';

export function SignIn({ token, onLogin }) {
  const [mode, setMode] = useState(token ? 'join' : 'login');
  const [invite, setInvite] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (token) api('/invitations/inspect', { method: 'POST', body: { token } })
      .then(setInvite).catch(err => setError(err.message));
  }, [token]);

  const login = mode === 'login';
  const joining = mode === 'join';
  const title = login ? '登录同域' : joining ? '加入企业' : '创建企业';
  async function submit(values) {
    const path = joining ? '/invitations/accept' : login ? '/login' : '/register';
    await api(path, { method: 'POST', body: { ...values, token } });
    await onLogin();
  }
  return <main className="sign-in">
    <section className="art">
      <Logo />
      <div className="art-grid" aria-hidden="true">
        <div className="orbit outer"></div><div className="orbit inner"></div>
        <div className="art-tiles"><i /><i /><i /></div>
        <span><UsersRound /></span><span><Share2 /></span><span><FileText /></span><span><FolderOpen /></span>
      </div>
    </section>
    <section className="auth-shell">
      <div className="auth-box">
        <Logo />
        <h1>{title}</h1>
        <p className="muted">{login ? '使用企业成员账号进入工作空间' : joining
          ? invite && '你受邀加入「' + invite.tenant_name + '」'
          : '创建后，你将成为企业管理员，可邀请团队成员。'}</p>
        {error && <p className="error">{error}</p>}
        {(!joining || invite) && <Form key={mode} onSave={submit} submitLabel={login ? '登录' : title}>
          {mode === 'register' && <label className="field">企业名称<input autoFocus name="tenant" maxLength="80" required /></label>}
          {!login && <label className="field">姓名<input name="name" autoComplete="name" maxLength="40" required /></label>}
          <label className="field">邮箱<input name="email" type="email" autoFocus={login} autoComplete="username"
            placeholder="name@company.com" defaultValue={invite?.email} readOnly={joining} required /></label>
          <label className="field">密码<input name="password" type="password" required minLength={login ? 1 : 10}
            maxLength="256" autoComplete={login ? 'current-password' : 'new-password'} placeholder={login ? '输入密码' : '至少 10 个字符'} /></label>
        </Form>}
        <div className="auth-switch">{login ? '首次使用同域？' : '已有账号？'}
          <button className="text-btn" onClick={() => {
            if (joining) location.replace(location.pathname);
            else setMode(login ? 'register' : 'login');
          }}>{login ? '创建企业' : '返回登录'}</button>
        </div>
      </div>
    </section>
  </main>;
}

function InviteForm({ onClose, refresh }) {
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
  const [invite, setInvite] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const { users, invites, user } = data;
  function changeStatus(member) {
    const label = member.active ? '停用' : '启用';
    setConfirm({
      title: label + '企业成员', confirmLabel: label,
      message: member.active ? '停用「' + member.name + '」后，所有登录会话立即失效，待处理的导出和变更将被取消。' :
        '启用后「' + member.name + '」可重新登录并使用原有空间权限。',
      onConfirm: async () => {
        await api('/users/' + member.id, {
          method: 'PATCH', body: { active: !member.active, version: member.version },
        });
        await refresh();
        notify('成员已' + label);
      },
    });
  }
  return <>
    <PageHeader title="企业成员" description={data.tenant.name + ' · ' + users.length + ' 位成员'}>
      {!!user.is_admin && <button className="btn primary" onClick={() => setInvite(true)}><UserPlus />邀请成员</button>}
    </PageHeader>
    <div className="stack">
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
          <td>{!!user.is_admin && member.id !== user.id &&
            <button className="btn ghost small" onClick={() => changeStatus(member)}>{member.active ? '停用' : '启用'}</button>}</td>
        </tr>)}</tbody>
      </table></div>
    </div>
    {invite && <InviteForm onClose={() => setInvite(false)} refresh={refresh} />}
    {confirm && <Confirm {...confirm} onClose={() => setConfirm(null)} />}
  </>;
}
