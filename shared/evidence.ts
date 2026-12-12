import { lexer, walkTokens } from 'marked';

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

export function citationNumbers(content: string, count: number) {
  const numbers = new Set<number>();
  let invalid = false;
  const tokens = markdown(content);
  if (!tokens) return { numbers, invalid: true };
  try {
    walkTokens(tokens, token => {
      if (token.type !== 'text' || token.tokens) return;
      for (const match of token.text.matchAll(/\[([+-]?\d+(?:\s*[,，、-]\s*\d+)*)\]/g)) {
        const n = Number(match[1]);
        if (!Number.isSafeInteger(n) || n < 1 || n > count || String(n) !== match[1]) invalid = true;
        else numbers.add(n);
      }
    });
  } catch { invalid = true; }
  return { numbers, invalid };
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
