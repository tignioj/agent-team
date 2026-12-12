import { maxQueryLength } from './retrieval.ts';

export { maxQueryLength };
export const chunkSize = 800;

// Offsets use UTF-16 units to match String.slice and browser selections. Give
// each chunk a look-ahead so literal matches that straddle a boundary survive.
export function split(content: string) {
  const chunks: { offset: number; body: string }[] = [];
  for (let offset = 0; offset < content.length;) {
    let end = Math.min(offset + chunkSize, content.length);
    if (end < content.length && /[\uDC00-\uDFFF]/.test(content[end])) end++;
    let tail = Math.min(end + maxQueryLength, content.length);
    if (tail < content.length && /[\uDC00-\uDFFF]/.test(content[tail])) tail++;
    chunks.push({ offset, body: content.slice(offset, tail) });
    offset = end;
  }
  return chunks;
}
