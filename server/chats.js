import { audit, checkVersion, db, fail, id, requiredText, route, withSession } from './core.js';
import { activeMember, requireResource, visibleResources } from './resource-access.js';
import { agentConfig, agentDetails, resolveSource } from './agent-config.js';
import { getDocument } from './document-access.js';
import { runAgent } from './agents.js';

function space(req, edit = false) {
  const path = { space_id: req.params.spaceId, shared_id: null };
  const member = activeMember(req.user, path);
  if (!member || (edit && member.role === 'viewer')) fail(403, '没有此空间的群聊权限');
  return path;
}

function chatFor(req) {
  const { user, params } = req;
  const row = db.prepare(`SELECT c.id, c.name, c.version, c.creator_id, m.role
    FROM chats c JOIN chat_members p ON c.id=p.chat_id
    JOIN members m ON m.space_id=c.space_id AND m.user_id=p.user_id
    WHERE c.tenant_id=? AND c.space_id=? AND c.id=? AND p.user_id=?`)
    .get(user.tenant_id, params.spaceId, params.chatId, user.id);
  if (!row) fail(403, '仅群聊成员可访问');
  return { id: row.id, name: row.name, version: row.version,
    can_manage: row.role === 'owner' || (row.creator_id === user.id && row.role !== 'viewer'),
    can_set_access: row.role === 'owner' };
}

function members(spaceId, chatId = null) {
  return db.prepare(`SELECT u.id, u.name, u.email, m.role FROM members m JOIN users u ON u.id=m.user_id
    WHERE m.space_id=? AND u.active=1 AND (? IS NULL OR EXISTS (
      SELECT 1 FROM chat_members p WHERE p.chat_id=? AND p.user_id=m.user_id))
    ORDER BY m.role='owner' DESC, u.name`).all(spaceId, chatId, chatId);
}

function list(req) {
  const { space_id } = space(req);
  return db.prepare(`SELECT c.id, c.name, c.updated_at,
    (SELECT count(*) FROM chat_members p JOIN users u ON u.id=p.user_id AND u.active=1
      WHERE p.chat_id=c.id) AS member_count,
    (SELECT count(*) FROM chat_agents a JOIN resources r ON r.id=a.agent_id AND r.deleted_at IS NULL
      LEFT JOIN resource_acl acl ON acl.resource_id=r.id AND acl.user_id=me.user_id
      WHERE a.chat_id=c.id AND (s.owner_id=me.user_id OR coalesce(acl.access,'inherit')<>'none')) AS agent_count
    FROM chat_members me JOIN chats c ON c.id=me.chat_id JOIN spaces s ON s.id=c.space_id
    WHERE me.tenant_id=? AND me.space_id=? AND me.user_id=? ORDER BY c.updated_at DESC, c.rowid DESC`)
    .all(req.user.tenant_id, space_id, req.user.id);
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
  const { member_ids = [], agent_ids = [] } = body;
  validateIds(member_ids, available.members);
  validateIds(agent_ids, available.agents);
  const key = current?.id ?? id();
  const scope = [user.tenant_id, spaceId, key];
  if (current) {
    db.prepare(`UPDATE chats SET name=?, version=version+1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id=?`).run(name, key);
    db.prepare('DELETE FROM chat_members WHERE chat_id=?').run(key);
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
function history(req, path, visible) {
  const limit = page(req.query.limit, 50, 200);
  const before = page(req.query.before, Number.MAX_SAFE_INTEGER);
  const rows = db.prepare(`SELECT m.id, m.user_id, u.name, m.content, m.created_at, m.reply, m.use_sandbox,
    m.inputs, r.agent_id FROM chat_messages m JOIN users u ON u.id=m.user_id
    LEFT JOIN agent_runs r ON r.id=m.run_id
    WHERE m.chat_id=? AND m.id<? ORDER BY m.id DESC LIMIT ?`).all(req.params.chatId, before, limit + 1);
  const cache = new Map();
  function readable(input) {
    const key = JSON.stringify(input);
    if (!cache.has(key)) {
      try {
        const source = resolveSource(req.user, path, input);
        const doc = getDocument({ tenant: req.user.tenant_id, resource: source.id, version: source.version,
          shared: Number(!!source.path.shared_id) }, input.document_id);
        cache.set(key, doc.revision === input.revision);
      } catch (error) {
        if (![403, 404].includes(error.status)) throw error;
        cache.set(key, false);
      }
    }
    return cache.get(key);
  }
  const messages = rows.slice(0, limit).reverse().map(({ agent_id, inputs, reply, use_sandbox, ...row }) => {
    const agent = visible.get(agent_id);
    const restricted = !!reply && (!agent || !JSON.parse(inputs).every(readable));
    return { ...row, use_sandbox: !!use_sandbox, restricted, content: restricted ? '' : row.content,
      name: reply ? agent?.name ?? 'Agent' : row.name, agent_id: reply && agent ? agent.id : null,
      target_name: !reply && agent_id ? agent?.name ?? 'Agent' : null };
  });
  return { messages, more: rows.length > limit };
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
      sandbox: agent?.sandbox, sources_count: agent?.sources_count,
      denied_ids: chat.can_set_access ? participants.filter(m => m.role !== 'owner' && deniedIds.has(m.id)).map(m => m.id) : [] });
  }
  return { ...chat, members: participants, agents, ...history(req, path, visible) };
}

