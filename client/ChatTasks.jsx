import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, Play, Plus, X } from 'lucide-react';
import { api, Confirm, Form, Modal } from './ui.jsx';
import { Citations, CitedReport } from './Citations.jsx';
import TaskHistory, { failures } from './TaskHistory.jsx';
import TaskComparison from './TaskComparison.jsx';
import { isWorking, maxTaskSteps, taskActions, taskStatuses } from '../shared/task-state.ts';

const preset = ['拆解原消息中的问题，列出需要核实的要点', '检索相关资料，提取可核验的依据', '对照上一步结果分析差异，标明不确定项', '综合原问题和上一步结果，编写带来源的报告'];
const member = (room, id) => room.members.find(row => row.id === id)?.name ?? '成员已离开';

function People({ room, task, me }) {
  const members = room.members.filter(row => row.role !== 'viewer');
  const [assigned, setAssigned] = useState(task?.assignee_id ?? members.find(row => row.id !== me)?.id ?? me);
  const options = list => list.map(row => <option key={row.id} value={row.id}>{row.name}</option>);
  return <div className="form-grid">
    <label className="field">负责人<select name="assignee_id" required disabled={task?.status === 'review'} value={assigned}
      onChange={e => setAssigned(e.target.value)}>
      {!members.some(m => m.id === assigned) && <option disabled value={assigned}>成员已离开</option>}
      {options(members)}
    </select></label>
    <label className="field">验收人<select required name="reviewer_id" key={assigned} defaultValue={task?.reviewer_id ?? me}>
      {options(members.filter(row => row.id !== assigned))}
    </select></label>
    {members.length < 2 && <p className="muted">请先邀请另一名非访客成员参与验收。</p>}
  </div>;
}

function Plan({ room, task }) {
  const available = room.agents.filter(row => row.can_run && row.sources_count);
  const [steps, setSteps] = useState(task?.steps.map(s => ({ ...s, agent_id: s.agent_id ?? '' })) ?? []);
  const change = (i, patch) => setSteps(rows => rows.map((row, n) => n === i ? { ...row, ...patch } : row));
  const add = (task = '', i = 0) => ({ task, agent_id: available[i % available.length]?.id ?? '', q: '' });
  const agentFor = row => available.find(agent => agent.id === row.agent_id);
  return <section className="stack">
    <input type="hidden" name="plan" value={JSON.stringify(steps.map(row => ({
      agent_id: row.agent_id, version: agentFor(row)?.version, task: row.task, q: row.q,
    })))} />
    <div className="row between">
      <strong>{steps.length ? '按顺序执行 · ' + steps.length + ' / ' + maxTaskSteps : '人工核实'}</strong>
      {!!available.length && <div className="row">
        {!steps.length && <button className="btn small" type="button" onClick={() => setSteps(preset.map(add))}>套用四步流程</button>}
        <button className="btn small" type="button" disabled={steps.length >= maxTaskSteps} onClick={() => setSteps([...steps, add()])}>
          <Plus />添加 Agent 步骤</button>
      </div>}
    </div>
    <small className="muted">不加步骤时由负责人填写结果。模型步骤接收原消息和上一步结果各最多 4000 字，本地步骤只检索指定关键词。</small>
    {steps.map((row, i) => <div key={i} className="source-picker">
      <div className="row between"><strong>步骤 {i + 1}</strong>
        <button type="button" className="icon-btn" aria-label={'删除步骤 ' + (i + 1)}
          onClick={() => setSteps(steps.filter((_, n) => n !== i))}><X size={16} /></button></div>
      <div className="form-grid">
        <label className="field">执行 Agent<select required value={agentFor(row)?.id ?? ''}
          onChange={e => change(i, { agent_id: e.target.value })}>
          <option disabled value="">请选择可用 Agent</option>
          {available.map(a => <option key={a.id} value={a.id}>{a.name} · v{a.version}</option>)}
        </select></label>
        <label className="field">检索关键词{agentFor(row)?.engine === 'model' && '（可选）'}
          <input maxLength={80} required={agentFor(row)?.engine !== 'model'} value={row.q ?? ''}
            onChange={e => change(i, { q: e.target.value })} /></label>
      </div>
      <label className="field">步骤说明<input maxLength={500} required value={row.task ?? ''}
        onChange={e => change(i, { task: e.target.value })} /></label>
    </div>)}
  </section>;
}

