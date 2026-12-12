import { audit, checkVersion, db, digest, fail, id, requiredText, route } from './core.js';
import { context, readVersion, recordVersion, requestedVersion, requireResource } from './resource-access.js';
import { chunkSize, maxQueryLength } from './indexing.js';
import { getDocument, listDocuments, visible } from './document-access.js';

function access(req, action) {
  const reading = req.method === 'GET' || req.method === 'HEAD';
  const input = reading ? req.query : req.body;
  const path = context(input);
  const resource = requireResource(req.user, path, req.params.id);
  if (resource.kind !== 'kb') fail(400, '请选择知识库');
  if (action && !resource[action]) fail(403, '没有执行此文档操作的权限');
  if (!reading) checkVersion(resource, input.version);
  const version = reading ? requestedVersion(path, resource, input) : resource.version;
  if (version > resource.version && !path.shared_id) fail(404, '知识库版本不存在');
  const params = { tenant: req.user.tenant_id, resource: resource.id, version, shared: Number(!!path.shared_id) };
  const event = { ...path, resource_id: resource.id, version };
  return { path, resource, params, event };
}

function validateDocument(body, previous, canManage) {
  const name = requiredText(body.name, '文档名称', 120);
  if (!name.isWellFormed() || /[\\/\u0000-\u001f\u007f]/.test(name) || !/^.+\.(txt|md|markdown)$/i.test(name)) {
    fail(400, '请使用有效的 TXT 或 Markdown 文件名');
  }
  const { content } = body;
  if (typeof content !== 'string' || !content.trim() || !content.isWellFormed() || /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(content)) {
    fail(400, '请上传非空的 UTF-8 文本文档');
  }
  if (Buffer.byteLength(content) > 512 * 1024) fail(413, '每份文档最大为 512 KB');
  const originalScope = previous?.scope ?? 'shared';
  const scope = body.scope ?? originalScope;
  if (!['local', 'shared'].includes(scope)) fail(400, '文档可见范围无效');
  if (!canManage && scope !== originalScope) fail(403, '仅知识库所有者能修改文档可见范围');
  return { name, content, scope };
}

