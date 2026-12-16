import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BookOpen, Bot, Box, ChevronRight, History, Play, Plus, ShieldCheck } from 'lucide-react';
import { api, providerName, Confirm, formatTime } from './ui.jsx';
import { usePreview } from './usePreview.js';
import FirstQuestion from './FirstTrial.jsx';
import SearchAliases, { aliasError } from './SearchAliases.jsx';
import RetrievalDetails from './RetrievalDetails.jsx';
import { Citations, CitedReport } from './Citations.jsx';
import { SkillBindings } from './SkillBindings.jsx';
import { AgentTools, ToolBindings } from './Tools.jsx';
import { useConversation } from './Conversations.jsx';
import { coverageNotice, indexWarning } from '../shared/source-status.ts';
import { SandboxOutput, useSandboxFiles } from './SandboxFiles.jsx';
import './agents.css';

const outputLabels = { preview: '仅预览', file: '静态报告', app: '动态应用' };
const engines = { local: '本地摘录', model: '模型生成' };
const statuses = { completed: '已完成', failed: '失败', running: '运行中', stopped: '已停止' };
const stages = { plan: '提取关键词', search: '检索资料', generate: '模型生成', sandbox: '沙箱执行' };
const keyFor = source => source.id + '/' + (source.shared_id ?? '');