function append(req, content, runId = null, reply = false, inputs = []) {
  const { params: { spaceId, chatId }, user } = req;
  const result = db.prepare(`INSERT INTO chat_messages(tenant_id,space_id,chat_id,user_id,content,run_id,use_sandbox,reply,inputs)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(user.tenant_id, spaceId, chatId, user.id, content, runId,
    Number(!!req.body.use_sandbox), Number(reply), JSON.stringify(inputs));
  db.prepare("UPDATE chats SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(chatId);
  audit(reply ? { user, executor: 'worker' } : req, 'chat.message', {
    space_id: spaceId, target_id: chatId, resource_id: req.params.id,
  });
  return { id: result.lastInsertRowid };
}

function checkAgent(req, agentId) {
  const chat = chatFor(req);
  const row = db.prepare(`SELECT d.user_id AS denied FROM chat_agents a
    LEFT JOIN chat_denials d ON d.chat_id=a.chat_id AND d.agent_id=a.agent_id AND d.user_id=?
    WHERE a.chat_id=? AND a.agent_id=?`).get(req.user.id, chat.id, agentId);
  if (!row || (!chat.can_set_access && row.denied)) fail(403, '无权在本群调用此 Agent');
  return chat;
}

async function send(req, res) {
  const body = req.body;
  const agentId = body.agent_id;
  const allowed = agentId == null ? ['content'] : ['content', 'agent_id', 'version', 'confirm_model', 'q', 'use_sandbox', 'sandbox_version'];
  if (Object.keys(body).some(k => !allowed.includes(k))) fail(400, '群聊消息包含不支持的字段');
  if (agentId == null) {
    return res.json(withSession(req, () => {
      chatFor(req);
      return append(req, requiredText(body.content, '消息', 4000));
    }));
  }
  const { chat, config, content } = withSession(req, () => {
    requiredText(agentId, 'Agent');
    const chat = checkAgent(req, agentId);
    requireResource(req.user, space(req), agentId);
    if (!Number.isSafeInteger(body.version)) fail(400, '请指定 Agent 版本');
    if (body.use_sandbox && body.q) fail(400, '沙箱任务不能同时检索资料');
    const config = agentConfig(req.user, agentId, body.version);
    const content = requiredText(body.content, '消息', body.use_sandbox && config?.engine === 'local' ? 8000 : 1000);
    return { chat, config, content };
  });
  req.params.id = agentId;
  req.body = { space_id: req.params.spaceId, version: body.version, task: content, confirm_model: body.confirm_model,
    use_sandbox: body.use_sandbox, sandbox_version: body.sandbox_version,
    q: body.use_sandbox ? undefined : body.q || (config?.engine === 'local' ? content : undefined) };
  const result = await runAgent(req, {
    sessionId: chat.id + ':' + chat.version,
    check: () => checkVersion(checkAgent(req, agentId), chat.version),
    finish({ id, answer, references }) {
      const inputs = references.map(({ kb_id, document_id, revision }) => {
        const { version, mode, shared_id } = config.sources.find(s => s.id === kb_id);
        return { id: kb_id, version, mode, shared_id, document_id, revision };
      });
      append(req, content, id);
      append(req, answer, id, true, inputs);
    },
  });
  res.json({ id: result.id });
}

export default function registerChats(app) {
  const root = '/api/spaces/:spaceId/chats';
  app.get(root, route(list));
  app.get(root + '/options', route(options));
  app.post(root, route(save));
  app.get(root + '/:chatId', route(detail));
  app.put(root + '/:chatId', route(save));
  app.put(root + '/:chatId/access', route(setAccess));
  app.post(root + '/:chatId/messages', send);
}
