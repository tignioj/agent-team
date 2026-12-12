import { db, fail } from './core.js';
import { visibleResources } from './resource-access.js';
import { agentLimits, policy, resolveSource } from './agent-config.js';
import { readableInputs } from './evidence.js';
import { space } from './chat-access.js';
import { inspectMessage, provenanceFields } from './message-integrity.ts';

const metadata = provenanceFields + ', m.lineage, m.reply_to';
const select = `SELECT ${metadata}, m.user_id, u.name, m.content, m.created_at FROM chat_messages m
  JOIN users u ON u.id=m.user_id LEFT JOIN agent_runs r ON r.id=m.run_id WHERE m.chat_id=?`;

// Only call after chatFor has authorized membership. Cache for one SQLite
// snapshot. Quoting stores a pointer, never a permanent copy of a reply.
export function messagesFor(req, visible) {
  const path = space(req);
  const { chatId } = req.params;
  const { user } = req;
  // Point lookups (including assignment checks) rarely need a full Agent
  // directory. Room history can pass its already loaded visibility map.
  if (!visible) {
    const cache = new Map();
    function get(id) {
      if (!id) return undefined;
      if (!cache.has(id)) cache.set(id, visibleResources(user, path, id, '', 'agent')?.[0]);
      return cache.get(id);
    }
    visible = { get, has: id => !!get(id) };
  }
  const evidence = new Map(), rows = new Map(), checked = new Map();
  const find = db.prepare(select + ' AND m.id=?');
  const ancestor = db.prepare(`SELECT ${metadata} FROM chat_messages m
    LEFT JOIN agent_runs r ON r.id=m.run_id WHERE m.chat_id=? AND m.id=?`);
  // Verify each ancestor at most once per snapshot. Ordinary quotes can
  // nest indefinitely, so never recurse or copy their text into the stack.
  function inspect(row) {
    const pending = [];
    let current = row;
    while (current && !checked.has(current.id)) {
      pending.push(current);
      const parent = current.reply_to;
      if (!parent || parent >= current.id || checked.has(parent)) break;
      current = ancestor.get(chatId, parent);
    }
    while (pending.length) {
      const item = pending.pop();
      checked.set(item.id, inspectMessage(item, checked.get(item.reply_to)?.guard));
    }
    return checked.get(row.id);
  }
  function read(row) {
    if (rows.has(row.id)) return rows.get(row.id);
    const { id, user_id, created_at, agent_id, agent_version, reply, use_sandbox, run_id, reply_to, engine } = row;
    const info = inspect(row);
    if (!info) {
      const record = { message: { id, user_id, created_at, content: '', name: '群消息', restricted: true, invalid: true } };
      rows.set(id, record);
      return record;
    }
    const agent = visible.get(agent_id);
    const { direct, prior: { agents, inputs: prior }, guard } = info;
    const references = readableInputs(user, path, direct, evidence);
    const upstream = readableInputs(user, path, prior, evidence);
    const restricted = !!(reply && !agent) || !references || !upstream || agents.some(id => !visible.has(id));
    const message = { id, user_id, created_at, use_sandbox: !!use_sandbox, restricted, content: restricted ? '' : row.content,
      ...(!restricted && references.length && { references }),
      ...(!restricted && reply && !use_sandbox && engine === 'model' && { model: true }),
      ...(!restricted && upstream.length && { upstream }),
      name: reply ? agent?.name ?? 'Agent' : row.name, agent_id: reply && agent ? agent.id : null,
      target_name: !reply && agent_id ? agent?.name ?? 'Agent' : null };
    const record = { message, guard, direct, prior, reply_to, run_id, agent_version,
      context: { author: message.name, content: message.content.slice(0, 4000).toWellFormed() } };
    rows.set(row.id, record);
    return record;
  }
  function get(id) {
    if (!Number.isSafeInteger(id) || id < 1) fail(400, '请选择有效消息');
    const row = rows.get(id) ?? find.get(chatId, id);
    if (!row) fail(404, '群消息不存在');
    return row.message ? row : read(row);
  }
  function requireMessage(id, forModel = false) {
    const record = get(id);
    if (record.message.restricted) fail(403, '无法访问引用的群消息或其来源');
    const { inputs, agents } = record.guard;
    if (inputs.length > 72 || agents.length > 12) fail(409, '引用链过长，请从原始提问开始');
    if (forModel && (record.message.use_sandbox ||
      agents.some(key => !agentLimits(user.tenant_id, key).allow_model) ||
      inputs.some(input => !policy(user.tenant_id, resolveSource(user, path, input).space).allow_model))) {
      fail(403, '引用资料未允许发送至模型');
    }
    return record;
  }
  function page(before, limit) {
    const list = db.prepare(select + ' AND m.id<? ORDER BY m.id DESC LIMIT ?').all(chatId, before, limit + 1);
    const messages = list.slice(0, limit).reverse().map(row => {
      const { message, reply_to } = read(row);
      if (!reply_to || message.restricted) return message;
      const quote = get(reply_to).message;
      return { ...message, quote: quote.restricted ? { restricted: true } :
        { id: quote.id, name: quote.name, content: quote.content.slice(0, 140).toWellFormed() } };
    });
    return { messages, more: list.length > limit };
  }
  return { get, requireMessage, page };
}
