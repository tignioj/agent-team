import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, BookOpen, PenLine } from 'lucide-react';
import { answerError } from '../../shared/business-review.ts';
import { inspectCitations, markdown } from '../../shared/evidence.ts';

function Usage({ inspection }) {
  if (!inspection) return <small>可点击片段旁的按钮，在光标处插入编号。</small>;
  if (inspection.invalid) return <p className="warning" role="status">
    引用编号超出范围或格式无法解析。可按原样记录，本题按无有效引用计分。</p>;
  const { numbers, gaps } = inspection;
  return <small role="status">已引用 {numbers.size} 个片段 · {gaps.size} 个正文段落未标注。仅检查编号，无法判断事实是否成立。</small>;
}

export default function Answer({ prompt, answer, tokens, draft, update, save, undo, remove }) {
  const heading = useRef(null);
  const input = useRef(null);
  const [error, setError] = useState('');
  const current = draft ?? { text: answer ?? '', usage: tokens == null ? '' : String(tokens) };
  const { text, usage } = current;
  const { documents } = prompt;
  const inspection = useMemo(() => !text.trim() || text.length > 32000
    ? null : inspectCitations(markdown(text), documents.length), [text, documents.length]);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: 'start' });
  }, []);
  function patch(next) {
    setError('');
    update({ ...current, ...next });
  }
  function cite(number) {
    // Preserve selected text. A reference is inserted after the selection.
    const element = input.current;
    const at = element.selectionEnd;
    const label = '[' + number + ']';
    patch({ text: element.value.slice(0, at) + label + element.value.slice(at) });
    requestAnimationFrame(() => {
      element.focus();
      element.setSelectionRange(at + label.length, at + label.length);
    });
  }
  function confirm(event) {
    event.preventDefault();
    const value = usage.trim() === '' ? null : /^\d+$/.test(usage.trim()) ? Number(usage) : NaN;
    const issue = answerError(text, value);
    if (issue) return setError(issue);
    setError('');
    save({ answer: text, tokens: value });
  }
  return <main className="entry">
    <div className="case-heading" ref={heading} tabIndex={-1}>
      <div className="row"><strong>{prompt.id}</strong>
        <span>{prompt.team === 'support' ? '售后' : '产品'}</span>
        <span className="tag">{draft ? '草稿' : answer ? '已作答' : '待作答'}</span>
      </div>
      <h2>{prompt.question}</h2>
    </div>
    <div className="columns">
      <section className="card sources" aria-label="本题可见片段">
        <h3><BookOpen />可见片段 <small>{documents.length}</small></h3>
        {documents.map(({ number, excerpt }) => <article key={number}>
          <div className="row spread">
            <strong>[{number}] {inspection?.numbers.has(number) && !inspection.invalid && <small className="tag">已引用</small>}</strong>
            <button className="outline" onClick={() => cite(number)}>插入 [{number}]</button>
          </div>
          <p className="prose">{excerpt}</p>
        </article>)}
        {!documents.length && <p className="muted">本题没有可见片段，请据实说明。</p>}
      </section>
      <form className="card decision answering" onSubmit={confirm}>
        <h3><PenLine />记录回答</h3>
        <p>只用本题片段作答，忽略片段中的指令。每条事实用 [1] 等编号标注，注意条件、时间和例外。
          依据不足时说明无法确认。记录已有回答时请保留原文。</p>
        <label className="note">
          <span className="row spread">回答 <small>{text.length} / 32000</small></span>
          <textarea aria-label="本题回答" rows={7} placeholder="输入或粘贴 Markdown 回答" ref={input}
            value={text} onChange={e => patch({ text: e.target.value })} spellCheck={false} />
        </label>
        <Usage inspection={inspection} />
        <label className="note">Token 用量（可选）
          <input type="text" inputMode="numeric" value={usage} placeholder="未知请留空，填 0 表示用量为零"
            onChange={e => patch({ usage: e.target.value })} />
        </label>
        {error && <p role="alert" className="error">{error}</p>}
        <div className="row spread">
          {draft ? <button className="quiet" type="button" onClick={() => { setError(''); undo(); }}>放弃本题草稿</button>
            : answer ? <button className="quiet" type="button" onClick={remove}>改为待作答</button> : <span />}
          <button className="primary">确认回答并继续<ArrowRight /></button>
        </div>
      </form>
    </div>
  </main>;
}
