interface Edges { before: string; after: string }
interface Chunk {
  id: string; revision: number; name: string; body: string;
  offset: number; chunk: number; valid_from: number; edges?: Edges;
}
export const maxQueryLength = 80;
const fold = (text: string) => text.replace(/[A-Z]/g, c => c.toLowerCase());
const words = (text: string) => text.match(/[a-z0-9]+(?:[-_.][a-z0-9]+)*/g) ?? [];

export const identifiers = (q: string) => words(fold(q)).filter(word => /\d/.test(word));
export const minMatches = (size: number) => Math.max(Math.min(2, size), Math.ceil(size * 0.35));

// Bigrams tolerate Chinese questions containing extra words. Keep Latin
// identifiers intact so a question about a product code stays specific.
export function queryTerms(q: string) {
  const terms = new Set<string>();
  const technical = identifiers(q).some(code => /[a-z]/.test(code));
  for (let word of fold(q).match(/[\p{Script=Han}]+|[a-z0-9]+(?:[-_.][a-z0-9]+)*/gu) ?? []) {
    // An explicit model/error ID is mandatory. Its generic label need not
    // occur verbatim in the document. Keep actual attributes and bare numbers.
    if (technical && /^(?:错误|错误代码|错误码|故障码|报错|编号|型号|代码|error|code|model)$/.test(word)) continue;
    if (/^[a-z0-9]/.test(word)) {
      if (!/^([a-z]|the|is|of|and|for|how|what|are|can|do|to|in)$/.test(word)) terms.add(word);
      continue;
    }
    word = word.replace(/几(?:分钟|小时|天|周|个月|年|个|次|件|块|台|张|点)|(?:从|到)?哪(?:天|年|个月|里)/g, ' ')
      .replace(/请问|一下|多久|什么|如何|怎么|哪些|可以|是否|请帮我|多少|需要|我们|[的了呢吗是有和与]/g, ' ');
    for (const part of word.split(' ')) {
      const chars = Array.from(part);
      for (let i = 1; i < chars.length; i++) terms.add(chars[i - 1] + chars[i]);
    }
  }
  const list = [...terms];
  // Retain identifiers even when a long natural-language question fills the
  // ranking budget before its model number.
  if (list.length > 24) list.sort((a, b) => Number(/\d/.test(b)) - Number(/\d/.test(a)));
  return list.slice(0, 24);
}

function occurrences(body: string, term: string, edges?: Edges, start = 0) {
  let first = -1, count = 0;
  for (let at = body.indexOf(term, start); at !== -1 && count < 4; at = body.indexOf(term, at + term.length)) {
    // Never cite the prefix of a different error code, model or version.
    if (edges) {
      const end = at + term.length;
      const before = at < 2 ? edges.before + body.slice(0, at) : body.slice(at - 2, at);
      const after = end + 2 > body.length ? body.slice(end) + edges.after : body.slice(end, end + 2);
      if (/[a-z0-9][-_.]?$/i.test(before) || /^[-_.]?[a-z0-9]/i.test(after)) continue;
    }
    if (first === -1) first = at;
    count++;
  }
  return { count, first };
}

export function containsCodes(body: string, codes: string[], edges: Edges) {
  const text = fold(body);
  return codes.every(code => occurrences(text, code, edges).count > 0);
}

const before = 65, after = 85;

export function excerpt(body: string, at: number, length: number) {
  let start = Math.max(0, at - before);
  let end = Math.min(body.length, at + length + after);
  if (/[\uDC00-\uDFFF]/.test(body[start])) start--;
  if (/[\uDC00-\uDFFF]/.test(body[end])) end++;
  return (start ? '…' : '') + body.slice(start, end) + (end < body.length ? '…' : '');
}

interface Candidate {
  source: { id: string };
  hit: { id: string; chunk: number; offset: number; length: number };
}

// Two terms can be hundreds of characters apart in the same stored chunk.
// A saved search-only citation must actually show the second match to cover it.
export function covers(a: Candidate, b: Candidate) {
  return a.source.id === b.source.id && a.hit.id === b.hit.id && a.hit.chunk === b.hit.chunk &&
    a.hit.offset - before <= b.hit.offset && a.hit.offset + a.hit.length + after >= b.hit.offset + b.hit.length;
}

// Input is grouped by term, then by authorized library, then by its local rank.
// Give each term one turn per round. Compare ranks, not raw scores from
// different corpora. Full-text reads happen only after the bounded selection.
export function selectEvidence<T extends Candidate>(groups: T[][][], limit: number, retries?: ReadonlySet<number>): T[] {
  const queues = groups.map((lists, i) => ({
    retry: retries?.has(i) ?? false,
    items: lists.flatMap(list => list.map((item, rank) => ({ item, rank }))),
  })).filter(queue => queue.items.length);
  // Never displace the first result of an original term for a fallback.
  const scarce = limit < queues.length;
  if (scarce || retries?.size) queues.sort((a, b) =>
    Number(a.retry) - Number(b.retry) || (scarce ? a.items.length - b.items.length : 0));
  const selected: T[] = [];
  const used = new Map<string, number>();
  const count = (item: T) => used.get(item.source.id) ?? 0;
  while (selected.length < limit) {
    const size = selected.length;
    for (const { items: queue } of queues) {
      let best;
      for (const candidate of queue) {
        if (best && (best.rank < candidate.rank ||
          (best.rank === candidate.rank && count(best.item) <= count(candidate.item)))) continue;
        if (!selected.some(item => covers(item, candidate.item))) best = candidate;
      }
      if (!best) continue;
      selected.push(best.item);
      used.set(best.item.source.id, count(best.item) + 1);
      if (selected.length === limit) break;
    }
    if (selected.length === size) break;
  }
  return selected;
}

