import { audit, checkVersion, db, fail } from './core.js';
import { activeMember } from './resource-access.js';

export function space(req, edit = false) {
  const path = { space_id: req.params.spaceId, shared_id: null };
  const member = activeMember(req.user, path);
  if (!member || (edit && member.role === 'viewer')) fail(403, '没有此空间的群聊权限');
  return path;
}

export function chatFor(req) {
  const { user, params } = req;
  const row = db.prepare(`SELECT c.id, c.name, c.version, c.creator_id, m.role
    FROM chats c JOIN chat_members p ON c.id=p.chat_id
    JOIN members m ON m.space_id=c.space_id AND m.user_id=p.user_id
    WHERE c.tenant_id=? AND c.space_id=? AND c.id=? AND p.user_id=?`)
    .get(user.tenant_id, params.spaceId, params.chatId, user.id);
  if (!row) fail(403, '仅群聊成员可访问');
  const leader = db.prepare(`SELECT p.user_id FROM chat_members p JOIN users u ON u.id=p.user_id AND u.active=1
    JOIN members m ON m.space_id=p.space_id AND m.user_id=p.user_id
    WHERE p.chat_id=? AND m.role<>'viewer' ORDER BY p.user_id=? DESC, m.role='owner' DESC,
      m.role='admin' DESC, p.rowid LIMIT 1`).get(row.id, row.creator_id)?.user_id;
  return { id: row.id, name: row.name, version: row.version,
    creator_id: leader === row.creator_id ? leader : null, can_task: row.role !== 'viewer',
    can_claim: leader !== row.creator_id && leader === user.id,
    can_manage: row.role === 'owner' || (row.creator_id === user.id && row.role !== 'viewer'),
    can_set_access: row.role === 'owner' };
}

export function members(spaceId, chatId = null) {
  return db.prepare(`SELECT u.id, u.name, u.email, m.role FROM members m JOIN users u ON u.id=m.user_id
    WHERE m.space_id=? AND u.active=1 AND (? IS NULL OR EXISTS (
      SELECT 1 FROM chat_members p WHERE p.chat_id=? AND p.user_id=m.user_id))
    ORDER BY m.role='owner' DESC, u.name`).all(spaceId, chatId, chatId);
}

export function append(req, content, runId = null, reply = false, inputs = [], parent = null) {
  const { params: { spaceId, chatId }, user } = req;
  const result = db.prepare(`INSERT INTO chat_messages(tenant_id,space_id,chat_id,user_id,content,run_id,use_sandbox,reply,inputs,reply_to,lineage)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(user.tenant_id, spaceId, chatId, user.id, content, runId,
    Number(!!runId && !!req.body.use_sandbox), Number(reply), JSON.stringify(inputs), parent?.message.id ?? null, JSON.stringify(parent?.guard ?? {}));
  db.prepare("UPDATE chats SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(chatId);
  audit(reply ? { user, executor: 'worker' } : req, 'chat.message', {
    space_id: spaceId, target_id: chatId, resource_id: req.params.id,
  });
  return { id: result.lastInsertRowid };
}

export function checkAgent(req, agentId) {
  const chat = chatFor(req);
  const row = db.prepare(`SELECT d.user_id AS denied FROM chat_agents a
    LEFT JOIN chat_denials d ON d.chat_id=a.chat_id AND d.agent_id=a.agent_id AND d.user_id=?
    WHERE a.chat_id=? AND a.agent_id=?`).get(req.user.id, chat.id, agentId);
  if (!row || (!chat.can_set_access && row.denied)) fail(403, '无权在本群调用此 Agent');
  return chat;
}

// Only an existing, active, non-viewer member of this group can take over.
// No space-wide back door to read or join private groups.
export function transferChat(req) {
  const chat = chatFor(req);
  checkVersion(chat, req.body.version);
  const key = req.body.user_id;
  if (!chat.can_manage && (!chat.can_claim || key !== req.user.id)) fail(403, '没有群主交接权限');
  const eligible = members(req.params.spaceId, chat.id).some(m => m.id === key && m.role !== 'viewer');
  if (!eligible || key === chat.creator_id) fail(400, '请选择群内其他有管理资格的成员');
  db.prepare('UPDATE chats SET creator_id=?, version=version+1, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(key, chat.id);
  audit(req, 'chat.transfer', { space_id: req.params.spaceId, target_id: key, detail: chat.id });
  return { id: chat.id, version: chat.version + 1 };
}
