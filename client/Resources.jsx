import React, { useEffect, useState } from 'react';
import {
  ArrowLeft, BookOpen, Bot, ChevronDown, ChevronRight, Download, FileDown, FileText, FolderOpen,
  History, LayoutDashboard, Pencil, Plus, Search, Share2, Trash2,
} from 'lucide-react';
import { api, Confirm, Empty, Form, formatTime, Modal, PageHeader } from './ui.jsx';
import { lazyPanel } from './Section.jsx';
import FirstAnswer from './FirstAnswer.jsx';
import Deployments from './Deployments.jsx';
import { useWorkspaceData } from './workspace-data.js';

const Apps = lazyPanel(() => import('./Apps.jsx'), '动态应用');
const Drafts = lazyPanel(() => import('./Drafts.jsx'), '修订记录');
const Permissions = lazyPanel(() => import('./Permissions.jsx'), '授权管理');
const Knowledge = lazyPanel(() => import('./Knowledge.jsx'), '知识库');
const TrialStatus = lazyPanel(() => import('./FirstTrial.jsx'), '试点计时', 'TrialStatus');
const TableInsight = lazyPanel(() => import('./TableInsight.jsx'), '表格');
const loadAgents = () => import('./Agents.jsx');
const AgentConsole = lazyPanel(loadAgents, '运行面板');
const AgentFields = lazyPanel(loadAgents, 'Agent 配置', 'AgentFields');
const loadCitations = () => import('./Citations.jsx');
const Citations = lazyPanel(loadCitations, '引用', 'Citations');
const CitedReport = lazyPanel(loadCitations, '报告', 'CitedReport');

const kinds = {
  kb: ['知识库', BookOpen], agent: ['Agent', Bot],
  file: ['静态产物', FileText], app: ['动态应用', LayoutDashboard],
};

function ResourceIcon({ kind }) {
  const Icon = kinds[kind][1];
  return <span className={'resource-icon ' + kind}><Icon size={19} /></span>;
}

function Editor({ resource, createKb, createAgent, initialSource, suggestedName, createLibrary, context, onClose, onSave }) {
  const [kind, setKind] = useState(resource?.kind || (createAgent ? 'agent' : 'kb'));
  const [ready, setReady] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [started, setStarted] = useState(null);
  const kb = kind === 'kb';
  const shared = !!context.shared_id;
  const agent = kind === 'agent';
  const configure = agent && !shared && (!resource || resource.can_configure);
  const title = !resource ? (createKb ? '新建知识库' : createAgent ? '新建 Agent' : '新建资源')
    : kb ? (shared ? '修订知识库简介' : '编辑知识库') : shared ? '提交修订' : agent ? '编辑 Agent' : '编辑资源';
  async function save(values) {
    if (configure && !renaming && !values.agent) throw new Error('请等待配置加载完成');
    if (values.agent) values.agent = JSON.parse(values.agent);
    const result = await api(resource ? '/resources/' + resource.id : '/resources', {
      method: resource ? 'PUT' : 'POST',
      body: { ...values, ...context, version: resource?.version, kind: resource ? undefined : kind },
    });
    onSave(result, kind, started);
  }
  const editingName = !shared && (createKb || (resource && (kb || agent)));
  return <Modal title={title} wide={!createKb} onClose={onClose}>
    <Form onSave={save} disabled={configure && !ready}
      submitLabel={!resource ? (kb ? '创建知识库' : agent ? '创建 Agent' : '创建资源') : shared ? '提交审核' : '保存新版本'} onCancel={onClose}>
      {editingName ? <>
        <label className="field">{agent ? 'Agent 名称' : '知识库名称'}
          <input name="name" autoFocus maxLength="80" defaultValue={resource?.name}
            onChange={agent ? e => setRenaming(e.target.value.trim() !== resource.name) : undefined}
            placeholder={agent ? '例如，售后问答助手' : '例如，产品使用手册'} required /></label>
        {resource && <p className="muted small-text">名称和简介随版本保存。{agent && '个人对话保留在原版本。'}更新共享版本后，其他空间才能看到改动。</p>}
      </> : !resource ? <div className={createAgent ? undefined : 'form-grid'}>
        <label className="field">资源名称<input name="name" autoFocus maxLength="80" defaultValue={suggestedName} placeholder="输入名称" required /></label>
        {!createAgent && <label className="field">资源类型<select value={kind} onChange={e => { setKind(e.target.value); setReady(false); }}>
          {Object.entries(kinds).map(([kind, [name]]) => <option key={kind} value={kind}>{name}</option>)}
        </select></label>}
      </div> : <p className="muted">{resource.name} · 基于 v{resource.version}{shared && '，由来源空间审核后生效'}</p>}
      <label className="field">{kb ? '知识库简介（可选）' : agent ? '公开简介' : '资源内容'}
        <textarea key={kind} name="content" rows={kb ? 5 : agent ? 2 : 10} maxLength="65536"
          autoFocus={!!resource && !editingName} defaultValue={resource?.content}
          placeholder={kb ? '介绍资料范围和使用场景' : agent ? '说明适用场景，请勿填写密钥' : kind === 'app' ? '输入可供检索、分组和统计的文本资料' : '输入文本或 Markdown'} /></label>
      {configure && <AgentFields {...{ context, resource, initialSource, createLibrary, renaming }} onReady={setReady} />}
      {agent && !configure && <p className="muted small-text">当前只能更改{shared ? '简介' : '名称和简介'}，原有执行配置将保留。</p>}
      {kb && <p className="muted small-text">简介对有权访问知识库的成员可见。{!resource && '创建后可导入文本、PDF、Word 或 Excel 文档。'}</p>}
      {createKb && <div>
        <label className="row"><input type="checkbox" checked={started !== null}
          onChange={e => setStarted(e.target.checked ? Math.round(performance.now()) : null)} />记录首次问答耗时</label>
        <p className="muted small-text">从勾选到打开本库的首条回答引用。仅在本页计时，完成后可下载试点记录。</p>
      </div>}
    </Form>
  </Modal>;
}

