import React, { useState } from 'react';
import { Download } from 'lucide-react';
import { firstAnswerRecord, firstSteps, assessments, stoppedRecord, stopReasons } from '../shared/first-answer.ts';
import { Modal } from './ui.jsx';
import FirstAnswer from './FirstAnswer.jsx';

function duration(ms) {
  const ticks = Math.round(ms / 100);
  return ticks < 1 ? '不足 0.1 秒' : (ticks >= 600 ? Math.floor(ticks / 600) + ' 分 ' : '') +
    (ticks % 600 / 10).toFixed(1) + ' 秒';
}

function download(record) {
  const blob = new Blob([JSON.stringify(record, null, 2) + '\n'], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'first-answer-' + record.sample.slice(0, 8) + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

export function TrialStatus({ trial, stop }) {
  const [at, setAt] = useState(null);
  const [reason, setReason] = useState(null);
  const record = at !== null && stoppedRecord(trial, at, reason);
  return <div className="row muted small-text trial-status">
    <span role="status">首次问答计时中 · 离开引导后清除</span>
    <button className="text-btn" onClick={() => setAt(Math.round(performance.now()))}>记录中止原因</button>
    <button className="text-btn" onClick={stop}>停止计时</button>
    {record && <Modal title="记录未完成的试点" onClose={() => setAt(null)}>
      <div className="stack">
        <p>进行到「{firstSteps[record.stage]}」 · 已用 {duration(record.elapsed_ms)}</p>
        <label className="field">中止原因（可选）
          <select value={reason ?? ''} onChange={e => setReason(e.target.value || null)}>
            <option value="">未记录</option>
            {Object.entries(stopReasons).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        <p className="muted small-text">文件只含随机样本号、当前步骤、耗时、试问次数和所选原因。停止计时不会取消正在运行的任务。</p>
        <div className="row between">
          <button className="text-btn" onClick={() => setAt(null)}>继续计时</button>
          <button className="btn primary" onClick={() => { download(record); stop(); }}><Download />停止并下载</button>
        </div>
      </div>
    </Modal>}
  </div>;
}

export default function FirstQuestion({ trial, setTrial, engine, result, error, hasHistory }) {
  if (trial?.opened) return <FirstTrial {...{ trial, setTrial }} />;
  const hits = result?.references?.filter(ref => !ref.extra && (!trial || ref.kb_id === trial.kb)) ?? [];
  const cited = hits.some(ref => ref.cited);
  if (!trial && (cited || (!result && hasHistory && !error))) return null;
  let tip = engine === 'local' ? '输入文档中出现的关键词，点击「运行 Agent」。' : '填写任务说明，核对发送范围后确认运行。';
  if (result) {
    if (cited) tip = '点击回答中的引用编号，核对原文中的条件和例外。';
    else if (hits.length) tip = '检索到了资料，回答没有标注对应引用。请核对「资料来源」并调整提问。';
    else tip = '本次回答没有引用这份知识库。请先用文档正文中出现的关键词试问，并核对 Agent 绑定的知识库和版本。';
  } else tip += '点击回答中的引用编号核对资料，有原文权限时可直接定位到具体段落。';
  return <FirstAnswer step={3}><p>{tip}</p></FirstAnswer>;
}

function FirstTrial({ trial, setTrial }) {
  const [show, setShow] = useState(false);
  const record = firstAnswerRecord(trial);
  const independent = trial.help?.length === 0;
  const change = values => setTrial(current => ({ ...current, ...values }));
  function toggle(stage) {
    const previous = trial.help ?? [];
    const next = previous.includes(stage) ? previous.filter(item => item !== stage) : [...previous, stage];
    change({ help: next.length ? next : null });
  }
  return <FirstAnswer step={4}>
    <div>
      <h3>已打开首条回答引用</h3>
      <p>共 {duration(record.elapsed_ms)} · 试问 {record.attempts} 次。可在离开前记录需要帮助的步骤和核对结果。</p>
    </div>
    <button className="btn small" onClick={() => setShow(true)}>查看试点记录</button>
    {show && <Modal title="首次问答试点记录" onClose={() => setShow(false)}>
      <div className="stack first-trial">
        <div>
          <h3>共 {duration(record.elapsed_ms)}</h3>
          <p className="muted">从勾选计时到首次打开该知识库的回答引用，含等待时间。</p>
        </div>
        <dl>{Object.entries(firstSteps).map(([stage, label]) => <div key={stage} className="row between">
          <dt>{label}</dt><dd>{duration(record.steps_ms[stage])}</dd>
        </div>)}</dl>
        <p>试问 {record.attempts} 次 · {record.engine === 'local' ? '本地摘录' : '模型生成'} · Agent v{record.agent_version}
          <br />知识库 v{record.library_version} · 修订 {record.revision} · {record.source === 'original' ? '原文' : '检索片段'}</p>
        <fieldset>
          <legend>哪些步骤需要他人指导？（可多选）</legend>
          <label className="row"><input type="checkbox" checked={independent}
            onChange={() => change({ help: independent ? null : [] })} />全部独立完成</label>
          {Object.entries(firstSteps).map(([stage, label]) => <label className="row" key={stage}>
            <input type="checkbox" checked={trial.help?.includes(stage) ?? false} onChange={() => toggle(stage)} />{label}
          </label>)}
        </fieldset>
        <label className="field">引用能否支持回答？
          <select value={trial.assessment ?? ''} onChange={e => change({ assessment: e.target.value || null })}>
            <option value="">尚未判断</option>
            {Object.entries(assessments).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <p className="muted">未选项记为未记录。文件只含随机样本号、耗时、次数、引擎、版本、引用类型和勾选结果，保存在本机。</p>
        <div className="row between">
          <button className="text-btn" onClick={() => setShow(false)}>稍后填写</button>
          <button className="btn primary" onClick={() => download(record)}><Download />下载试点记录</button>
        </div>
      </div>
    </Modal>}
  </FirstAnswer>;
}
