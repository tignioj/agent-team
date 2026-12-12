import React, { useEffect, useState } from 'react';
import { Building2, Check, Copy, FileText, FolderOpen, Share2, UserPlus, UsersRound } from 'lucide-react';
import { api, Avatar, Confirm, Form, formatTime, Logo, Modal, PageHeader } from './ui.jsx';
import Ownership, { Handoffs } from './Ownership.jsx';
import AdminHandoff from './AdminHandoff.jsx';
import PersonalData from './PersonalData.jsx';

function OidcButton({ token, link, primary, onError }) {
  const [busy, setBusy] = useState(false);
  async function start() {
    setBusy(true);
    try {
      const { url } = await api('/oidc/start', { method: 'POST', body: { token, link } });
      location.assign(url);
    } catch (err) {
      setBusy(false);
      onError(err.message);
    }
  }
  return <button type="button" className={primary ? 'btn primary' : 'btn'} disabled={busy} onClick={start}>
    <Building2 />{busy ? '正在跳转…' : link ? '绑定企业账号' : token ? '使用企业单点登录加入' : '企业单点登录'}
  </button>;
}

export function SignIn({ token, onLogin }) {
  const [mode, setMode] = useState(token ? 'join' : 'login');
  const [invite, setInvite] = useState(null);
  const [oidc, setOidc] = useState(null);
  const [error, setError] = useState(() => location.hash === '#oidc=failed'
    ? '单点登录未完成。请核对企业账号和邮箱。首次加入请重新打开邀请链接，已有本地账号请登录后在「企业成员」绑定。' : '');
  useEffect(() => {
    if (location.hash === '#oidc=failed') history.replaceState(null, '', location.pathname);
    api('/oidc').then(setOidc).catch(err => {
      setError(err.message);
      setOidc({ local: true });
    });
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
        {error && <p role="alert" className="error">{error}</p>}
        {oidc?.local && (!joining || invite) && <Form key={mode} onSave={submit} submitLabel={login ? '登录' : title}>
          {mode === 'register' && <label className="field">企业名称<input autoFocus name="tenant" maxLength="80" required /></label>}
          {!login && <label className="field">姓名<input name="name" autoComplete="name" maxLength="40" required /></label>}
          <label className="field">邮箱<input name="email" type="email" autoFocus={login} autoComplete="username"
            placeholder="name@company.com" defaultValue={invite?.email} readOnly={joining} required /></label>
          <label className="field">密码<input name="password" type="password" required minLength={login ? 1 : 10}
            maxLength="256" autoComplete={login ? 'current-password' : 'new-password'} placeholder={login ? '输入密码' : '至少 10 个字符'} /></label>
        </Form>}
        {oidc?.enabled && (login || invite?.oidc) && <div className="modal-actions">
          <OidcButton token={token} primary={!oidc.local} onError={setError} />
        </div>}
        {oidc && !oidc.local && invite && !invite.oidc && <p className="error">该企业不支持本次单点登录，请联系管理员。</p>}
        {(oidc?.local || joining) && <div className="auth-switch">{login ? '首次使用同域？' : '已有账号？'}
          <button className="text-btn" onClick={() => {
            if (joining) location.replace(location.pathname);
            else setMode(login ? 'register' : 'login');
          }}>{login ? '创建企业' : '返回登录'}</button>
        </div>}
      </div>
    </section>
  </main>;
}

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
