import { maxQueryLength } from './retrieval.ts';

// Both readers select only provenance here. Never return private Agent
// configuration, raw JSON or a nested message as a public response field.
export const provenanceFields = `m.id,m.run_id,m.reply,m.inputs,m.use_sandbox,
  r.agent_id,r.agent_version,r.engine,r.hits,
  CASE WHEN m.run_id IS NULL THEN m.reply=0 AND m.use_sandbox=0
    ELSE r.tenant_id=m.tenant_id AND r.space_id=m.space_id AND r.source_id=m.space_id
      AND r.shared_id IS NULL AND r.user_id=m.user_id AND r.use_sandbox=m.use_sandbox
      AND (r.status='completed' OR (r.use_sandbox AND r.status='failed')) END AS valid_run,
  CASE WHEN m.reply THEN (SELECT json_extract(v.config,'$.sources') FROM agent_versions v
    WHERE v.tenant_id=r.tenant_id AND v.resource_id=r.agent_id AND v.version=r.agent_version) END AS bindings`;

interface MessageRow {
  id: number; reply_to: number | null; reply: number; inputs: string; lineage: string;
  valid_run: number | null; agent_id: string | null; hits: number | null; bindings: string | null;
}
interface Input {
  id: string; version: number; mode: 'read' | 'search'; shared_id?: string | null;
  document_id: string; revision: number; offset?: number; length?: number; cited?: boolean;
}
interface Guard { agents: string[]; inputs: Input[] }
const empty: Guard = { agents: [], inputs: [] };
const key = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 80 &&
  !s.includes('/') && !s.includes('\0');
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const fields = ['id', 'version', 'mode', 'shared_id', 'document_id', 'revision', 'offset', 'length', 'cited'] as const;
const allowed = new Set<string>(fields);

function isInput(value: unknown): value is Input {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.has(k))) return false;
  const { id, version, mode, shared_id, document_id, revision, offset, length, cited } = value as Partial<Input>;
  return key(id) && positive(version) && (mode === 'read' || mode === 'search') && (shared_id == null || key(shared_id)) &&
    key(document_id) && positive(revision) && (cited === undefined || typeof cited === 'boolean') &&
    // Historical messages predate excerpt offsets and citation flags.
    ((offset === undefined && length === undefined) ||
      (typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 && positive(length) && length <= maxQueryLength));
}

function matchesParent(value: unknown, parent: Guard) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { agents, inputs } = value as Partial<Guard>;
  return Array.isArray(agents) && agents.length === parent.agents.length && agents.every((a, i) => a === parent.agents[i]) &&
    Array.isArray(inputs) && inputs.length === parent.inputs.length &&
    inputs.every((ref, i) => isInput(ref) && fields.every(k => ref[k] === parent.inputs[i][k]));
}

// Check a stored dependency chain against the original pinned bindings and
// parent, independently of the current reader's authorization. Return only
// the derived guard. A missing, malformed or inconsistent record fails closed.
export function inspectMessage(row: MessageRow, parent?: Guard | null) {
  if (!positive(row.id) || row.valid_run !== 1) return null;
  try {
    const direct: unknown = JSON.parse(row.inputs);
    const ancestry: unknown = JSON.parse(row.lineage);
    if (!Array.isArray(direct) || !direct.every(isInput)) return null;
    if (row.reply_to === null) {
      if (parent || !ancestry || typeof ancestry !== 'object' || Array.isArray(ancestry) || Object.keys(ancestry).length) return null;
    } else if (!parent || !positive(row.reply_to) || row.reply_to >= row.id || !matchesParent(ancestry, parent)) return null;
    const prior = parent ?? empty;
    if (!row.reply) return direct.length ? null : { direct, prior, guard: prior };
    if (!key(row.agent_id) || row.hits !== direct.length || !row.bindings) return null;
    const bindings: unknown = JSON.parse(row.bindings);
    if (!Array.isArray(bindings) || direct.some(ref => !bindings.some(source => source?.id === ref.id &&
      source.version === ref.version && source.mode === ref.mode && (source.shared_id ?? null) === (ref.shared_id ?? null)))) return null;
    const guard = { agents: [...new Set([...prior.agents, row.agent_id])], inputs: [...direct, ...prior.inputs] };
    return { direct, prior, guard };
  } catch { return null; }
}
