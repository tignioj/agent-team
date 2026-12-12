import { audit, checkVersion, db, fail, id, requiredText, route, withSession } from './core.js';
import { activeMember, requireResource } from './resource-access.js';
import { agentConfig, executionScope } from './agent-config.js';
import { definitions, rememberResult, selectable } from './tool-config.js';
import { invokeTool } from './tool-client.js';
import { toolArguments } from '../shared/tool-contracts.ts';

export function expireToolCalls() {
  const due = "status='pending' AND created_at<=datetime('now','-15 minutes')";
  // The periodic sweep should not wait on SQLite's write lock when idle.
  if (!db.isTransaction && !db.prepare('SELECT 1 FROM tool_calls WHERE ' + due + ' LIMIT 1').get()) return;
  db.prepare(`UPDATE tool_calls SET status='expired',arguments=NULL,updated_at=CURRENT_TIMESTAMP
    WHERE ${due}`).run();
}

function localRole(user, space_id) {
  const role = activeMember(user, { space_id, shared_id: null })?.role;
  if (!role || role === 'viewer') fail(403, '此身份没有工具访问权限');
  return role;
}

function configure(req) {
  const { user, params: { spaceId, toolId }, body } = req;
  if (localRole(user, spaceId) !== 'owner') fail(403, '仅所有者可管理工具');
  const entry = definitions(user.tenant_id, spaceId).find(t => t.descriptor.id === toolId)?.descriptor;
  if (!entry || entry.definition !== body.definition) fail(409, '工具定义已变更，请刷新');
  checkVersion(entry, body.version);
  if (typeof body.enabled !== 'boolean') fail(400, '请选择工具状态');
  const version = entry.version + 1;
  db.prepare(`INSERT INTO agent_tools(tenant_id,space_id,tool_id,definition,enabled,version) VALUES (?,?,?,?,?,?)
    ON CONFLICT(tenant_id,space_id,tool_id) DO UPDATE SET definition=excluded.definition,
    enabled=excluded.enabled,version=excluded.version`)
    .run(user.tenant_id, spaceId, toolId, entry.definition, Number(body.enabled), version);
  db.prepare(`UPDATE tool_calls SET status='cancelled',arguments=NULL,updated_at=CURRENT_TIMESTAMP
    WHERE tenant_id=? AND space_id=? AND tool_id=? AND status='pending'`).run(user.tenant_id, spaceId, toolId);
  audit(req, 'tool.configure', { space_id: spaceId, target_id: toolId, version, detail: body.enabled ? '启用' : '停用' });
  return { version };
}

function authorize(user, call) {
  const path = { space_id: call.space_id, shared_id: null };
  const role = localRole(user, path.space_id);
  if (user.id !== call.user_id && !['owner', 'admin'].includes(role)) fail(403, '无权审批此工具请求');
  const resource = requireResource(user, path, call.agent_id);
  if (!resource.can_run) fail(403, '当前没有 Agent 运行权限');
  checkVersion(resource, call.agent_version);
  const config = agentConfig(user, resource.id, resource.version);
  if (!config?.tools?.length) fail(403, '此 Agent 没有绑定工具');
  executionScope(user, path, resource, config);
  const tool = selectable(user, path, config).find(t => t.descriptor.id === call.tool_id);
  if (!tool || tool.descriptor.definition !== call.definition || tool.descriptor.version !== call.tool_version) {
    fail(403, '该工具未绑定、未授权或已变更');
  }
  return tool;
}

function verify(req, call) {
  if (call.user_id !== req.user.id) authorize({ id: call.user_id, tenant_id: call.tenant_id }, call);
  return authorize(req.user, call);
}

// A busy space may have more than 100 actionable requests. Keep older
// approvals and unresolved writes reachable without exposing global row IDs.
function history(req, manage) {
  const { user, params: { spaceId }, query } = req;
  const { filter = 'all', limit = '100', after } = query;
  const views = { all: '', mine: 'AND c.user_id=$user', pending: "AND c.status='pending'",
    uncertain: "AND c.status='uncertain' AND o.outcome IS NULL" };
  if (typeof filter !== 'string' || !Object.hasOwn(views, filter) ||
      typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit)) fail(400, '调用记录筛选或页大小无效');
  const bindings = { tenant: user.tenant_id, space: spaceId, user: user.id, manage: Number(manage) };
  const rank = `CASE WHEN c.status='pending' THEN 0 WHEN c.status='uncertain' AND o.outcome IS NULL THEN 1 ELSE 2 END`;
  const scope = `FROM tool_calls c JOIN users u ON u.id=c.user_id LEFT JOIN tool_reconciliations o ON o.call_id=c.id
    WHERE c.tenant_id=$tenant AND c.space_id=$space AND (c.user_id=$user OR ($manage AND c.mode='write')) ${views[filter]}`;
  if (after != null) {
    if (typeof after !== 'string' || !/^[012]:[\w-]{1,80}$/.test(after)) fail(400, '调用记录游标无效');
    const anchor = db.prepare(`SELECT c.rowid AS seq, ${rank} AS priority ${scope} AND c.id=$id`)
      .get({ ...bindings, id: after.slice(2) });
    if (!anchor || anchor.priority !== Number(after[0])) fail(409, '调用记录或权限已更新，请从首页重新查看');
    Object.assign(bindings, anchor);
  }
  const rows = db.prepare(`SELECT c.*,u.name AS requester,o.outcome,${rank} AS priority ${scope}
    ${after ? 'AND (priority>$priority OR (priority=$priority AND c.rowid<$seq))' : ''}
    ORDER BY priority,c.rowid DESC LIMIT $count`).all({ ...bindings, count: +limit + 1 });
  const last = rows[+limit - 1];
  return { rows: rows.slice(0, +limit), next: rows.length > +limit ? last.priority + ':' + last.id : null };
}

