import React, { useMemo } from 'react';
import { changes } from '../shared/changes.ts';

export default function Changes({ before, after }) {
  const rows = useMemo(() => changes(before, after), [before, after]);
  if (before === after) return <p className="muted small-text">正文相同</p>;
  return <div className="text-comparison" role="region" tabIndex={0} aria-label="文本差异">
    {rows.map((row, i) => <div key={i} className={row.type}>
      <span>{{ same: ' ', added: '+', removed: '−' }[row.type]}</span>
      <span>{row.text || ' '}</span>
    </div>)}
  </div>;
}
