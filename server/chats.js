import { createHash } from 'node:crypto';
import { audit, checkVersion, db, fail, id, requiredText, route, withSession } from './core.js';
import { requireResource, visibleResources } from './resource-access.js';
import { agentConfig, agentDetails } from './agent-config.js';
import { captureInputs } from './evidence.js';
import { append, chatFor, checkAgent, members, space, transferChat } from './chat-access.js';
import { messagesFor } from './chat-messages.js';
import { registerTasks, taskList } from './chat-tasks.js';
import { assignments, inbox } from './chat-inbox.js';
import { runAgent } from './agents.js';
import { pollingView } from './revalidated-view.js';

function list(req) {
  const path = space(req);
  const { space_id } = path;
  const rooms = db.prepare(`SELECT c.id, c.name, c.updated_at,
    (SELECT count(*) FROM chat_members p JOIN users u ON u.id=p.user_id AND u.active=1
      WHERE p.chat_id=c.id) AS member_count,
    (SELECT count(*) FROM chat_agents a JOIN resources r ON r.id=a.agent_id AND r.deleted_at IS NULL
      LEFT JOIN resource_acl acl ON acl.resource_id=r.id AND acl.user_id=me.user_id
      WHERE a.chat_id=c.id AND (s.owner_id=me.user_id OR coalesce(acl.access,'inherit')<>'none')) AS agent_count
    FROM chat_members me JOIN chats c ON c.id=me.chat_id JOIN spaces s ON s.id=c.space_id
    WHERE me.tenant_id=? AND me.space_id=? AND me.user_id=? ORDER BY c.updated_at DESC, c.rowid DESC`)
    .all(req.user.tenant_id, space_id, req.user.id);
  const lookup = new Map(rooms.map(room => [room.id, room]));
  for (const { chat_id } of assignments(req, path)) {
    const room = lookup.get(chat_id);
    room.my_tasks = (room.my_tasks ?? 0) + 1;
  }
  return rooms;
}

function options(req) {
  const path = space(req, true);
  const agents = visibleResources(req.user, path, null, '', 'agent').map(({ id, name, version }) =>
    ({ id, name, version, engine: agentConfig(req.user, id, version)?.engine }));
  return { members: members(path.space_id), agents };
}

function validateIds(ids, choices) {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) fail(400, '请选择不重复的成员或 Agent');
  const allowed = new Set(choices.map(row => row.id));
  if (ids.some(key => !allowed.has(key))) fail(403, '只能选择本空间的有效成员和可见 Agent');
}

// A manager sees only part of the roster. Restoring an Agent grant or
// reactivating a member can change that subset without editing the chat.
function rosterVersion(chat, participants, agentIds) {
  return createHash('sha256').update(JSON.stringify([chat.id, chat.version,
    participants.map(m => m.id).sort(), agentIds.sort()])).digest('hex');
}

function save(req) {
  const { user, body, params: { spaceId } } = req;
  const current = req.params.chatId && chatFor(req);
  if (current) {
    if (!current.can_manage) fail(403, '没有管理此群聊的权限');
    checkVersion(current, body.version);
    if (!body.member_ids || !body.agent_ids) fail(400, '请提供完整的群聊成员和 Agent 列表');
  }
  const name = requiredText(body.name, '群聊名称');
  const available = options(req);
  if (current && (body.roster_version !== undefined || body.remove_inactive === true)) {
    const visible = new Set(available.agents.map(a => a.id));
    const agentIds = db.prepare('SELECT agent_id FROM chat_agents WHERE chat_id=?').all(current.id)
      .map(row => row.agent_id).filter(key => visible.has(key));
    if (body.roster_version !== rosterVersion(current, members(spaceId, current.id), agentIds)) {
      fail(409, '群设置或可见名单已变化，请核对后再保存');
    }
  }
  const { member_ids = [], agent_ids = [] } = body;
  validateIds(member_ids, available.members);
  validateIds(agent_ids, available.agents);
  const key = current?.id ?? id();
  const scope = [user.tenant_id, spaceId, key];
  if (current) {
    db.prepare(`UPDATE chats SET name=?, version=version+1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id=?`).run(name, key);
    // Disabled accounts are absent from the picker. A rename or Agent
    // edit must not remove them as a side effect. Only an explicit choice
    // with a current roster version may remove those memberships.
    db.prepare(`DELETE FROM chat_members WHERE chat_id=? AND (? OR EXISTS
      (SELECT 1 FROM users u WHERE u.id=chat_members.user_id AND u.active=1))`)
      .run(key, Number(body.remove_inactive === true));
    // Preserve Agents hidden from this editor by individual resource restrictions.
    db.prepare('DELETE FROM chat_agents WHERE chat_id=? AND agent_id IN (SELECT value FROM json_each(?))')
      .run(key, JSON.stringify(available.agents.map(a => a.id)));
  } else {
    db.prepare('INSERT INTO chats(tenant_id,space_id,id,creator_id,name) VALUES (?,?,?,?,?)')
      .run(...scope, user.id, name);
  }
  const addMember = db.prepare('INSERT INTO chat_members(tenant_id,space_id,chat_id,user_id) VALUES (?,?,?,?)');
  for (const member of new Set([...member_ids, user.id])) addMember.run(...scope, member);
  const addAgent = db.prepare('INSERT INTO chat_agents(tenant_id,space_id,chat_id,agent_id) VALUES (?,?,?,?)');
  for (const agent of agent_ids) addAgent.run(...scope, agent);
  const version = (current?.version ?? 0) + 1;
  audit(req, current ? 'chat.update' : 'chat.create', { space_id: spaceId, target_id: key, version });
  return { id: key, version };
}

