import { audit, checkVersion, db, fail, id, requiredText, route } from './core.js';
import { context, draftUnread, draftVisible, readVersion, requireResource } from './resource-access.js';
import { getDocument } from './document-access.js';

function shape({ operation, name, document_id, ...draft }) {
  return operation ? { ...draft, document: { operation, name, document_id } } : draft;
}

export function draftQueue(user, path, resource) {
  const drafts = db.prepare(`
    SELECT d.id, d.content, u.name AS author_name, d.status, d.base_version, d.shared_id,
      d.version, d.created_at, s.name AS space_name, dd.operation, dd.name, dd.document_id
    FROM drafts d JOIN users u ON u.id=d.author_id JOIN spaces s ON s.id=d.space_id
    JOIN resource_versions v ON v.tenant_id=d.tenant_id AND v.resource_id=d.resource_id AND v.version=?
    LEFT JOIN document_drafts dd ON dd.draft_id=d.id
    WHERE d.tenant_id=? AND d.resource_id=? AND d.status='pending'
      AND ((? AND (dd.draft_id IS NULL OR ?)) OR
        (d.author_id=? AND d.space_id=? AND d.grant_id=? AND (? OR dd.operation IS NULL OR dd.operation='create')
         AND ${draftVisible}))
    ORDER BY d.created_at DESC, d.rowid DESC
  `).all(resource.version, user.tenant_id, resource.id, Number(resource.can_review), Number(resource.can_read),
    user.id, path.space_id, resource.grant_id, Number(resource.can_read)).map(shape);
  return { drafts, ...(path.shared_id && { draft_history: inbox(user, path, resource) }) };
}

// The inbox never includes an unpublished version's text. Fetch a comparison
// separately, after rechecking the current grant and the specific document.
function inbox(user, path, resource) {
  return db.prepare(`
    SELECT d.id, d.status, d.version, d.base_version, d.resolved_at, d.result_version, d.resolution_note,
      dd.operation, dd.name, dd.document_id, (${draftUnread}) AS unread,
      EXISTS(SELECT 1 FROM drafts next WHERE next.supersedes=d.id) AS replaced
    FROM drafts d JOIN resource_versions v ON v.resource_id=d.resource_id AND v.version=? AND v.tenant_id=d.tenant_id
    LEFT JOIN document_drafts dd ON dd.draft_id=d.id
    WHERE d.tenant_id=? AND d.resource_id=? AND d.author_id=? AND d.space_id=? AND d.grant_id=?
      AND d.resolved_at IS NOT NULL AND (? OR dd.operation IS NULL OR dd.operation='create')
      AND ${draftVisible}
    ORDER BY unread DESC, d.resolved_at DESC, d.rowid DESC LIMIT 30
  `).all(resource.version, user.tenant_id, resource.id, user.id, path.space_id, resource.grant_id,
    Number(resource.can_read)).map(shape);
}

function proposal(user, path, resource, draftId) {
  const row = db.prepare(`
    SELECT d.id, d.content, d.version, d.status, d.base_version, dd.operation, dd.name, dd.document_id
    FROM drafts d LEFT JOIN document_drafts dd ON dd.draft_id=d.id
    JOIN resource_versions v ON v.tenant_id=d.tenant_id AND v.resource_id=d.resource_id AND v.version=?
    WHERE d.tenant_id=? AND d.resource_id=? AND d.id=?
      AND ((? AND d.status='pending' AND (dd.draft_id IS NULL OR ?))
        OR (d.author_id=? AND d.space_id=? AND d.grant_id=? AND d.status IN ('pending','rejected')
          AND (? OR dd.operation IS NULL OR dd.operation='create') AND ${draftVisible}
          AND NOT EXISTS(SELECT 1 FROM drafts next WHERE next.supersedes=d.id)))
  `).get(resource.version, user.tenant_id, resource.id, draftId, Number(resource.can_review), Number(resource.can_read),
    user.id, path.space_id, resource.grant_id, Number(resource.can_read));
  if (!row) fail(404, '修订不存在或当前不可见');
  return row;
}

export function submitDraft(req, path, resource, content, document) {
  const { user, body } = req;
  const draftId = id();
  const previous = body.supersedes == null ? null : requiredText(body.supersedes, '原修订');
  if (previous) {
    const old = proposal(user, path, resource, previous);
    checkVersion(old, body.draft_version);
    if (old.operation !== (document?.operation ?? null) ||
        (old.operation && old.operation !== 'create' && old.document_id !== document.docId)) {
      fail(409, '请基于相同文档和修订类型重提');
    }
    if (old.status === 'pending') {
      if (resource.version <= old.base_version) fail(409, '原修订仍在审核中');
      db.prepare("UPDATE drafts SET status='cancelled', version=version+1 WHERE id=?").run(previous);
    }
    db.prepare('UPDATE drafts SET seen_version=? WHERE id=?').run(resource.version, previous);
  }
  db.prepare(`INSERT INTO drafts
    (id,tenant_id,resource_id,base_version,content,author_id,space_id,shared_id,grant_id,supersedes)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(draftId, user.tenant_id, resource.id, resource.version, content,
    user.id, path.space_id, path.shared_id, resource.grant_id, previous);
  if (document) {
    db.prepare('INSERT INTO document_drafts (draft_id,operation,document_id,name) VALUES (?,?,?,?)')
      .run(draftId, document.operation, document.docId, document.name);
  }
  audit(req, document ? 'document.submit' : 'draft.submit', {
    ...path, resource_id: resource.id, version: resource.version, target_id: draftId, detail: previous,
  });
  return { id: draftId, status: 'pending' };
}

export default function registerDrafts(app) {
  app.get('/api/resources/:id/drafts/:draftId', route(req => {
    const path = context(req.query);
    const resource = requireResource(req.user, path, req.params.id);
    const draft = proposal(req.user, path, resource, req.params.draftId);
    // The source reviewer sees the proposed change against its original base.
    // The submitter can only merge against the currently published snapshot.
    const version = path.shared_id ? resource.version : draft.base_version;
    let before;
    if (!draft.operation) before = { content: readVersion(req.user, resource.id, version) };
    else if (draft.operation === 'create') before = { content: '' };
    else {
      const { name, content, revision } = getDocument({ tenant: req.user.tenant_id, resource: resource.id,
        version, shared: Number(!!path.shared_id) }, draft.document_id, true);
      before = { name, content, revision };
    }
    audit(req, 'draft.compare', { ...path, resource_id: resource.id, version, target_id: draft.id });
    return { draft: shape(draft), version, before };
  }));

  app.post('/api/resources/:id/drafts/seen', route(req => {
    const path = context(req.body);
    const resource = requireResource(req.user, path, req.params.id);
    checkVersion(resource, req.body.version);
    const ids = req.body.ids;
    if (!path.shared_id || !Array.isArray(ids) || !ids.length || ids.length > 30) fail(400, '请选择审核结果');
    const allowed = new Set(inbox(req.user, path, resource).map(row => row.id));
    const mark = db.prepare('UPDATE drafts SET seen_version=? WHERE id=?');
    for (const draftId of ids) {
      if (!allowed.has(draftId)) fail(409, '审核结果已变化，请刷新');
      mark.run(resource.version, draftId);
    }
    return { ok: true };
  }));
}
