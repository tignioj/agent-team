import React, { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { maxTaskSteps } from '../shared/task-state.ts';

const preset = ['拆解原消息中的问题，列出需要核实的要点', '检索相关资料，提取可核验的依据', '对照上一步结果分析差异，标明不确定项', '综合原问题和上一步结果，编写带来源的报告'];
const selected = agent => ({ agent_id: agent.id, version: agent.version });
const findAgent = (agents, row) => agents.find(a => a.id === row.agent_id && a.version === row.version);
const includesMember = (members, id) => members.some(row => row.id === id);

// A room refresh can change versions, membership or permissions while typing.
// Derive availability from the latest room, but keep the exact choices in the draft.
export function useTaskDraft(room, task, me, action) {
  const members = room.members.filter(row => row.role !== 'viewer');
  const agents = room.agents.filter(row => row.can_run && row.sources_count);
  const [assignee, setAssignee] = useState(() => task?.assignee_id ?? members.find(row => row.id !== me)?.id ?? me);
  const [reviewer, setReviewer] = useState(task?.reviewer_id ?? me);
  const [steps, setSteps] = useState(() => action === 'replan' ? task.steps.map(({ agent_id, version, q, task }) =>
    ({ agent_id, version, q: q ?? '', task: task ?? '' })) : []);
  if (!['create', 'replan', 'assign'].includes(action)) return null;
  const fixed = task?.status === 'review';
  const invalidPeople = (!fixed && !includesMember(members, assignee)) ||
    !includesMember(members, reviewer) || assignee === reviewer;
  function assign(id) {
    if (reviewer === id) setReviewer(assignee);
    setAssignee(id);
  }
  return { members, assignee, assign, reviewer, setReviewer, fixed, agents, steps, setSteps,
    plan: action !== 'assign', blocked: invalidPeople || steps.some(row => !findAgent(agents, row)) };
}

function MemberSelect({ label, name, members, value, change, disabled }) {
  const valid = includesMember(members, value);
  return <label className="field">{label}
    <select required name={name} value={valid ? value : ''} disabled={disabled} onChange={e => change(e.target.value)}>
      {!valid && <option disabled value="">成员不可用，请重新选择</option>}
      {members.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select>
  </label>;
}

export default function TaskPlan({ draft }) {
  const { members, assignee, assign, reviewer, setReviewer, fixed, agents, steps, setSteps } = draft;
  const change = (i, patch) => setSteps(rows => rows.map((row, n) => n === i ? { ...row, ...patch } : row));
  const add = (task = '', i = 0) => ({ task, ...selected(agents[i % agents.length]), q: '' });
  return <>
    <div className="form-grid">
      <MemberSelect label="负责人" name="assignee_id" members={members} value={assignee} change={assign} disabled={fixed} />
      <MemberSelect label="验收人" name="reviewer_id" members={members.filter(row => row.id !== assignee)}
        value={reviewer} change={setReviewer} />
    </div>
    {members.length < 2 && <p className="muted">请先邀请另一名非访客成员参与验收。</p>}
    {draft.plan && <section className="stack">
      <input type="hidden" name="plan" value={JSON.stringify(steps)} />
      <div className="row between">
        <strong>{steps.length ? '按顺序执行 · ' + steps.length + ' / ' + maxTaskSteps : '人工核实'}</strong>
        {!!agents.length && <div className="row">
          {!steps.length && <button className="btn small" type="button" onClick={() => setSteps(preset.map(add))}>套用四步流程</button>}
          <button className="btn small" type="button" disabled={steps.length >= maxTaskSteps} onClick={() => setSteps([...steps, add()])}>
            <Plus />添加 Agent 步骤</button>
        </div>}
      </div>
      <small className="muted">不加步骤时由负责人填写结果。模型步骤接收原消息和上一步结果各最多 4000 字，本地步骤只检索指定关键词。</small>
      {steps.map((row, i) => {
        const agent = findAgent(agents, row);
        const latest = agents.find(a => a.id === row.agent_id);
        return <div key={i} className="source-picker">
          <div className="row between"><strong>步骤 {i + 1}</strong>
            <button type="button" className="icon-btn" aria-label={'删除步骤 ' + (i + 1)}
              onClick={() => setSteps(steps.filter((_, n) => n !== i))}><X size={16} /></button></div>
          {!agent && <div className="row" role="alert">
            {latest ? <>
              <span>原选 v{row.version} 已更新，请核对「{latest.name}」和步骤说明。</span>
              <button className="btn small" type="button" onClick={() => change(i, selected(latest))}>
                改用 v{latest.version} · {latest.engine === 'model' ? '模型' : '本地摘录'}</button>
            </> : '原选 Agent 已不可用，请重新选择或删除此步骤。'}
          </div>}
          <div className="form-grid">
            <label className="field">执行 Agent<select required value={agent?.id ?? ''}
              onChange={e => change(i, selected(agents.find(a => a.id === e.target.value)))}>
              <option disabled value="">请选择可用 Agent</option>
              {agents.map(a => <option key={a.id} value={a.id}>{a.name} · v{a.version} · {a.engine === 'model' ? '模型' : '本地摘录'}</option>)}
            </select></label>
            <label className="field">检索关键词{agent?.engine === 'model' && '（可选）'}
              <input maxLength={80} required={agent?.engine !== 'model'} value={row.q}
                onChange={e => change(i, { q: e.target.value })} /></label>
          </div>
          <label className="field">步骤说明<input maxLength={500} required value={row.task}
            onChange={e => change(i, { task: e.target.value })} /></label>
        </div>;
      })}
    </section>}
  </>;
}
