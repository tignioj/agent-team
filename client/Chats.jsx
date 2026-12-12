import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Bot, ListChecks, MessageCircle, MessagesSquare, Pencil, Plus, Search, Send, Users } from 'lucide-react';
import { api, providerName, Avatar, Confirm, Empty, Form, formatTime, Modal, PageHeader, roleNames } from './ui.jsx';
import { Citations, CitedReport } from './Citations.jsx';
import ChatTasks from './ChatTasks.jsx';
import { useWorkspaceData } from './workspace-data.js';
import './chats.css';

const preserveDraft = () => true;

function useChatData(path, interval = 0, revision, retainPage = false) {
  const state = useWorkspaceData(path, interval, revision, { retainOnOutage: preserveDraft, retainPage });
  // An explicit retry must deliver a fresh snapshot even if a failed POST
  // never reached the server and the current room is byte-for-byte identical.
  return { ...state, refresh: () => state.reload({ force: true }) };
}

function Loading({ state }) {
  return state.error ? <div role="alert" className="row between error">{state.error}
    <button className="btn small" onClick={state.refresh}>重试</button>
  </div> : <p className="list-item muted" role="status">正在加载…</p>;
}

function ChatEditor(props) {
  const { room, close } = props;
  const [roster, setRoster] = useState(room?.roster_version);
  const [name, setName] = useState(null);
  const changed = roster !== room?.roster_version;
  useLayoutEffect(() => { if (changed) setRoster(null); }, [changed]);
  return <Modal wide title={room ? '编辑群聊' : '新建群聊'} onClose={close}>
    {changed ? <Form disabled onCancel={close} submitLabel="保存更改">
      <p role="alert" className="error">群设置或可见名单已变化。当前群名为「{room.name}」。重新载入会保留输入的群名，并重置成员和 Agent 选择。</p>
      <button type="button" className="btn" onClick={() => setRoster(room.roster_version)}>重新载入名单</button>
    </Form> : <ChatRoster {...props} name={name ?? room?.name ?? ''} setName={setName} />}
  </Modal>;
}

function ChatRoster({ base, room, me, close, saved, name, setName, refresh }) {
  const options = useChatData(base + '/options', 15000);
  const [members, setMembers] = useState(() => room ? room.members.map(m => m.id) : [me]);
  const [agents, setAgents] = useState(() => room ? room.agents.map(a => a.id) : []);
  const [removeInactive, setRemoveInactive] = useState(false);
  const [search, setSearch] = useState('');
  async function save() {
    const body = { name, member_ids: members, agent_ids: agents, version: room?.version, roster_version: room?.roster_version,
      ...(removeInactive && { remove_inactive: true }) };
    try {
      const result = await api(room ? base + '/' + room.id : base, { method: room ? 'PUT' : 'POST', body });
      saved(result.id);
    } catch (err) {
      if ([403, 409].includes(err.status)) { refresh?.(); options.refresh(); }
      throw err;
    }
  }
  function picker(title, items, ids, setIds, isAgent) {
    const matches = items.filter(item => (item.name + ' ' + (item.email || '')).toLowerCase().includes(search.trim().toLowerCase()));
    return <section>
      <div className="row between"><strong>{title}</strong><small className="muted">已选 {ids.length}</small></div>
      <div className="chat-options">
        {!matches.length && <p className="muted">{items.length ? '无匹配项' : '暂无可添加的' + title}</p>}
        {matches.map(item => <label key={item.id} className="row">
          <input type="checkbox" checked={ids.includes(item.id)} disabled={!isAgent && item.id === me}
            onChange={e => setIds(e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))} />
          <span>{item.name}{!isAgent && item.id === me && '（我）'}
            <small className="muted">{isAgent ? 'v' + item.version + ' · ' + ({ local: '本地', model: '模型生成' }[item.engine] || '未配置')
              : item.email}</small></span>
        </label>)}
      </div>
    </section>;
  }
  if (!options.data) return <Loading state={options} />;
  const memberIds = new Set(options.data.members.map(m => m.id));
  const agentIds = new Set(options.data.agents.map(a => a.id));
  const missing = members.some(id => !memberIds.has(id)) || agents.some(id => !agentIds.has(id));
  return <Form onSave={save} onCancel={close} disabled={missing} submitLabel={room ? '保存更改' : '创建群聊'}>
    <label className="field">群聊名称<input required autoFocus name="name" value={name} onChange={e => setName(e.target.value)}
      maxLength={80} placeholder="例如，项目讨论组" /></label>
    {options.error && <Loading state={options} />}
    {room?.inactive_count > 0 && <div className="chat-guard small-text">
      另有 {room.inactive_count} 位已停用成员。默认保留群资格，账号重新启用后可查看历史消息。
      <label className="row"><input type="checkbox" checked={removeInactive}
        onChange={e => setRemoveInactive(e.target.checked)} />保存时移除全部已停用成员</label>
    </div>}
    {missing && <div role="alert" className="chat-guard">部分已选成员或 Agent 不再可用。
      <button type="button" className="text-btn" onClick={() => {
        setMembers(members.filter(id => memberIds.has(id)));
        setAgents(agents.filter(id => agentIds.has(id)));
      }}>移除失效选择</button>
    </div>}
    <div className="search chat-search"><Search size={16} /><input aria-label="搜索成员或 Agent" placeholder="搜索空间成员或 Agent"
      value={search} onChange={e => setSearch(e.target.value)} /></div>
    <div className="form-grid">
      {picker('空间成员', options.data.members, members, setMembers, false)}
      {picker('空间 Agent', options.data.agents, agents, setAgents, true)}
    </div>
    <p className="muted small-text">新成员可以查看历史消息。Agent 的调用和回复内容仍受个人权限限制。</p>
  </Form>;
}