function activity(req) {
  const { user, params: { spaceId } } = req;
  const role = localRole(user, spaceId);
  const manage = ['owner', 'admin'].includes(role);
  expireToolCalls();
  const tools = definitions(user.tenant_id, spaceId).map(t => t.descriptor)
    .filter(t => role === 'owner' || (t.enabled && t.roles.includes(role)));
  const { rows, next } = history(req, manage);
  const calls = rows.map(c => {
    const mine = c.user_id === user.id;
    let authorized = false;
    if (c.status === 'pending') {
      try { verify(req, c); authorized = true; }
      catch (err) { if (![403, 404, 409, 424].includes(err.status)) throw err; }
    }
    const tool = tools.find(t => t.id === c.tool_id && t.definition === c.definition);
    return { id: c.id, mine, reviewable: !mine && manage && authorized, mode: c.mode, status: c.status, requester: c.requester,
      ...(c.status === 'uncertain' && { outcome: c.outcome, can_reconcile: !mine && manage && !c.outcome }),
      created_at: c.created_at, tool: tool?.name ?? '未授权或已变更',
      ...(authorized && { arguments: JSON.parse(c.arguments) }) };
  });
  return { tools, calls, next };
}

function log(req, call, status) {
  audit(req, 'tool.call', { space_id: call.space_id, resource_id: call.agent_id, version: call.agent_version,
    target_id: call.id, detail: [call.tool_id, status].join(' · '),
    result: ['failed', 'uncertain', 'rejected'].includes(status) ? 'denied' : 'allowed' });
}

function throttle(tenant, space) {
  const running = db.prepare("SELECT count(*) n FROM tool_calls WHERE tenant_id=? AND space_id=? AND status='running'").get(tenant, space);
  if (running.n >= 3) fail(429, '空间同时最多执行 3 次工具调用');
}

function reconcile(req) {
  const { user, params: { spaceId, callId }, body } = req;
  if (!['owner','admin'].includes(localRole(user, spaceId))) fail(403, '仅空间所有者或管理员可核对写入结果');
  const call = db.prepare(`SELECT * FROM tool_calls WHERE tenant_id=? AND space_id=? AND id=?
    AND mode='write' AND status='uncertain' AND NOT EXISTS
      (SELECT 1 FROM tool_reconciliations WHERE call_id=tool_calls.id)`).get(user.tenant_id, spaceId, callId);
  if (!call) fail(409, '没有需核对的写入请求');
  if (user.id === call.user_id) fail(403, '申请人不能核对自己的外部写入');
  if (body.confirm !== true || !['applied','absent'].includes(body.outcome)) fail(400, '请确认已在外部系统核对写入状态');
  db.prepare('INSERT INTO tool_reconciliations(call_id,user_id,outcome) VALUES(?,?,?)').run(call.id, user.id, body.outcome);
  audit(req, 'tool.reconcile', { space_id: spaceId, target_id: call.id, detail: body.outcome === 'applied' ? '已写入' : '未写入' });
  return { id: call.id, outcome: body.outcome };
}