function setAccess(req) {
  const chat = chatFor(req);
  if (!chat.can_set_access) fail(403, '仅空间所有者可修改群内 Agent 权限');
  checkVersion(chat, req.body.version);
  const { spaceId } = req.params;
  const { user_id, agent_id, allowed } = req.body;
  if (typeof allowed !== 'boolean' || typeof user_id !== 'string' || typeof agent_id !== 'string') {
    fail(400, '请指定成员、Agent 和运行权限');
  }
  const target = db.prepare(`SELECT 1 FROM chat_agents a JOIN chat_members p ON a.chat_id=p.chat_id
    JOIN users u ON u.id=p.user_id JOIN resources r ON r.id=a.agent_id
    WHERE a.chat_id=? AND a.agent_id=? AND p.user_id=? AND u.active=1 AND r.deleted_at IS NULL`)
    .get(chat.id, agent_id, user_id);
  if (!target || user_id === req.user.id) fail(403, '请选择群内其他成员与有效 Agent');
  if (allowed) {
    db.prepare('DELETE FROM chat_denials WHERE chat_id=? AND agent_id=? AND user_id=?').run(chat.id, agent_id, user_id);
  } else {
    db.prepare(`INSERT INTO chat_denials(tenant_id,space_id,chat_id,agent_id,user_id) VALUES (?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(req.user.tenant_id, spaceId, chat.id, agent_id, user_id);
  }
  db.prepare('UPDATE chats SET version=version+1 WHERE id=?').run(chat.id);
  audit(req, 'chat.access', { space_id: spaceId, resource_id: agent_id, target_id: user_id,
    detail: chat.id + (allowed ? ' · 继承' : ' · 禁止') });
  return { id: chat.id, version: chat.version + 1 };
}

function page(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > max) fail(400, '分页参数无效');
  return Number(value);
}

// Reading an answer is independent of running its Agent. Check the original
// sources and document revisions anew, caching only within this page snapshot.
function history(req, reader) {
  const limit = page(req.query.limit, 50, 200);
  const before = page(req.query.before, Number.MAX_SAFE_INTEGER);
  return reader.page(before, limit);
}

function detail(req) {
  const chat = chatFor(req);
  const path = space(req);
  const visible = new Map(visibleResources(req.user, path, null, '', 'agent').map(r => [r.id, r]));
  const participants = members(path.space_id, chat.id);
  const denied = db.prepare('SELECT agent_id, user_id FROM chat_denials WHERE chat_id=?').all(chat.id);
  const agents = [];
  for (const { agent_id } of db.prepare('SELECT agent_id FROM chat_agents WHERE chat_id=?').all(chat.id)) {
    const resource = visible.get(agent_id);
    if (!resource) continue;
    const { id, name, version } = resource;
    const { agent } = agentDetails(req.user, path, resource, version);
    const deniedIds = new Set(denied.filter(d => d.agent_id === id).map(d => d.user_id));
    const blocked = !chat.can_set_access && deniedIds.has(req.user.id) ? '群内已禁止调用'
      : !resource.can_run ? '没有运行权限' : !agent ? '尚未配置 Agent' : agent.blocked;
    agents.push({ id, name, version, engine: agent?.engine, can_run: !blocked, blocked,
      sandbox: agent?.sandbox, model: agent?.model, sources_count: agent?.sources_count,
      denied_ids: chat.can_set_access ? participants.filter(m => m.role !== 'owner' && deniedIds.has(m.id)).map(m => m.id) : [] });
  }
  const reader = messagesFor(req, visible);
  if (chat.can_manage) {
    chat.roster_version = rosterVersion(chat, participants, agents.map(a => a.id));
    chat.inactive_count = db.prepare(`SELECT count(*) AS n FROM chat_members m JOIN users u ON m.user_id=u.id
      WHERE m.chat_id=? AND u.active=0`).get(chat.id).n;
  }
  return { ...chat, members: participants, agents, tasks: taskList(req, chat, agents, reader), ...history(req, reader) };
}

async function send(req, res) {
  const body = req.body;
  const agentId = body.agent_id;
  const allowed = agentId == null ? ['content', 'reply_to'] : ['content', 'agent_id', 'version', 'confirm_model', 'model_version',
    'q', 'use_sandbox', 'sandbox_version', 'reply_to', 'include_quote'];
  if (Object.keys(body).some(k => k !== 'chat_version' && !allowed.includes(k))) fail(400, '群聊消息包含不支持的字段');
  if (agentId == null) {
    return res.json(withSession(req, () => {
      const chat = chatFor(req);
      if (body.chat_version !== undefined) checkVersion(chat, body.chat_version);
      const parent = body.reply_to == null ? null : messagesFor(req).requireMessage(body.reply_to);
      return append(req, requiredText(body.content, '消息', 4000), null, false, [], parent);
    }));
  }
  const { chat, config, content, parent } = withSession(req, () => {
    requiredText(agentId, 'Agent');
    const chat = checkAgent(req, agentId);
    if (body.chat_version !== undefined) checkVersion(chat, body.chat_version);
    requireResource(req.user, space(req), agentId);
    if (!Number.isSafeInteger(body.version)) fail(400, '请指定 Agent 版本');
    if (body.use_sandbox && body.q) fail(400, '沙箱任务不能同时检索资料');
    const config = agentConfig(req.user, agentId, body.version);
    if (body.include_quote && (body.include_quote !== true || !body.reply_to || config?.engine !== 'model' || body.use_sandbox)) {
      fail(400, '仅可向问答模型发送明确选中的群消息');
    }
    const parent = body.reply_to == null ? null : messagesFor(req).requireMessage(body.reply_to, body.include_quote);
    const content = requiredText(body.content, '消息', body.use_sandbox && config?.engine === 'local' ? 8000 : 1000);
    return { chat, config, content, parent };
  });
  req.params.id = agentId;
  req.body = { space_id: req.params.spaceId, version: body.version, task: content, confirm_model: body.confirm_model,
    use_sandbox: body.use_sandbox, sandbox_version: body.sandbox_version, model_version: body.model_version,
    q: body.use_sandbox ? undefined : body.q || (config?.engine === 'local' ? content : undefined) };
  const result = await runAgent(req, {
    sessionId: chat.id + ':' + chat.version,
    background: body.include_quote ? [parent.context] : [],
    check: () => {
      checkVersion(checkAgent(req, agentId), chat.version);
      if (parent) messagesFor(req).requireMessage(body.reply_to, body.include_quote);
    },
    finish({ id, answer, references, warnings }) {
      const inputs = captureInputs(references, config);
      append(req, content, id, false, [], parent);
      append(req, [...warnings, answer].join('\n\n'), id, true, inputs, body.include_quote ? parent : null);
    },
  });
  res.json({ id: result.id });
}

export default function registerChats(app) {
  const root = '/api/spaces/:spaceId/chats';
  registerTasks(app, root);
  app.get(root, pollingView(list));
  app.get(root + '/options', pollingView(options));
  app.get(root + '/inbox', pollingView(inbox));
  app.post(root, route(save));
  app.get(root + '/:chatId', pollingView(detail));
  app.put(root + '/:chatId', route(save));
  app.put(root + '/:chatId/access', route(setAccess));
  app.put(root + '/:chatId/leader', route(transferChat));
  app.post(root + '/:chatId/messages', send);
}
