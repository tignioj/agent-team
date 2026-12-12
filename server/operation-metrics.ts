const windowSize = 512;
const tenantLimit = 256;
type Sample = { ms: number; wait: number; error: boolean; busy: boolean; at: number };

function counters(since: number | null) {
  return { since, count: 0, server_errors: 0, busy: 0, last_error_at: null as number | null, last_busy_at: null as number | null };
}

function percentile(rows: Sample[], key: 'ms' | 'wait') {
  if (!rows.length) return null;
  const values = rows.map(row => row[key]).sort((a, b) => a - b);
  return Number(values[Math.ceil(.95 * values.length) - 1].toFixed(2));
}

// The same bounded per-tenant entry owns both the latency window and its
// cumulative counters. A restarted or evicted entry begins a new period.
export function operationMetrics() {
  const windows = new Map<string, { rows: Sample[]; totals: ReturnType<typeof counters> }>();
  function record(tenant: string, sample: Omit<Sample, 'at'>) {
    const now = Date.now();
    const state = windows.get(tenant) ?? { rows: [], totals: counters(now) };
    const { rows, totals } = state;
    totals.count++;
    if (sample.error) {
      totals.server_errors++;
      totals.last_error_at = now;
    }
    if (sample.busy) {
      totals.busy++;
      totals.last_busy_at = now;
    }
    rows.push({ ...sample, at: now });
    if (rows.length > windowSize) rows.shift();
    windows.delete(tenant);
    windows.set(tenant, state);
    if (windows.size > tenantLimit) windows.delete(windows.keys().next().value!);
  }
  function read(tenant: string) {
    const state = windows.get(tenant);
    const rows = state?.rows ?? [];
    return { count: rows.length, limit: windowSize, since: rows[0]?.at ?? null, p95_ms: percentile(rows, 'ms'),
      begin_p95_ms: percentile(rows, 'wait'), server_errors: rows.filter(row => row.error).length,
      busy: rows.filter(row => row.busy).length, totals: state ? { ...state.totals } : counters(null) };
  }
  return { record, read };
}
