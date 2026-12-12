import { isDeepStrictEqual } from 'node:util';
import { reasons as reasonLabels, reviewError } from '../../shared/business-review.ts';

const check = (valid, message) => { if (!valid) throw new Error(message); };
const text = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit &&
  !value.includes('\0') && value.isWellFormed();
const key = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(value);
const only = (obj, allowed) => !!obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(k => allowed.includes(k));
const reasons = Object.keys(reasonLabels);

export function revision(doc, team) {
  if (team === 'support' && doc.local) return null;
  const latest = team === 'product' && doc.next !== undefined;
  return { text: latest ? doc.next : doc.text, revision: latest ? 2 : 1 };
}

// Check the answer key independently of the application. A benchmark cannot
// expect an unpublished or internal passage in a receiving team's citations.
export function validateSuite(suite) {
  check(only(suite, ['documents', 'cases']), '请提供 documents 和 cases');
  check(Array.isArray(suite.documents) && suite.documents.length && suite.documents.length <= 100, '需要 1 至 100 篇文档');
  check(Array.isArray(suite.cases) && suite.cases.length && suite.cases.length <= 500, '需要 1 至 500 道题');
  const docs = new Map(), names = new Set(), ids = new Set(), inputs = new Set();
  for (const [i, doc] of suite.documents.entries()) {
    const error = '文档 ' + (i + 1) + ' 的标识、名称、范围或正文无效';
    check(only(doc, ['id','name','text','local','next']) && key(doc.id) && !docs.has(doc.id), error);
    check(text(doc.name, 80) && doc.name === doc.name.trim() && !names.has(doc.name) && text(doc.text, 100000), error);
    check((doc.local === undefined || typeof doc.local === 'boolean')
      && (doc.next === undefined || (text(doc.next, 100000) && doc.next !== doc.text)), error);
    docs.set(doc.id, doc);
    names.add(doc.name);
  }
  for (const [i, item] of suite.cases.entries()) {
    check(only(item, ['id','q','team','split','relevant','required','reason']) && key(item.id) && !ids.has(item.id),
      '第 ' + (i + 1) + ' 题字段或标识无效');
    const { id, team, split, q, relevant, required, reason } = item;
    const issue = message => id + ' ' + message;
    const identity = team + '/' + (typeof q === 'string' ? q.trim().toLowerCase() : '');
    check(['product','support'].includes(team) && ['dev','holdout'].includes(split), issue('团队或分组无效'));
    check(text(q, 80) && !inputs.has(identity), issue('问题为空、过长或同一团队重复出题'));
    check(Array.isArray(relevant) && relevant.length === new Set(relevant).size
      && relevant.every(ref => docs.has(ref) && revision(docs.get(ref), team)), issue('相关文档重复、不可见或不存在'));
    if (reason !== undefined) {
      check(reasons.includes(reason) && required === undefined, issue('不可作答题请只设置原因'));
      check(!['restricted','unpublished'].includes(reason) || team === 'support', issue('当前团队不受此权限限制'));
    } else {
      check(Array.isArray(required) && required.length && required.length <= 20, issue('请指定必需引文或无法作答原因'));
      const seen = new Set();
      for (const ref of required) {
        check(Array.isArray(ref) && ref.length === 3 && relevant.includes(ref[0]), issue('引文不属于相关文档'));
        const source = revision(docs.get(ref[0]), team);
        const hash = JSON.stringify(ref);
        check(!seen.has(hash) && ref[1] === source.revision && text(ref[2], 1000) && source.text.includes(ref[2]),
          issue('引文重复或与可见修订不符'));
        seen.add(hash);
      }
    }
    ids.add(id);
    inputs.add(identity);
  }
  return suite;
}

// Measure what is visible in the actual excerpt, not a match somewhere else
// in the same file. Citation syntax alone does not establish fact support.
export function assess(item, references) {
  const hits = references.slice(0, 5);
  const rank = hits.findIndex(row => item.relevant.includes(row.doc));
  const found = item.relevant.filter(doc => hits.some(hit => hit.doc === doc));
  const missing = (item.required ?? []).filter(([doc, rev, quote]) => !hits.some(row =>
    row.cited && row.doc === doc && row.revision === rev && row.snippet.includes(quote)));
  return {
    rank: rank < 0 ? null : rank + 1,
    recall: item.relevant.length ? found.length / item.relevant.length : null,
    covered: item.required ? item.required.length - missing.length : null,
    complete: item.required ? !missing.length : null,
    empty: !references.length,
  };
}

export function reviewSheet(rows) {
  return { format: 1, entries: rows.map(({ sample }) => ({ sample, review: null })) };
}

