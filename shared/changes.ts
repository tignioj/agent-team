export type Change = { type: 'same' | 'added' | 'removed'; text: string };

// Bound the LCS matrix. Long documents still get a common prefix/suffix
// and a replacement block instead of an unbounded quadratic comparison.
export function changes(before: string, after: string) {
  const a = before.split('\n'), b = after.split('\n');
  let first = 0, end = 0;
  while (first < a.length && a[first] === b[first]) first++;
  while (end < Math.min(a.length, b.length) - first && a.at(-end - 1) === b.at(-end - 1)) end++;
  const rows: Change[] = [];
  function push(type: Change['type'], lines: string[]) {
    if (lines.length) rows.push({ type, text: lines.join('\n') });
  }
  push('same', a.slice(0, first));
  const x = a.slice(first, a.length - end), y = b.slice(first, b.length - end);
  const m = x.length, n = y.length;
  if ((m + 1) * (n + 1) > 160000 || !m || !n) {
    push('removed', x); push('added', y);
  } else {
    const d = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        d[i][j] = x[i] === y[j] ? 1 + d[i + 1][j + 1] : Math.max(d[i + 1][j], d[i][j + 1]);
      }
    }
    for (let i = 0, j = 0; i < m || j < n;) {
      if (i < m && j < n && x[i] === y[j]) { push('same', [x[i++]]); j++; }
      else if (j === n || (i < m && d[i + 1][j] >= d[i][j + 1])) push('removed', [x[i++]]);
      else push('added', [y[j++]]);
    }
  }
  if (end) push('same', a.slice(-end));
  return rows;
}
