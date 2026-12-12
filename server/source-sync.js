import { audit, checkVersion, db, fail, id, withSession } from './core.js';
import { requireResource } from './resource-access.js';
import { syncDocuments } from './knowledge.js';
import { catalog, fetchSnapshot } from './source-client.js';

const minute = 60_000;
const capacity = 4;
const transaction = fn => withSession({}, fn, { publicAccess: true });

function configuredSource({ connection, resource }) {
  const source = catalog(resource.space_id).find(s => s.id === connection.source_key && s.ref === connection.source_ref);
  if (!source || (source.tokenEnv && !process.env[source.tokenEnv])) {
    fail(403, '数据源配置已变更或凭据不可用，请检查配置');
  }
  return source;
}

export function schedule(req, state) {
  const { resource, connection, event } = state;
  const previous = db.prepare('SELECT id FROM source_schedules WHERE connection_id = ?').get(connection.id);
  if ((previous?.id ?? null) !== (req.body.schedule_id ?? null)) fail(409, '同步计划已变化，请刷新后重试');
  if (req.method === 'DELETE') {
    if (!previous) fail(404, '此来源没有定时同步计划');
    db.prepare('DELETE FROM source_schedules WHERE id = ?').run(previous.id);
    audit(req, 'source.unschedule', event);
    return;
  }
  configuredSource(state);
  const { minutes } = req.body;
  if (!Number.isSafeInteger(minutes) || minutes < 5 || minutes > 10080) fail(400, '同步间隔须为 5 至 10080 分钟的整数');
  const count = db.prepare(`SELECT count(*) AS n FROM source_schedules s
    JOIN resources r ON s.resource_id = r.id WHERE r.space_id = ?`).get(resource.space_id);
  if (!previous && count.n >= 10) fail(429, '每个空间最多启用 10 个定时同步计划');
  const next = Date.now() + minutes * minute;
  const key = id();
  db.prepare(`INSERT INTO source_schedules (id, tenant_id, resource_id, connection_id, owner_id, minutes, next_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(connection_id) DO UPDATE SET id = excluded.id, owner_id = excluded.owner_id,
      minutes = excluded.minutes, next_at = excluded.next_at, failures = 0`)
    .run(key, req.user.tenant_id, resource.id, connection.id, req.user.id, minutes, next);
  audit(req, 'source.schedule', { ...event, detail: '每 ' + minutes + ' 分钟' });
  return { schedule_id: key, minutes, next_at: next };
}

function atCapacity() {
  return db.prepare('SELECT count(*) AS n FROM data_connections WHERE syncing_until > ?').get(Date.now()).n >= capacity;
}

// Manual and scheduled work compete for the same leases. Two connections
// on the same KB would race to publish a revision, so serialize them too.
export function claimSource(actor, state) {
  const { resource, connection, event } = state;
  const source = configuredSource(state);
  if (db.prepare('SELECT 1 FROM data_connections WHERE resource_id = ? AND syncing_until > ?')
    .get(resource.id, Date.now())) fail(409, '此知识库正在同步，请稍后重试');
  if (atCapacity()) fail(429, '同步任务已满，请稍后重试');
  const syncId = id();
  db.prepare('UPDATE data_connections SET sync_id = ?, syncing_until = ?, expires_at = 0 WHERE id = ?')
    .run(syncId, Date.now() + 30_000, connection.id);
  audit(actor, 'source.start', event);
  return { actor: { user: actor.user, executor: actor.executor }, event, source, syncId };
}

function cancelPlan(actor, event, scheduleId) {
  if (db.prepare('DELETE FROM source_schedules WHERE id = ?').run(scheduleId).changes) {
    db.prepare('UPDATE data_connections SET expires_at = 0 WHERE id = ?').run(event.target_id);
    audit(actor, 'source.unschedule', { ...event, detail: '所有权或来源配置已失效' });
  }
}

