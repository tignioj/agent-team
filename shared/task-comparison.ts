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

function summarize(tasks: Observation[]) {
  const completed: number[] = [], submitted: number[] = [], reviews: number[] = [];
  const rework: number[] = [];
  const reasons: Partial<Record<ReturnCategory | 'unclassified', number>> = {};
  let returnedTasks = 0, resubmitted = 0;
  let approved = 0, cancelled = 0, firstApproved = 0, decided = 0;
  let returns = 0, replanned = 0, attempts = 0, failures = 0, calls = 0, reported = 0, tokens = 0;
  for (const { events } of tasks) {
    const start = events[0].at_ms;
    const firstSubmit = events.find(event => event.kind === 'ready' || event.kind === 'submit');
    const firstDecision = events.find(event => event.kind === 'return' || event.kind === 'approve');
    const last = events[events.length - 1];
    if (firstDecision) {
      decided++;
      if (firstDecision.kind === 'approve') firstApproved++;
      if (firstSubmit && firstDecision.at_ms >= firstSubmit.at_ms) reviews.push(firstDecision.at_ms - firstSubmit.at_ms);
    }
    if (firstSubmit && firstSubmit.at_ms >= start) submitted.push(firstSubmit.at_ms - start);
    if (last.kind === 'cancel') cancelled++;
    if (last.kind === 'approve') {
      approved++;
      if (last.at_ms >= start) completed.push(last.at_ms - start);
    }
    if (events.some(event => event.kind === 'replan')) replanned++;
    let returnedAt: number | undefined;
    if (firstDecision?.kind === 'return') returnedTasks++;
    for (const event of events) {
      if (event.kind === 'return') {
        returns++;
        const code = isReturnCategory(event.return_category) ? event.return_category : 'unclassified';
        reasons[code] = (reasons[code] ?? 0) + 1;
        returnedAt = event.at_ms;
      } else if (returnedAt !== undefined && (event.kind === 'ready' || event.kind === 'submit')) {
        // Assignment, replanning and failed steps remain part of this cycle.
        resubmitted++;
        if (event.at_ms >= returnedAt) rework.push(event.at_ms - returnedAt);
        returnedAt = undefined;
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
