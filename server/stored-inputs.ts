import { maxQueryLength } from './retrieval.ts';

export interface Input {
  id: string; version: number; mode: 'read' | 'search'; shared_id?: string | null;
  document_id: string; revision: number; offset?: number; length?: number; cited?: boolean;
}
export const key = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 80 &&
  !s.includes('/') && !s.includes('\0');
export const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const fields = ['id', 'version', 'mode', 'shared_id', 'document_id', 'revision', 'offset', 'length', 'cited'] as const;
const allowed = new Set<string>(fields);

export function isInput(value: unknown): value is Input {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.has(k))) return false;
  const { id, version, mode, shared_id, document_id, revision, offset, length, cited } = value as Partial<Input>;
  return key(id) && positive(version) && (mode === 'read' || mode === 'search') && (shared_id == null || key(shared_id)) &&
    key(document_id) && positive(revision) && (cited === undefined || typeof cited === 'boolean') &&
    // Historical messages predate excerpt offsets and citation flags.
    ((offset === undefined && length === undefined) ||
      (typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && positive(length) && length <= maxQueryLength));
}

export function sameInput(value: unknown, expected: Input) {
  return isInput(value) && fields.every(k => value[k] === expected[k]);
}

// A shared Agent uses its current hub even when its original bindings were
// local. A local Agent may itself be bound to a published library.
export function matchesSources(inputs: Input[], bindings: unknown, hub: string | null = null) {
  return Array.isArray(bindings) && inputs.every(ref => bindings.some(source =>
    source?.id === ref.id && source.version === ref.version && source.mode === ref.mode &&
    (!hub || !source.shared_id || source.shared_id === hub) &&
    (hub ?? source.shared_id ?? null) === (ref.shared_id ?? null)));
}
