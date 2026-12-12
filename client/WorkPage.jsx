import React from 'react';

export default function WorkPage({ pager, children }) {
  const { page, error, number, next, previous, reset } = pager;
  if (error) return <div className="list-item stack">
    <p className="error" role="alert">{error}</p>
    <button className="text-btn" onClick={reset}>返回第一页</button>
  </div>;
  if (!page) return <p className="muted list-item" role="status">正在加载…</p>;
  return <>
    {children}
    {(previous || next) && <div className="toolbar">
      <button className="btn small" disabled={!previous} onClick={previous}>上一页</button>
      <small>第 {number} 页</small>
      <button className="btn small" disabled={!next} onClick={next}>下一页</button>
    </div>}
  </>;
}
