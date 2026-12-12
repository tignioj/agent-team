import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Building2, Check, ChevronDown, CircleAlert, FolderClosed, LayoutDashboard, Library, LogOut, Menu,
  MessagesSquare, Network, Plug, Puzzle, Plus, RefreshCw, ScrollText, Users, UsersRound, X,
} from 'lucide-react';
import './style.css';
import { api, Avatar, Empty, Form, Logo, Modal, roleNames, setActingUser } from './ui.jsx';
import { SignIn, UsersPage } from './Accounts.jsx';
import { HubsPage, MembersPage } from './Governance.jsx';
import Resources from './Resources.jsx';
import Connectors from './Connectors.jsx';
import { useWorkspaceData } from './workspace-data.js';

const Workbench = lazy(() => import('./Workbench.jsx'));
const Skills = lazy(() => import('./Skills.jsx'));
const Chats = lazy(() => import('./Chats.jsx'));
const AuditPage = lazy(() => import('./Audit.jsx'));

class Section extends React.Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (this.state.failed) return <div className="panel"><Empty icon={CircleAlert} title="页面加载失败"
      description="请检查连接后重新加载页面。">
      <button className="btn" onClick={() => location.reload()}>重新加载</button>
    </Empty></div>;
    return <Suspense fallback={<p role="status" className="muted">正在加载页面…</p>}>{this.props.children}</Suspense>;
  }
}

const navigation = [
  ['workbench', '工作台', LayoutDashboard],
  ['resources', '资源库', Library], ['chats', '群聊', MessagesSquare], ['sources', '数据源与 MCP', Plug],
  ['skills', '技能与配额', Puzzle], ['members', '空间成员', Users],
  ['hubs', '共享空间', Network], ['users', '企业成员', UsersRound], ['audit', '审计日志', ScrollText],
];