function TaskAction({ room, task, path, action, me, cancel, saved, source, failed }) {
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const [publish, setPublish] = useState(false);
  const [version] = useState(task?.version);
  const [running, setRunning] = useState(false);
  const step = task?.steps[task.step];
  const allowed = action === 'create' ? room.can_task : taskActions(task, task.steps.length, task).has(action);
  const changed = version !== task?.version ? '任务已有新进度' :
    !allowed || (publish && !room.can_set_access) ? '任务权限已变化' :
      action === 'run' && step?.blocked ? step.blocked : '';
  // An old confirmation must not silently become usable if access is restored.
  const [invalidated, setInvalidated] = useState('');
  useEffect(() => { if (!running && changed) setInvalidated(changed); }, [running, changed]);
  const stale = !running && (invalidated || changed);
  const labels = { create: '创建任务', run: task?.retry_reason ? '确认重试' : '执行本步骤', assign: '保存分工', replan: '重置进度并保存',
    submit: '提交验收', approve: '确认通过', return: '退回重做', cancel: '取消任务' };
  async function save({ plan, ...form }) {
    const body = { ...form, action, ...(plan && { steps: JSON.parse(plan) }) };
    if (action === 'create') {
      await api(path + '/tasks', { method: 'POST', body: { ...body, source_id: source.id, chat_version: room.version } });
    } else {
      const run = action === 'run';
      if (run) setRunning(true);
      try {
        await api(path + '/tasks/' + task.id + (run ? '/run' : ''), { method: run ? 'POST' : 'PUT',
          body: { ...body, version, confirm_model: form.confirm === 'on', confirm_publish: publish } });
      } catch (error) {
        if (!run) throw error;
        // A failed step can advance the task version twice. The HTTP reply
        // might also be lost after a successful commit. Never replay it.
        if (active.current) failed(error);
        return;
      }
    }
    if (active.current) saved();
  }
  return <Form onCancel={running ? null : cancel} onSave={save} submitLabel={labels[action]} disabled={!!stale}>
    {stale && <div className="chat-guard" role="alert">
      {stale}，此处不能继续提交。<button type="button" className="text-btn" onClick={cancel}>核对当前任务</button>
    </div>}
    {action === 'create' && <>
      <blockquote className="chat-quote">{source.content.slice(0, 300)}</blockquote>
      <label className="field">任务标题<input maxLength={100} name="title" required autoFocus /></label>
      <label className="field">试点标签（可选）<input maxLength={32} name="pilot" list="task-pilot-labels"
        placeholder="如「保修核实」，同类任务填写相同标签" /></label>
      <datalist id="task-pilot-labels">
        {[...new Set(room.tasks.map(t => t.pilot).filter(Boolean))].map(label => <option key={label} value={label} />)}
      </datalist>
    </>}
    {['create', 'assign', 'replan'].includes(action) && <People room={room} me={me} task={task} />}
    {['create', 'replan'].includes(action) && <Plan room={room} task={task} />}
    {action === 'run' && step && <>
      <p>以你的权限调用「{step.name}」完成第 {task.step + 1} 步，结果将发送到群聊。</p>
      {task.retry_reason && <p className="chat-guard">本次重试计入新的运行用量，保留此前已完成的步骤。</p>}
      {step.engine === 'model' && <label className="row"><input type="checkbox" required name="confirm" disabled={running || !!stale} />
        同意将原消息、上一步结果、步骤说明及命中资料发送给模型</label>}
    </>}
    {action === 'submit' && <label className="field">核实结果<textarea required name="content" maxLength={4000} rows={4} /></label>}
    {action === 'return' && <label className="field">退回原因<textarea required name="note" maxLength={500} rows={3} /></label>}
    {action === 'approve' && <>
      <label className="field">验收说明（可选）<textarea name="note" maxLength={500} rows={2} /></label>
      {room.can_set_access && task.result?.agent_id && <>
        <label className="row"><input type="checkbox" checked={publish} onChange={e => setPublish(e.target.checked)} />
          同时将最终回答保存至空间资源库</label>
        {publish && <><p className="muted">群外具有全部来源权限的空间成员也能查看此报告，请先确认内容适合共享。</p>
          <label className="field">报告名称<input name="name" defaultValue={task.title.slice(0, 80)} maxLength={80} required /></label></>}
      </>}
    </>}
    {action === 'cancel' && <p>取消后将不能继续推进此任务，已发送的群消息仍会保留。</p>}
  </Form>;
}

