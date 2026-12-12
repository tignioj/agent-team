import React, { useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { alternateQuery, maxAliases, parseAliases } from '../shared/search-aliases.ts';

export function aliasError(aliases = []) {
  try { parseAliases(aliases); return ''; }
  catch (error) { return error.message; }
}

export default function SearchAliases({ aliases = [], change, error, enabled }) {
  const [sample, setSample] = useState('');
  const focus = useRef(null);
  if (!enabled && !aliases.length) return null;
  const next = error || !sample.trim() ? null : alternateQuery(sample.trim(), aliases);
  const update = (i, values) => change({ aliases: aliases.map((row, n) => n === i ? { ...row, ...values } : row) });
  function add() {
    focus.current = aliases.length;
    change({ aliases: [...aliases, { from: '', to: '' }] });
  }

  return <details className="search-aliases">
    <summary>检索用语对照 · {enabled ? (aliases.length ? aliases.length + ' 组' : '可选') : '已停用'}
      {error && <span className="red-text"> · 待完善</span>}
    </summary>
    <div className="source-picker">
      <p className="muted small-text">{enabled ? '原词在所有绑定库都没命中时，按资料用语补查一次。' :
        '配置随版本保留。绑定知识库并选择组合检索后生效。'}每栏填 2 至 20 个汉字。避免改变适用对象、条件或否定含义。</p>
      {aliases.map(({ from, to }, i) => <div className="alias-row" key={i}>
        <label className="field">常用说法
          <input aria-label={'常用说法 ' + (i + 1)} value={from} maxLength={20} placeholder="质保时长"
            ref={node => {
              if (node && focus.current === i) {
                focus.current = null;
                node.focus();
              }
            }}
            onChange={e => update(i, { from: e.target.value })} />
        </label>
        <label className="field">资料用语
          <input aria-label={'资料用语 ' + (i + 1)} value={to} maxLength={20} placeholder="保修期"
            onChange={e => update(i, { to: e.target.value })} />
        </label>
        <button type="button" className="icon-btn" aria-label={'移除第 ' + (i + 1) + ' 组用语'}
          onClick={() => change({ aliases: aliases.filter((_, n) => n !== i) })}><Trash2 size={16} /></button>
      </div>)}
      {error && <p role="status" className="red-text small-text">{error}</p>}
      <div className="row between">
        <button type="button" className="text-btn row" disabled={aliases.length >= maxAliases} onClick={add}>
          <Plus size={15} />添加用语</button>
        <small className="muted">{aliases.length} / {maxAliases} 组</small>
      </div>
      {!!aliases.length && enabled && <div className="alias-preview">
        <label className="field">试填检索词
          <input placeholder="例如，质保时长是多少" maxLength={80} value={sample}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault(); }}
            onChange={e => setSample(e.target.value)} />
        </label>
        <p className="muted small-text" role="status">{sample.trim() && !error ?
          next ? '未命中时会补查「' + next + '」' : '没有可用的替换，或替换后超过 80 字。' :
          '只在当前页面预览替换，不检索资料。'}</p>
      </div>}
    </div>
  </details>;
}
