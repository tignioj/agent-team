import React, { useEffect, useState } from 'react';
import { Building2, FileText, FolderOpen, Share2, UsersRound } from 'lucide-react';
import { api, Form, Logo } from './ui.jsx';

export function OidcButton({ token, link, primary, onError }) {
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
