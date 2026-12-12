import { maxTaskSteps, transition, validPosition } from '../shared/task-state.ts';
import type { Position, TaskEventKind } from '../shared/task-state.ts';

export interface TaskStep { agent_id: string; version: number; task: string; q: string }
const text = (s: unknown, max: number): s is string =>
  typeof s === 'string' && !!s.trim() && s.length <= max && !s.includes('\0');

// Parse data coming from SQLite as well as new requests. Never pass an
// arbitrary object from a stored plan into an Agent or a chat response.
export function parseTaskPlan(value: unknown): TaskStep[] {
  if (!Array.isArray(value) || value.length > maxTaskSteps) throw new Error('任务最多安排 4 个 Agent 步骤');
  return value.map((entry: unknown, i) => {
    const label = '第 ' + (i + 1) + ' 步';
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(label + '的配置无效');
    const { agent_id, version, task, q = '' } = entry as Record<string, unknown>;
    if (!text(agent_id, 80)) throw new Error(label + '请选择 Agent');
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new Error(label + '的 Agent 版本无效');
    if (!text(task, 500)) throw new Error(label + '的说明须为 1 至 500 个字符');
    if (q !== '' && !text(q, 80)) throw new Error(label + '的检索词须为 1 至 80 个字符');
    return { agent_id: agent_id.trim(), version, task: task.trim(), q: q.trim() };
  });
}

interface StoredTask extends Position {
  version: number; planned: number; source_id: number; latest_id: number; running_id: string | null;
}

export function storedPlan(task: Position & { steps: string; running_id: string | null }): TaskStep[] | null {
  let plan: TaskStep[];
  try { plan = parseTaskPlan(JSON.parse(task.steps)); }
  catch { return null; }
  if (!validPosition(task, plan.length) || (task.status === 'running') !== !!task.running_id) return null;
  return plan;
}

interface EventRow {
  version: number; kind: TaskEventKind; planned: number; step: number; message_id: number; run_id: string | null;
}

// A count alone cannot detect an impossible transition, a completion for the
// wrong run, or a replan that lost the guard on the earlier evidence.
export function consistentHistory(task: StoredTask, events: Iterable<EventRow>) {
  let position: Position = { status: 'open', step: 0 };
  let planned = 0, version = 0, latest = task.source_id;
  let running: string | null = null;
  for (const event of events) {
    if (event.version !== ++version) return false;
    const { kind, run_id, message_id } = event;
    if (version === 1) {
      if (kind !== 'create') return false;
    } else {
      const next = transition(position, planned, kind);
      if (!next) return false;
      position = next;
    }
    if (kind === 'create' || kind === 'replan') planned = event.planned;
    if (event.planned !== planned || position.step !== event.step || !validPosition(position, planned)) return false;
    if (kind === 'start') {
      if (!run_id) return false;
      running = run_id;
    } else if (kind === 'ready' || kind === 'advance' || kind === 'failed') {
      if (!running || running !== run_id) return false;
      running = null;
    } else if (run_id !== null) return false;
    if (kind === 'submit' || kind === 'advance' || kind === 'ready') {
      if (message_id <= latest) return false;
      latest = message_id;
    } else if (message_id !== latest) return false;
    if (kind === 'replan' || kind === 'return') latest = task.source_id;
  }
  return version > 0 && task.version === version && task.step === position.step && task.planned === planned &&
    task.status === position.status && task.running_id === running && task.latest_id === latest;
}
