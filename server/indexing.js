import { db, audit } from './core.js';
import { visibleResources } from './resource-access.js';
import { maxQueryLength } from './retrieval.ts';

export { maxQueryLength };
export const chunkSize = 800;

// Offsets use UTF-16 units to match String.slice and browser selections. Give
// each chunk a look-ahead so literal matches that straddle a boundary survive.
export function split(content) {
  const chunks = [];
  for (let offset = 0; offset < content.length;) {
    let end = Math.min(offset + chunkSize, content.length);
    if (end < content.length && /[\uDC00-\uDFFF]/.test(content[end])) end++;
    let tail = Math.min(end + maxQueryLength, content.length);
    if (tail < content.length && /[\uDC00-\uDFFF]/.test(content[tail])) tail++;
    chunks.push({ offset, body: content.slice(offset, tail) });
    offset = end;
  }
  return chunks;
}

function mayIndex(job) {
  const actor = { id: job.index_user_id, tenant_id: job.tenant_id };
  const path = { space_id: job.space_id, shared_id: null };
  return visibleResources(actor, path, job.resource_id)?.[0]?.can_write;
}

function finish(job, chunks, error) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const pending = db.prepare(`SELECT 1 FROM document_versions
      WHERE id = ? AND status = 'queued' AND index_user_id = ?`).get(job.id, job.index_user_id);
    if (pending) {
      if (!mayIndex(job)) error = '索引任务的写入权限已失效，请由有权限的成员重试';
      if (!error) {
        const insert = db.prepare('INSERT INTO document_chunks (version_id, ordinal, offset, body) VALUES (?, ?, ?, ?)');
        chunks.forEach(({ offset, body }, i) => insert.run(job.id, i + 1, offset, body));
      }
      db.prepare('UPDATE document_versions SET status = ?, error = ?, chunk_count = ? WHERE id = ?')
        .run(error ? 'failed' : 'ready', error, error ? 0 : chunks.length, job.id);
      audit({ user: { id: job.index_user_id, tenant_id: job.tenant_id }, executor: 'worker' },
        error ? 'document.failed' : 'document.index', {
          space_id: job.space_id, resource_id: job.resource_id, target_id: job.document_id,
          version: job.valid_from, result: error ? 'denied' : 'allowed', detail: error,
        });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Only publish a complete index. A crash before commit leaves the revision queued.
export function processNextIndex() {
  const job = db.prepare(`SELECT d.id, d.tenant_id, d.resource_id, d.document_id, d.index_user_id,
      d.valid_from, r.space_id FROM document_versions d JOIN resources r ON r.id = d.resource_id
    WHERE d.status = 'queued' AND r.deleted_at IS NULL ORDER BY d.id LIMIT 1`).get();
  if (!job) return false;
  try {
    if (!mayIndex(job)) {
      finish(job, [], '索引任务的写入权限已失效，请由有权限的成员重试');
    } else {
      const { content } = db.prepare('SELECT content FROM document_versions WHERE id = ?').get(job.id);
      finish(job, split(content), null);
    }
  } catch (err) {
    if (err.errcode === 5) throw err; // SQLite busy, leave the job queued.
    console.error('索引构建失败', err);
    finish(job, [], '索引构建失败，请稍后重试');
  }
  return true;
}

export function startIndexing() {
  let timer;
  function poll() {
    let more = false;
    try {
      more = processNextIndex();
    } catch (err) {
      console.error('知识库后台任务失败', err);
    }
    timer = setTimeout(poll, more ? 10 : 750);
  }
  poll();
  return () => clearTimeout(timer);
}