function Workspace({ data, refresh, notify }) {
  const { user, spaces, tenant } = data;
  const [spaceId, setSpaceId] = useState(() => localStorage.getItem('space:' + user.id));
  const [section, setSection] = useState('resources');
  const [sharedId, setSharedId] = useState('');
  const [destination, setDestination] = useState(null);
  const [mobileNav, setMobileNav] = useState(false);
  const [newSpace, setNewSpace] = useState(false);
  const [switcher, setSwitcher] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const switchRef = useRef(null);
  const space = spaces.find(s => s.id === spaceId) || spaces[0];
  const manager = ['owner', 'admin'].includes(space?.role);
  const visible = navigation.filter(([key]) => {
    if (key === 'sources') return manager;
    if (key === 'audit') return user.is_admin || manager;
    return !['skills', 'chats', 'workbench'].includes(key) || space;
  });
  const current = visible.some(([key]) => key === section) ? section : 'resources';
  const notices = useWorkspaceData(space && space.role !== 'viewer' && current !== 'workbench'
    ? '/spaces/' + space.id + '/workbench?summary=1' : null, 60000, data);
  const activeSharedId = data.participation.some(p =>
    p.status === 'active' && p.space_id === space?.id && p.hub_id === sharedId) ? sharedId : '';
  const approvals = space?.role === 'owner' && data.participation.filter(row =>
    (row.status === 'invited' && row.space_id === space.id) ||
    (row.status === 'pending' && data.hubs.some(h => h.id === row.hub_id && h.host_space_id === space.id))).length;
  const handoffs = data.transfers.filter(t => t.recovery_by && t.to_user_id === user.id).length +
    Number(data.admin_handoff?.to_user_id === user.id);

  useEffect(() => {
    if (location.hash !== '#oidc=failed') return;
    history.replaceState(null, '', location.pathname);
    notify('单点登录未完成，请检查企业账号和邮箱。', 'error');
  }, [notify]);

  useEffect(() => {
    function dismiss(event) {
      if (!switchRef.current?.contains(event.target) || event.key === 'Escape') setSwitcher(false);
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismiss);
    };
  }, []);

  function navigate(page, hubId = '', target = null) {
    setSection(page);
    setSharedId(hubId);
    setDestination(target);
    setMobileNav(false);
    setSwitcher(false);
  }
  function chooseSpace(value) {
    setSpaceId(value);
    localStorage.setItem('space:' + user.id, value);
    navigate('resources');
  }
  function openSpaceForm() {
    setSwitcher(false);
    setMobileNav(false);
    setNewSpace(true);
  }
  async function addSpace(body) {
    const created = await api('/spaces', { method: 'POST', body });
    await refresh();
    chooseSpace(created.id);
    setNewSpace(false);
    notify('空间已创建');
  }
  async function reload() {
    setRefreshing(true);
    try { await refresh(); } finally { setRefreshing(false); }
  }
  async function logout() {
    try {
      await api('/logout', { method: 'POST' });
      window.dispatchEvent(new Event('session-expired'));
    } catch (err) { notify(err.message, 'error'); }
  }
  const common = {
    space, data, users: data.users.filter(u => u.active), refresh, notify, openSpaceForm,
    openResources: hubId => navigate('resources', hubId),
  };

  return <div className="workspace">
    {mobileNav && <button className="scrim" aria-label="关闭导航" onClick={() => setMobileNav(false)} />}
    <aside className={mobileNav ? 'sidebar visible' : 'sidebar'}>
      <div className="row between brand"><Logo /><button className="mobile icon-btn" aria-label="关闭" onClick={() => setMobileNav(false)}><X /></button></div>
      <div className="switcher" ref={switchRef}>
        <button className="space-button row" onClick={() => space ? setSwitcher(!switcher) : openSpaceForm()}
          aria-expanded={switcher} aria-label="切换空间">
          <span className="mini-mark">{space ? <FolderClosed size={17} /> : <Plus size={17} />}</span>
          <strong>{space?.name || '新建空间'}</strong>{space && <ChevronDown size={15} />}
        </button>
        {switcher && <div className="space-menu">
          <div className="nav-title">我的空间</div>
          {spaces.map(s => <button key={s.id} className="row between" onClick={() => chooseSpace(s.id)}>
            <span>{s.name}</span>{s.id === space?.id && <Check size={16} />}</button>)}
          <button className="row" onClick={openSpaceForm}><Plus size={16} />新建空间</button>
        </div>}
      </div>
      <nav>
        {visible.map(([key, label, Icon]) =>
          <React.Fragment key={key}>
            {(key === 'workbench' || (!space && key === 'resources')) && <div className="nav-title">工作空间</div>}
            {key === 'users' && <div className="nav-title">企业管理</div>}
            <button className={current === key ? 'nav-item active' : 'nav-item'} onClick={() => navigate(key)}
              aria-current={current === key ? 'page' : undefined}
              aria-description={key === 'workbench' && notices.data?.attention ? '有待处理事项' : undefined}>
              <Icon size={18} />{label}
              {key === 'workbench' && notices.data?.attention && <span className="work-dot" aria-hidden="true" title="有待处理事项" />}
              {key === 'hubs' && approvals > 0 && <span className="badge green">{approvals}</span>}
              {key === 'users' && handoffs > 0 && <span className="badge green">{handoffs}</span>}
            </button>
          </React.Fragment>)}
      </nav>
      <div className="identity row">
        <Avatar name={user.name} />
        <div><strong>{user.name}</strong><div className="muted small-text">{user.email}</div></div>
        <button className="icon-btn" aria-label="退出登录" title="退出登录" onClick={logout}><LogOut size={17} /></button>
      </div>
    </aside>
    <main className="main">
      <header className="topbar row between">
        <div className="row">
          <button className="mobile icon-btn" aria-label="打开导航" onClick={() => setMobileNav(true)}><Menu size={22} /></button>
          <Building2 size={16} /> <span>{tenant.name}</span>
          {space && <><span className="divider">/</span><strong>{space.name}</strong></>}
        </div>
        <div className="row">{space && <span className="badge">{roleNames[space.role]}</span>}
          <button className="icon-btn" aria-label="刷新" title="刷新" onClick={reload} disabled={refreshing}>
            <RefreshCw size={16} className={refreshing ? 'spin' : ''} /></button>
        </div>
      </header>
      <div className="content" key={space?.id}>
        <Section key={current}>
        {current === 'workbench' && <Workbench key={space.role} {...common} navigate={navigate} />}
        {current === 'resources' && (space ?
          <Resources key={activeSharedId} {...common} initial={activeSharedId === sharedId ? destination : null} sharedId={activeSharedId}
            setSharedId={hubId => { setSharedId(hubId); setDestination(null); }} openHubs={() => navigate('hubs')} /> :
          <div className="panel onboarding"><Empty icon={FolderClosed} title="创建你的第一个空间"
            description="空间用于管理团队成员、资源和共享权限。你也可以请空间管理员将你添加到已有空间。">
            <button className="btn primary" onClick={openSpaceForm}><Plus />新建空间</button>
          </Empty></div>)}
        {current === 'chats' && <Chats {...common} openArtifact={id => navigate('resources', '', { id })} />}
        {current === 'sources' && <Connectors space={space} context={{ space_id: space.id }} notify={notify} />}
        {current === 'skills' && <Skills key={space.role} {...common} initialTab={destination?.tab} />}
        {current === 'members' && <MembersPage {...common} />}
        {current === 'hubs' && <HubsPage {...common} />}
        {current === 'users' && <UsersPage {...common} />}
        {current === 'audit' && <AuditPage {...common} />}
        </Section>
      </div>
    </main>
    {newSpace && <Modal title="新建空间" onClose={() => setNewSpace(false)}>
      <Form onSave={addSpace} submitLabel="创建空间" onCancel={() => setNewSpace(false)}>
        <label className="field">空间名称<input name="name" required autoFocus maxLength="80" placeholder="例如，产品研发部" /></label>
      </Form>
    </Modal>}
  </div>;
}

