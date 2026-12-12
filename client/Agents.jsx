import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Bot, Box, ChevronRight, History, Play, Plus, ShieldCheck } from 'lucide-react';
import { api, Confirm, formatTime, Modal } from './ui.jsx';
import Report from './Report.jsx';
import { providerName } from './Sandbox.jsx';
import './agents.css';

const outputLabels = { preview: '仅预览', file: '静态报告', app: '动态应用' };
const engines = { local: '本地摘录', model: '模型生成' };
const statuses = { completed: '已完成', failed: '失败', running: '运行中', stopped: '已停止' };
const keyFor = source => source.id + '/' + (source.shared_id ?? '');

export function AgentFields({ context, resource }) {
  const original = resource?.agent?.config;
  const [options, setOptions] = useState(null);
  const [error, setError] = useState('');
  const [config, setConfig] = useState(original ?? { engine: 'local', instructions: '', outputs: [], sources: [], skill: null, max_results: 5 });
  const change = values => setConfig(c => ({ ...c, ...values }));
  useEffect(() => {
    let active = true;
    api('/spaces/' + context.space_id + '/agent-options').then(data => {
      if (active) setOptions(data);
    }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [context.space_id]);

  function update(source, patch) {
    const other = config.sources.filter(item => item.id !== source.id);
    if (patch) {
      const { id, shared_id, version } = source;
      other.push({ id, shared_id, version, mode: 'search', ...patch });
    }
    change({ sources: other });
  }
  if (error) return <p className="error">{error}</p>;
  if (!options) return <p className="muted">正在加载可用能力…</p>;
  const missing = config.sources.filter(item => !options.sources.some(s => keyFor(s) === keyFor(item)));
  const currentSkill = options.skills.find(s => s.id === config.skill?.id);
  const oldSkill = config.skill && currentSkill?.revision !== config.skill.revision;
  const canScript = options.sandbox && resource?.limits?.allow_script !== false;
  const scriptsOnly = canScript && !config.sources.length;
  const localScript = scriptsOnly && config.engine === 'local';
  const saved = scriptsOnly ? { ...config, outputs: [], skill: localScript ? null : config.skill } : config;
  return <>
    <input type="hidden" name="agent" value={JSON.stringify(saved)} />
    <div className="form-grid">
      <label className="field">执行引擎
        <select value={config.engine} onChange={e => change({ engine: e.target.value })}>
          <option value="local">{canScript ? '本地执行' : '本地摘录'}</option>
          <option value="model" disabled={!options.model || !options.policy.allow_model}>模型生成{!options.model ? '（未配置）' : !options.policy.allow_model ? '（策略未开启）' : ''}</option>
        </select>
      </label>
      {!localScript && <label className="field">输出技能<select value={config.skill ? JSON.stringify(config.skill) : ''}
        onChange={e => change({ skill: e.target.value ? JSON.parse(e.target.value) : null })}>
        <option value="">默认 · 分段摘录</option>
        {oldSkill && <option value={JSON.stringify(config.skill)}>{currentSkill?.name ?? '技能不可用'} · v{config.skill.revision}</option>}
        {options.skills.map(s => <option key={s.id} value={JSON.stringify({ id: s.id, revision: s.revision })}>{s.name} · v{s.revision}</option>)}
      </select></label>}
    </div>
    {config.engine === 'model' && <label className="field">模型指令<textarea maxLength={4000} rows={3}
      value={config.instructions} onChange={e => change({ instructions: e.target.value })} placeholder="说明任务目标、输出要求和缺少证据时的处理方式" /></label>}
    {canScript && <div className="sandbox-notes">
      <strong className="row"><Box size={16} />{providerName(options.sandbox.provider)} · Python 3</strong>
      <p>{config.engine === 'model' ? '可让模型按任务生成并执行脚本。' : '运行者可直接输入脚本。'}不选知识库时，此 Agent 仅在本空间执行沙箱任务。</p>
    </div>}
    <section className="source-picker">
      <div className="row between"><strong>知识库与操作</strong><small className="muted">已选 {config.sources.length} / 5</small></div>
      <p className="muted small-text">绑定指定版本。共享运行时，调用者还需获得同一共享空间内相应版本的授权。</p>
      {!options.sources.length && !canScript && <p className="muted">请先创建知识库或获取检索权限。</p>}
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
    {!scriptsOnly && <><div className="row between agent-bounds">
      <div className="stack"><strong>允许生成</strong><div className="row">
        {['file', 'app'].map(kind => <label className="row" key={kind}>
          <input type="checkbox" checked={config.outputs.includes(kind)} onChange={e =>
            change({ outputs: e.target.checked ? [...config.outputs, kind] : config.outputs.filter(v => v !== kind) })} />
          {outputLabels[kind]}</label>)}
      </div></div>
      <label className="field">最多引用数<input type="number" min="1" max="12" required value={config.max_results || ''}
        onChange={e => change({ max_results: Number(e.target.value) })} /></label>
    </div>
    <p className="muted small-text">仅能读取所选知识库。实际引用数受空间上限约束。生成应用后仍需空间所有者手动部署。</p></>}
  </>;
}

function Original({ reference, spaceId, close }) {
  const [doc, setDoc] = useState(null);
  const [error, setError] = useState('');
  const mark = useRef(null);
  useEffect(() => {
    let active = true;
    const q = new URLSearchParams({ space_id: spaceId, version: reference.version });
    if (reference.shared_id) q.set('shared_id', reference.shared_id);
    api('/resources/' + reference.kb_id + '/documents/' + reference.document_id + '?' + q)
      .then(d => { if (active) setDoc(d); }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [reference, spaceId]);
  useEffect(() => { mark.current?.scrollIntoView({ block: 'center' }); }, [doc]);
  const at = reference.offset;
  return <Modal title={reference.name + ' · v' + reference.version} wide onClose={close}>
    {error && <p className="error">{error}</p>}
    {doc && <pre className="agent-text">{doc.content.slice(0, at)}<mark ref={mark}>
      {doc.content.slice(at, at + reference.length)}</mark>{doc.content.slice(at + reference.length)}</pre>}
  </Modal>;
}

export function Citations({ references, spaceId }) {
  const [reference, setReference] = useState(null);
  if (!references?.length) return null;
  return <div className="agent-citations">
    <strong>资料来源</strong>
    {references.map((ref, i) => <div className="row between" key={i}>
      <span>[{i + 1}] {ref.name} · 知识库 v{ref.version} · 修订 {ref.revision}</span>
      {ref.can_read ? <button className="text-btn" onClick={() => setReference(ref)}>定位原文</button>
        : <span className="muted small-text">仅限片段</span>}
    </div>)}
    {reference && <Original reference={reference} spaceId={spaceId} close={() => setReference(null)} />}
  </div>;
}

export default function AgentConsole({ resource, context, space, history, openArtifact }) {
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
    if (busy) return;
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const confirmation = event.currentTarget.elements.namedItem('confirm');
    if (confirmation) confirmation.checked = false;
    setError('');
    setBusy(true);
    setResult(null);
    try {
      const response = await api(path, { method: 'POST', body: {
        ...context, q: values.q, task: values.task, confirm_model: values.confirm === 'on',
        ...(sandbox ? { use_sandbox: true, sandbox_version: agent.sandbox.version, session_id: session ?? undefined }
          : { output, name: values.name }),
        version: resource.version,
      } });
      if (response.session_id) setSession(response.session_id);
      setResult(response);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  return <div className="agent-board stack">
    {resource.content && <p className="agent-text">{resource.content}</p>}
    {agent && <div className="agent-abilities row">
      <span className="badge"><Bot size={14} />{agent.engine === 'local' && !agent.sources_count ? 'Python 3' : engines[agent.engine]}</span>
      {agent.sandbox && <span className="badge green"><Box size={14} />{providerName(agent.sandbox.provider)}</span>}
      {agent.sources ? agent.sources.map((s, i) =>
        <span className="badge" key={i}><BookOpen size={14} />{s.name} · v{s.version} · {s.mode === 'read' ? '上下文' : '片段'}</span>)
        : <span className="badge"><BookOpen size={14} />{agent.sources_count} 个知识库</span>}
      {agent.skill && <span className="badge">{agent.skill.name} · v{agent.skill.revision}</span>}
      {!!agent.sources_count && <span className="badge"><ShieldCheck size={14} />最多 {agent.max_results} 条引用</span>}
      {agent.outputs.map(kind => <span className="badge" key={kind}>{outputLabels[kind]}</span>)}
    </div>}
    {!ready ? <p className="muted">{history ? '历史版本仅供查看。' : !agent
      ? '此版本尚未配置能力。请由来源空间的编辑者绑定知识库。' : agent.blocked || '当前身份没有运行权限。'}</p> : <>
      {agent.sandbox && !!agent.sources_count && <div className="tabs">
        {[false, true].map(mode => <button type="button" key={String(mode)} disabled={busy}
          className={scriptMode === mode ? 'active' : ''} onClick={() => {
            setScriptMode(mode); setResult(null); setError('');
          }}>{mode ? '沙箱执行' : '知识库问答'}</button>)}
      </div>}
      <form key={sandbox ? 'sandbox' : 'knowledge'} className="agent-run stack" onSubmit={execute}>
        {sandbox ? <>
          <div className="row between sandbox-heading">
            <strong>Python 3 · {session ? '会话 ' + session.slice(0, 8) : '新会话'}</strong>
            {session && <button className="btn small" type="button" disabled={busy}
              onClick={e => { e.currentTarget.form.reset(); setSession(null); setResult(null); setError(''); }}><Plus />新会话</button>}
          </div>
          <p className="muted small-text">仅在此会话中使用临时文件。空闲 {agent.sandbox.idle_minutes} 分钟后自动清理。脚本不会读取绑定的知识库。</p>
          {agent.engine === 'local' ? <label className="field">Python 脚本
            <textarea name="task" className="sandbox-code" spellCheck={false} rows={6}
              required maxLength={8000} placeholder="print(sum(range(1, 101)))" />
          </label> : <>
            <label className="field">脚本任务<textarea name="task" required maxLength={1000} rows={3}
              placeholder="例如，计算 1 到 100 的平方和并输出结果。" /></label>
            <label className="row"><input name="confirm" type="checkbox" required disabled={busy} />允许将任务发送至模型，并在沙箱中执行模型生成的脚本</label>
          </>}
        </> : agent.engine === 'local'
          ? <label className="field">检索关键词<input name="q" required maxLength={80} placeholder="输入资料中出现的词语，例如「保修期」" /></label>
          : <>
          <label className="field">任务说明<textarea name="task" required maxLength={1000} rows={3} placeholder="根据资料，说明不同产品的保修政策。" /></label>
          <label className="field">检索关键词（可选）<input name="q" maxLength={80} placeholder="留空时由模型提取最多 3 个检索词" /></label>
          <label className="row"><input name="confirm" type="checkbox" required disabled={busy} />允许将本次任务和命中资料发送至部署方配置的模型服务</label>
        </>}
        <div className="agent-output row">
          {!sandbox && <label className="field">输出方式<select value={output} onChange={e => setOutput(e.target.value)}>
            <option value="preview">仅预览</option>
            {space.role !== 'viewer' && agent.outputs.map(kind => <option key={kind} value={kind}>{outputLabels[kind]}</option>)}
          </select></label>}
          {!sandbox && output !== 'preview' && <label className="field">保存到「{space.name}」<input name="name" maxLength={80} required placeholder="产物名称" /></label>}
          <button className="btn primary" disabled={busy}><Play />{busy ? '正在运行…' : sandbox ? '在沙箱执行' : '运行 Agent'}</button>
        </div>
        {!sandbox && output !== 'preview' && <p className="muted small-text">仅保存有引用的结果。空间成员需同时拥有来源资料的相应权限才能查看。{output === 'app' && '应用由所有者另行部署。'}</p>}
      </form>
      {runs.filter(row => row.status === 'running').map(row => <div key={row.id} className="row between">
        <span className="muted small-text">运行中 · {formatTime(row.created_at)} · {row.id.slice(0, 8)}</span>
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
        {result.terms && <p className="muted small-text">本次检索词 · {result.terms.join('、')}</p>}
        {result.session_id ? <pre className="sandbox-output">{result.answer}</pre> : <Report content={result.answer} />}
        <Citations references={result.references} spaceId={context.space_id} />
      </section>}
      {!!runs.length && <details className="run-history">
        <summary><History size={15} /> 我的运行记录 · 最近 {runs.length} 次</summary>
        {runs.map(row => <div key={row.id} className="row between">
          <span>{formatTime(row.created_at)} · {row.use_sandbox ? '沙箱执行' : engines[row.engine] + ' · ' + row.hits + ' 条引用'}
            {row.engine === 'model' && ' · ' + row.model_calls + ' 次请求'}
            {row.tokens != null && ' · 已报告 ' + row.tokens + ' tokens'}</span>
          <span className={'badge ' + (row.status === 'failed' ? 'red' : row.status === 'completed' ? 'green' : 'orange')}>{statuses[row.status]}</span>
        </div>)}
      </details>}
    </>}
  </div>;
}
