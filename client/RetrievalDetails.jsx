import React from 'react';

const status = {
  missing: '无命中',
  omitted: '命中，未入选',
  unused: '片段未被引用',
  cited: '已引用',
  skipped: '补充资料已占满名额',
};

export default function RetrievalDetails({ result, reuse }) {
  const { terms, retrieval } = result;
  if (!terms?.length) return null;
  if (retrieval?.length !== terms.length) return <small className="muted">本次检索词 · {terms.join('、')}</small>;
  const selected = retrieval.filter(row => row.references.length).length;
  const all = retrieval.every(row => row.status === 'cited' && !row.alias);
  return <details className="query-details" open={!all}>
    <summary>知识库检索 · {selected}/{terms.length} 个词有片段入选</summary>
    <ol>
      {retrieval.map(({ status: state, references, used, alias }, i) => <li key={i}>
        <span>{terms[i]}</span>
        {alias && <small className="query-gap">已用预设说法补查</small>}
        <small className={state === 'cited' ? 'muted' : 'query-gap'}>
          {status[state]} {(used.length ? used : references).map(n => '[' + n + ']').join(' ')}
        </small>
        {reuse && <button className="text-btn" type="button" aria-label={'将“' + terms[i] + '”填为关键词'}
          onClick={() => reuse(terms[i])}>填为关键词</button>}
      </li>)}
    </ol>
    <p className="muted small-text">编号对应本次入选的片段。请核对原文是否支持结论。</p>
  </details>;
}
