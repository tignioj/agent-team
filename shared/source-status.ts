export interface IndexStatus { queued: number; failed: number; gap?: 'required' | 'optional' }
export function coverageNotice(status?: IndexStatus) {
  return status?.gap === 'optional' ? '部分可选资料不可用，本次结果仅依据当前可用资料。' : '';
}

export function indexWarning(status?: IndexStatus) {
  if (status?.gap === 'required') return '部分必需资料不可用，仅供预览。请联系管理员检查同步状态或更新知识库版本。';
  if (!status || !(status.queued || status.failed)) return '';
  const parts = [];
  if (status.queued) parts.push(status.queued + ' 篇正在索引');
  if (status.failed) parts.push(status.failed + ' 篇索引失败');
  return '资料尚不完整，' + parts.join('、') + '。请在索引完成后生成正式产物。';
}

export const sourceStates = {
  new: '等待首次同步', credentials: '请核对来源与凭据', failed: '定时同步失败', expired: '快照已失效',
  gap: '快照可能在下次同步前过期', syncing: '正在同步', ready: '快照有效',
} as const;

interface Timing {
  source_ref: string;
  synced_at: number | null;
  expires_at: number | null;
  syncing_until: number | null;
  failures: number | null;
  next_at: number | null;
  minutes: number | null;
}

interface CatalogEntry {
  version: number;
  ttl_minutes: number;
  needs_token: boolean;
}

export function intervalGap(minutes: number | null, ttl: number) {
  return minutes !== null && minutes >= ttl;
}

// A first run scheduled too late can interrupt an otherwise safe interval.
// Use server time for live states. This describes health only. The database
// still checks access and expiration for every use of the documents.
export function sourceStatus(row: Timing, source: CatalogEntry | undefined, now: number): keyof typeof sourceStates {
  if (!source || source.needs_token !== false || row.source_ref !== String(source.version)) return 'credentials';
  if (row.syncing_until !== null && row.syncing_until > now) return 'syncing';
  if (row.failures !== null && row.failures > 0) return 'failed';
  if (row.synced_at === null && row.expires_at === null) return 'new';
  if (!row.synced_at || !row.expires_at || row.expires_at <= now) return 'expired';
  if (intervalGap(row.minutes, source.ttl_minutes) || (row.next_at !== null && row.next_at >= row.expires_at)) return 'gap';
  return 'ready';
}