function ChatMembers({ room, path, refresh, edit, close }) {
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [savingVersion, setSavingVersion] = useState(0);
  const saving = room.version < savingVersion;
  const [successor, setSuccessor] = useState('');
  const [candidate, setCandidate] = useState(null);
  const target = room.members.find(m => m.id === candidate?.id && m.role !== 'viewer');
  async function transfer(user_id) {
    try {
      await api(path + '/leader', { method: 'PUT', body: { version: room.version, user_id } });
      setSuccessor(''); refresh();
    } catch (err) { setError(err.message); }
  }
  const agent = room.can_set_access && (room.agents.find(a => a.id === selected) ?? room.agents[0]);
  async function update(member, allowed) {
    setSavingVersion(room.version + 1);
    setError('');
    try {
      await api(path + '/access', { method: 'PUT', body: {
        version: room.version, user_id: member.id, agent_id: agent.id, allowed,
      } });
    } catch (err) { setSavingVersion(0); setError(err.message); }
    finally { refresh(); }
  }
  return <Modal title="成员与权限" wide onClose={close}>
    <div className="stack">
      <div className="row between"><h3>{room.name}</h3>
        {room.can_manage && <button className="btn small" disabled={saving} onClick={edit}><Pencil />编辑群聊</button>}
      </div>
      {room.can_manage && <div className="row chat-guard">
        <select aria-label="选择接任群主" value={successor} onChange={e => setSuccessor(e.target.value)}>
          <option value="">选择接任群主</option>
          {room.members.filter(m => m.id !== room.creator_id && m.role !== 'viewer').map(m =>
            <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
        <button className="btn small" onClick={() => setCandidate({ id: successor, version: room.version })} disabled={!successor}>移交群主</button>
      </div>}
      {room.can_claim && <button className="btn small" onClick={() => setCandidate({ id: room.me, version: room.version })}>接任群主</button>}
      {target && candidate.version === room.version && <Confirm title="确认群主交接" onClose={() => setCandidate(null)}
        message={'「' + target.name + '」将负责管理本群成员和 Agent。群内调用限制仍由空间所有者管理。'}
        onConfirm={() => transfer(target.id)} />}
      <section>
        <strong>群内 Agent · {room.agents.length}</strong>
        {room.agents.map(a => <div key={a.id} className="row chat-person">
          <span className="resource-icon agent"><Bot size={18} /></span>
          <div>{a.name} · v{a.version}<small className="muted">{a.blocked || (a.sandbox && '已接入沙箱')}</small></div>
          <span className={'badge' + (a.can_run ? ' green' : '')}>{a.can_run ? '我可调用' : '我不可调用'}</span>
        </div>)}
      </section>
      {agent && <div className="chat-guard">
        <label className="field">管理成员调用权限
          <select value={agent.id} disabled={saving} onChange={e => setSelected(e.target.value)}>
            {room.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <p className="muted small-text" role="status">{saving ? '正在更新权限…' : '更改立即生效，仅限本群。禁止调用后，成员仍可查看有权阅读的回复。'}</p>
      </div>}
      {error && <p className="error" role="alert">{error}</p>}
      <section>
        <strong>群成员 · {room.members.length}</strong>
        <p className="muted small-text">{room.inactive_count > 0 && '另有 ' + room.inactive_count + ' 位已停用成员。'}
          新加入和重新启用的群成员可以查看历史消息，引用资料仍按个人权限显示。</p>
        {room.members.map(m => <div key={m.id} className="row chat-person">
          <Avatar name={m.name} />
          <div>{m.name} <small className="muted">{roleNames[m.role]}{m.id === room.creator_id && ' · 群主'}</small><small className="muted">{m.email}</small></div>
          {agent && m.role !== 'owner' && <select disabled={saving} aria-label={m.name + ' 调用 ' + agent.name}
            value={agent.denied_ids.includes(m.id) ? 'deny' : 'inherit'}
            onChange={e => update(m, e.target.value === 'inherit')}>
            <option value="inherit">遵循空间权限</option><option value="deny">禁止在本群调用</option>
          </select>}
        </div>)}
      </section>
    </div>
  </Modal>;
}

export function ChatMessage({ message, me, spaceId, quote, task }) {
  const agent = message.agent_id || message.restricted;
  const mine = !agent && message.user_id === me;
  return <div className={'chat-message' + (mine ? ' mine' : '')}>
    {agent ? <span className="resource-icon agent"><Bot size={18} /></span> : <Avatar name={message.name} />}
    <div className="chat-entry">
      <div className="row small-text chat-meta"><strong>{message.name}</strong>
        {agent && <span className="chat-agent-tag">Agent</span>}
        {message.use_sandbox && <span>沙箱</span>}<time>{formatTime(message.created_at)}</time>
      </div>
      <div className="chat-bubble">
        {message.quote && !message.restricted && <blockquote className="chat-quote">{message.quote.restricted ?
          '原消息已不可见' : message.quote.name + ' · ' + message.quote.content}</blockquote>}
        {message.target_name && <strong className="chat-mention">@{message.target_name} </strong>}
        {message.restricted ? <span className="muted">{message.invalid ? '消息来源记录异常，请联系管理员核查。' : '你没有权限查看此回复。'}</span>
          : message.use_sandbox ? <pre>{message.content}</pre>
          : agent ? <CitedReport content={message.content} references={message.references} spaceId={spaceId} check={message.model} />
          : <span>{message.content}</span>}
        {!message.restricted && (!agent || message.use_sandbox) && <Citations references={message.references} spaceId={spaceId} />}
        {!message.restricted && !!message.upstream?.length && <details><summary>上游依据</summary>
          <Citations references={message.upstream} spaceId={spaceId} /></details>}
      </div>
      {!message.restricted && <div className="row chat-actions">
        {quote && <button className="text-btn" onClick={() => quote(message.id)}>引用</button>}
        {task && <button className="text-btn" onClick={() => task(message.id)}>转任务</button>}
      </div>}
    </div>
  </div>;
}

function Transcript({ room, me, spaceId, earlier, older, latest, forceScroll, quote, task }) {
  const log = useRef(null);
  const pinned = useRef(true);
  const last = room.messages.at(-1)?.id;
  useLayoutEffect(() => {
    if (pinned.current || forceScroll.current) log.current.scrollTop = log.current.scrollHeight;
    forceScroll.current = false;
  }, [last]);
  return <div className="chat-log" ref={log} role="log" aria-label="群聊消息" tabIndex={0} onScroll={e => {
    const el = e.currentTarget;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
  }}>
    {room.more && <button className="text-btn chat-history" onClick={() => older(room.messages[0].id)}>查看更早消息</button>}
    {!room.messages.length && <Empty icon={MessageCircle} title="还没有消息"
      description={room.agents.length ? '发送群消息，或在下方选择一位 Agent 发起任务。' : '发条消息，开始讨论吧。'} />}
    {room.messages.map(message => <ChatMessage key={message.id} message={message} me={me} spaceId={spaceId}
      quote={!earlier && quote} task={room.can_task && task} />)}
    {earlier && <div className="row chat-history">
      <button className="btn small" onClick={() => older(null)}>下一页</button>
      <button className="text-btn" onClick={latest}>返回最新消息</button>
    </div>}
  </div>;
}

const agentKey = a => a.id + '/' + a.version + (a.sandbox ? '/' + a.sandbox.version : '');

export function ChatComposer({ room, path, sent, hidden, quote, lostQuote, clearQuote, showMembers, refresh }) {
  const [target, setTarget] = useState('');
  const [sandbox, setSandbox] = useState(false);
  const [text, setText] = useState('');
  const [keyword, setKeyword] = useState('');
  const [consent, setConsent] = useState(false);
  const [include, setInclude] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const agent = room.agents.find(a => agentKey(a) === target);
  const model = agent?.engine === 'model';
  const scriptOnly = agent?.sources_count === 0;
  const runScript = !!agent?.sandbox && (scriptOnly || sandbox);
  const blocked = target && (!agent?.can_run || (sandbox && !agent?.sandbox) || (scriptOnly && !runScript));
  // A background poll can advance room.version before the sender sees
  // the new recipients. Keep the original draft scope until acknowledged.
  const audience = (room.members ?? []).map(member => member.id).sort().join(',');
  const [accepted, setAccepted] = useState(audience);
  const drafting = !!(text || keyword || quote || lostQuote);
  const changed = drafting && audience !== accepted;
  useLayoutEffect(() => {
    if (!drafting) setAccepted(audience);
    else if (changed) setAccepted(null);
  }, [audience, changed, drafting]);
  useLayoutEffect(() => {
    setInclude(false);
    setConsent(false);
  }, [quote?.id, lostQuote, target, sandbox, blocked, room.version, audience]);
  const limit = !agent ? 4000 : model ? 1000 : runScript ? 8000 : 80;
  const prompt = !agent ? '发送群消息' : model ? (runScript ? '描述需要用 Python 完成的任务' : '输入任务说明')
    : runScript ? '输入 Python 脚本，例如 print(sum(range(10)))' : '输入检索关键词，例如「保修期」';
  const unavailable = !!(busy || blocked || lostQuote || changed);
  const ready = !unavailable && !!text.trim() && text.length <= limit && (!model || consent);

  async function send(event) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    setConsent(false);
    setInclude(false);
    try {
      const body = { content: text, chat_version: room.version };
      if (quote) body.reply_to = quote.id;
      if (quote && include && model && !runScript) body.include_quote = true;
      if (agent) {
        body.agent_id = agent.id;
        body.version = agent.version;
        if (model) body.confirm_model = true;
        if (model && !runScript && keyword.trim()) body.q = keyword.trim();
        if (runScript) {
          body.use_sandbox = true;
          body.sandbox_version = agent.sandbox.version;
        }
      }
      await api(path + '/messages', { method: 'POST', body });
      setText('');
      setKeyword('');
      sent();
    } catch (err) {
      setError(err);
      if ([403,409].includes(err.status)) refresh?.();
    }
    finally { setBusy(false); }
  }

  return <form className="chat-composer" hidden={hidden} onSubmit={send}>
    {changed && <div className="chat-guard small-text" role="alert">
      群成员已变化，当前 {room.members.length} 人。请核对接收范围和草稿内容。
      <div className="row">
        <button type="button" className="text-btn" onClick={showMembers}>查看名单</button>
        <button type="button" className="text-btn" disabled={busy}
          onClick={() => { setAccepted(audience); setError(''); }}>按当前成员继续</button>
      </div>
    </div>}
    {(quote || lostQuote) && <div className="row between chat-quote">
      {lostQuote ? <span className="error" role="alert">引用已失效，请重新选择消息，或取消引用并核对草稿后发送。</span>
        : <span>{quote.name} · {quote.content.slice(0, 100)}</span>}
      <button className="text-btn" type="button" onClick={clearQuote} disabled={busy}>取消引用</button>
    </div>}
    <div className="row chat-target">
      <select aria-label="发送方式" value={target} disabled={busy} onChange={e => {
        setTarget(e.target.value); setSandbox(false); setConsent(false); setKeyword(''); setError('');
      }}>
        <option value="">群消息</option>
        {target && !agent && <option disabled value={target}>Agent 已变更，请重新选择</option>}
        {room.agents.map(a => <option key={a.id} value={agentKey(a)} disabled={!a.can_run}>
          @{a.name}{!a.can_run ? '（不可调用）' : ''}
        </option>)}
      </select>
      {agent?.sandbox && <label className="row">
        <input type="checkbox" checked={runScript} disabled={busy || scriptOnly}
          onChange={e => { setSandbox(e.target.checked); setConsent(false); }} />沙箱执行
      </label>}
      {model && !runScript && <input aria-label="检索关键词" placeholder="检索关键词（可选）" maxLength={80}
        value={keyword} disabled={busy} onChange={e => setKeyword(e.target.value)} />}
      {agent && !model && !runScript && <small className="muted">本地摘录</small>}
    </div>
    {runScript && <p className="muted small-text">{providerName(agent.sandbox.provider)} 空闲 {agent.sandbox.idle_minutes} 分钟后清理。输入和结果保留在群聊中。</p>}
    <textarea rows={2} required aria-label={prompt} placeholder={prompt} maxLength={limit} value={text} disabled={busy}
      className={runScript && !model ? 'chat-code' : ''} onChange={e => setText(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.currentTarget.form.requestSubmit();
        }
      }} />
    {quote && model && !runScript && <label className="row chat-consent">
      <input type="checkbox" checked={include} disabled={unavailable} onChange={e => { setInclude(e.target.checked); setConsent(false); }} />
      同时把引用的消息发给模型作为背景（最多 4000 字）</label>}
    {model && <label className="row chat-consent"><input type="checkbox" required checked={consent} disabled={unavailable}
      onChange={e => setConsent(e.target.checked)} />{runScript ? '允许将任务发送至模型服务并在沙箱中执行生成的 Python 脚本' : '允许将本次任务和命中资料发送至模型服务'}</label>}
    {(blocked || (error && !(changed && error.status === 409))) &&
      <p className="error" role="alert">{blocked ? '当前无法调用此 Agent，请重新选择。' : error.message}</p>}
    <div className="row between chat-send">
      <small className="muted"><span>Ctrl / ⌘ + Enter 发送</span></small>
      <div className="row"><small className={text.length > limit ? 'red-text' : 'muted'}>{text.length} / {limit}</small>
        <button className="btn primary" disabled={!ready}><Send />{busy ? (agent ? '正在运行…' : '发送中…') : agent ? '发送并运行' : '发送'}</button>
      </div>
    </div>
  </form>;
}

function ChatRoom({ base, id, me, spaceId, updated, notify, openArtifact, revision }) {
  const path = base + '/' + id;
  const [dialog, setDialog] = useState(null);
  const [selection, setSelection] = useState(null);
  const quote = id => setSelection(id ? { id } : null);
  const [history, setHistory] = useState([]);
  const forceScroll = useRef(false);
  const page = path + (history.length ? '?before=' + history.at(-1) : '');
  const state = useChatData(page, 4000, revision, true);
  const room = state.data;
  const quoted = selection && !selection.lost && room?.messages.find(m => m.id === selection.id && !m.restricted);
  // A draft bound to a message must never silently become an unguarded
  // message, including when the original falls out of the current page.
  const lostQuote = !!selection && !quoted;
  useLayoutEffect(() => {
    if (room && state.path === path && lostQuote && !selection.lost) setSelection({ lost: true });
  }, [room, state.path, path, lostQuote, selection]);
  useEffect(() => {
    if (!room || (dialog === 'edit' && !room.can_manage)) setDialog(null);
  }, [dialog, room]);
  function refresh() {
    state.refresh();
    updated();
  }
  if (!room) return <Loading state={state} />;
  const pending = room.tasks.filter(t => !t.restricted && !['done', 'cancelled'].includes(t.status)).length;
  return <section className="chat-room">
    <header className="row between">
      <div><h2>{room.name}</h2><small className="muted">{room.members.length} 位成员 · {room.agents.length} 个 Agent</small></div>
      <div className="row">
        <button className="btn small" onClick={() => setDialog({ tasks: true })}>群任务{pending ? ' · ' + pending : ''}</button>
        <button className="btn small" onClick={() => setDialog('members')}><Users />成员与权限</button>
      </div>
    </header>
    {state.error && <Loading state={state} />}
    {state.path !== page ? <p className="chat-log muted" role="status">正在加载消息…</p> :
      <Transcript key={page} room={room} me={me} spaceId={spaceId} forceScroll={forceScroll} earlier={history.length > 0}
        quote={quote} task={messageId => setDialog({ tasks: true, messageId })}
        older={before => setHistory(before ? [...history, before] : history.slice(0, -1))} latest={() => setHistory([])} />}
    <ChatComposer hidden={history.length > 0 || state.path !== page} room={room} path={path} quote={quoted} lostQuote={lostQuote}
      showMembers={() => setDialog('members')} refresh={state.refresh} clearQuote={() => quote(null)} sent={() => {
      quote(null);
      forceScroll.current = true;
      setHistory([]);
      refresh();
    }} />
    {dialog?.tasks && <ChatTasks room={room} path={path} spaceId={spaceId} me={me} messageId={dialog.messageId} openArtifact={openArtifact}
      close={() => setDialog(null)} refresh={refresh} />}
    {dialog === 'members' && <ChatMembers room={{ ...room, me }} path={path} refresh={state.refresh}
      edit={() => setDialog('edit')} close={() => setDialog(null)} />}
    {dialog === 'edit' && room.can_manage && <ChatEditor base={base} room={room} me={me} refresh={state.refresh}
      close={() => setDialog(null)} saved={() => { setDialog(null); refresh(); notify('群聊已更新'); }} />}
  </section>;
}

export function TaskInbox({ base, me, spaceId, openArtifact, notify, close, updated, initialTask }) {
  const [filter, setFilter] = useState('all');
  const [pages, setPages] = useState([]);
  const [selected, select] = useState(initialTask ?? null);
  const page = base + '/inbox?' + new URLSearchParams({ filter, ...(pages.length && { after: pages.at(-1) }) });
  const path = selected ? base + '/' + selected.chat_id : page;
  const state = useChatData(path, selected ? 4000 : 12000);
  const data = state.path === path ? state.data : null;
  useEffect(() => {
    if (!selected && pages.length && state.path === path && state.status === 409) {
      setPages([]); notify('待办或权限已变化，已返回首页');
    }
  }, [selected, pages.length, state.path, state.status, path, notify]);
  const back = initialTask ? close : () => select(null);
  const backLabel = initialTask ? '返回工作台' : '返回我的待办';
  if (selected && data) return <ChatTasks room={data} taskId={selected.id} refresh={() => { state.refresh(); updated(); }}
    {...{ path, me, spaceId, openArtifact, back, backLabel, close }} />;
  return <Modal title="我的待办" wide onClose={close}>
    <div className="task-board stack">
      {selected ? <button className="text-btn" onClick={back}>{backLabel}</button> :
        <div className="row inbox-filters">
          {Object.entries({ all: '全部', work: '待我处理', review: '待我验收' }).map(([key, label]) =>
            <button key={key} aria-pressed={filter === key} className="btn small"
              onClick={() => { setFilter(key); setPages([]); }}>{label}</button>)}
        </div>}
      {!data || state.error ? <Loading state={state} /> : <>
        {!data.items.length && <p className="muted">本空间各群暂无符合条件的待办。</p>}
        {data.items.map(task => <button key={task.id} className="task-summary row between"
          onClick={() => select({ id: task.id, chat_id: task.chat_id })}>
          <span><strong>{task.title}</strong><small className="muted">{task.room} · {formatTime(task.updated_at)}</small></span>
          {task.status === 'review' ? <span className="badge orange">待我验收</span> : <span className="badge green">待我处理</span>}
        </button>)}
        {(pages.length > 0 || data.next) && <div className="row between">
          <button className="btn small" disabled={!pages.length} onClick={() => setPages(pages.slice(0, -1))}>上一页</button>
          <span className="muted">第 {pages.length + 1} 页</span>
          <button className="btn small" disabled={!data.next} onClick={() => setPages([...pages, data.next])}>下一页</button>
        </div>}
      </>}
    </div>
  </Modal>;
}

export default function Chats({ space, data, notify, openArtifact }) {
  const base = '/spaces/' + space.id + '/chats';
  const state = useChatData(base, 12000);
  const [selected, setSelected] = useState('');
  const [creating, setCreating] = useState(false);
  const [inbox, setInbox] = useState(false);
  const [revision, setRevision] = useState(0);
  const rooms = state.data;
  const pending = rooms?.reduce((total, room) => total + (room.my_tasks ?? 0), 0);
  const active = rooms?.find(room => room.id === selected) ?? rooms?.[0];
  const canCreate = space.role !== 'viewer';
  useEffect(() => {
    if (rooms) setSelected(id => rooms.some(room => room.id === id) ? id : rooms[0]?.id ?? '');
  }, [rooms]);
  return <>
    <PageHeader title="群聊" description="讨论问题、分派任务，用群内 Agent 核实和整理依据。">
      {canCreate && active && <button className="btn" onClick={() => setInbox(true)}>
        <ListChecks />我的待办{pending ? ' · ' + pending : ''}</button>}
      {canCreate && <button className="btn primary" onClick={() => setCreating(true)}><Plus />新建群聊</button>}
    </PageHeader>
    {state.error && rooms && <Loading state={state} />}
    {!rooms ? <Loading state={state} /> : !active ? <div className="panel">
      <Empty icon={MessagesSquare} title="还没有加入群聊"
        description={canCreate ? '新建群聊，邀请空间成员和 Agent 一起协作。' : '请联系同事将你加入群聊。'} />
    </div> : <div className="panel chat-board">
      <aside className="chat-list">
        <div className="row between muted small-text">我的群聊<span>{rooms.length}</span></div>
        {rooms.map(room => <button key={room.id} className="row" aria-current={room.id === active.id}
          onClick={() => setSelected(room.id)}>
          <span className="mini-mark"><MessagesSquare size={17} /></span>
          <span><strong>{room.name}</strong><small>{room.member_count} 人 · {room.agent_count} 个 Agent</small>
            {!!room.my_tasks && <span className="badge orange">我的待办 · {room.my_tasks}</span>}</span>
        </button>)}
      </aside>
      <select className="chat-switch" aria-label="切换群聊" value={active.id} onChange={e => setSelected(e.target.value)}>
        {rooms.map(room => <option key={room.id} value={room.id}>{room.name}{room.my_tasks ? ' · 我的待办 ' + room.my_tasks : ''}</option>)}
      </select>
      <ChatRoom key={active.id} base={base} id={active.id} me={data.user.id} spaceId={space.id} updated={state.refresh} revision={revision}
        notify={notify} openArtifact={openArtifact} />
    </div>}
    {inbox && canCreate && <TaskInbox {...{ base, notify, openArtifact }} spaceId={space.id} me={data.user.id}
      updated={() => { state.refresh(); setRevision(n => n + 1); }} close={() => setInbox(false)} />}
    {creating && <ChatEditor base={base} me={data.user.id} close={() => setCreating(false)} saved={id => {
      setCreating(false); setSelected(id); state.refresh(); notify('群聊已创建');
    }} />}
  </>;
}