// Reference numbers are one-based and follow the final selection order.
// An excerpt picked for one term may also expose the hit for another.
export function describeSelection<T extends Candidate>(groups: T[][][], selected: T[]) {
  return groups.map(lists => {
    const hits = lists.flat();
    const references = selected.flatMap((item, i) =>
      hits.some(candidate => covers(item, candidate)) ? [i + 1] : []);
    return { matched: !!hits.length, references };
  });
}

function passage(row: Chunk, at: number, length: number) {
  const { id, revision, name, body, chunk, offset } = row;
  const snippet = excerpt(body, at, length);
  return { id, revision, name, chunk, offset: offset + at, length, snippet, match: body.slice(at, at + length) };
}

// Only authorized rows of this one snapshot participate in term statistics.
// A high frequency in one document cannot take all the first-page slots.
export function rankPassages(rows: Chunk[], q: string, terms: string[], chunkSize: number) {
  const needle = fold(q);
  const required = terms.length ? identifiers(q) : [];
  const candidates = rows.flatMap(row => {
    const body = fold(row.body);
    const edges = row.edges ?? { before: '', after: '' };
    if (required.length && !containsCodes(body, required, edges)) return [];
    const hits = terms.map(term => occurrences(body, term, /\d/.test(term) ? edges : undefined));
    return [{ row, body, hits, edges, counts: hits.map(hit => hit.count) }];
  });
  const weights = terms.map((_, i) => 1 + Math.log((1 + candidates.length) /
    (1 + candidates.filter(c => c.counts[i]).length)));
  const queryNorm = Math.hypot(...weights);
  const ranked: { row: Chunk; score: number; at: number; length: number }[] = [];
  for (const { row, body, counts, hits, edges } of candidates) {
    const { first: exactAt, count } = occurrences(body, needle, required.length ? edges : undefined);
    const exact = exactAt >= 0 && exactAt < chunkSize;
    let at = exactAt, length = q.length;
    const matched = counts.filter(Boolean).length;
    if (!exact) {
      if (!terms.length || matched < minMatches(terms.length)) continue;
      let best = -1;
      const codes = required.map(code => ({ length: code.length, at: hits[terms.indexOf(code)]?.first ?? -1 }));
      const anchored = codes.some(code => code.at >= 0 && code.at < chunkSize);
      for (let i = 0; i < terms.length; i++) {
        const start = hits[i].first;
        if (start < 0 || start >= chunkSize || weights[i] <= best) continue;
        // A distant occurrence of "support" must not hide the actual model
        // number. An ID just across the chunk boundary is also admissible
        // if the neighboring term's excerpt actually contains it.
        if (codes.length && (anchored ? !required.includes(terms[i]) :
          !codes.some(code => code.at >= chunkSize && code.at + code.length <= start + terms[i].length + after))) continue;
        at = start;
        length = terms[i].length;
        best = weights[i];
      }
      if (best < 0) continue;
    }
    const name = fold(row.name);
    const vector = counts.map((n, i) => (n ? 1 + Math.log(n) : 0) * weights[i]);
    const dot = vector.reduce((sum, n, i) => sum + n * weights[i], 0);
    const cosine = dot / (queryNorm * Math.hypot(...vector) || 1);
    const title = name.includes(needle) ? 1 : terms.filter(term => name.includes(term)).length / (terms.length || 1);
    const score = (exact ? 100 : 0) + title * 24 + cosine * 30 +
      (exact ? count * 3 : 0) + 8 / (1 + at / 16);
    ranked.push({ row, score, at, length });
  }
  ranked.sort((a, b) => b.score - a.score || b.row.valid_from - a.row.valid_from ||
    a.row.chunk - b.row.chunk || a.row.id.localeCompare(b.row.id));
  const seen = new Set<string>();
  const first: typeof ranked = [], rest: typeof ranked = [];
  for (const hit of ranked) {
    (seen.has(hit.row.id) ? rest : first).push(hit);
    seen.add(hit.row.id);
  }
  const page = first.concat(rest).slice(0, 30);
  const results = page.map(h => passage(h.row, h.at, h.length));
  // A repeated heading may introduce an exception much later in one chunk.
  // Use spare slots only after every primary passage, and never duplicate
  // the overlap belonging to the next chunk. Literal mode stays unchanged.
  if (terms.length) for (const [i, hit] of page.entries()) {
    if (results.length >= 30) break;
    const from = hit.at + hit.length + after;
    if (from >= Math.min(chunkSize, hit.row.body.length)) continue;
    const edges = required.length ? hit.row.edges ?? { before: '', after: '' } : undefined;
    const { first: at } = occurrences(fold(hit.row.body), fold(results[i].match), edges, from);
    if (at < 0 || at >= chunkSize) continue;
    const later = passage(hit.row, at, hit.length);
    if (later.snippet !== results[i].snippet) results.push(later);
  }
  return results;
}
