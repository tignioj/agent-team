import { audit, checkVersion, db, fail, id, requiredText, route } from './core.js';
import { activeMember, context, requireResource } from './resource-access.js';
import { agentConfig, executionScope } from './agent-config.js';
import { captureInputs, readableInputs } from './evidence.js';
import { queryTerms, rankPassages } from './retrieval.ts';
import { chunkSize, split } from './indexing.js';
import { readResult } from './tool-config.js';
import { pollingView } from './revalidated-view.js';
import { turnDigest, turnReader } from './conversation-records.js';

function memoryList(user, space_id) {
  const member = activeMember(user, { space_id, shared_id: null });
  if (!member) fail(403, '无权访问此空间');
  return db.prepare(`SELECT id, title, content, scope, version FROM agent_memories
    WHERE tenant_id=? AND space_id=? AND (scope='space' OR user_id=?) ORDER BY scope,title,id`)
    .all(user.tenant_id, space_id, user.id)
    .map(row => ({ ...row, editable: row.scope === 'personal' || member.role === 'owner' }));
}

function changeMemory(req) {
  const { user, body, params: { spaceId: space_id, memoryId } } = req;
  const entries = memoryList(user, space_id);
  const current = entries.find(row => row.id === memoryId);
  const key = memoryId ?? id();
  const scope = memoryId ? current?.scope : body.scope;
  if (memoryId) {
    if (!current?.editable) fail(403, '无权修改这条记忆');
    checkVersion(current, body.version);
  } else {
    if (!['space', 'personal'].includes(scope)) fail(400, '请选择记忆的可见范围');
    if (scope === 'space' && activeMember(user, { space_id, shared_id: null }).role !== 'owner') {
      fail(403, '仅空间所有者可维护空间记忆');
    }
    if (entries.filter(row => row.scope === scope).length >= 50) fail(409, '此范围最多保存 50 条记忆');
  }
  if (req.method === 'DELETE') {
    db.prepare('DELETE FROM agent_memories WHERE id=?').run(key);
  } else {
    const title = requiredText(body.title, '记忆名称', 60);
    const content = requiredText(body.content, '记忆内容', 1000);
    if (current) db.prepare('UPDATE agent_memories SET title=?, content=?, version=version+1 WHERE id=?').run(title, content, key);
    else db.prepare('INSERT INTO agent_memories(id,tenant_id,space_id,user_id,scope,title,content) VALUES (?,?,?,?,?,?,?)')
      .run(key, user.tenant_id, space_id, user.id, scope, title, content);
  }
  audit(req, 'memory.change', { space_id, target_id: key, detail: scope + ' · ' + req.method });
  return { id: key, version: (current?.version ?? 0) + 1 };
}

function scopeFor(req) {
  const path = context(req.method === 'GET' ? req.query : req.body);
  const resource = requireResource(req.user, path, req.params.id);
  if (!resource.can_run) fail(403, '当前身份无法使用此 Agent');
  const config = agentConfig(req.user, resource.id, resource.version);
  if (!config?.sources.length) fail(409, '此 Agent 暂未配置问答能力');
  executionScope(req.user, path, resource, config);
  if (req.method === 'POST') checkVersion(resource, req.body.version);
  return { path, resource, config };
}

function listThreads(user, { path, resource }) {
  return db.prepare(`SELECT id,title,version,updated_at FROM agent_conversations WHERE
    tenant_id=? AND user_id=? AND space_id=? AND shared_id IS ? AND agent_id=? AND agent_version=?
    ORDER BY updated_at DESC,rowid DESC`)
    .all(user.tenant_id, user.id, path.space_id, path.shared_id, resource.id, resource.version);
}

function createThread(req) {
  const scope = scopeFor(req);
  const { user } = req;
  const { path, resource } = scope;
  if (listThreads(user, scope).length >= 50) fail(409, '当前版本最多保存 50 个对话，请先清理旧对话');
  const title = requiredText(req.body.title, '对话名称', 60);
  const key = id();
  db.prepare(`INSERT INTO agent_conversations(id,tenant_id,user_id,space_id,shared_id,agent_id,agent_version,title)
    VALUES (?,?,?,?,?,?,?,?)`).run(key, user.tenant_id, user.id, path.space_id, path.shared_id, resource.id, resource.version, title);
  audit(req, 'conversation.create', { ...path, resource_id: resource.id, version: resource.version, target_id: key });
  return { id: key, title, version: 1, turns: [] };
}