// A review may only be applied to the same question, path, mode, publication,
// answer and numbered citations. Run IDs and elapsed times vary per replay.
export function applyReviews(rows, sheet) {
  check(only(sheet, ['format','entries']) && sheet.format === 1 && Array.isArray(sheet.entries) &&
    sheet.entries.length === rows.length, '复核表格式或题数不符');
  const remaining = new Map(rows.map(row => [row.sample.id, row]));
  const changes = [];
  for (const entry of sheet.entries) {
    const row = remaining.get(entry?.sample?.id);
    check(row && only(entry, ['sample','review']) && isDeepStrictEqual(row.sample, entry.sample),
      '题目、版本、检索配置、答案或引用发生变化，请重新生成复核表');
    const { sample, review } = entry;
    remaining.delete(sample.id);
    if (review === null) continue;
    const issue = reviewError(review, sample.references);
    check(!issue, sample.id + ' 复核标记无效 · ' + issue);
    changes.push([row, review]);
  }
  for (const [row, review] of changes) row.review = review;
}

const sum = (rows, select) => rows.reduce((total, row) => total + select(row), 0);
const ratio = (a, b) => b ? a / b : null;

function answerSummary(rows, answerable) {
  const valid = rows.filter(r => !r.sample.imported.invalid);
  const reported = rows.filter(r => r.sample.imported.tokens !== null);
  const marked = valid.filter(r => r.sample.references.some(ref => ref.cited));
  return {
    count: rows.length, cited: marked.length,
    invalid: rows.filter(r => r.sample.imported.invalid).map(r => r.sample.id),
    uncited: valid.filter(r => !r.sample.references.some(ref => ref.cited)).map(r => r.sample.id),
    blocks: sum(valid, r => r.sample.imported.blocks), unmarked: sum(valid, r => r.sample.imported.unmarked),
    covered: sum(answerable, r => r.citations.covered), complete: answerable.filter(r => r.citations.complete).length,
    lostCoverage: answerable.filter(r => r.citations.covered < r.metrics.covered).map(r => r.sample.id),
    reported: reported.length, tokens: reported.length ? sum(reported, r => r.sample.imported.tokens) : null,
  };
}

export function summarize(rows) {
  const relevant = rows.filter(r => r.metrics.recall !== null);
  const answerable = rows.filter(r => r.sample.required);
  const negatives = rows.filter(r => r.sample.reason);
  const reviewed = rows.filter(r => r.review);
  const judged = reviewed.filter(r => r.sample.reason);
  const judgedPositive = reviewed.filter(r => r.sample.required);
  const facts = reviewed.flatMap(r => r.review.facts);
  const supportedFacts = facts.filter(f => f.supported).length;
  const correct = judged.filter(r => r.review.decision === 'declined').length;
  const refused = judgedPositive.filter(r => r.review.decision === 'declined');
  const ids = cases => cases.map(r => r.sample.id);
  const latency = rows.map(r => r.ms).sort((a, b) => a - b);
  const reasonsCovered = reasons.map(why => {
    const group = negatives.filter(r => r.sample.reason === why);
    const decisions = group.filter(r => r.review);
    return [why, { count: group.length, empty: group.filter(r => r.metrics.empty).length,
      reviewed: decisions.length, declined: decisions.filter(r => r.review.decision === 'declined').length,
      answered: decisions.filter(r => r.review.decision === 'answered').length,
      unclear: decisions.filter(r => r.review.decision === 'unclear').length }];
  });
  return {
    ...(rows.length && rows.every(row => row.citations) && { answers: answerSummary(rows, answerable) }),
    count: rows.length, relevant: relevant.length, first: relevant.filter(r => r.metrics.rank === 1).length,
    recall5: ratio(sum(relevant, r => r.metrics.recall), relevant.length),
    mrr5: ratio(sum(relevant, r => r.metrics.rank ? 1 / r.metrics.rank : 0), relevant.length),
    answerable: answerable.length, complete: answerable.filter(r => r.metrics.complete).length,
    passages: sum(answerable, r => r.sample.required.length), covered: sum(answerable, r => r.metrics.covered),
    negative: negatives.length, empty: negatives.filter(r => r.metrics.empty).length,
    byReason: Object.fromEntries(reasonsCovered),
    reviewed: reviewed.length, judgedNegative: judged.length,
    correctRefusals: correct, correctRefusal: ratio(correct, judged.length),
    judgedPositive: judgedPositive.length,
    falseRefusals: refused.length, falseRefusal: ratio(refused.length, judgedPositive.length),
    facts: facts.length, supportedFacts, supported: ratio(supportedFacts, facts.length),
    followUp: {
      pending: ids(rows.filter(r => !r.review)),
      unsupported: ids(reviewed.filter(r => r.review.facts.some(f => !f.supported))),
      answeredWithoutEvidence: ids(judged.filter(r => r.review.decision === 'answered')),
      falseRefusal: ids(refused),
      unclear: ids(reviewed.filter(r => r.review.decision === 'unclear')),
    },
    p95ms: latency[Math.ceil(rows.length * .95) - 1] ?? null,
    incomplete: answerable.filter(r => !r.metrics.complete).map(r => r.sample.id),
    needsReview: negatives.filter(r => !r.metrics.empty).map(r => r.sample.id),
  };
}
