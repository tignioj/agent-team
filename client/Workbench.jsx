import React, { useState } from 'react';
import {
  Bell, BookCopy, BookOpen, Bot, CheckCircle2, ChevronRight, FileCheck2, FileText, History,
  Library, ListChecks, MessageSquare, Plug, RefreshCw, Wrench,
} from 'lucide-react';
import { formatTime, PageHeader } from './ui.jsx';
import { TaskInbox } from './Chats.jsx';
import { useWorkspaceData, useWorkspacePage } from './workspace-data.js';
import AgentUpdates from './AgentUpdates.jsx';
import WorkPage from './WorkPage.jsx';
import './workbench.css';

const sourceState = {
  new: '等待首次同步', credentials: '请核对来源与凭据', failed: '定时同步失败', expired: '快照已失效', gap: '快照可能在下次同步前过期',
};

function Panel({ title, icon: Icon, action, children }) {
  return <section className="panel work-panel" aria-label={title}>
    <div className="row between panel-title"><h2 className="row"><Icon size={18} />{title}</h2>{action}</div>
    {children}
  </section>;
}

function Item({ icon: Icon, title, detail, action, label, onClick }) {
  return <button className="work-row" onClick={onClick}>
    <Icon size={17} />
    <span><strong>{title}</strong><small>{detail}</small></span>
    {label ? <span className="badge green">{label}</span>
      : <span className="work-link">{action}<ChevronRight size={15} /></span>}
  </button>;
}

function Notification({ item, navigate, select }) {
  if (item.kind === 'plan') return <Item icon={RefreshCw} title={item.title}
    detail={item.room + ' · ' + item.agent + ' 已从 v' + item.from + ' 更新到 v' + item.to}
    action={item.manage ? '重新编排' : '查看任务'} onClick={() => select(item)} />;
  if (item.kind === 'tools') return <Item icon={Wrench} title="外部写入"
    detail={item.pending + ' 项待审批 · ' + item.uncertain + ' 项待核对'} action="查看请求"
    onClick={() => navigate('skills', '', { tab: 'tools' })} />;
  if (item.kind === 'source') return <Item icon={Plug} title={item.name || '数据源不可用'}
    detail={[item.library, item.required ? '必需' : '可选', sourceState[item.state]].join(' · ')} action="管理同步"
    onClick={() => navigate('resources', '', { id: item.kb_id, knowledgeTab: 'connect' })} />;
  if (item.kind === 'index') return <Item icon={BookOpen} title={item.name}
    detail={item.count + ' 份文档索引失败'} action="检查文档" onClick={() => navigate('resources', '', { id: item.id })} />;
  const incoming = item.kind === 'review';
  return <Item icon={FileCheck2} title={item.name} detail={item.count + (incoming ? ' 条修订待审核' : ' 条审核结果未读')}
    action={incoming ? '处理修订' : '查看结果'}
    onClick={() => navigate('resources', item.shared_id ?? '', { id: item.id, tab: 'drafts' })} />;
}

function Notifications({ initial, path, navigate, select }) {
  const pager = useWorkspacePage(path + '/notifications', initial);
  return <Panel title="工作提醒" icon={Bell}>
    <WorkPage pager={pager}>
      {pager.page && !pager.page.items.length && <p className="muted list-item">没有需要跟进的协作变更。</p>}
      {pager.page?.items.map(item => <Notification key={[item.kind, item.id, item.shared_id].join(':')}
        {...{ item, navigate, select }} />)}
    </WorkPage>
  </Panel>;
}

export default function Workbench({ space, data, navigate, notify }) {
  const [inbox, select] = useState(null);
  const root = '/spaces/' + space.id;
  const path = root + '/workbench';
  const { data: work, error, reload } = useWorkspaceData(path, 30000, data);
  const openLocal = id => navigate('resources', '', { id });
  const contributing = space.role !== 'viewer';
  const toLibrary = <button className="text-btn" onClick={() => navigate('resources')}><Library size={15} />前往资源库</button>;
  return <>
    <PageHeader title="工作台" description={contributing ? '处理本空间的待办，核对协作变更和资料版本。' : '从最近使用的资源继续工作。'}>
      <button className="btn" onClick={() => navigate('chats')}><MessageSquare />进入群聊</button>
      {contributing && <button className="btn primary" onClick={() => navigate('resources', '', { create: 'kb' })}>
        <BookOpen />新建知识库</button>}
    </PageHeader>
    {error ? <div className="panel list-item row"><p className="error" role="alert">{error}</p>
      <button className="btn" onClick={reload}>重试</button></div>
    : !work ? <p className="muted" role="status">正在加载工作台…</p> :
      <div className={contributing ? 'work-grid' : 'stack'}>
        {contributing && <div className="stack">
          <Panel title="我的待办" icon={ListChecks}
            action={<button className="text-btn" onClick={() => select({})}>{work.more_tasks ? '查看全部待办' : '全部待办'}<ChevronRight size={15} /></button>}>
            {!work.tasks.length && <div className="work-clear row">
              <CheckCircle2 size={24} /><div><strong>暂时没有待办</strong>
                <p>群内分派给你的核实和验收任务会出现在这里。</p></div>
            </div>}
            {work.tasks.map(task => <Item key={task.id} icon={MessageSquare} title={task.title}
              detail={task.room + ' · ' + formatTime(task.updated_at)} label={task.status === 'review' ? '待我验收' : '待我处理'}
              onClick={() => select(task)} />)}
          </Panel>
          <Notifications initial={work.notifications} {...{ path, navigate, select }} />
        </div>}
        <div className="stack">
          {contributing && work.updates && <Panel title="知识库版本更新" icon={BookCopy}>
            <AgentUpdates {...{ space, notify }} initial={work.updates} refresh={reload} openAgent={openLocal} />
          </Panel>}
          <Panel title="最近使用" icon={History} action={toLibrary}>
            {!work.recent.length && <p className="muted list-item">运行 Agent 后，可以从这里再次打开助手和产物。</p>}
            {work.recent.map(item => <Item key={item.id + ':' + item.shared_id}
              icon={item.kind === 'agent' ? Bot : FileText} title={item.name}
              detail={(item.shared_id ? '共享' : '本空间') + ' · v' + item.version + ' · ' + formatTime(item.used_at)}
              action="打开" onClick={() => navigate('resources', item.shared_id ?? '', { id: item.id })} />)}
          </Panel>
        </div>
      </div>}
    {contributing && inbox && <TaskInbox base={root + '/chats'} initialTask={inbox.id ? inbox : null}
      me={data.user.id} spaceId={space.id} openArtifact={openLocal} notify={notify} updated={reload}
      close={() => { select(null); reload(); }} />}
  </>;
}
