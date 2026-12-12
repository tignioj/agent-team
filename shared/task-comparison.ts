import { isReturnCategory } from './task-state.ts';
import type { ReturnCategory, TaskEventKind } from './task-state.ts';

export const workflows = ['manual', 'single', 'multi'] as const;
type Workflow = typeof workflows[number];

interface TaskEvent {
  kind: TaskEventKind;
  at_ms: number;
  planned: number;
  calls: number;
  reported: number;
  tokens: number;
  return_category?: string | null;
}

interface Observation {
  label: string;
  events: TaskEvent[];
}

const workflow = (steps: number): Workflow => steps > 1 ? 'multi' : steps === 1 ? 'single' : 'manual';

function percentile(values: number[], fraction: number) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

function elapsed(events: TaskEvent[], from: number, to: number) {
  if (from < 0 || to < from || to >= events.length) return null;
  for (let i = from; i <= to; i++) {
    const at = events[i].at_ms;
    if (!Number.isSafeInteger(at) || at < 0 || (i > from && at < events[i - 1].at_ms)) return null;
  }
  return events[to].at_ms - events[from].at_ms;
}

// Partition each completed timeline once. Each interval belongs to the
// state after the previous event. Reassigning a reviewer preserves the
// wait, and a failed step consumes the time until its failure event.
type Breakdown = { agent_ms: number; review_ms: number; other_ms: number };
function addIntervals(events: TaskEvent[], totals: Breakdown) {
  let phase: keyof Breakdown = 'other_ms';
  for (let i = 1; i < events.length; i++) {
    const { kind, at_ms } = events[i];
    totals[phase] += at_ms - events[i - 1].at_ms;
    if (kind === 'start') phase = 'agent_ms';
    else if (kind === 'ready' || kind === 'submit') phase = 'review_ms';
    else if (kind !== 'assign') phase = 'other_ms';
  }
}

function summarize(tasks: Observation[]) {
  const completed: number[] = [], submitted: number[] = [], reviews: number[] = [];
  const intervals = { agent_ms: 0, review_ms: 0, other_ms: 0 };
  const rework: number[] = [];
  const reasons: Partial<Record<ReturnCategory | 'unclassified', number>> = {};
  let returnedTasks = 0, resubmitted = 0;
  let approved = 0, cancelled = 0, firstApproved = 0, decided = 0;
  let returns = 0, replanned = 0, attempts = 0, failures = 0, calls = 0, reported = 0, tokens = 0;
  for (const { events } of tasks) {
    const firstSubmit = events.findIndex(event => event.kind === 'ready' || event.kind === 'submit');
    const firstDecision = events.findIndex(event => event.kind === 'return' || event.kind === 'approve');
    const last = events[events.length - 1];
    if (firstDecision >= 0) {
      decided++;
      if (events[firstDecision].kind === 'approve') firstApproved++;
      if (events[firstDecision].kind === 'return') returnedTasks++;
      const wait = elapsed(events, firstSubmit, firstDecision);
      if (wait !== null) reviews.push(wait);
    }
    if (firstSubmit >= 0) {
      const delay = elapsed(events, 0, firstSubmit);
      if (delay !== null) submitted.push(delay);
    }
    if (last.kind === 'cancel') cancelled++;
    if (last.kind === 'approve') {
      approved++;
      const duration = elapsed(events, 0, events.length - 1);
      if (duration !== null) {
        completed.push(duration);
        addIntervals(events, intervals);
      }
    }
    if (events.some(event => event.kind === 'replan')) replanned++;
    let returnedIndex: number | undefined;
    for (const [index, event] of events.entries()) {
      if (event.kind === 'return') {
        returns++;
        const code = isReturnCategory(event.return_category) ? event.return_category : 'unclassified';
        reasons[code] = (reasons[code] ?? 0) + 1;
        returnedIndex = index;
      } else if (returnedIndex !== undefined && (event.kind === 'ready' || event.kind === 'submit')) {
        // Assignment, replanning and failed steps remain part of this cycle.
        resubmitted++;
        const elapsedMs = elapsed(events, returnedIndex, index);
        if (elapsedMs !== null) rework.push(elapsedMs);
        returnedIndex = undefined;
      }
      if (event.kind === 'failed') failures++;
      // Bill each attempt once, including requests made before a failure.
      if (event.kind !== 'start') continue;
      attempts++;
      calls += event.calls;
      reported += event.reported;
      tokens += event.tokens;
    }
  }
  return {
    tasks: tasks.length, approved, cancelled, pending: tasks.length - approved - cancelled,
    decided, first_approved: firstApproved, returns, replanned, attempts, failures, calls, reported, tokens,
    returned_tasks: returnedTasks, return_reasons: reasons, resubmitted, rework_samples: rework.length,
    rework_p50_ms: percentile(rework, .5),
    submit_samples: submitted.length, review_samples: reviews.length, completion_samples: completed.length,
    completion_intervals: intervals,
    submit_p50_ms: percentile(submitted, .5), review_p50_ms: percentile(reviews, .5),
    completion_p50_ms: percentile(completed, .5), completion_p95_ms: percentile(completed, .95),
  };
}

// Classify before looking at outcomes. Replanning or returning a task must
// not move its elapsed time and failed attempts into a different cohort.
export function compareTasks(rows: Observation[]) {
  const byWorkflow = (sample: Observation[]) => workflows.map(mode => ({ mode,
    ...summarize(sample.filter(task => workflow(task.events[0].planned) === mode)),
  }));
  const labels = new Map<string, Observation[]>();
  for (const row of rows) {
    if (!row.label) continue;
    if (!labels.has(row.label)) labels.set(row.label, []);
    labels.get(row.label)!.push(row);
  }
  return { total: rows.length, overall: byWorkflow(rows),
    groups: Array.from(labels, ([label, sample]) => ({ label, total: sample.length, summary: byWorkflow(sample) })) };
}

// Optional blended price in the user's own units. A missing provider report
// is unknown even when other calls for the same step did report usage.
export function estimateCost(row: { calls: number; reported: number; tokens: number }, price: string) {
  if (!price.trim() || row.calls !== row.reported || !Number.isSafeInteger(row.tokens) || row.tokens < 0) return null;
  const rate = Number(price);
  if (!Number.isFinite(rate) || rate < 0) return null;
  const amount = row.tokens * rate / 1_000_000;
  return Number.isFinite(amount) ? amount : null;
}
