import React, { useMemo, useState } from 'react';
import { Code2, Eye } from 'lucide-react';
import { inspectCitations, markdown, renderDepth } from '../shared/evidence.ts';
import './report.css';

function citations(text, links) {
  return text.split(/(\[[1-9]\d{0,2}\])/g).map((part, index) => {
    if (index % 2 === 0) return part;
    const number = Number(part.slice(1, -1));
    const link = links?.[number - 1];
    return link ? <button key={index} type="button" className="report-cite" title={link.name}
      aria-label={'核对引用 ' + number + ' · ' + link.name} onClick={link.open}>{part}</button>
      : <span key={index} className="report-cite">{part}</span>;
  });
}

// Only construct known React elements. Never pass through HTML, URLs, attributes
// or the parser's HTML output from an uploaded document or model response.
function render(tokens, links, gaps, depth = 0) {
  if (depth > renderDepth) return tokens.map(token => token.raw).join('');
  const children = token => render(token.tokens, links, gaps, depth + 1);
  const gap = token => gaps?.has(token) ? 'report-gap' : undefined;
  return tokens.map((token, index) => {
    switch (token.type) {
      case 'space': case 'def': return null;
      case 'hr': return <hr key={index} />;
      case 'br': return <br key={index} />;
      case 'text': {
        const content = token.tokens ? children(token) : citations(token.text, links);
        return gap(token) ? <span key={index} className="report-gap">{content}</span> : content;
      }
      case 'paragraph': return <p key={index} className={gap(token)}>{children(token)}</p>;
      case 'heading': {
        const Heading = ['h2', 'h3', 'h4', 'h5', 'h6', 'h6'][token.depth - 1];
        return <Heading key={index}>{children(token)}</Heading>;
      }
      case 'strong': return <strong key={index}>{children(token)}</strong>;
      case 'em': return <em key={index}>{children(token)}</em>;
      case 'del': return <del key={index}>{render(token.tokens, null, gaps, depth + 1)}</del>;
      case 'blockquote': return <blockquote key={index}>{children(token)}</blockquote>;
      case 'code': return <pre key={index}><code>{token.text}</code></pre>;
      case 'codespan': return <code key={index}>{token.text}</code>;
      case 'html': return token.block ? <pre key={index}>{token.raw}</pre> : token.raw;
      case 'link': return <span key={index} className="report-link">{children(token)}</span>;
      case 'image': return <span key={index} className="muted">〔{token.text || '图片'}〕</span>;
      case 'checkbox': return <input key={index} type="checkbox" disabled
        checked={token.checked} aria-label={token.checked ? '已完成' : '未完成'} />;
      case 'list': {
        const List = token.ordered ? 'ol' : 'ul';
        return <List key={index} start={token.ordered ? token.start : undefined}>
          {token.items.map((item, i) => <li key={i} className={item.task ? 'report-task' : undefined}>
            {children(item)}
          </li>)}
        </List>;
      }
      case 'table': {
        const cells = (row, Cell) => row.map((cell, i) =>
          <Cell key={i} style={{ textAlign: cell.align }}>{children(cell)}</Cell>);
        return <div key={index} className="report-table" tabIndex={0} role="region" aria-label="报告表格">
          <table>
            <thead><tr>{cells(token.header, 'th')}</tr></thead>
            <tbody>{token.rows.map((row, i) => <tr key={i} className={gap(row)}>{cells(row, 'td')}</tr>)}</tbody>
          </table>
        </div>;
      }
      default: return token.text ?? token.raw;
    }
  });
}

function preview(content, links, check) {
  try {
    const tokens = markdown(content);
    if (!tokens) return null;
    const review = check && links?.length ? inspectCitations(tokens, links.length) : null;
    return { body: render(tokens, links, review?.gaps), missing: review?.gaps.size, total: review?.blocks };
  } catch {
    return null;
  }
}

export default function Report({ content = '', links, check }) {
  const [source, setSource] = useState(false);
  const [highlight, setHighlight] = useState(false);
  const rendered = useMemo(() => preview(content, links, check), [content, links, check]);
  return <section className="report">
    {rendered ? <div className="row report-actions">
      <div className="report-mode" role="group" aria-label="显示方式">
        <button type="button" aria-pressed={!source} onClick={() => setSource(false)}><Eye size={15} />预览</button>
        <button type="button" aria-pressed={source} onClick={() => setSource(true)}><Code2 size={15} />源码</button>
      </div>
      {!source && !!rendered.missing && <button type="button" className="report-check"
        aria-pressed={highlight} onClick={() => setHighlight(value => !value)}>
        {highlight ? '关闭高亮' : '查看未标引用处'} · {rendered.missing}/{rendered.total}
      </button>}
    </div> : <p className="muted small-text">内容较复杂，已切换为源码。</p>}
    {!source && highlight && !!rendered?.missing && <p className="muted small-text report-hint" role="status">
      已标出没有引用编号的正文段落、列表项和表格行。提示语也可能被标出，请逐项核对原文。
    </p>}
    {!content.trim() ? <p className="muted">空内容</p> : source || !rendered
      ? <pre className="report-source">{content}</pre>
      : <article className={'report-doc' + (highlight ? ' check-citations' : '')}>{rendered.body}</article>}
  </section>;
}
