export const maxTaskSteps = 4;
export const returnCategories = {
  evidence: '依据不足', accuracy: '结论有误', coverage: '遗漏条件', version: '版本不符', format: '交付格式不符', other: '其他',
} as const;
export type ReturnCategory = keyof typeof returnCategories;
export function isReturnCategory(value: unknown): value is ReturnCategory {
  return typeof value === 'string' && Object.hasOwn(returnCategories, value);
}

export const taskStatuses = {
  open: '待处理', active: '进行中', running: '执行中', review: '待验收', done: '已完成', cancelled: '已取消',
};
type TaskStatus = keyof typeof taskStatuses;
export type Position = { status: TaskStatus; step: number };
type Update = 'assign' | 'replan' | 'submit' | 'return' | 'approve' | 'cancel';
export type TaskEventKind = Update | 'create' | 'start' | 'advance' | 'ready' | 'failed';
type Rights = { mine: boolean; manage: boolean; review: boolean };

// step is the number of completed steps, not the one-based step displayed to a user.
export function validPosition({ status, step }: Position, planned: number): boolean {
  if (!Number.isInteger(planned) || planned < 0 || planned > maxTaskSteps ||
      !Number.isInteger(step) || step < 0 || step > planned) return false;
  switch (status) {
    case 'open': return step === 0;
    case 'active': return step > 0 && step < planned;
    case 'running': return step < planned;
    case 'review':
    case 'done': return step === planned;
    case 'cancelled': return true;
    default: return false;
  }
}

export function isWorking({ status }: Position) {
  return status === 'open' || status === 'active';
}

// Only the server may finish a running step. A failure releases that same
// step, exactly as the database trigger does on a stop or process restart.
export function transition(position: Position, planned: number, event: TaskEventKind): Position | null {
  const { status, step } = position;
  if (!validPosition(position, planned) || status === 'done' || status === 'cancelled') return null;
  if (status === 'running') {
    if (event === 'failed') return { status: step ? 'active' : 'open', step };
    if (event === 'advance' && step + 1 < planned) return { status: 'active', step: step + 1 };
    if (event === 'ready' && step + 1 === planned) return { status: 'review', step: step + 1 };
    return null;
  }
  if (event === 'assign') return { status, step };
  if (event === 'cancel') return { status: 'cancelled', step };
  if (status === 'review') {
    if (event === 'return') return { status: 'open', step: 0 };
    if (event === 'approve') return { status: 'done', step };
    return null;
  }
  if (event === 'replan') return { status: 'open', step: 0 };
  if (event === 'submit' && !planned) return { status: 'review', step: 0 };
  if (event === 'start' && planned) return { status: 'running', step };
  return null;
}

// The UI uses these options for controls. The server re-derives rights and
// repeats all membership, version and source checks in its own transaction.
export function taskActions(position: Position, planned: number, rights: Rights) {
  const options = new Map<Update | 'run', Position>();
  function add(action: Update | 'run') {
    const next = transition(position, planned, action === 'run' ? 'start' : action);
    if (next) options.set(action, next);
  }
  if (rights.mine) { add('run'); add('submit'); }
  if (rights.review && !rights.mine) { add('approve'); add('return'); }
  if (rights.manage) { add('assign'); add('replan'); add('cancel'); }
  return options;
}