// The caller supplies a synchronous authorization transaction. Manual jobs
// recheck the session, scheduled jobs recheck the durable owner mandate.
export async function runSource(job, authorize) {
  const { actor, event, source, syncId, plan } = job;
  function guarded(operation) {
    return authorize(state => {
      if (state.connection.sync_id !== syncId || state.connection.syncing_until <= Date.now()) {
        fail(409, '本次同步已过期，请重试');
      }
      configuredSource(state);
      return operation?.(state);
    });
  }
  try {
    const docs = await fetchSnapshot(source, () => guarded());
    return guarded(({ resource, connection }) => {
      const result = syncDocuments(actor, resource, connection, docs);
      const now = Date.now();
      db.prepare(`UPDATE data_connections SET synced_at = ?, expires_at = ?, sync_id = NULL, syncing_until = NULL
        WHERE id = ?`).run(now, now + source.ttl * minute, connection.id);
      db.prepare(`UPDATE source_schedules SET failures = 0, next_at = ? + minutes * ?
        WHERE connection_id = ?`).run(now, minute, connection.id);
      audit(actor, 'source.sync', { ...event, version: result.version, detail: result.changed + ' 份文档有变动' });
      return result;
    });
  } catch (error) {
    transaction(() => {
      const released = db.prepare('UPDATE data_connections SET syncing_until = NULL, sync_id = NULL WHERE id = ? AND sync_id = ?')
        .run(event.target_id, syncId);
      if (plan && released.changes) {
        if (error.status === 403) cancelPlan(actor, event, plan.id);
        else {
          const delay = Math.min(plan.minutes * 2 ** Math.min(plan.failures + 1, 9), Math.max(1440, plan.minutes));
          db.prepare('UPDATE source_schedules SET failures = failures + 1, next_at = ? WHERE id = ?')
            .run(Date.now() + delay * minute, plan.id);
        }
      }
      audit(actor, 'source.failed', { ...event, result: 'denied' });
    });
    throw error;
  }
}

function scheduledState(actor, event, plan) {
  const connection = db.prepare(`SELECT c.* FROM data_connections c JOIN source_schedules s ON s.connection_id = c.id
    JOIN resources r ON r.id = c.resource_id JOIN spaces p ON p.id = r.space_id
    WHERE s.id = ? AND s.owner_id = ? AND p.owner_id = s.owner_id AND c.disconnected = 0`)
    .get(plan.id, actor.user.id);
  if (!connection) fail(409, '原同步计划已停止或变更');
  const resource = requireResource(actor.user, { space_id: event.space_id, shared_id: null }, connection.resource_id);
  if (!resource.can_manage || resource.kind !== 'kb') fail(403, '同步授权已失效');
  checkVersion(resource, event.version);
  return { resource, connection, event };
}

function claimNext() {
  if (atCapacity()) return;
  const now = Date.now();
  const plan = db.prepare(`SELECT s.*, r.space_id, r.version FROM source_schedules s
    JOIN resources r ON r.id = s.resource_id WHERE s.next_at <= ? AND NOT EXISTS (
      SELECT 1 FROM data_connections c WHERE c.resource_id = r.id AND c.syncing_until > ?
    ) ORDER BY s.next_at, s.rowid LIMIT 1`).get(now, now);
  if (!plan) return;
  const actor = { user: { id: plan.owner_id, tenant_id: plan.tenant_id }, executor: 'worker' };
  const event = { space_id: plan.space_id, resource_id: plan.resource_id, version: plan.version, target_id: plan.connection_id };
  try {
    const job = claimSource(actor, scheduledState(actor, event, plan));
    return { ...job, plan };
  } catch (error) {
    if (![403, 404, 409].includes(error.status)) throw error;
    cancelPlan(actor, event, plan.id);
  }
}

export async function processNextSource() {
  const job = transaction(claimNext);
  if (!job) return false;
  try {
    await runSource(job, operation => transaction(() => operation(scheduledState(job.actor, job.event, job.plan))));
  } catch (error) {
    if (!error.status) throw error;
    // A failed job is already audited and backed off by runSource.
  }
  return true;
}

export function startSourceSync() {
  return setInterval(() => {
    processNextSource().catch(error => console.error('数据源定时同步异常', error));
  }, 5000).unref();
}