function removeThread(req) {
  // The author may still erase their own data after losing access to the Agent.
  const thread = db.prepare('SELECT * FROM agent_conversations WHERE id=? AND tenant_id=? AND user_id=?')
    .get(req.params.threadId, req.user.tenant_id, req.user.id);
  if (!thread) fail(404, '对话不存在');
  checkVersion(thread, req.body.version);
  db.prepare('DELETE FROM agent_conversations WHERE id=?').run(thread.id);
  audit(req, 'conversation.delete', { space_id: thread.space_id, shared_id: thread.shared_id,
    resource_id: thread.agent_id, version: thread.agent_version, target_id: thread.id });
}

// Only user-authored labels and counters are returned here. An obsolete
// version or membership must neither trap personal data nor restore access
// to any space name, Agent configuration, message, or note body.
function personalRecords(req) {
  const { user } = req;
  const after = req.query.after == null ? '' : requiredText(req.query.after, '游标');
  const rows = db.prepare(`SELECT 'conversation' AS kind,id,title,version,agent_version,updated_at
    FROM agent_conversations WHERE tenant_id=$tenant AND user_id=$actor AND id>$after
    UNION ALL SELECT 'memory',id,title,version,NULL,NULL FROM agent_memories
      WHERE tenant_id=$tenant AND user_id=$actor AND scope='personal' AND id>$after
    ORDER BY id LIMIT 51`).all({ tenant: user.tenant_id, actor: user.id, after });
  return { items: rows.slice(0,50), next: rows.length === 51 ? rows[49].id : null };
}

function eraseNote(req) {
  const row = db.prepare(`SELECT id,space_id,version FROM agent_memories
    WHERE tenant_id=? AND user_id=? AND scope='personal' AND id=?`)
    .get(req.user.tenant_id, req.user.id, req.params.memoryId);
  if (!row) fail(404, '个人记忆不存在');
  checkVersion(row, req.body.version);
  db.prepare('DELETE FROM agent_memories WHERE id=?').run(row.id);
  audit(req, 'memory.change', { space_id: row.space_id, target_id: row.id, detail: '删除个人记忆' });
}

function readThread(user, scope, key, revision) {
  const thread = listThreads(user, scope).find(row => row.id === key);
  if (!thread) fail(404, '对话不存在或不适用于此版本');
  if (revision !== undefined) checkVersion(thread, revision);
  const rows = turnReader(db)(key, thread.version, scope.config.sources, scope.path.shared_id);
  if (!rows) fail(409, '对话记录异常，已暂停读取，请联系管理员核对备份');
  const memories = memoryList(user, scope.path.space_id);
  const cache = new Map();
  let blocked = false;
  // A later answer may paraphrase an earlier one. Protect the whole dependent
  // suffix even if the latest search happened to match a different document.
  const turns = rows.map(({ evidence, ...turn }) => {
    const { inputs, memory_refs, extras, warnings, terms, retrieval } = evidence;
    const references = !blocked && readableInputs(user, scope.path, inputs, cache);
    if (!references || memory_refs.some(ref => !memories.some(m => m.id === ref.id && m.version === ref.version))) {
      blocked = true;
      return { ordinal: turn.ordinal, restricted: true };
    }
    return { ...turn, references: [...references, ...extras], warnings, terms, retrieval };
  });
  return { ...thread, turns, blocked };
}