function TaskDetail({ task, path, spaceId, act, openArtifact }) {
  const [full, setFull] = useState(null);
  const [error, setError] = useState('');
  const step = task.steps[task.step];
  const actions = taskActions(task, task.steps.length, task);
  const result = task.result;
  async function load() {
    try { setFull(await api(path + '/tasks/' + task.id + '/result?version=' + task.version)); }
    catch (err) { setError(err.message); }
  }
  return <>
    <blockquote className="chat-quote">{task.source.content}</blockquote>
    {task.steps.map((s, i) => <div className="task-step" key={i}>
      {i < task.step ? <Check size={17} /> : <strong>{i + 1}</strong>}
      <div>{s.name ?? '不可见'} {s.version && '· v' + s.version} {s.q && '· ' + s.q}
        <p className="muted">{s.task}</p>{s.blocked && <small className="red-text">{s.blocked}</small>}</div>
    </div>)}
    {task.note && <p className="chat-guard">验收意见 · {task.note}</p>}
    {task.retry_reason && <p className="chat-guard" role="status">第 {task.step + 1} 步上次{failures[task.retry_reason]}，进度已保留。请核对资料、授权和步骤说明，再决定是否重试。</p>}
    {result && <section className="stack">
      <strong>{result.name} · 当前结果</strong>
      <CitedReport content={full?.content ?? result.content} references={result.references} spaceId={spaceId}
        check={result.model && (!result.truncated || !!full)}>
        {result.truncated && !full && <button className="text-btn" onClick={load}>展开完整结果后验收</button>}
        {error && <p className="error">{error}</p>}
      </CitedReport>
      {!!result.upstream?.length && <details><summary>上游依据</summary><Citations references={result.upstream} spaceId={spaceId} /></details>}
    </section>}
    {task.artifact && <button className="btn" onClick={() => openArtifact(task.artifact.id)}>打开报告 · {task.artifact.name}</button>}
    <div className="row">
      {actions.has('run') && <button className="btn primary" disabled={!!step.blocked} onClick={() => act('run')}><Play />
        {task.retry_reason ? '重试' : '运行'}第 {task.step + 1} 步</button>}
      {actions.has('submit') && <button className="btn primary" onClick={() => act('submit')}>填写核实结果</button>}
      {actions.has('approve') && <>
        <button className="btn primary" disabled={result?.truncated && !full} onClick={() => act('approve')}>验收通过</button>
        <button className="btn" onClick={() => act('return')}>退回</button>
      </>}
      {actions.has('assign') && <>
        <button className="btn" onClick={() => act('assign')}>调整分工</button>
        {actions.has('replan') && <button className="btn" onClick={() => act('replan')}>重新编排</button>}
        <button className="text-btn red-text" onClick={() => act('cancel')}>取消任务</button>
      </>}
    </div>
    <TaskHistory {...{ task, path }} />
  </>;
}

