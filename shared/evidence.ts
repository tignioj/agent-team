import { lexer, type Token, type Tokens } from 'marked';

// The gateway and the preview must agree on what is visible Markdown prose.
// Limit expansion of sparse tables before invoking the parser.
export function markdown(content: string) {
  const lines = content.split(/\r\n?|\n/);
  const widthLimit = Math.min(128, 20000 / lines.length);
  if (lines.length > 4000 || lines.some(line => line.split('|').length > widthLimit)) return null;
  try {
    return lexer(content, { gfm: true, breaks: true });
  } catch {
    return null;
  }
}

export const renderDepth = 20;

interface Prose { text: boolean; marked: boolean }

// The renderer uses the same token identities to highlight unmarked blocks.
// This measures the presence of a visible label, never factual entailment.
export function inspectCitations(tokens: Token[] | null, count: number) {
  const numbers = new Set<number>();
  const gaps = new Set<object>();
  let blocks = 0;
  let invalid = false;
  function collect(value: string, part: Prose | null) {
    const rest = value.replace(/\[([+-]?\d+(?:\s*[,，、-]\s*\d+)*)\]/g, (_, label: string) => {
      const n = Number(label);
      if (!Number.isSafeInteger(n) || n < 1 || n > count || String(n) !== label) invalid = true;
      else {
        numbers.add(n);
        if (part) part.marked = true;
      }
      return '';
    });
    if (part && /[\p{L}\p{N}]/u.test(rest)) part.text = true;
  }
  function block(key: object, inline: Token[], depth: number) {
    const state = { text: false, marked: false };
    visit(inline, depth, state);
    if (!state.text) return;
    blocks++;
    if (!state.marked) gaps.add(key);
  }
  // undefined starts a block. null collects numbers without counting a
  // heading, quote or table header as another prose paragraph.
  function visit(items: Token[], depth: number, part?: Prose | null) {
    if (depth > renderDepth) { invalid = true; return; }
    for (const item of items) {
      switch (item.type) {
        case 'heading': case 'blockquote':
          visit(item.tokens ?? [], depth + 1, null);
          break;
        case 'paragraph': case 'text':
          if (item.tokens) {
            if (part === undefined) block(item, item.tokens, depth + 1);
            else visit(item.tokens, depth + 1, part);
          } else collect(item.text, part ?? null);
          break;
        case 'strong': case 'em': case 'link':
          visit(item.tokens ?? [], depth + 1, part);
          break;
        case 'list':
          for (const entry of item.items) visit(entry.tokens, depth + 1, part);
          break;
        case 'table': {
          const cells = (row: Tokens.TableCell[]) => row.flatMap(cell => cell.tokens);
          visit(cells(item.header), depth + 1, null);
          for (const row of item.rows) {
            if (part === undefined) block(row, cells(row), depth + 1);
            else visit(cells(row), depth + 1, part);
          }
          break;
        }
        // Ignore code, raw HTML, image descriptions and deleted text.
      }
    }
  }
  if (tokens) visit(tokens, 0);
  else invalid = true;
  return { numbers, invalid, blocks, gaps };
}

export function citationNumbers(content: string, count: number) {
  const { numbers, invalid } = inspectCitations(markdown(content), count);
  return { numbers, invalid };
}

interface TermSelection {
  matched: boolean;
  references: number[];
  skipped?: boolean;
  alias?: boolean;
}

export function describeRetrieval(selection: TermSelection[], cited: Set<number>) {
  return selection.map(({ matched, references, skipped, alias }) => {
    const used = references.filter(n => cited.has(n));
    const status = skipped ? 'skipped' : !matched ? 'missing' : !references.length ? 'omitted' :
      used.length ? 'cited' : 'unused';
    return { status, references, used, ...(alias && { alias: true }) };
  });
}

// Aggregate only. A plan may contain terms derived from private context.
// Preserve a scope limitation in a saved answer without copying any terms.
export function retrievalNotice(rows: ReturnType<typeof describeRetrieval>) {
  const alternate = rows.filter(row => row.alias).length;
  if ((!alternate && rows.length < 2) || rows.every(row => row.status === 'skipped')) return '';
  const parts = [];
  if (alternate) parts.push(alternate + ' 个原词未命中，已用预设说法补查');
  for (const [status, label] of [['missing', '没有命中'], ['omitted', '有命中但未入选'], ['unused', '入选片段未被引用']]) {
    const count = rows.filter(row => row.status === status).length;
    if (count) parts.push(count + ' 个词' + label);
  }
  return parts.length ? '本轮知识库检索中，' + parts.join('，') + '。请核对相关结论。' : '';
}

export interface IndexStatus { queued: number; failed: number; gap?: 'required' | 'optional' }
export function coverageNotice(status?: IndexStatus) {
  return status?.gap === 'optional' ? '部分可选资料不可用，本次结果仅依据当前可用资料。' : '';
}

export function indexWarning(status?: IndexStatus) {
  if (status?.gap === 'required') return '部分必需资料不可用，仅供预览。请联系管理员检查同步状态或更新知识库版本。';
  if (!status || !(status.queued || status.failed)) return '';
  const parts = [];
  if (status.queued) parts.push(status.queued + ' 篇正在索引');
  if (status.failed) parts.push(status.failed + ' 篇索引失败');
  return '资料尚不完整，' + parts.join('、') + '。请在索引完成后生成正式产物。';
}