// Client supplied context is limited to an owned conversation, explicitly
// selected, versioned memories, and one bounded text attachment. It cannot
// supply prior messages or resource authorizations.
export function personalContext(req, auth) {
  const { user, body } = req;
  const { conversation, attachment, memory_refs = [], tool_result } = body;
  if (!Array.isArray(memory_refs) || memory_refs.length > 3 ||
    new Set(memory_refs.map(ref => ref?.id)).size !== memory_refs.length) fail(400, '最多选择 3 条不同记忆');
  if (conversation === undefined && attachment === undefined && tool_result === undefined && !memory_refs.length) return null;
  if (auth.sandbox || auth.output !== 'preview') fail(400, '个人对话、记忆与临时附件只用于问答预览');
  let thread = null;
  if (conversation !== undefined) {
    if (!conversation?.id || !Number.isSafeInteger(conversation.version)) fail(400, '请指定对话与版本');
    thread = readThread(user, auth, conversation.id, conversation.version);
    if (thread.blocked) fail(403, '历史资料或记忆已失效，请新建对话');
    if (thread.version > 40) fail(409, '对话已满 40 轮，请新建对话');
  }
  const documents = [];
  if (tool_result !== undefined) {
    if (conversation || attachment || memory_refs.length) fail(400, '工具结果只能单独用于临时问答');
    documents.push(readResult(user, auth, tool_result));
  }
  if (attachment !== undefined) {
    const name = requiredText(attachment?.name, '附件名称', 120);
    const content = requiredText(attachment?.content, '附件正文', 16384);
    if (!content.isWellFormed() || Buffer.byteLength(content) > 16384) fail(413, '附件正文最多 16 KB');
    documents.push({ name, content, kind: 'attachment' });
  }
  const available = memory_refs.length ? memoryList(user, auth.path.space_id) : [];
  for (const ref of memory_refs) {
    const memory = available.find(row => row.id === ref?.id);
    if (!memory) fail(403, '记忆已删除或无权使用');
    checkVersion(memory, ref.version);
    documents.push({ name: memory.title, content: memory.content, kind: memory.scope });
  }
  const history = thread?.turns.slice(-4).map(t => ({ question: t.question || t.keywords,
    answer: t.answer.slice(0, 1500).toWellFormed() })) ?? [];
  return { thread, documents, history, memory_refs: memory_refs.map(({ id, version }) => ({ id, version })) };
}

export function privateMatches(run, terms) {
  const docs = run.personal?.documents ?? [];
  const matches = [];
  for (const { name, content, kind } of docs) {
    let excerpt = content;
    if (run.config.engine === 'local') {
      const rows = split(content).map(({ body, offset }, i) => ({
        body, offset, name, id: kind, revision: 1, valid_from: 1, chunk: i + 1,
        edges: { before: content.slice(Math.max(0, offset - 2), offset),
          after: content.slice(offset + body.length, offset + body.length + 2) },
      }));
      const hit = terms.flatMap(q => rankPassages(rows, q, run.config.search_mode === 'hybrid' ? queryTerms(q) : [], chunkSize))[0];
      if (!hit) continue;
      excerpt = hit.snippet;
    }
    matches.push({ extra: kind, hit: { name }, excerpt });
  }
  return matches;
}

export function saveTurn(run, result) {
  const thread = run.personal?.thread;
  if (!thread) return;
  const evidence = {
    inputs: captureInputs(result.references.filter(ref => !ref.extra), run.config),
    memory_refs: run.personal.memory_refs,
    extras: result.references.filter(ref => ref.extra),
    warnings: result.warnings, terms: run.terms ?? [run.q], retrieval: result.retrieval,
  };
  const turn = { conversation_id: thread.id, ordinal: thread.version, run_id: run.key,
    question: run.task, keywords: run.q ?? '', answer: result.answer, evidence: JSON.stringify(evidence) };
  db.prepare(`INSERT INTO conversation_turns(conversation_id,ordinal,run_id,question,keywords,answer,evidence,turn_digest)
    VALUES ($conversation_id,$ordinal,$run_id,$question,$keywords,$answer,$evidence,$turn_digest)`)
    .run({ ...turn, turn_digest: turnDigest(turn) });
  const changed = db.prepare(`UPDATE agent_conversations SET version=version+1, updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND version=?`).run(thread.id, thread.version);
  if (!changed.changes) fail(409, '对话已更新，请刷新后再发送');
  result.conversation = { id: thread.id, version: thread.version + 1 };
}

export default function registerConversations(app) {
  const root = '/api/resources/:id/conversations';
  app.get(root, pollingView(req => listThreads(req.user, scopeFor(req))));
  app.post(root, route(createThread));
  app.get(root + '/:threadId', pollingView(req => readThread(req.user, scopeFor(req), req.params.threadId)));
  app.delete('/api/conversations/:threadId', route(removeThread));
  app.get('/api/me/agent-data', route(personalRecords));
  app.delete('/api/me/agent-memories/:memoryId', route(eraseNote));
  const memories = '/api/spaces/:spaceId/agent-memories';
  app.get(memories, pollingView(req => memoryList(req.user, req.params.spaceId)));
  app.post(memories, route(changeMemory));
  app.put(memories + '/:memoryId', route(changeMemory));
  app.delete(memories + '/:memoryId', route(changeMemory));
}
