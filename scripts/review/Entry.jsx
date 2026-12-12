import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, BookOpen, CircleAlert, MessageSquareText, Plus, Trash2 } from 'lucide-react';
import { decisions, reasons, reviewError } from '../../shared/business-review.ts';

function Sources({ sample }) {
  const { references, required, reason } = sample;
  return <section className="card sources" aria-label="可见片段">
    <h3><BookOpen /> 可见片段 <small>{references.length}</small></h3>
    {references.map((ref, i) => <article key={i}>
      <div className="row">
        <strong>[{i + 1}] {ref.doc} · 修订 {ref.revision}</strong>
        <small className={ref.cited ? 'tag' : ''}>{ref.cited ? '已引用' : '未引用'}</small>
      </div>
      <p className="prose">{ref.snippet}</p>
    </article>)}
    {!references.length && <p className="muted">本次检索没有返回片段。</p>}
    <details>
      <summary>查看题库判定依据</summary>
      {reason ? <p>资料无法回答此题 · {reasons[reason]}</p> :
        required.map(([doc, revision, quote], i) => <div key={i} className="gold">
          <small>{doc} · 修订 {revision} · 必需原文</small>
          <p>{quote}</p>
        </div>)}
    </details>
  </section>;
}

function Options({ legend, name, values, value, choose }) {
  return <fieldset>
    <legend>{legend}</legend>
    <div className="row options">
      {values.map(([key, title]) => <label key={key}>
        <input type="radio" name={name} checked={value === key} onChange={() => choose(key)} />{title}
      </label>)}
    </div>
  </fieldset>;
}

function Fact({ fact, number, change, remove, references }) {
  return <section className="fact">
    <div className="row spread">
      <label htmlFor={'claim' + number}>事实 {number}</label>
      <button className="quiet" type="button" aria-label={'删除事实 ' + number} onClick={remove}><Trash2 /></button>
    </div>
    <textarea id={'claim' + number} value={fact.claim} rows={2} maxLength={1000}
      placeholder="填写回答中的一条可核实陈述" onChange={e => change({ claim: e.target.value })} />
    <fieldset>
      <legend>该句引用</legend>
      {references.some(ref => ref.cited) ? <div className="row options">
        {references.map((ref, i) => ref.cited && <label key={i}>
          <input type="checkbox" checked={fact.citations.includes(i + 1)}
            onChange={e => change({ citations: e.target.checked ? [...fact.citations, i + 1].sort((a,b) => a - b)
              : fact.citations.filter(n => n !== i + 1) })} />
          [{i + 1}] {ref.doc}
        </label>)}
      </div> : <small>回答未提供有效引用，事实只能记为缺少支持。</small>}
    </fieldset>
    <Options legend="原文是否完整支持" name={'support' + number} value={fact.supported}
      values={[[true, '支持'], [false, '缺少支持']]} choose={supported => change({ supported })} />
  </section>;
}

export default function Entry({ sample, review, draft, update, save, undo, remove }) {
  const [error, setError] = useState('');
  const [selection, setSelection] = useState('');
  const answer = useRef(null);
  const title = useRef(null);
  const current = draft ?? review ?? { decision: '', facts: [] };
  const { facts } = current;
  const { imported, references } = sample;
  function patch(changes) {
    setError('');
    update({ ...current, ...changes });
  }
  useEffect(() => {
    const select = () => {
      const range = window.getSelection();
      const inside = range && answer.current?.contains(range.anchorNode) && answer.current?.contains(range.focusNode);
      const text = inside ? range.toString().trim() : '';
      setSelection(text);
    };
    document.addEventListener('selectionchange', select);
    title.current?.focus({ preventScroll: true });
    title.current?.scrollIntoView({ block: 'start' });
    return () => document.removeEventListener('selectionchange', select);
  }, []);
  function add(claim = '') {
    if (claim.length > 1000) return setError('请选取不超过 1000 字的一条事实');
    patch({ facts: [...facts, { claim, citations: [], supported: null }] });
    setSelection('');
    requestAnimationFrame(() => document.getElementById('claim' + (facts.length + 1))?.focus());
  }
  function submit(e) {
    e.preventDefault();
    const next = { ...current };
    if (!next.note?.trim()) delete next.note;
    const issue = reviewError(next, references);
    if (issue) return setError(issue);
    setError('');
    save(next);
  }
  return <main className="entry">
    <div className="case-heading" ref={title} tabIndex={-1}>
      <div className="row">
        <strong>{sample.id}</strong>
        <span>{sample.team === 'support' ? '售后 · 共享检索' : '产品 · 本地查询'} v{sample.version}</span>
        <span>{sample.split === 'dev' ? '开发集' : '留出集'}</span>
        <span>{sample.mode === 'hybrid' ? '组合检索' : '精确匹配'}</span>
        {sample.retried && <span className="tag">用语补查</span>}
      </div>
      <h2>{sample.q}</h2>
    </div>
    <div className="columns">
      <section className="card answer">
        <h3><MessageSquareText />{imported ? '导入回答' : '本地摘录'}</h3>
        {imported?.invalid && <p className="warning"><CircleAlert />引用编号或格式无效，本题不计引用覆盖。</p>}
        {imported && !imported.invalid && imported.unmarked > 0 &&
          <p className="warning"><CircleAlert />有 {imported.unmarked} 段没有标注引用，请逐句检查。</p>}
        <p className="prose" ref={answer}>{sample.answer}</p>
        {selection && <button type="button" className="outline" disabled={facts.length >= 100}
          onMouseDown={event => event.preventDefault()}
          onClick={() => add(selection)}><Plus />选中文字作为事实</button>}
      </section>
      <Sources sample={sample} />
      <form className="card decision" onSubmit={submit}>
        <div className="row spread">
          <h3>人工判断</h3>
          <small>{draft ? '草稿待确认' : review ? '已确认 · ' + decisions[review.decision] : '待复核'}</small>
        </div>
        <Options legend="回答情况" values={Object.entries(decisions)} value={current.decision}
          name="decision" choose={decision => patch({ decision })} />
        <div className="facts">
          <strong>逐句核对</strong>
          <p className="muted">选中回答中的文字或添加事实。漏标引用、仅部分吻合，都记为缺少支持。</p>
          {facts.map((fact, i) => <Fact key={i} fact={fact} number={i + 1} references={references}
            remove={() => patch({ facts: facts.filter((_, n) => n !== i) })}
            change={changes => patch({ facts: facts.map((item, n) => n === i ? { ...item, ...changes } : item) })} />)}
          <button className="outline" type="button" onClick={() => add()} disabled={facts.length >= 100}><Plus />添加事实</button>
        </div>
        <label className="note">备注（可选）
          <textarea maxLength={500} rows={2} value={current.note ?? ''} onChange={e => patch({ note: e.target.value })}
            placeholder="记录争议或需回查的条件" />
        </label>
        {error && <p role="alert" className="error">{error}</p>}
        <div className="row spread">
          {draft ? <button className="quiet" type="button" onClick={() => { setError(''); undo(); }}>放弃本题草稿</button>
            : review ? <button className="quiet" type="button" onClick={remove}>撤销本题判定</button> : <span />}
          <button className="primary">确认本题并继续<ArrowRight /></button>
        </div>
      </form>
    </div>
  </main>;
}