function start(req) {
  const { body, user } = req;
  if (Object.keys(body).some(k => !['space_id','version','tool_id','tool_version','definition','arguments','request_key','confirm'].includes(k)) ||
    body.confirm !== true) fail(400, '请确认调用并仅提交已声明的工具参数');
  const call = { id: id(), tenant_id: user.tenant_id, user_id: user.id, space_id: requiredText(body.space_id, '空间'),
    agent_id: req.params.id, agent_version: body.version, tool_id: requiredText(body.tool_id, '工具'),
    tool_version: body.tool_version, definition: body.definition };
  const tool = authorize(user, call);
  const { descriptor } = tool;
  const key = requiredText(body.request_key, '请求标识');
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(key)) fail(400, '请求标识格式无效');
  let args;
  try { args = toolArguments(descriptor.parameters, body.arguments); }
  catch (error) { fail(400, error.message); }
  expireToolCalls();
  if (db.prepare('SELECT 1 FROM tool_calls WHERE tenant_id=? AND space_id=? AND user_id=? AND request_key=?')
    .get(user.tenant_id, call.space_id, user.id, key)) fail(409, '该请求已受理，请查看调用记录');
  const counts = db.prepare(`SELECT count(*) AS total,count(*) FILTER(WHERE user_id=?) AS mine
    FROM tool_calls WHERE tenant_id=? AND space_id=? AND created_at>=date('now')`).get(user.id, user.tenant_id, call.space_id);
  if (counts.total >= 200 || counts.mine >= 50) fail(429, '今日工具调用额度已用完');
  const pending = descriptor.mode === 'write';
  if (!pending) throttle(user.tenant_id, call.space_id);
  const status = pending ? 'pending' : 'running';
  db.prepare(`INSERT INTO tool_calls(id,tenant_id,space_id,agent_id,agent_version,user_id,tool_id,
    definition,tool_version,request_key,mode,status,arguments) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(call.id, call.tenant_id, call.space_id, call.agent_id, call.agent_version, call.user_id, call.tool_id,
      call.definition, call.tool_version, key, descriptor.mode, status, pending ? JSON.stringify(args) : null);
  log(req, call, status);
  return pending ? { id: call.id, status } : { call: { ...call, mode: descriptor.mode }, tool, args };
}

function decide(req) {
  const { user, params: { spaceId, callId }, body } = req;
  const role = localRole(user, spaceId);
  const call = db.prepare('SELECT * FROM tool_calls WHERE tenant_id=? AND space_id=? AND id=?').get(user.tenant_id, spaceId, callId);
  if (!call || call.status !== 'pending') fail(409, '该工具请求已处理或不可用');
  const mine = call.user_id === user.id;
  if (mine ? body.action !== 'cancel' : !['owner','admin'].includes(role) || !['approve','reject'].includes(body.action)) {
    fail(403, '请求人仅可撤回，审批须由其他所有者或管理员完成');
  }
  if (Object.keys(body).some(k => !['action', 'confirm'].includes(k))) fail(400, '不能在审批时更改请求参数');
  const expired = db.prepare("SELECT 1 FROM tool_calls WHERE id=? AND created_at<=datetime('now','-15 minutes')").get(callId);
  const status = expired ? 'expired' : mine ? 'cancelled' : body.action === 'approve' ? 'running' : 'rejected';
  let tool;
  if (status === 'running') {
    if (body.confirm !== true) fail(400, '请确认将向外部系统写入');
    tool = verify(req, call);
    throttle(user.tenant_id, spaceId);
  }
  db.prepare('UPDATE tool_calls SET status=?,reviewer_id=?,arguments=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?')
    .run(status, mine ? null : user.id, callId);
  log(req, call, status);
  return tool ? { call, tool, args: JSON.parse(call.arguments) } : { id: callId, status };
}

async function handle(req, operation) {
  const pending = withSession(req, () => operation(req));
  if (!pending.call) return pending;
  const { call, tool, args } = pending;
  let dispatched = false;
  const check = () => {
    verify(req, call);
    if (!db.prepare("SELECT 1 FROM tool_calls WHERE id=? AND status='running'").get(call.id)) fail(409, '请求已结束');
  };
  try {
    const result = await invokeTool(tool, args, call.id, () => withSession(req, check), () => { dispatched = true; });
    withSession(req, () => {
      check();
      db.prepare("UPDATE tool_calls SET status='completed',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(call.id);
      log(req, call, 'completed');
    });
    return { id: call.id, status: 'completed', ...(call.mode === 'read' && { result, reusable: rememberResult(call, result) }) };
  } catch (err) {
    const status = call.mode === 'write' && dispatched ? 'uncertain' : 'failed';
    const changed = db.prepare("UPDATE tool_calls SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'")
      .run(status, call.id);
    if (changed.changes) log({ user: { id: call.user_id, tenant_id: call.tenant_id }, executor: 'worker' }, call, status);
    if (status === 'uncertain') fail(424, '外部写入结果待核实，请先核对外部系统，系统不会自动重试');
    throw err;
  }
}

export default function registerTools(app) {
  const root = '/api/spaces/:spaceId/agent-tools';
  app.get(root, route(activity));
  app.put(root + '/:toolId', route(configure));
  app.post(root + '/calls/:callId/reconcile', route(reconcile));
  app.post(root + '/calls/:callId', async (req, res) => res.json(await handle(req, decide)));
  app.post('/api/resources/:id/tool-calls', async (req, res) => res.json(await handle(req, start)));
}
