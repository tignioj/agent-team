import { audit, checkVersion, db, digest, fail, id, route, withSession } from './core.js';
import { activeMember } from './resource-access.js';
import { abortRun, withRunSignal } from './agent-activity.js';
import providers from './sandbox-providers.js';
import { runWithFiles } from './sandbox-io.js';

function available(tenant) {
  return tenant === process.env.SANDBOX_TENANT_ID ? providers.availableProviders() : [];
}

function settings(tenant, space) {
  return db.prepare('SELECT version, provider, idle_minutes FROM sandbox_settings WHERE tenant_id=? AND space_id=?')
    .get(tenant, space) ?? { version: 0, provider: null, idle_minutes: 10 };
}

export function connectedSandbox(tenant, space) {
  const row = settings(tenant, space);
  return row.provider && available(tenant).includes(row.provider) ? row : null;
}

function getSettings(req) {
  const tenant = req.user.tenant_id;
  const space = req.params.spaceId;
  const actor = activeMember(req.user, { space_id: space, shared_id: null });
  if (!actor) fail(403, '需要空间成员身份');
  const row = settings(tenant, space);
  const options = available(tenant);
  if (actor.role === 'owner') row.providers = options;
  return { ...row, enabled: options.includes(row.provider) };
}

function saveSettings(req) {
  const tenant = req.user.tenant_id;
  const space = req.params.spaceId;
  const current = getSettings(req);
  if (!current.providers) fail(403, '仅空间所有者可以配置沙箱');
  checkVersion(current, req.body.version);
  const { provider, idle_minutes: minutes = current.idle_minutes } = req.body;
  if (Object.keys(req.body).some(k => !['version', 'provider', 'idle_minutes'].includes(k)) ||
      (provider !== null && !current.providers.includes(provider))) fail(400, '请选择部署方已配置的沙箱');
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) fail(400, '空闲时间须为 1 至 60 分钟的整数');
  db.prepare(`INSERT INTO sandbox_settings(tenant_id,space_id,version,provider,idle_minutes) VALUES (?,?,?,?,?)
    ON CONFLICT(space_id) DO UPDATE SET version=excluded.version,provider=excluded.provider,idle_minutes=excluded.idle_minutes`)
    .run(tenant, space, current.version + 1, provider, minutes);
  const previous = db.prepare('UPDATE sandbox_instances SET session_key=NULL WHERE space_id=? RETURNING run_id').all(space);
  audit(req, 'sandbox.configure', { space_id: space, version: current.version + 1,
    detail: provider ? provider + ' · 空闲 ' + minutes + ' 分钟' : '已断开' });
  return { result: getSettings(req), previous };
}

// Acquire inside the Agent's transaction. The client never supplies a provider
// handle or a chat ID to the private Agent endpoint.
export function reserveSandbox(req, run, chatId) {
  const { user, resource, sandbox, key } = run;
  const conversation = chatId ?? req.body.session_id ?? id();
  if (!chatId && (typeof conversation !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(conversation))) {
    fail(400, '沙箱会话编号无效');
  }
  const session = digest(JSON.stringify([user.tenant_id, resource.space_id, sandbox.version,
    user.id, resource.id, resource.version, chatId ? 'chat' : 'private', conversation]));
  const row = db.prepare('SELECT * FROM sandbox_instances WHERE session_key=?').get(session);
  if (row?.run_id) fail(409, '此会话的沙箱正在运行，请稍后重试');
  if (row && row.expires_at > Date.now()) {
    db.prepare('UPDATE sandbox_instances SET run_id=? WHERE id=?').run(key, row.id);
    return { ...row, conversation };
  }
  if (row) db.prepare('UPDATE sandbox_instances SET session_key=NULL WHERE id=?').run(row.id);
  const count = db.prepare('SELECT count(*) AS n FROM sandbox_instances WHERE space_id=?')
    .get(resource.space_id);
  if (count.n >= 16) fail(429, '本空间已有 16 个沙箱会话，请等待空闲清理');
  const instance = id();
  db.prepare(`INSERT INTO sandbox_instances(id,tenant_id,space_id,session_key,provider,run_id,expires_at)
    VALUES (?,?,?,?,?,?,?)`).run(instance, user.tenant_id, resource.space_id, session, sandbox.provider, key, Date.now());
  return { id: instance, conversation };
}