function App() {
  const [data, setData] = useState(undefined);
  const [status, setStatus] = useState('');
  const [toast, setToast] = useState(null);
  const [token, setToken] = useState(() => new URLSearchParams(location.hash.slice(1)).get('join'));
  const requestId = useRef(0);
  const notify = useCallback((message, type = 'success') => setToast({ message, type }), []);
  const refresh = useCallback(async () => {
    const sequence = ++requestId.current;
    try {
      const session = await api('/session');
      if (sequence !== requestId.current) return;
      if (!session.user) {
        setActingUser(null);
        setData(null);
        setStatus('');
        return;
      }
      setActingUser(session.user.id);
      setData(session);
      setStatus('');
    } catch (err) {
      if (sequence !== requestId.current) return;
      if (err.status === 401) setData(null);
      else setStatus(err.message);
    }
  }, []);
  useEffect(() => {
    function syncInvite() {
      const nextToken = new URLSearchParams(location.hash.slice(1)).get('join');
      if (nextToken === token) return;
      requestId.current++;
      setData(undefined);
      setActingUser(null);
      setToken(nextToken);
    }
    window.addEventListener('hashchange', syncInvite);
    return () => window.removeEventListener('hashchange', syncInvite);
  }, [token]);
  useEffect(() => {
    if (token) return;
    function expire() {
      requestId.current++;
      setActingUser(null);
      setData(null);
      setToast(null);
    }
    window.addEventListener('session-expired', expire);
    window.addEventListener('focus', refresh);
    refresh();
    return () => {
      window.removeEventListener('session-expired', expire);
      window.removeEventListener('focus', refresh);
    };
  }, [token, refresh]);
  useEffect(() => {
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  async function onLogin() {
    if (token) {
      history.replaceState(null, '', location.pathname);
      setData(undefined);
      setToken(null);
    } else await refresh();
  }
  return <>
    {token || data === null ? <SignIn key={token} token={token} onLogin={onLogin} /> :
      data ? <Workspace key={data.user.id} {...{ data, refresh, notify }} /> : null}
    {status && <div className="toast"><CircleAlert size={17} />{status}<button className="btn small" onClick={refresh}>重试</button></div>}
    {toast && <div className={'toast ' + toast.type} role="status">
      {toast.type === 'error' ? <CircleAlert size={17} /> : <Check size={17} />}{toast.message}</div>}
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
