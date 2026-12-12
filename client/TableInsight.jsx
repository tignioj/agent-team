import React, { useState } from 'react';
import { ChartBar, Download, Table2 } from 'lucide-react';
import './tables.css';

const pageSize = 12;

function Bars({ table, metric, page }) {
  const { columns, rows, measures } = table;
  const names = columns.findIndex((_, i) => i !== metric && !measures.includes(i));
  const values = rows.map(row => Number(row[metric]));
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const width = max - min || 1;
  const zero = -min * 100 / width;
  const offset = page * pageSize;
  return <div className="data-chart" role="figure" aria-label={columns[metric] + ' · 条形图'}>
    {rows.slice(offset, offset + pageSize).map((row, i) => {
      const label = row[names] || '第 ' + (offset + i + 1) + ' 行';
      const value = values[offset + i];
      const size = Math.abs(value) * 100 / width;
      return <div key={i} className="data-bar">
        <span title={label}>{label}</span>
        <div aria-hidden><i style={{ left: zero + '%' }} />
          <b style={{ width: size + '%', left: (value < 0 ? zero - size : zero) + '%' }}
            className={value < 0 ? 'negative' : ''} /></div>
        <span>{row[metric] || '—'}</span>
      </div>;
    })}
  </div>;
}

export default function TableInsight({ table, resource, context }) {
  const [chart, setChart] = useState(true);
  const [selected, setSelected] = useState(null);
  const [index, setIndex] = useState(0);
  if (!table) return null;
  const { rows, columns, measures } = table;
  const metric = measures.includes(selected) ? selected : measures[0];
  const displayChart = chart && metric != null;
  const pages = Math.ceil(rows.length / pageSize);
  const page = Math.min(index, pages - 1);
  const query = resource && new URLSearchParams({ ...context, version: resource.version });
  return <section className="table-insight stack">
    <div className="row between">
      <strong>表格数据 · {rows.length} 行 × {columns.length} 列</strong>
      {resource?.can_download && <a className="btn small" href={'/api/resources/' + resource.id + '/table.xlsx?' + query}>
        <Download />导出 Excel</a>}
    </div>
    {metric != null && <div className="row">
      <button className="btn small" aria-pressed={displayChart} onClick={() => setChart(true)}><ChartBar />图表</button>
      <button className="btn small" aria-pressed={!displayChart} onClick={() => setChart(false)}><Table2 />数据</button>
      {displayChart && <select aria-label="图表数值列" value={metric} onChange={e => setSelected(Number(e.target.value))}>
        {measures.map(i => <option key={i} value={i}>{columns[i]}</option>)}
      </select>}
    </div>}
    {displayChart ? <Bars table={table} page={page} metric={metric} />
      : <div className="table-wrap" tabIndex={0} role="region" aria-label="表格数据">
        <table><thead><tr>{columns.map((column, i) => <th key={i}>{column}</th>)}</tr></thead>
          <tbody>{rows.slice(page * pageSize, (page + 1) * pageSize).map((row, i) =>
            <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody></table></div>}
    {pages > 1 && <div className="row">
      <button className="btn small" disabled={!page} onClick={() => setIndex(page - 1)}>上一页</button>
      <span>{page + 1} / {pages}</span>
      <button className="btn small" disabled={page + 1 >= pages} onClick={() => setIndex(page + 1)}>下一页</button>
    </div>}
  </section>;
}