export async function executeScript(run, script, recheck) {
  const { lease, sandbox, key } = run;
  const { provider, idle_minutes: minutes } = sandbox;
  lease.started = true;
  const outcome = await withRunSignal(key, 60000, async signal => {
    if (!lease.handle) {
      try {
        lease.handle = await providers.createSandbox(provider, lease.id, minutes * 60, signal);
      } catch {
        fail(424, '沙箱启动失败，请检查空间接入配置和服务状态');
      }
      db.prepare('UPDATE sandbox_instances SET handle=? WHERE id=?').run(lease.handle, lease.id);
    }
    signal.throwIfAborted();
    recheck();
    audit({ user: run.user, executor: 'worker' }, 'sandbox.execute', { ...run.event, detail: provider });
    if (run.files) return runWithFiles(run, script, signal, recheck);
    try {
      return await providers.runScript(provider, lease.handle, script, signal);
    } catch {
      fail(424, '沙箱执行超时或连接失败，临时环境将清理');
    }
  });
  run.exitCode = outcome.exitCode;
  const text = [outcome.stdout, outcome.stderr].filter(Boolean).join('\n');
  return ['Python · 退出码 ' + outcome.exitCode, text.slice(0, 16000).toWellFormed(),
    text.length > 16000 ? '（输出已截断）' : ''].filter(Boolean).join('\n');
}

// A failed call may have started an unobserved process. Never reuse it.
export function releaseSandbox(run, success) {
  const { lease } = run;
  if (!lease) return;
  if (run.files) success = false; // Retire file jobs even after a successful run.
  // Model generation or authorization failed before any sandbox I/O.
  // Preserve the original expiry for an existing, untouched instance.
  if (!lease.started) {
    if (lease.handle) db.prepare('UPDATE sandbox_instances SET run_id=NULL WHERE id=?').run(lease.id);
    else db.prepare('DELETE FROM sandbox_instances WHERE id=?').run(lease.id);
    scheduleCleanup();
    return;
  }
  const expiration = Date.now() + run.sandbox.idle_minutes * 60000;
  db.prepare(`UPDATE sandbox_instances SET run_id=NULL, expires_at=?,
    session_key=CASE WHEN ? THEN session_key END WHERE id=? AND run_id=?`)
    .run(expiration, Number(success), lease.id, run.key);
  if (!success) scheduleCleanup();
}

// Claim before doing I/O. A failed deletion stays retired for the next sweep.
let sweep;
export function cleanupSandboxes() {
  if (!sweep) sweep = sweepExpired().finally(() => { sweep = null; });
  return sweep;
}

async function sweepExpired() {
  const now = Date.now();
  const expired = 'run_id IS NULL AND (expires_at<=? OR session_key IS NULL)';
  if (!db.prepare('SELECT 1 FROM sandbox_instances WHERE ' + expired + ' LIMIT 1').get(now)) return;
  const rows = db.prepare(`UPDATE sandbox_instances SET session_key=NULL
    WHERE ${expired} RETURNING id, provider, handle`).all(now);
  async function remove(row) {
    try {
      if (row.handle || row.provider !== 'cubesandbox') {
        await providers.destroySandbox(row.provider, row.handle ?? row.id);
      }
      db.prepare('DELETE FROM sandbox_instances WHERE id=?').run(row.id);
    } catch {
      console.warn('沙箱清理失败，将自动重试', row.id);
    }
  }
  for (let i = 0; i < rows.length; i += 4) await Promise.all(rows.slice(i, i + 4).map(remove));
}

function scheduleCleanup() {
  cleanupSandboxes().catch(() => console.warn('无法检查沙箱状态，将自动重试'));
}

export function startSandboxCleanup() {
  db.exec('UPDATE sandbox_instances SET run_id=NULL, session_key=NULL');
  scheduleCleanup();
  return setInterval(scheduleCleanup, 15000).unref();
}

export default function registerSandbox(app) {
  const path = '/api/spaces/:spaceId/sandbox';
  app.get(path, route(getSettings));
  app.put(path, (req, res) => {
    const { result, previous } = withSession(req, saveSettings);
    for (const { run_id } of previous) if (run_id) abortRun(run_id);
    scheduleCleanup();
    res.json(result);
  });
}
