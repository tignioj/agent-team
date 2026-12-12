import React, { useState } from 'react';
import { ArrowUp, X } from 'lucide-react';
import { bindings, parameters, renderSkill, renderExtract } from '../shared/skills.ts';
import Report from './Report.jsx';

function Values({ keys, values, change, required = false }) {
  return keys.map(key => <label key={key} className="field">参数 · {key}
    <input required={required} value={Object.hasOwn(values, key) ? values[key] : ''} maxLength={160}
      onChange={e => change({ ...values, [key]: e.target.value })} /></label>);
}

export function SkillTrial({ text, format }) {
  const [values, setValues] = useState({});
  const [example, setExample] = useState('示例产品的保修期为两年。');
  const keys = parameters(text);
  const current = Object.fromEntries(keys.filter(k => Object.hasOwn(values, k)).map(k => [k, values[k]]));
  let rendered, error;
  try { rendered = renderSkill(text, current); } catch (err) { error = err.message; }
  return <details className="skill-trial">
    <summary>测试参数与输出格式 · {keys.length} 个参数</summary>
    <div className="stack">
      <Values keys={keys} values={values} change={setValues} />
      <p className="muted small-text">以下用例仅在本地替换参数和模拟摘录格式，不会调用模型。测试值不会写入技能。</p>
      {error ? <p className="error">{error}</p> : <pre className="agent-text">{rendered}</pre>}
      <label className="field">模拟命中片段<textarea rows={2} maxLength={1000} value={example}
        onChange={e => setExample(e.target.value)} /></label>
      <Report content={renderExtract(format, [{ title: '示例.md · v1', excerpt: example }])} />
    </div>
  </details>;
}

export function SkillBindings({ options, config, change }) {
  const rows = bindings(config);
  const update = skills => change({ skills, skill: undefined });
  const available = options.skills.filter(item => !rows.some(row => row.id === item.id));
  const binding = item => ({ id: item.id, revision: item.revision, params: {} });
  return <section className="source-picker">
    <div className="row between"><strong>组合技能</strong><small>{rows.length} / 4</small></div>
    <p className="muted small-text">模型按顺序接收各技能指令。最终格式由最后一项决定，本地引擎仅使用该格式。参数与此 Agent 版本一起保存。</p>
    {rows.map((row, i) => {
      const latest = options.skills.find(item => item.id === row.id);
      const old = row.revision !== latest?.revision;
      const edit = entry => update(rows.map((other, n) => n === i ? entry : other));
      return <div className="stack" key={row.id}>
        <div className="row between">
          <span>{i + 1}. {latest?.name ?? '技能不可用'} · v{row.revision}</span>
          <div className="row">
            {latest && old && <button type="button" className="text-btn" onClick={() => edit(binding(latest))}>更新至 v{latest.revision}</button>}
            {i > 0 && <button type="button" className="icon-btn" aria-label="上移此技能" onClick={() => {
              const next = [...rows]; [next[i - 1], next[i]] = [row, next[i - 1]]; update(next);
            }}><ArrowUp size={15} /></button>}
            <button type="button" className="icon-btn" aria-label="移除技能" onClick={() => update(rows.filter(s => s !== row))}><X size={16} /></button>
          </div>
        </div>
        <Values keys={old ? Object.keys(row.params ?? {}) : parameters(latest.instructions)}
          values={row.params ?? {}} required change={params => edit({ ...row, params })} />
      </div>;
    })}
    <select value="" aria-label="添加输出技能" disabled={rows.length >= 4 || !available.length} onChange={e =>
      update([...rows, binding(available.find(item => item.id === e.target.value))])}>
      <option value="" disabled>{rows.length ? '继续添加技能' : '默认 · 分段摘录'}</option>
      {available.map(s => <option key={s.id} value={s.id}>{s.name} · v{s.revision}</option>)}
    </select>
  </section>;
}