export default function ChatTasks({ room, path, spaceId, messageId, me, close, refresh, openArtifact, taskId, back, backLabel }) {
  const [selected, setSelected] = useState(taskId ?? '');
  const [withdraw, setWithdraw] = useState(null);
  const [comparison, setComparison] = useState(false);
  const [action, setAction] = useState(messageId ? 'create' : '');
  const [attempt, setAttempt] = useState(null);
  useEffect(() => {
    setAttempt(last => last?.checking ? { ...last, checking: false } : last);
  }, [room]);
  const task = room.tasks.find(row => row.id === selected);
  const source = room.messages.find(row => row.id === messageId);
  const unavailable = action === 'create' ? !source || source.restricted : selected && (!task || task.restricted);
  const cancel = () => action === 'create' ? close() : setAction('');
  const list = () => { setSelected(''); setAttempt(null); setAction(''); back?.(); };
  const saved = () => { refresh(); list(); };
  function failed(error) {
    setAttempt({ checking: true, step: task.step,
      message: error.status ? error.message : '没有收到执行结果，请核对最新进度。' });
    setAction('');
    refresh();
  }
  const title = back ? '群任务 · ' + room.name : action === 'create' ? '消息转任务' : '群任务';
  if (room.can_manage && comparison) return <Modal title={room.name + ' · 群任务'} wide onClose={close}>
    <div className="task-board"><TaskComparison {...{ room, path }} close={() => setComparison(false)} /></div>
  </Modal>;
  return <Modal title={title} wide onClose={close}>
    <div className="task-board stack">
      {room.can_manage && !selected && !action && <div className="row between">
        <strong>本群任务</strong>
        <button className="btn small" onClick={() => setComparison(true)}>试点对比</button>
      </div>}
      {selected && <div className="row between"><button className="text-btn" onClick={list}>
        <ChevronLeft size={16} />{back ? backLabel : '全部任务'}</button>
        {task && !task.restricted && <span className="badge">{taskStatuses[task.status]}</span>}</div>}
      {unavailable ? <>
        <p>这条消息或其来源已不可见。</p>
      </> : <>
        {task && <>
          <h3>{task.title}</h3>
          {task.pilot && <small className="muted">试点标签 · {task.pilot}</small>}
          <p className="muted">负责人 · {member(room, task.assignee_id)}　验收人 · {member(room, task.reviewer_id)}</p>
          {task.assignment_issue && <p role="alert" className="error">{task.assignment_issue}</p>}
        </>}
        {attempt?.checking ? <div className="row" role="status">正在核对执行进度…
          <button className="text-btn" onClick={refresh}>重新获取进度</button>
        </div> : action ? <TaskAction key={action} {...{ room, path, task, me, action, cancel, saved, source, failed }} />
          : task ? <>
            {attempt && (task.step > attempt.step
              ? <p role="status">该步骤已有结果，请按当前进度继续。</p>
              : <p className="error" role="alert">{attempt.message}</p>)}
            <TaskDetail key={task.version} task={task} path={path} spaceId={spaceId}
              act={next => { setAttempt(null); setAction(next); }} openArtifact={openArtifact} />
          </>
          : !room.tasks.length ? <p className="muted">在群消息下选择「转任务」，分配核实人或安排 Agent 步骤。</p>
          : room.tasks.map(t => t.restricted ? <div className="row between" key={t.id}>
            <p className="muted">{t.invalid ? '任务进度与步骤配置不一致，请联系管理员核查。' : '来源受限，无法查看此任务。'}</p>
            {t.can_cancel && <button className="text-btn red-text" onClick={() => setWithdraw(t)}>取消受限任务</button>}
          </div> :
            <button key={t.id} className="task-summary row between" onClick={() => setSelected(t.id)}>
              <span><strong>{t.title}</strong><small className="muted">
                {member(room, t.assignee_id)} · {t.steps.length ? t.step + '/' + t.steps.length + ' 步' : '人工核实'}
                {t.review && t.status === 'review' ? ' · 待我验收' : t.mine && isWorking(t) && ' · 待我处理'}
                {t.assignment_issue && <strong className="red-text"> · 需检查分工</strong>}
              </small></span>
              <span className={'badge ' + (t.status === 'done' ? 'green' : 'orange')}>{taskStatuses[t.status]}</span>
            </button>)}
      </>}
    </div>
    {withdraw && <Confirm title="取消受限任务" message="此任务的依据已不可见。取消后无法继续执行，群聊消息仍会保留。"
      onClose={() => setWithdraw(null)} onConfirm={async () => {
        await api(path + '/tasks/' + withdraw.id, { method: 'PUT', body: { action: 'cancel', version: withdraw.version } });
        saved();
      }} />}
  </Modal>;
}