function Exports({ resource, context, notify }) {
  const [job, setJob] = useState(null);
  const [busy, setBusy] = useState(false);
  async function create() {
    setBusy(true);
    try {
      setJob(await api('/resources/' + resource.id + '/exports', {
        method: 'POST', body: { ...context, version: resource.version },
      }));
    } catch (err) {
      notify(err.message, 'error');
    } finally { setBusy(false); }
  }
  useEffect(() => {
    if (job?.status !== 'queued') return;
    const timer = setTimeout(async () => {
      try {
        const result = await api('/exports/' + job.id);
        setJob(result);
        if (result.status === 'cancelled') notify('权限已变更，导出已取消', 'error');
      } catch (err) {
        setJob(null);
        notify(err.message, 'error');
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [job, notify]);
  const query = new URLSearchParams({ ...context, version: resource.version });
  const description = ['kb', 'agent'].includes(resource.kind);
  return <div className="row">
    <a className="btn small" download href={'/api/resources/' + resource.id + '/download?' + query}>
      <Download />{description ? '下载简介' : '下载'}</a>
    {job?.status === 'ready'
      ? <a className="btn small" download href={'/api/exports/' + job.id + '/download'}>
        <FileDown />{description ? '获取导出的简介' : '获取导出文件'}</a>
      : <button className="btn small" disabled={busy || job?.status === 'queued'} onClick={create}>
        <FileDown />{job?.status === 'queued' ? '导出中…' : description ? '导出简介' : '后台导出'}</button>}
  </div>;
}

const localDraft = row => row.kind === 'kb' || row.kind === 'agent';
const editingDraft = () => true;
const detailInterval = row => row?.agent?.index?.queued ? 2000 : row?.agent?.index?.gap ? 15000 : 30000;

function Detail({ selection, context, data, hubs, notify, back, openHubs, space, openArtifact }) {
  const [seed, setSeed] = useState(null);
  const [trial, setTrial] = useState(selection.trial);
  const [tab, setTab] = useState(selection.tab);
  const [version, setVersion] = useState('');
  const [edit, setEdit] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const query = new URLSearchParams(context);
  if (version) query.set('version', version);
  const path = '/resources/' + selection.id + '?' + query;
  const { data: resource, error, reload } = useWorkspaceData(path, detailInterval, data, {
    retainOnOutage: context.shared_id ? undefined : edit ? editingDraft : localDraft,
  });
  const kb = resource?.kind === 'kb';

  useEffect(() => {
    // An open form contains a copy of the original data. Keep the base
    // version for local conflict detection, never an obsolete publication.
    setEdit(previous => {
      if (!previous || !resource?.can_write || (previous.can_configure && !resource.can_configure)) return null;
      if (context.shared_id && (resource.grant_id !== previous.grant_id || resource.version !== previous.version)) return null;
      return previous;
    });
    if (!resource?.can_manage) setDeleting(null);
    if (!resource?.can_search || (context.shared_id && seed?.source.version !== resource.version)) setSeed(null);
  }, [resource, context.shared_id, seed]);

  function changeVersion(next) {
    if (next === version) return;
    setExpanded(false);
    setVersion(next);
  }

  const tabs = { content: kb ? '知识库' : resource?.kind === 'agent' ? '运行 Agent' : resource?.kind === 'app' ? '应用与部署' : '资源内容' };
  if (resource?.can_review) tabs.drafts = '待审核修订';
  if (context.shared_id && (resource?.drafts.length || resource?.draft_history?.length)) tabs.drafts = '我的修订';
  if (resource?.can_manage) tabs.permissions = '授权管理';
  const current = Object.hasOwn(tabs, tab) ? tab : 'content';
  return <>
    <button className="text-btn back" onClick={back}><ArrowLeft size={16} />返回资源库</button>
    {trial && !trial.opened && <TrialStatus trial={trial} stop={() => setTrial(null)} />}
    {error && <div className="error" role="alert">{error}
      {resource && ' · 暂时无法更新，已保留当前编辑内容。'}
      <button className="text-btn" onClick={reload}>重新检查</button>
    </div>}
    {!resource && !error && <p className="muted" role="status">正在加载资源…</p>}
    {resource && <>
      <PageHeader title={<span className="row"><ResourceIcon kind={resource.kind} />{resource.name}</span>}
        description={[resource.space_name, kinds[resource.kind][0], 'v' + resource.version].join(' · ')}>
        {resource.can_write && <button className={kb ? 'btn' : 'btn primary'} onClick={() => setEdit(resource)}>
          <Pencil />{kb ? (context.shared_id ? '修订简介' : '编辑知识库') : context.shared_id ? '提交修订' : resource.kind === 'agent' ? '编辑 Agent' : '编辑资源'}</button>}
        {kb && resource.can_manage && !version && <button className="icon-btn red-text" title="删除知识库"
          aria-label="删除知识库" onClick={() => setDeleting(resource)}><Trash2 size={17} /></button>}
      </PageHeader>
      <div className="tabs">{Object.entries(tabs).map(([key, label]) =>
        <button key={key} className={current === key ? 'active' : ''} onClick={() => {
          setTab(key);
          if (key !== 'content') changeVersion('');
        }}>{label}{key === 'drafts' && ' (' + resource.drafts.length + ')'}
          {key === 'drafts' && !!resource.review_count && <span className="badge green">{resource.review_count} 条新结果</span>}</button>)}</div>
      {current === 'content' && <div className={kb ? 'stack' : 'panel'}>
        <div className={kb ? 'toolbar kb-overview' : 'toolbar between'}>
          <label className="row"><History size={16} />
            <select aria-label={kb ? '查看知识库版本' : '查看资源版本'} value={version} onChange={e => changeVersion(e.target.value)}>
              {resource.versions.map((v, index) => <option key={v.version} value={index === 0 ? '' : v.version}>
                v{v.version}{kb && !context.shared_id && index === 0 ? '（最新）' : ''} · {v.author_name} · {formatTime(v.created_at)}
              </option>)}
            </select>
          </label>
          {kb && version && <span className="badge">历史版本 · 只读</span>}
          {kb && !!resource.content && <button className="row kb-summary" aria-expanded={expanded}
            aria-label={expanded ? '收起知识库简介' : '展开知识库简介'} onClick={() => setExpanded(!expanded)}>
            <span>简介</span><ChevronDown size={14} />
            {!expanded && <span className="muted">{resource.content.slice(0, 140)}</span>}
          </button>}
          {resource.can_download && !version && (!(kb || resource.kind === 'agent') || !!resource.content) &&
            <Exports key={resource.version} resource={resource} context={context} notify={notify} />}
        </div>
        {resource.table && <TableInsight table={resource.table} {...{ resource, context }} />}
        {kb ? <>
          {expanded && !!resource.content && <pre className="resource-content kb-description">{resource.content}</pre>}
          <Knowledge {...{ resource, context, reload, notify }} guided={selection.guided} initialTab={selection.knowledgeTab}
            createAgent={space.role !== 'viewer' && resource.can_search ? () => {
              if (trial && trial.configuring == null) setTrial({ ...trial, configuring: Math.round(performance.now()) });
              setSeed({ name: resource.name, source: { id: resource.id, version: resource.version,
                shared_id: context.shared_id ?? null, mode: 'search' } });
            } : null} />
        </> : resource.kind === 'agent'
          ? <AgentConsole key={[resource.id, resource.version, resource.agent?.sandbox?.version].join(':')}
              {...{ resource, context, space, openArtifact, trial, setTrial }} history={!!version} guided={selection.guided} />
          : resource.kind === 'app'
            ? <Apps key={resource.id + ':' + resource.version} {...{ resource, context, notify }} />
            : <CitedReport content={resource.content} references={resource.references} spaceId={context.space_id} />}
        {resource.kind === 'app' && <Citations references={resource.references} spaceId={context.space_id} />}
      </div>}
      {current === 'permissions' && <Permissions {...{ resource, data, hubs, reload, notify, openHubs }} />}
      {current === 'drafts' && <Drafts {...{ resource, context, reload, notify }} />}
      {seed && space.role !== 'viewer' && resource.can_search && <Editor createAgent initialSource={seed.source}
        suggestedName={seed.name.slice(0, 76).toWellFormed() + '问答'} context={{ space_id: space.id }}
        onClose={() => setSeed(null)} onSave={result => {
          setSeed(null);
          openArtifact(result.id, true, trial && { ...trial, asking: Math.round(performance.now()), attempts: 0 });
          notify('已在「' + space.name + '」创建问答 Agent');
        }} />}
      {deleting && <Confirm title="删除知识库" confirmLabel="删除知识库"
        message={'确认删除「' + deleting.name + '」？所有版本和文档都将无法访问，相关共享授权也会撤回。'}
        onClose={() => setDeleting(null)} onConfirm={async () => {
          await api('/resources/' + deleting.id, { method: 'DELETE', body: { ...context, version: deleting.version } });
          notify('知识库已删除');
          back();
        }} />}
      {edit && <Editor resource={edit} context={context} onClose={() => setEdit(null)} onSave={() => {
        setEdit(null);
        setTab(context.shared_id ? 'drafts' : 'content');
        setVersion('');
        notify(context.shared_id ? '修订已提交审核' : '已保存新版本');
        reload();
      }} />}
    </>}
  </>;
}

export default function Resources({ data, space, sharedId, setSharedId, openHubs, notify, initial }) {
  const [selection, setSelection] = useState(initial?.id ? { tab: 'content', ...initial } : null);
  const [creating, setCreating] = useState(initial?.create ?? false);
  const [pages, setPages] = useState([]);
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('');
  const hubs = data.hubs.filter(h => data.participation.some(p =>
    p.space_id === space.id && p.hub_id === h.id && p.status === 'active'));
  const context = { space_id: space.id };
  if (sharedId) context.shared_id = sharedId;
  const query = new URLSearchParams(context);
  query.set('limit', '20');
  if (pages.length) query.set('after', pages.at(-1));
  if (kind) query.set('kind', kind);
  if (search.trim()) query.set('q', search.trim());
  const path = '/resources?' + query;
  const canCreate = !sharedId && space.role !== 'viewer';
  const { data: rows, error, status } = useWorkspaceData(!selection && path, 30000, data, { delay: search ? 200 : 0 });

  useEffect(() => {
    if (status !== 409 || !pages.length) return;
    setPages([]);
    notify('资源或权限已变化，已返回第一页');
  }, [status, pages.length, notify]);

  if (selection) return <Detail key={selection.id} {...{ selection, data, hubs, notify, openHubs, space }}
    context={selection.local ? { space_id: space.id } : context}
    openArtifact={(id, guided = false, trial) => setSelection({ id, tab: 'content', local: true, guided, trial })}
    back={() => setSelection(null)} />;
  const filtered = rows?.items;
  const empty = canCreate && !kind && !search.trim() && !pages.length && !error && filtered?.length === 0;
  return <>
    <PageHeader title="资源库" description={sharedId ? '查看当前空间有权访问的共享版本。' : '管理本空间的知识库、Agent 和产物。'}>
      {canCreate && <>
        <button className="btn" onClick={() => setCreating('resource')}><Plus />新建资源</button>
        <button className="btn" onClick={() => setCreating('agent')}><Bot />新建 Agent</button>
        <button className="btn primary" onClick={() => setCreating('kb')}><BookOpen />新建知识库</button>
      </>}
    </PageHeader>
    <div className="tabs">
      <button className={!sharedId ? 'active' : ''} onClick={() => setSharedId('')}>本空间</button>
      <button className={sharedId ? 'active' : ''} onClick={() => hubs.length ? setSharedId(hubs[0].id) : openHubs()}>共享资源</button>
    </div>
    {empty ? <div className="panel starter-library">
      <FirstAnswer step={0}>
        <div><h3>从第一份资料开始</h3>
          <p>准备一份常见问题或产品手册。添加到知识库后，用本地摘录试问，点击引用核对原文。</p></div>
        <button className="btn primary" onClick={() => setCreating('kb')}>开始创建<ChevronRight /></button>
      </FirstAnswer>
    </div> : <div className="panel">
      <div className="toolbar">
        {sharedId && <select aria-label="选择共享空间" value={sharedId} onChange={e => setSharedId(e.target.value)}>
          {hubs.map(h => <option value={h.id} key={h.id}>{h.name}</option>)}
        </select>}
        <div className="search"><Search size={16} /><input value={search} maxLength="80" placeholder="搜索名称或内容"
          aria-label="搜索资源" onChange={e => { setPages([]); setSearch(e.target.value); }} /></div>
        <select aria-label="资源类型" value={kind} onChange={e => { setPages([]); setKind(e.target.value); }}>
          <option value="">全部类型</option>
          {Object.entries(kinds).map(([key, [label]]) => <option value={key} key={key}>{label}</option>)}
        </select>
      </div>
      {error ? <div className="error">{error}</div> : !filtered ? <div className="toolbar muted" role="status">正在加载资源…</div> : (filtered.length
        ? <div className="table-wrap"><table className="resource-table">
          <thead><tr><th>资源名称</th><th>类型</th>{sharedId && <th>来源空间</th>}<th>版本</th><th>权限</th><th>更新时间</th><th /></tr></thead>
          <tbody>{filtered.map(item => <tr key={item.id}>
            <td><button className="resource-link row" onClick={() => setSelection({ id: item.id, tab: 'content' })}>
              <ResourceIcon kind={item.kind} /><strong>{item.name}</strong>
            </button>
              {item.pending_count > 0 && <button className="badge orange" onClick={() => setSelection({ id: item.id, tab: 'drafts' })}>
                {item.pending_count} 条待审核</button>}
              {!!item.review_count && <button className="badge green" onClick={() => setSelection({ id: item.id, tab: 'drafts' })}>
                {item.review_count} 条审核结果</button>}
            </td>
            <td>{kinds[item.kind][0]}</td>{sharedId && <td>{item.space_name}</td>}
            <td className="muted">v{item.version}</td>
            <td><span className={item.can_write ? 'badge green' : 'badge'}>{item.can_write ? (sharedId ? '可提交修订' : '可读写') : '只读'}</span>
              {item.can_run && <span className="badge green">运行授权</span>}</td>
            <td className="muted">{formatTime(item.updated_at)}</td>
            <td><div className="row">
              {item.can_manage && <button className="btn small ghost" onClick={() => setSelection({ id: item.id, tab: 'permissions' })}><Share2 />授权</button>}
              <button className="icon-btn" aria-label={'查看 ' + item.name} onClick={() => setSelection({ id: item.id, tab: 'content' })}><ChevronRight size={17} /></button>
            </div></td>
          </tr>)}</tbody>
        </table></div>
        : <Empty icon={search || kind ? Search : FolderOpen} title={search || kind ? '未找到匹配资源' : sharedId ? '暂无可访问的共享资源' : '暂无资源'}
          description={search || kind ? '试试其他关键词或资源类型。' : canCreate ? '新建第一项资源，再为团队成员设置权限。' : '获得资源授权后即可在此查看。'} />)}
      {rows && (!!pages.length || rows.next) && <div className="toolbar">
        <button className="btn small" disabled={!pages.length} onClick={() => setPages(pages.slice(0, -1))}>上一页</button>
        <span className="muted">第 {pages.length + 1} 页</span>
        <button className="btn small" disabled={!rows.next} onClick={() => setPages([...pages, rows.next])}>下一页</button>
      </div>}
    </div>}
    {!sharedId && space.role === 'owner' && <Deployments space={space} notify={notify} />}
    {creating && canCreate && <Editor key={creating} createAgent={creating === 'agent'} createKb={creating === 'kb'}
      createLibrary={() => setCreating('kb')} context={context} onClose={() => setCreating(false)} onSave={(result, type, started) => {
      setCreating(false);
      const trial = started === null ? null : { started, library: Math.round(performance.now()), kb: result.id,
        sample: Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, '0')).join('') };
      setSelection({ id: result.id, tab: 'content', guided: type === 'kb', trial });
      notify(type === 'kb' ? '已创建知识库' : type === 'agent' ? '已创建 Agent' : '已创建资源');
    }} />}
  </>;
}