export function AgentFields({ context, resource, initialSource, onReady, createLibrary, renaming }) {
  const original = resource?.agent?.config;
  const [options, setOptions] = useState(null);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState(null);
  const config = draft ?? original ?? { engine: 'local', instructions: '', outputs: [],
    sources: initialSource ? [initialSource] : [], skill: null, max_results: 5, search_mode: 'hybrid' };
  const change = values => setDraft({ ...config, ...values });
  // Let the server copy untouched bindings even if a model or source is unavailable.
  const keepConfig = renaming && !draft;
  useEffect(() => {
    let active = true;
    api('/spaces/' + context.space_id + '/agent-options').then(data => {
      if (active) setOptions(data);
    }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [context.space_id]);

  function update(source, patch) {
    const { id, shared_id, version } = source;
    const sources = config.sources.slice();
    const index = sources.findIndex(item => item.id === id);
    if (patch) sources[index < 0 ? sources.length : index] = { id, shared_id, version, mode: 'search', ...patch };
    else if (index >= 0) sources.splice(index, 1);
    change({ sources });
  }
  const canScript = !!options?.sandbox && resource?.limits?.allow_script !== false;
  const bindingsReady = !!options && (canScript || config.sources.length > 0) && config.sources.every(ref =>
    options.sources.some(s => keyFor(s) === keyFor(ref) && (ref.shared_id ? s.version === ref.version : s.version >= ref.version)
      && (ref.mode !== 'read' || s.can_read)));
  const aliasIssue = aliasError(config.aliases);
  const modelId = config.model_id ?? (original?.engine === 'model' ? 'env' : '');
  const models = options?.models ?? [];
  const selected = models.find(item => item.id === modelId);
  const ready = keepConfig || (bindingsReady && !aliasIssue && (config.engine !== 'model' || !!selected || !options?.models));
  useLayoutEffect(() => { onReady(ready); }, [ready, onReady]);
  if (error) return <p className="error">{error}</p>;
  if (!options) return <p className="muted">正在加载可用能力…</p>;
  if (!resource && !options.sources.length && !canScript) return <section className="source-picker stack">
    <strong>先准备一份可检索的资料</strong>
    <p className="muted">新建知识库并添加文档，或请管理员授予已有知识库的检索权限。接入沙箱后也可以创建脚本 Agent。</p>
    {createLibrary && <div className="row"><button type="button" className="btn" onClick={createLibrary}>
      <BookOpen />先建知识库</button></div>}
  </section>;
  const missing = config.sources.filter(item => !options.sources.some(s => keyFor(s) === keyFor(item)));
  const scriptsOnly = canScript && !config.sources.length;
  const localScript = scriptsOnly && config.engine === 'local';
  const saved = { ...config, model_id: config.engine === 'model' ? selected?.id : undefined,
    ...(localScript && { skill: null, skills: undefined }) };
  return <>
    {!keepConfig && <input type="hidden" name="agent" value={JSON.stringify(saved)} />}
    <div className="form-grid">
      <label className="field">执行引擎
        <select value={config.engine} onChange={e => change({ engine: e.target.value,
          model_id: modelId || (models.length === 1 ? models[0].id : undefined) })}>
          <option value="local">{canScript ? '本地执行' : '本地摘录'}</option>
          <option value="model" disabled={!options.model || !options.policy.allow_model}>模型生成{!options.model ? '（暂无可用模型）' : !options.policy.allow_model ? '（策略未开启）' : ''}</option>
        </select>
      </label>
      {config.engine === 'model' && options.models && <label className="field">选择模型
        <select required={!keepConfig} value={selected?.id ?? ''} onChange={e => change({ model_id: e.target.value })}>
          <option disabled value="">{modelId ? '原模型不可用，请重新选择' : '请选择模型'}</option>
          {models.map(item => <option value={item.id} key={item.id}>{item.name} · {item.model}</option>)}
        </select>
      </label>}
    </div>
    {!options.model ? <small className="muted">如需模型生成，请联系企业管理员在「模型管理」添加或启用模型。</small> :
      !options.policy.allow_model && <small className="muted">请空间所有者在「技能与配额 → 资源控制」开启「允许模型处理空间资料」。</small>}
    {!localScript && <SkillBindings {...{ options, config, change }} />}
    <ToolBindings tools={options.tools} selected={config.tools} change={change} />
    {config.engine === 'model' && <label className="field">模型指令<textarea maxLength={4000} rows={3}
      value={config.instructions} onChange={e => change({ instructions: e.target.value })} placeholder="说明任务目标、输出要求和缺少证据时的处理方式" /></label>}
    {canScript && <div className="sandbox-notes">
      <strong className="row"><Box size={16} />{providerName(options.sandbox.provider)} · Python 3</strong>
      <p>{config.engine === 'model' ? '可让模型按任务生成并执行脚本。' : '运行者可直接输入脚本。'}不选知识库时，此 Agent 仅在本空间执行沙箱任务。</p>
    </div>}
    <section className="source-picker">
      <div className="row between"><strong>知识库与操作</strong><small className="muted">已选 {config.sources.length} / 5</small></div>
      <p className="muted small-text">绑定指定版本。共享运行时，调用者还需获得同一共享空间内相应版本的授权。</p>
      {!config.sources.length && !canScript && <p className="muted">请选择至少一个可检索的知识库。</p>}
      {!bindingsReady && !!config.sources.length && <p className="red-text" role="status">
        请更新已变更的共享版本、调整原文权限或取消不可用的绑定。</p>}
      {missing.map((ref, i) => <div className="row between" key={ref.id}>
        <span className="red-text">原知识库 {i + 1} 不可用</span>
        <button className="text-btn" type="button" onClick={() => update(ref, null)}>取消绑定</button>
      </div>)}
      {options.sources.map(source => {
        const ref = config.sources.find(item => keyFor(item) === keyFor(source));
        return <div className="source-option row between" key={keyFor(source)}>
          <label className="row"><input type="checkbox" checked={!!ref} disabled={!ref && config.sources.length >= 5}
            onChange={e => update(source, e.target.checked ? {} : null)} />
            <span>{source.name} · v{ref?.version ?? source.version}<small className="muted">{source.hub}{source.shared_id && ' / ' + source.space_name}</small></span>
          </label>
          {ref && <div className="row">
            {ref.version !== source.version && <button className="text-btn" type="button" onClick={() => update(source, { mode: ref.mode })}>更新至 v{source.version}</button>}
            <select aria-label={'操作 · ' + source.name} value={ref.mode} onChange={e => update(ref, { mode: e.target.value })}>
              <option value="search">检索片段</option><option value="read" disabled={!source.can_read}>检索并读取上下文</option>
            </select>
          </div>}
        </div>;
      })}
    </section>
    <div className="row between agent-bounds">
      <div className="stack"><strong>允许生成</strong><div className="row">
        {['file', 'app'].map(kind => <label className="row" key={kind}>
          <input type="checkbox" checked={config.outputs.includes(kind)} onChange={e =>
            change({ outputs: e.target.checked ? [...config.outputs, kind] : config.outputs.filter(v => v !== kind) })} />
          {outputLabels[kind]}</label>)}
      </div></div>
      {!scriptsOnly && <><label className="field">检索方式<select value={config.search_mode ?? 'exact'} onChange={e => change({ search_mode: e.target.value })}>
        <option value="exact">精确匹配</option><option value="hybrid">组合检索</option>
      </select></label>
      <label className="field">最多引用数<input type="number" min="1" max="12" required value={config.max_results || ''}
        onChange={e => change({ max_results: Number(e.target.value) })} /></label></>}
    </div>
    <SearchAliases aliases={config.aliases} change={change} error={aliasIssue}
      enabled={!scriptsOnly && config.search_mode === 'hybrid'} />
    <p className="muted small-text">产物受空间策略和 Agent 上限约束。{canScript && '独立文件分析需预览后手动保存。'}生成应用后仍需空间所有者手动部署。</p>
  </>;
}

export default function AgentConsole({ resource, context, space, history, openArtifact, guided, trial, setTrial }) {
  const { agent } = resource;
  const [scriptMode, setScriptMode] = useState(false);
  const [session, setSession] = useState(null);
  const sandbox = agent?.sandbox && (scriptMode || !agent.sources_count);
  const [output, setOutput] = useState('preview');
  const [result, setResult] = useState(null);
  const [runs, setRuns] = useState([]);
  const [stopping, setStopping] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = '/resources/' + resource.id + '/runs';
  const query = String(new URLSearchParams(context));
  const ready = !!agent && !agent.blocked && resource.can_run && !history;
  const [question, setQuestion] = useState({ q: '', task: '' });
  const form = useRef(null);
  function reuse({ keywords, question: task }) {
    if (busy || sandbox) return;
    setOutput('preview');
    setQuestion({ q: keywords, task });
    const confirmation = form.current?.elements.namedItem('confirm');
    if (confirmation) confirmation.checked = false;
    form.current?.elements.namedItem('q')?.focus();
  }
  const clear = () => { setResult(null); setError(''); setOutput('preview'); setQuestion({ q: '', task: '' }); };
  const onInspect = trial && !trial.opened && trial.attempts > 0 ? ref => {
    if (!ref.cited || ref.extra || ref.kb_id !== trial.kb) return;
    const opened = Math.round(performance.now());
    setTrial(current => !current || current.opened ? current : { ...current, opened,
      engine: agent.engine, source: ref.can_read ? 'original' : 'excerpt',
      libraryVersion: ref.version, agentVersion: resource.version, revision: ref.revision });
  } : undefined;
  const conversation = useConversation({ resource, context, space, ready: ready && !sandbox, busy, reset: clear, reuse, onInspect });
  useLayoutEffect(() => {
    if (sandbox) return;
    const confirmation = form.current?.elements.namedItem('confirm');
    if (confirmation) confirmation.checked = false;
  }, [conversation.payload, sandbox, agent?.model?.version]);
  const sharedOutput = !sandbox && !conversation.privateRun;
  const files = useSandboxFiles({ context, resource, sandbox: ready && sandbox, busy });
  useEffect(() => { if (conversation.privateRun) setOutput('preview'); }, [conversation.privateRun]);
  useEffect(() => { if (!ready) clear(); }, [ready]);
  usePreview({ resource, result, ready, path, query, setResult, setError });
  useEffect(() => {
    if (!ready) return;
    let active = true, timer;
    async function refresh() {
      try {
        const rows = await api(path + '?' + query);
        if (!active) return;
        setRuns(rows);
        if (busy || rows.some(row => row.status === 'running')) timer = setTimeout(refresh, 3000);
      } catch (err) { if (active) setError(err.message); }
    }
    if (busy) timer = setTimeout(refresh, 400);
    else refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [path, query, ready, busy, stopping]);
  async function execute(event) {
    event.preventDefault();
    if (busy || (sandbox ? files.disabled : conversation.disabled)) return;
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const confirmation = event.currentTarget.elements.namedItem('confirm');
    if (confirmation) confirmation.checked = false;
    const fileConfirm = event.currentTarget.elements.namedItem('file_confirm');
    if (fileConfirm) fileConfirm.checked = false;
    setError('');
    setBusy(true);
    setResult(null);
    if (!sandbox && trial && !trial.opened) setTrial(current => current && { ...current, attempts: current.attempts + 1 });
    try {
      const response = await api(path, { method: 'POST', body: {
        ...context, q: values.q, task: values.task, confirm_model: values.confirm === 'on', model_version: agent.model?.version,
        ...(sandbox ? { use_sandbox: true, sandbox_version: agent.sandbox.version,
          ...(files.single ? { file_job: { ...files.spec, confirm: values.file_confirm === 'on' } } : { session_id: session ?? undefined }) }
          : { ...conversation.payload, output: sharedOutput ? output : 'preview', name: values.name }),
        version: resource.version,
      } });
      if (response.session_id) setSession(response.session_id);
      if (!sandbox) conversation.sent(response.conversation);
      if (response.conversation) setQuestion({ q: '', task: '' });
      else setResult(response);
    } catch (err) {
      setError(err.message);
      if (!sandbox && [403, 404, 409].includes(err.status)) conversation.refresh();
    }
    finally { setBusy(false); }
  }
  return <div className="agent-board stack">
    {guided && ready && !sandbox && <FirstQuestion {...{ trial, setTrial, result, error }}
      engine={agent.engine} hasHistory={runs.length > 0} />}
    {resource.content && <p className="agent-text">{resource.content}</p>}
    {agent && <div className="agent-abilities row">
      <span className="badge"><Bot size={14} />{agent.engine === 'local' && !agent.sources_count ? 'Python 3' : engines[agent.engine]}</span>
      {agent.model && <span className="badge green">{agent.model.name} · {agent.model.model}</span>}
      {agent.sandbox && <span className="badge green"><Box size={14} />{providerName(agent.sandbox.provider)}</span>}
      {agent.sources ? agent.sources.map((s, i) =>
        <span className="badge" key={i}><BookOpen size={14} />{s.name} · v{s.version} · {s.mode === 'read' ? '上下文' : '片段'}</span>)
        : <span className="badge"><BookOpen size={14} />{agent.sources_count} 个知识库</span>}
      {agent.skills?.map((s, i) => <span className="badge" key={i}>{s.name} · v{s.revision}</span>)}
      {!!agent.sources_count && <span className="badge"><ShieldCheck size={14} />{agent.search_mode === 'hybrid' ? '组合检索' : '精确匹配'} · 最多 {agent.max_results} 条引用</span>}
      {!!agent.sources_count && agent.has_aliases && <span className="badge">未命中时按预设说法补查</span>}
      {agent.outputs.map(kind => <span className="badge" key={kind}>{outputLabels[kind]}</span>)}
    </div>}
    {!ready ? <p className="muted">{history ? '历史版本仅供查看。' : !agent
      ? '此版本尚未配置能力。请由来源空间的编辑者绑定知识库。' : agent.blocked || '当前身份没有运行权限。'}</p> : <>
      <AgentTools {...{ resource, context, busy }} useResult={!sandbox && !conversation.privateRun && conversation.useTool} />
      {agent.sandbox && !!agent.sources_count && <div className="tabs">
        {[false, true].map(mode => <button type="button" key={String(mode)} disabled={busy}
          className={scriptMode === mode ? 'active' : ''} onClick={() => {
            setScriptMode(mode); setResult(null); setError('');
          }}>{mode ? '沙箱执行' : '知识库问答'}</button>)}
      </div>}
      {!sandbox && indexWarning(agent.index) && <p role="status" className="muted">{indexWarning(agent.index)}</p>}
      {!sandbox && coverageNotice(agent.index) && <p role="status" className="muted">{coverageNotice(agent.index)}</p>}
      {!sandbox && conversation.panel}
      <form ref={form} key={sandbox ? 'sandbox' : 'knowledge'} className="agent-run stack" onSubmit={execute}>
        {sandbox ? <>
          {files.panel}
          {!files.single && <><div className="row between sandbox-heading">
            <strong>Python 3 · {session ? '会话 ' + session.slice(0, 8) : '新会话'}</strong>
            {session && <button className="btn small" type="button" disabled={busy}
              onClick={e => { e.currentTarget.form.reset(); setSession(null); setResult(null); setError(''); }}><Plus />新会话</button>}
          </div>
          <p className="muted small-text">仅在此会话中使用临时文件。空闲 {agent.sandbox.idle_minutes} 分钟后自动清理。脚本不会读取绑定的知识库。</p></>}
          {agent.engine === 'local' ? <label className="field">Python 脚本
            <textarea name="task" className="sandbox-code" spellCheck={false} rows={6}
              required maxLength={8000} placeholder="print(sum(range(1, 101)))" />
          </label> : <>
            <label className="field">脚本任务<textarea name="task" required maxLength={1000} rows={3}
              placeholder="例如，计算 1 到 100 的平方和并输出结果。" /></label>
            <label className="row"><input key={agent.model?.version} name="confirm" type="checkbox" required disabled={busy} />允许将任务发送至模型「{agent.model?.name ?? '部署默认模型'}」，并在沙箱中执行模型生成的脚本</label>
          </>}
        </> : agent.engine === 'local'
          ? <label className="field">检索关键词<input name="q" required maxLength={80} value={question.q} disabled={busy}
              onChange={e => setQuestion({ ...question, q: e.target.value })} placeholder="输入资料中出现的词语，例如「保修期」" /></label>
          : <>
          <label className="field">任务说明<textarea name="task" required maxLength={1000} rows={3} value={question.task}
            disabled={busy} onChange={e => setQuestion({ ...question, task: e.target.value })} placeholder="根据资料，说明不同产品的保修政策。" /></label>
          <label className="field">检索关键词（可选）<input name="q" maxLength={80} value={question.q} disabled={busy}
            onChange={e => setQuestion({ ...question, q: e.target.value })} placeholder="留空时由模型提取最多 3 个检索词" /></label>
          <label className="row"><input name="confirm" type="checkbox" required disabled={busy} />允许将本次任务、命中资料{conversation.privateRun && '、对话上下文及所选的记忆、附件或工具结果'}发送至模型「{agent.model?.name ?? '部署默认模型'}」</label>
        </>}
        <div className="agent-output row">
          {sharedOutput && <label className="field">输出方式<select value={output} onChange={e => setOutput(e.target.value)}>
            <option value="preview">仅预览</option>
            {space.role !== 'viewer' && agent.outputs.map(kind => <option key={kind} disabled={!!indexWarning(agent.index)} value={kind}>{outputLabels[kind]}</option>)}
          </select></label>}
          {sharedOutput && output !== 'preview' && <label className="field">保存到「{space.name}」<input name="name" maxLength={80} required placeholder="产物名称" /></label>}
          <button className="btn primary" disabled={busy || (sandbox ? files.disabled : conversation.disabled)}><Play />{busy ? '正在运行…' : sandbox ? '在沙箱执行' : '运行 Agent'}</button>
        </div>
        {sharedOutput && output !== 'preview' && <p className="muted small-text">仅保存有引用的结果。空间成员需同时拥有来源资料的相应权限才能查看。{output === 'app' && '应用由所有者另行部署。'}</p>}
      </form>
      {runs.filter(row => row.status === 'running').map(row => <div key={row.id} className="row between">
        <span className="muted small-text">{stages[row.stage] ?? '运行中'} · {formatTime(row.created_at)} · {row.id.slice(0, 8)}</span>
        <button className="btn small" onClick={() => setStopping(row)}>停止任务</button>
      </div>)}
      {stopping && <Confirm title="停止任务" confirmLabel="停止任务" onClose={() => setStopping(null)}
        message={'停止任务 ' + stopping.id.slice(0, 8) + ' 后将不再保存产物。已发送给模型的数据无法收回。'}
        onConfirm={() => api('/spaces/' + context.space_id + '/agent-activity/' + stopping.id + '/stop', { method: 'POST' })} />}
      {error && <p className="error" role="alert">{error}</p>}
      {result && <section className="agent-result stack" aria-live="polite">
        <div className="row between"><h3>运行结果</h3>
          {result.artifact && <button className="text-btn" onClick={() => openArtifact(result.artifact.id)}>
            查看「{result.artifact.name}」<ChevronRight size={16} /></button>}
        </div>
        <RetrievalDetails result={result} reuse={keywords => reuse({ keywords, question: question.task })} />
        {!!result.preview_ms && !result.file && <small className="muted">本次预览最多保留 {result.preview_ms / 60000} 分钟。</small>}
        {result.warnings?.map(warning => <p className="muted" key={warning} role="status">{warning}</p>)}
        {result.file || result.exit_code != null ? <>
          {result.file ? <SandboxOutput key={result.id} {...{ result, resource, space, context, openArtifact }} />
            : <pre className="sandbox-output">{result.answer}</pre>}
          <Citations references={result.references} spaceId={context.space_id} />
        </> : <CitedReport content={result.answer} references={result.references}
          spaceId={context.space_id} check={agent.engine === 'model'} onInspect={onInspect} />}
      </section>}
      {!!runs.length && <details className="run-history">
        <summary><History size={15} /> 我的运行记录 · 最近 {runs.length} 次</summary>
        {runs.map(row => <div key={row.id} className="row between">
          <span>{formatTime(row.created_at)} · {row.binding_trial ? '版本试问 · ' : ''}{row.use_sandbox ? '沙箱执行' : engines[row.engine] + ' · ' + row.hits + ' 条引用'}
            {row.engine === 'model' && ' · ' + row.model_calls + ' 次请求'}
            {row.tokens != null && ' · 已报告 ' + row.tokens + ' tokens'}</span>
          <span className={'badge ' + (row.status === 'failed' ? 'red' : row.status === 'completed' ? 'green' : 'orange')}>
            {row.interrupted ? '服务重启中断' : statuses[row.status]}</span>
        </div>)}
      </details>}
    </>}
  </div>;
}
