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