function insertRevision(req, resource, author, version, docId, previous, { name, content, scope }) {
  const hash = digest(content);
  const tenant = author.tenant_id;
  const duplicate = db.prepare(`SELECT 1 FROM document_versions
    WHERE tenant_id = ? AND resource_id = ? AND valid_until IS NULL
      AND (digest = ? OR name = ? COLLATE NOCASE) AND document_id <> ? LIMIT 1`)
    .get(tenant, resource.id, hash, name, docId);
  if (duplicate) fail(409, '当前版本已存在同名或内容相同的文档');
  db.prepare(`INSERT INTO document_versions (tenant_id, resource_id, document_id, revision,
    valid_from, scope, name, content, size, digest, author_id, index_user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(tenant, resource.id, docId, (previous?.revision ?? 0) + 1, version, scope, name, content,
      Buffer.byteLength(content), hash, author.id, req.user.id);
}

// Replace one authoritative source snapshot atomically. Close all changed
// revisions first so a batch may swap document names without a false conflict.
export function syncDocuments(req, resource, connection, records) {
  const { tenant_id: tenant } = req.user;
  const old = new Map(db.prepare(`SELECT i.source_hash, i.document_id, d.name, d.digest, d.revision, d.scope
    FROM imported_documents i JOIN document_versions d ON d.document_id = i.document_id
    WHERE i.tenant_id = ? AND i.resource_id = ? AND i.connection_id = ?
      AND i.retired = 0 AND d.valid_until IS NULL`).all(tenant, resource.id, connection.id)
    .map(row => [row.source_hash, row]));
  const next = new Map();
  for (const record of records) {
    const key = digest(requiredText(record?.id, '来源记录标识', 2048));
    if (next.has(key)) fail(400, '数据源包含重复记录标识');
    const scope = connection.share && record.scope !== 'local' ? 'shared' : 'local';
    if (record.scope !== undefined && !['shared', 'local'].includes(record.scope)) fail(400, '上游可见范围无效');
    const doc = validateDocument({ ...record, scope }, null, true);
    next.set(key, doc);
  }
  const changed = new Set([...old.keys(), ...next.keys()]);
  for (const [key, doc] of next) {
    const prior = old.get(key);
    if (prior?.name === doc.name && prior.scope === doc.scope && prior.digest === digest(doc.content)) {
      changed.delete(key);
    }
  }
  if (!changed.size) return { version: resource.version, changed: 0 };
  const version = resource.version + 1;
  recordVersion(req.user, resource.id, version, readVersion(req.user, resource.id, resource.version));
  for (const key of changed) {
    const prior = old.get(key);
    if (!prior) continue;
    db.prepare(`UPDATE document_versions SET valid_until = ?
      WHERE tenant_id = ? AND resource_id = ? AND document_id = ? AND valid_until IS NULL`)
      .run(version, tenant, resource.id, prior.document_id);
    if (!next.has(key)) {
      db.prepare('UPDATE imported_documents SET retired = 1 WHERE document_id = ?').run(prior.document_id);
    }
  }
  for (const key of changed) {
    if (!next.has(key)) continue;
    const prior = old.get(key);
    const docId = prior?.document_id ?? id();
    if (!prior) {
      db.prepare(`INSERT INTO imported_documents (document_id, tenant_id, resource_id, connection_id, source_hash)
        VALUES (?, ?, ?, ?, ?)`).run(docId, tenant, resource.id, connection.id, key);
    }
    insertRevision(req, resource, req.user, version, docId, prior, next.get(key));
  }
  return { version, changed: changed.size };
}

function applyChange(req, resource, author, operation, docId, previous, change) {
  const { tenant_id: tenant } = author;
  const { name, content, scope } = change;
  const version = resource.version + 1;
  if (operation !== 'remove' && previous && previous.name === name && previous.scope === scope && previous.content === content) {
    fail(409, '文档没有变化');
  }
  recordVersion(author, resource.id, version, readVersion(author, resource.id, resource.version));
  if (previous) {
    db.prepare(`UPDATE document_versions SET valid_until = ?
      WHERE tenant_id = ? AND resource_id = ? AND document_id = ? AND valid_until IS NULL`)
      .run(version, tenant, resource.id, docId);
  }
  if (previous?.scope === 'shared' && scope === 'local') {
    db.prepare(`UPDATE drafts SET status = 'cancelled', version = version + 1
      WHERE tenant_id = ? AND resource_id = ? AND status = 'pending'
        AND id IN (SELECT draft_id FROM document_drafts WHERE document_id = ?)`).run(tenant, resource.id, docId);
  }
  if (operation !== 'remove') {
    insertRevision(req, resource, author, version, docId, previous, change);
  }
  audit(req, 'document.' + operation, {
    space_id: resource.space_id, resource_id: resource.id, version, target_id: docId,
    detail: scope === 'local' ? '仅本空间' : '跟随知识库授权',
  });
  return { id: docId, version };
}

function mutate(req, operation) {
  const { resource, path, params, event } = access(req, 'can_write');
  const docId = operation === 'create' ? id() : req.params.docId;
  if (operation !== 'create' && !resource.can_read) fail(403, '修改文档需要原文访问权限');
  const previous = operation === 'create' ? null : getDocument(params, docId, true);
  if (previous?.imported) fail(403, '同步文档由数据源管理，请在来源系统修改');
  const change = operation === 'remove' ? { name: previous.name, scope: previous.scope, content: '' }
    : validateDocument(req.body, previous, resource.can_manage);
  if (!path.shared_id) return applyChange(req, resource, req.user, operation, docId, previous, change);

  // Shared changes are proposals only. Duplicate checks run in the source space
  // at approval time so they cannot reveal private or unpublished content.
  const draftId = id();
  db.prepare(`INSERT INTO drafts (id, tenant_id, resource_id, base_version, content, author_id, space_id, shared_id, grant_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(draftId, req.user.tenant_id, resource.id, resource.version,
    change.content, req.user.id, path.space_id, path.shared_id, resource.grant_id);
  db.prepare('INSERT INTO document_drafts (draft_id, operation, document_id, name) VALUES (?, ?, ?, ?)')
    .run(draftId, operation, docId, change.name);
  audit(req, 'document.submit', { ...event, target_id: draftId });
  return { id: draftId, status: 'pending' };
}

// Called inside the existing review transaction after rechecking the reviewer,
// author, original grant and both the local and shared base versions.
export function applyDocumentDraft(req, draft, document, current, resource) {
  const { operation, document_id: docId, name } = document;
  const author = { id: draft.author_id, tenant_id: draft.tenant_id };
  if (operation !== 'create' && !current.can_read) fail(403, '提交者已失去原文访问权限');
  const previous = operation === 'create' ? null : getDocument({
    tenant: draft.tenant_id, resource: resource.id, version: draft.base_version, shared: 1,
  }, docId, true);
  applyChange(req, resource, author, operation, docId, previous, { name, content: draft.content, scope: 'shared' });
}

export function search(req) {
  const { params, event } = access(req, 'can_search');
  const q = requiredText(req.query.q, '检索关键词', maxQueryLength);
  if (!q.isWellFormed()) fail(400, '检索关键词无效');
  // FTS5 trigram indexes literal phrases of three or more code points.
  // Short Chinese terms use a literal scan of authorized chunks only.
  const useIndex = Array.from(q).length >= 3;
  const filter = useIndex ? 'AND c.id IN (SELECT rowid FROM document_search WHERE document_search MATCH $phrase)' : '';
  const bindings = { ...params, q };
  if (useIndex) bindings.phrase = '"' + q.replaceAll('"', '""') + '"';
  const rows = db.prepare(`SELECT d.document_id AS id, d.name, d.revision,
      c.ordinal AS chunk, c.offset, c.body
    FROM document_versions d JOIN document_chunks c ON c.version_id = d.id
    WHERE ${visible} AND d.status = 'ready' ${filter} AND instr(lower(c.body), lower($q)) > 0
    ORDER BY d.valid_from DESC, c.ordinal LIMIT 100`).all(bindings);
  // Mirror SQLite lower() without changing UTF-16 offsets for non-ASCII text.
  const fold = s => s.replace(/[A-Z]/g, c => c.toLowerCase());
  const needle = fold(q);
  const results = [];
  for (const { body, offset, ...hit } of rows) {
    const at = fold(body).indexOf(needle);
    if (at < 0 || at >= chunkSize) continue;
    let start = Math.max(0, at - 65);
    let end = Math.min(body.length, at + q.length + 85);
    if (/[\uDC00-\uDFFF]/.test(body[start])) start--;
    if (/[\uDC00-\uDFFF]/.test(body[end])) end++;
    const snippet = (start ? '…' : '') + body.slice(start, end) + (end < body.length ? '…' : '');
    results.push({ ...hit, offset: offset + at, snippet });
    if (results.length === 30) break;
  }
  audit(req, 'document.search', event);
  return { results, version: params.version };
}

export default function registerKnowledge(app) {
  const root = '/api/resources/:id/documents';
  app.get(root, route(req => {
    const { params, event } = access(req);
    const documents = listDocuments(params);
    audit(req, 'document.list', event);
    return { documents, version: params.version };
  }));
  app.get(root + '/search', route(search));
  app.get(root + '/:docId', route(req => {
    const { params, event } = access(req, 'can_read');
    const doc = getDocument(params, req.params.docId, true);
    audit(req, 'document.read', { ...event, target_id: doc.id });
    return doc;
  }));
  app.get(root + '/:docId/download', route(req => {
    const { params, event } = access(req, 'can_download');
    const doc = getDocument(params, req.params.docId, true);
    audit(req, 'document.download', { ...event, target_id: doc.id });
    return { fileName: doc.name, fileContent: doc.content };
  }));
  app.post(root, route(req => mutate(req, 'create')));
  app.put(root + '/:docId', route(req => mutate(req, 'update')));
  app.delete(root + '/:docId', route(req => mutate(req, 'remove')));
  app.post(root + '/:docId/retry', route(req => {
    const { params, path, event } = access(req, 'can_write');
    if (path.shared_id) fail(403, '请在来源空间重试');
    const doc = getDocument(params, req.params.docId);
    if (doc.status !== 'failed') fail(409, '只有索引失败的文档可以重试');
    db.prepare(`UPDATE document_versions SET status = 'queued', error = NULL, index_user_id = ?
      WHERE tenant_id = ? AND resource_id = ? AND document_id = ? AND revision = ?`)
      .run(req.user.id, params.tenant, params.resource, doc.id, doc.revision);
    audit(req, 'document.retry', { ...event, target_id: doc.id });
    return { id: doc.id, version: params.version, status: 'queued' };
  }));
}
