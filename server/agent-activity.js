import { interruptRuns } from './recovery.js';
import { audit, db, fail, route, withSession } from './core.js';
import { activeMember, visibleResources } from './resource-access.js';

// Only live external operations need an abort signal. The database is the source
// of truth for whether another step or a final write is still allowed.
const inflight = new Map();

// Run once after the single server instance has bound its port. A previous
// process cannot resume a provider request. Keep its usage, never replay it.
export function recoverInterruptedRuns() {
  db.exec('BEGIN IMMEDIATE');
  try {
    interruptRuns(db);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function abortRun(runId) {
  inflight.get(runId)?.abort();
}

export async function withRunSignal(runId, timeout, work) {
  const controller = new AbortController();
  inflight.set(runId, controller);
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
    const value = await work(signal);
    signal.throwIfAborted();
    return value;
  } catch (error) {
    if (controller.signal.aborted) fail(409, '任务已停止');
    throw error;
  } finally {
    inflight.delete(runId);
  }
}

function dailyUsage(tenant, space) {
  return db.prepare(`SELECT count(*) AS model_calls, count(c.total_tokens) AS reported_calls,
    coalesce(sum(c.total_tokens), 0) AS tokens FROM agent_runs r
    JOIN agent_model_calls c ON c.run_id=r.id
    WHERE r.tenant_id=? AND (r.space_id=? OR r.source_id=?)
      AND r.created_at>=datetime('now','start of day','-2 minutes') AND c.created_at>=date('now')`)
    .get(tenant, space, space);
}

// Called within the transaction that rechecks the session and the run.
export function bookRequest(run, scope, step) {
  for (const [index, space] of scope.spaces.entries()) {
    if (dailyUsage(run.user.tenant_id, space).model_calls >= scope.policies[index].daily_model_calls) {
      fail(429, '已达到空间今日模型请求上限');
    }
  }
  db.prepare('INSERT INTO agent_model_calls (run_id,step) VALUES (?,?)').run(run.key, step);
  db.prepare('UPDATE agent_runs SET stage=? WHERE id=?').run(step, run.key);
  audit({ user: run.user, executor: 'worker' }, 'agent.model', { ...run.event,
    detail: step === 'plan' ? '提取检索词' : run.sandbox ? '生成 Python 脚本' : '整理已授权资料' });
}

export async function requestModel(runId, step, url, init) {
  return withRunSignal(runId, 30000, async signal => {
    const response = await fetch(url, { ...init, signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 256 * 1024) throw new Error();
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const tokens = data.usage?.total_tokens;
    if (Number.isSafeInteger(tokens) && tokens >= 0 && tokens <= 1_000_000_000) {
      db.prepare('UPDATE agent_model_calls SET total_tokens=? WHERE run_id=? AND step=?').run(tokens, runId, step);
    }
    return data.choices?.[0]?.message?.content;
  }).catch(error => {
    if (error.status === 409) throw error;
    fail(424, '模型调用失败或响应无效，请检查模型服务');
  });
}

function member(req) {
  const actor = activeMember(req.user, { space_id: req.params.spaceId, shared_id: null });
  if (!actor) fail(403, '需要空间成员身份');
  return actor;
}

function activity(req) {
  const { user, params: { spaceId } } = req;
  const owner = member(req).role === 'owner';
  const rows = db.prepare(`SELECT r.id, r.created_at, r.agent_id, r.agent_version, r.engine, r.use_sandbox,
      r.user_id, r.space_id, r.source_id, r.shared_id, r.binding_trial,
      (SELECT count(*) FROM agent_model_calls WHERE run_id=r.id) AS model_calls
    FROM agent_runs r WHERE r.tenant_id=? AND (r.space_id=? OR r.source_id=?)
      AND (? OR (r.space_id=? AND r.user_id=?))
      AND r.status='running' AND r.created_at>datetime('now','-2 minutes')
    ORDER BY r.rowid DESC`).all(user.tenant_id, spaceId, spaceId, Number(owner), spaceId, user.id);
  const runs = rows.map(row => {
    const source = row.source_id === spaceId;
    const path = { space_id: spaceId, shared_id: source ? null : row.shared_id };
    const agent = visibleResources(user, path, row.agent_id, '', 'agent')?.[0];
    // Owners can still stop work charged to their space when the original
    // publication becomes inaccessible. Do not expose the private agent name.
    return {
      id: row.id, created_at: row.created_at, agent_version: row.agent_version, engine: row.engine,
      ...(row.use_sandbox && { use_sandbox: true }),
      ...(row.binding_trial && { binding_trial: true }),
      name: agent?.version === row.agent_version ? agent.name : null,
      own: row.user_id === user.id, model_calls: row.model_calls,
      side: row.space_id === row.source_id ? 'local' : source ? 'incoming' : 'outgoing',
    };
  });
  return { today: dailyUsage(user.tenant_id, spaceId), runs };
}

function stop(req) {
  const { user, params: { spaceId, runId } } = req;
  const actor = member(req);
  const run = db.prepare(`SELECT user_id, space_id, shared_id, agent_id, agent_version FROM agent_runs
    WHERE tenant_id=? AND id=? AND (space_id=? OR source_id=?)`).get(user.tenant_id, runId, spaceId, spaceId);
  if (!run) fail(404, '任务不存在');
  if (actor.role !== 'owner' && (run.space_id !== spaceId || run.user_id !== user.id)) {
    fail(403, '只有任务发起人或相关空间所有者可以停止任务');
  }
  const result = db.prepare(`UPDATE agent_runs SET status='failed', stopped_by=?, finished_at=CURRENT_TIMESTAMP
    WHERE id=? AND status='running' AND created_at>datetime('now','-2 minutes')`).run(user.id, runId);
  if (!result.changes) fail(409, '任务已结束，请刷新列表');
  audit(req, 'agent.stop', { space_id: run.space_id, shared_id: run.shared_id,
    resource_id: run.agent_id, version: run.agent_version, target_id: runId });
}

export default function registerActivity(app) {
  const root = '/api/spaces/:spaceId/agent-activity';
  app.get(root, route(activity));
  app.post(root + '/:runId/stop', (req, res) => {
    withSession(req, stop);
    abortRun(req.params.runId);
    res.json({ ok: true });
  });
}
