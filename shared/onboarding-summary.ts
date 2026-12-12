import { firstSteps, assessments, stopReasons } from './first-answer.ts';
import type { firstAnswerRecord, stoppedRecord } from './first-answer.ts';

type Completed = ReturnType<typeof firstAnswerRecord>;
type Stopped = ReturnType<typeof stoppedRecord>;
const steps = Object.keys(firstSteps) as (keyof typeof firstSteps)[];
const integer = (n: unknown, min = 0): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min;
function fields(obj: unknown, keys: string[]): obj is Record<string, unknown> {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));
}

const common = ['format','sample','elapsed_ms','attempts'];
function valid(value: unknown): value is Completed | Stopped {
  const format = value && typeof value === 'object' && 'format' in value && value.format;
  const stopped = format === 'agent-team-first-answer-stop-v1';
  if (!stopped && format !== 'agent-team-first-answer-v1') return false;
  if (!fields(value, [...common, ...(stopped ? ['stage','reason'] :
    ['steps_ms','engine','source','library_version','agent_version','revision','help','assessment'])])) return false;
  if (typeof value.sample !== 'string' || !/^[a-f0-9]{24}$/.test(value.sample) ||
      !integer(value.elapsed_ms) || !integer(value.attempts)) return false;
  if (stopped) {
    return (value.stage === 'question' || (value.attempts === 0 && (value.stage === 'documents' || value.stage === 'agent'))) &&
      (value.reason === null || typeof value.reason === 'string' && Object.hasOwn(stopReasons, value.reason));
  }
  const { steps_ms, help, assessment } = value;
  return value.attempts > 0 && fields(steps_ms, steps) && steps.every(k => integer(steps_ms[k])) &&
    steps.reduce((sum, key) => sum + Number(steps_ms[key]), 0) === value.elapsed_ms &&
    (value.engine === 'local' || value.engine === 'model') && (value.source === 'original' || value.source === 'excerpt') &&
    integer(value.library_version, 1) && integer(value.agent_version, 1) && integer(value.revision, 1) &&
    (help === null || Array.isArray(help) && new Set(help).size === help.length &&
      help.every(k => typeof k === 'string' && Object.hasOwn(firstSteps, k))) &&
    (assessment === null || typeof assessment === 'string' && Object.hasOwn(assessments, assessment));
}

function times(values: number[]) {
  values.sort((a, b) => a - b);
  const at = (p: number) => values[Math.ceil(values.length * p) - 1] ?? null;
  return { p50: at(.5), p95: at(.95) };
}

function counts(keys: string[], count: (key: string) => number): Record<string, number> {
  return Object.fromEntries(keys.map(key => [key, count(key)]));
}

function summary(rows: Completed[]) {
  return {
    count: rows.length,
    elapsed_ms: times(rows.map(r => r.elapsed_ms)),
    steps_ms: Object.fromEntries(steps.map(k => [k, times(rows.map(r => r.steps_ms[k]))])),
    retried: rows.filter(r => r.attempts > 1).length,
    helpReported: rows.filter(r => r.help !== null).length,
    independent: rows.filter(r => r.help?.length === 0).length,
    helped: Object.fromEntries(steps.map(k => [k, rows.filter(r => r.help?.includes(k)).length])),
    judged: rows.filter(r => r.assessment !== null).length,
    assessment: counts(Object.keys(assessments), k => rows.filter(r => r.assessment === k).length),
  };
}

// Only report what was returned. A person can ignore, discard or redo a
// trial. A count of downloaded files cannot establish a population rate.
export function summarizeOnboarding(files: unknown[]) {
  const completed: Completed[] = [], stopped: Stopped[] = [];
  const samples = new Set<string>();
  for (const [index, row] of files.entries()) {
    if (!valid(row)) throw new Error('第 ' + (index + 1) + ' 份试点记录格式或计数无效');
    if (samples.has(row.sample)) throw new Error('第 ' + (index + 1) + ' 份记录与前面的样本号重复，请只保留一份');
    samples.add(row.sample);
    if (row.format === 'agent-team-first-answer-v1') completed.push(row);
    else stopped.push(row);
  }
  const groups = Object.fromEntries(['local','model','original','excerpt'].map(group =>
    [group, summary(completed.filter(row => row.engine === group || row.source === group))]));
  return {
    received: files.length, completed: summary(completed), groups,
    stopped: {
      count: stopped.length,
      stages: counts(steps.slice(1), k => stopped.filter(r => r.stage === k).length),
      reasons: counts(Object.keys(stopReasons), k => stopped.filter(r => r.reason === k).length),
      unreported: stopped.filter(r => r.reason === null).length,
    },
  };
}
