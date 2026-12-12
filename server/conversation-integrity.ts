import { isInput, key, matchesSources, positive } from './stored-inputs.ts';
import type { Input } from './stored-inputs.ts';
import { maxQueryLength } from './retrieval.ts';

type ObjectValue = Record<string, unknown>;
function fields(value: unknown, names: string[]): value is ObjectValue {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(k => names.includes(k));
}
const text = (value: unknown, limit: number) => typeof value === 'string' && !!value.trim() &&
  value.length <= limit && !value.includes('\0');

function validSelection(row: unknown, inputs: Input[]) {
  if (!fields(row, ['references', 'used', 'status', 'alias']) ||
      (row.alias !== undefined && row.alias !== true)) return false;
  const { references, used, status } = row;
  if (!Array.isArray(references) || !Array.isArray(used) || references.length > inputs.length ||
      new Set(references).size !== references.length || !references.every(n => positive(n) && n <= inputs.length)) return false;
  const cited = references.filter(n => inputs[n - 1].cited);
  if (used.length !== cited.length || !used.every((n, i) => n === cited[i])) return false;
  if (references.length) return status === (used.length ? 'cited' : 'unused');
  return status === 'missing' || status === 'omitted' || status === 'skipped';
}

// Deleted or revised memories are normal. Validate their saved identity
// here and check current access separately when reading the conversation.
export function turnEvidence(raw: string, hits: number, bindings: unknown, hub: string | null) {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!fields(value, ['inputs', 'memory_refs', 'extras', 'warnings', 'terms', 'retrieval'])) return null;
  const { inputs, memory_refs, extras, warnings, terms, retrieval } = value;
  if (!Array.isArray(inputs) || !Array.isArray(extras) || inputs.length + extras.length !== hits ||
      !inputs.every(isInput) || !matchesSources(inputs, bindings, hub)) return null;
  if (!Array.isArray(memory_refs) || memory_refs.length > 3 ||
      !memory_refs.every(m => fields(m, ['id','version']) && key(m.id) && positive(m.version)) ||
      new Set(memory_refs.map(m => m.id)).size !== memory_refs.length) return null;
  if (!extras.every(ref => fields(ref, ['name','extra','cited']) && text(ref.name, 120) &&
      (ref.extra === 'attachment' || ref.extra === 'personal' || ref.extra === 'space') && typeof ref.cited === 'boolean') ||
      extras.filter(ref => ref.extra === 'attachment').length > 1 ||
      extras.filter(ref => ref.extra !== 'attachment').length > memory_refs.length) return null;
  if (!Array.isArray(warnings) || !warnings.every(w => typeof w === 'string') ||
      !Array.isArray(terms) || terms.length < 1 || terms.length > 3 || !terms.every(q => text(q, maxQueryLength))) return null;
  // Older conversations have terms but no per-term coverage record.
  if (retrieval !== undefined && (!Array.isArray(retrieval) || retrieval.length !== terms.length ||
      !retrieval.every(item => validSelection(item, inputs)))) return null;
  return { inputs, memory_refs, extras, warnings, terms, retrieval };
}
