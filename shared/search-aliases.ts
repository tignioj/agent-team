export type SearchAlias = { from: string; to: string };
export const maxAliases = 16;
const phrase = (value: unknown): value is string => typeof value === 'string' &&
  value.length <= 20 && /^\p{Script=Han}{2,20}$/u.test(value);

export function parseAliases(value: unknown): SearchAlias[] {
  if (!Array.isArray(value) || value.length > maxAliases) throw new Error('检索用语对照最多 16 组');
  const seen = new Set<string>();
  return value.map((pair, i) => {
    const label = '第 ' + (i + 1) + ' 组检索用语';
    if (!pair || typeof pair !== 'object' || Array.isArray(pair) ||
        Object.keys(pair).some(key => !['from', 'to'].includes(key)) || !phrase(pair.from) || !phrase(pair.to)) {
      throw new Error(label + '请填写两段 2 至 20 字的中文短语');
    }
    const { from, to } = pair;
    if (from === to) throw new Error(label + '的两种说法不能相同');
    if (seen.has(from)) throw new Error(label + '与前面的常用说法重复');
    seen.add(from);
    return { from, to };
  });
}

// Single leftmost literal substitution. Prefer the longer phrase at a tie.
// Latin letters, digits and punctuation cannot be part of a replacement. Do not
// truncate a trailing qualifier or follow a chain of rules.
export function alternateQuery(q: string, aliases: SearchAlias[], maxLength = 80) {
  let best: SearchAlias | undefined;
  let start = Infinity;
  for (const pair of aliases) {
    const at = q.indexOf(pair.from);
    if (at < 0 || at > start || (at === start && best && pair.from.length <= best.from.length)) continue;
    best = pair;
    start = at;
  }
  if (!best) return null;
  const next = q.slice(0, start) + best.to + q.slice(start + best.from.length);
  return next.length > maxLength ? null : next;
}
