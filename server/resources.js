import registerDrafts, { draftQueue, submitDraft } from './drafts.js';
import { wakeQueue } from './job-queue.js';
import { db, route, fail, audit, id, requiredText, checkVersion } from './core.js';
import {
  context, activeMember, visibleResources, requireResource, ownedResource, requireInputs, recordVersion, readVersion, requestedVersion,
} from './resource-access.js';
import { applyDocumentDraft } from './knowledge.js';
import { agentDetails, saveAgentVersion } from './agent-config.js';
import registerSpreadsheets, { tablePreview } from './spreadsheets.js';
import { previewGrant } from './grant-impact.js';
import { compatibleAgents, publishTogether } from './releases.js';
import { withExcerpts } from './evidence.js';
import { readView } from './revalidated-view.js';

function contentOf(input) {
  if (typeof input.content !== 'string' || input.content.length > 65536 || input.content.includes('\0')) {
    fail(400, '资源内容须为 65536 字以内的文本');
  }
  return input.content;
}

function resourceDetails(req, path, resource) {
  const { user } = req;
  const version = requestedVersion(path, resource, req.query);
  const content = readVersion(user, resource.id, version);
  const name = db.prepare('SELECT name FROM resource_versions WHERE tenant_id = ? AND resource_id = ? AND version = ?')
    .get(user.tenant_id, resource.id, version).name ?? resource.name;
  const versions = db.prepare(`
    SELECT v.version, v.created_at, u.name AS author_name FROM resource_versions v
    JOIN users u ON u.id = v.author_id
    WHERE v.tenant_id = ? AND v.resource_id = ? AND (? IS NULL OR v.version = ?)
    ORDER BY v.version DESC
  `).all(user.tenant_id, resource.id, path.shared_id, version);
  const members = resource.can_manage ? db.prepare(`
    SELECT m.user_id, u.name, m.role, coalesce(a.access, 'inherit') AS access,
      coalesce(a.version, 0) AS version, coalesce(a.can_download, 0) AS can_download,
      coalesce(a.can_run, 0) AS can_run, coalesce(a.can_search, 1) AS can_search, coalesce(a.can_read, 1) AS can_read
    FROM members m JOIN users u ON u.id = m.user_id
    LEFT JOIN resource_acl a ON a.resource_id = ? AND a.user_id = m.user_id
    WHERE m.tenant_id = ? AND m.space_id = ? AND m.role <> 'owner' ORDER BY u.name
  `).all(resource.id, user.tenant_id, path.space_id) : [];
  const grants = resource.can_manage ? db.prepare(`
    SELECT g.id, g.shared_id, h.name AS shared_name, g.target_space_id, s.name AS target_space_name,
      g.role, g.access, g.can_download, g.can_run, g.can_search, g.can_read, g.resource_version, g.version
    FROM grants g JOIN hubs h ON h.id = g.shared_id LEFT JOIN spaces s ON s.id = g.target_space_id
    WHERE g.tenant_id = ? AND g.resource_id = ? AND g.active = 1 AND h.dissolved_at IS NULL
    ORDER BY h.name, s.name, g.role
  `).all(user.tenant_id, resource.id) : [];
  return {
    ...resource, name, content, versions, members, grants, version, ...draftQueue(user, path, resource),
    ...(resource.references && { references: withExcerpts(user, resource.references) }),
    ...(['file', 'app'].includes(resource.kind) && { table: tablePreview(content) }),
    ...(resource.kind === 'agent' ? agentDetails(user, path, resource, version) : {}),
    ...(resource.kind === 'kb' && { can_retry: !path.shared_id && resource.can_write }),
    can_write: resource.can_write && version === resource.version,
  };
}

function editResource(req) {
  const { user, body } = req;
  const path = context(body);
  const resource = requireResource(user, path, req.params.id);
  if (!resource.can_write) fail(403, '没有该资源的写入权限');
  checkVersion(resource, body.version);
  const agent = resource.kind === 'agent';

  if (path.shared_id) {
    if (agent && body.name !== undefined) fail(403, '仅来源空间可修改 Agent 名称');
    if (body.agent !== undefined) fail(403, '共享修订只允许更改简介，能力由来源空间管理');
    return submitDraft(req, path, resource, contentOf(body));
  }

  if (body.agent !== undefined && !resource.can_configure) fail(403, '无法更改该 Agent 的能力配置');
  const content = agent && body.name !== undefined && body.content === undefined
    ? readVersion(user, resource.id, resource.version) : contentOf(body);
  if ((resource.kind === 'kb' || agent) && body.name !== undefined) {
    const name = requiredText(body.name, agent ? 'Agent 名称' : '知识库名称');
    db.prepare('UPDATE resources SET name = ? WHERE tenant_id = ? AND id = ?')
      .run(name, user.tenant_id, resource.id);
  }
  const result = recordVersion(user, resource.id, resource.version + 1, content);
  if (agent) saveAgentVersion(user, path, resource.id, result.version, body.agent);
  audit(req, 'resource.update', { ...path, resource_id: resource.id, version: result.version });
  return result;
}

function reviewDraft(req) {
  const { user, body } = req;
  const draft = db.prepare(`
    SELECT d.*, r.space_id AS source_id FROM drafts d JOIN resources r ON r.id = d.resource_id
    WHERE d.tenant_id = ? AND d.id = ?
  `).get(user.tenant_id, req.params.id);
  if (!draft) fail(404, '变更申请不存在');
  const resource = requireResource(user, { space_id: draft.source_id, shared_id: null }, draft.resource_id);
  if (!resource.can_review) fail(403, '仅有写入权限的来源空间所有者或管理员可以审核');
  checkVersion(draft, body.version);
  if (draft.status !== 'pending') fail(409, '申请已处理或权限已撤回');
  if (!['approve', 'reject'].includes(body.decision)) fail(400, '请选择通过或拒绝');

  const document = db.prepare('SELECT * FROM document_drafts WHERE draft_id = ?').get(draft.id);
  if (document && !resource.can_read) fail(403, '审核文档需要原文访问权限');
  const approved = body.decision === 'approve';
  const note = body.note == null ? null : requiredText(body.note, '审核意见', 300);
  if (approved) {
    const author = { id: draft.author_id, tenant_id: user.tenant_id };
    const current = requireResource(author, draft, draft.resource_id);
    if (!current.can_write || current.grant_id !== draft.grant_id) fail(403, '提交者已失去该授权');
    if (resource.version !== draft.base_version || current.version !== draft.base_version) {
      fail(409, '基准版本已变化，请基于最新发布版本合并并重新提交');
    }
    if (document) applyDocumentDraft(req, draft, document, current, resource);
    else recordVersion(author, resource.id, resource.version + 1, draft.content);
    if (resource.kind === 'agent') {
      saveAgentVersion(user, { space_id: draft.source_id, shared_id: null }, resource.id, resource.version + 1);
    }
  }
  const status = approved ? 'approved' : 'rejected';
  db.prepare(`UPDATE drafts SET status=?, version=version+1, resolved_at=CURRENT_TIMESTAMP,
    resolution_note=?, result_version=? WHERE id=?`).run(status, note, approved ? resource.version + 1 : null, draft.id);
  const version = approved ? resource.version + 1 : resource.version;
  audit(req, approved ? 'draft.approve' : 'draft.reject', {
    space_id: draft.source_id, shared_id: draft.shared_id, resource_id: resource.id, version, target_id: draft.id,
  });
  return { id: draft.id, status, resource_version: version };
}

function accessOptions(body, local) {
  const access = body.access;
  const choices = local ? ['inherit', 'none', 'read', 'write'] : ['read', 'write'];
  if (!choices.includes(access)) fail(400, '请选择有效的资源权限');
  if (body.can_download !== undefined && typeof body.can_download !== 'boolean') {
    fail(400, '下载权限须为布尔值');
  }
  const download = ['read', 'write'].includes(access) && body.can_download === true;
  for (const key of ['can_search', 'can_read', 'can_run']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') fail(400, '操作权限须为布尔值');
  }
  return { access, run: Number(['read', 'write'].includes(access) && body.can_run === true), download: Number(download), search: Number(body.can_search !== false), read: Number(body.can_read !== false) };
}

function permissionDetail(resource, access, download, search, read, run) {
  const actions = [access];
  if (resource.kind === 'kb' && ['read', 'write'].includes(access)) {
    if (search) actions.push('search');
    if (read) actions.push('original');
  }
  if (resource.kind === 'agent' && run) actions.push('run');
  if (download) actions.push('download');
  return actions.join(' + ');
}

function setMemberAccess(req) {
  const { user, body, params } = req;
  const resource = ownedResource(user, params.id);
  const member = db.prepare(`
    SELECT m.role, coalesce(a.version, 0) AS version FROM members m
    LEFT JOIN resource_acl a ON a.user_id = m.user_id AND a.resource_id = ?
    WHERE m.tenant_id = ? AND m.space_id = ? AND m.user_id = ?
  `).get(resource.id, user.tenant_id, resource.space_id, params.userId);
  if (!member || member.role === 'owner') fail(400, '请选择本空间的非所有者成员');
  checkVersion(member, body.version);
  const { access, download, search, read, run } = accessOptions(body, true);
  db.prepare(`
    INSERT INTO resource_acl (tenant_id, resource_id, space_id, user_id, access, can_download, can_search, can_read, can_run)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (tenant_id, resource_id, user_id) DO UPDATE SET
      access = excluded.access, can_download = excluded.can_download,
      can_search = excluded.can_search, can_read = excluded.can_read, can_run = excluded.can_run, version = version + 1
  `).run(user.tenant_id, resource.id, resource.space_id, params.userId, access, download, search, read, run);
  cancelWork(user.tenant_id, 'space_id = ? AND resource_id = ?', [resource.space_id, resource.id], params.userId);
  if (access !== 'inherit' && (access !== 'write' || !read)) {
    db.prepare('DELETE FROM source_schedules WHERE resource_id = ? AND owner_id = ?').run(resource.id, params.userId);
  }
  audit(req, 'resource.acl', {
    space_id: resource.space_id, resource_id: resource.id, target_id: params.userId,
    version: resource.version, detail: permissionDetail(resource, access, download, search, read, run),
  });
  return { version: member.version + 1 };
}

function existingGrant(req) {
  const grant = db.prepare('SELECT * FROM grants WHERE tenant_id = ? AND id = ? AND active = 1')
    .get(req.user.tenant_id, req.params.id);
  if (!grant) fail(404, '共享授权不存在或已撤回');
  ownedResource(req.user, grant.resource_id);
  checkVersion(grant, req.body.version);
  return grant;
}

function saveGrant(req, existing, body = req.body) {
  if (body.agent_updates !== undefined) return publishTogether(req, existing, saveGrant);
  const { user } = req;
  const resource = ownedResource(user, existing?.resource_id ?? req.params.id);
  const sharedId = requiredText(body.shared_id ?? existing?.shared_id, '共享空间');
  if (existing && sharedId !== existing.shared_id) fail(400, '请在目标共享空间新建授权');
  const targetId = Object.hasOwn(body, 'target_space_id') ? body.target_space_id : existing?.target_space_id;
  const target = targetId == null ? null : requiredText(targetId, '授权对象');
  const role = body.role ?? existing?.role ?? 'all';
  if (!['all', 'owner', 'admin', 'editor', 'viewer'].includes(role)) fail(400, '授权角色无效');
  const { access, download, search, read, run } = accessOptions({
    access: existing?.access, can_run: Boolean(existing?.can_run), can_download: Boolean(existing?.can_download),
    can_read: existing?.can_read !== 0, can_search: existing?.can_search !== 0, ...body,
  }, false);
  const version = body.resource_version ?? existing?.resource_version;
  if (!Number.isSafeInteger(version) || version < 1) fail(400, '请选择有效版本');
  readVersion(user, resource.id, version);
  requireInputs(user, { space_id: resource.space_id, shared_id: null }, resource.id);
  if (db.prepare(`SELECT 1 FROM artifact_inputs WHERE tenant_id=? AND output_id=? AND shared_id<>?`)
    .get(user.tenant_id, resource.id, sharedId)) fail(403, '含共享资料的产物只能发布到原共享空间');
  const participations = db.prepare(`
    SELECT p.space_id FROM participation p JOIN hubs h ON h.id = p.hub_id
    WHERE p.tenant_id = ? AND p.hub_id = ? AND p.status = 'active' AND h.dissolved_at IS NULL
  `).all(user.tenant_id, sharedId).map(row => row.space_id);
  if (!participations.includes(resource.space_id) || (target && !participations.includes(target))) {
    fail(403, '来源空间与授权对象均须已加入该共享空间');
  }
  const grantId = existing?.id ?? id();
  const duplicate = db.prepare(`
    SELECT 1 FROM grants WHERE tenant_id = ? AND resource_id = ? AND shared_id = ?
      AND target_space_id IS ? AND role = ? AND active = 1 AND id <> ?
  `).get(user.tenant_id, resource.id, sharedId, target, role, grantId);
  if (duplicate) fail(409, '该受众已有授权，请编辑已有授权');
  if (existing) {
    db.prepare(`
      UPDATE grants SET target_space_id = ?, role = ?, access = ?, can_download = ?, resource_version = ?, can_search = ?, can_read = ?, can_run = ?,
        version = version + 1 WHERE id = ?
    `).run(target, role, access, download, version, search, read, run, grantId);
    if (!read && existing.can_read) {
      db.prepare(`UPDATE drafts SET status = 'cancelled', version = version + 1
        WHERE tenant_id = ? AND grant_id = ? AND status = 'pending'
          AND id IN (SELECT draft_id FROM document_drafts WHERE operation <> 'create')`)
        .run(user.tenant_id, grantId);
    }
    const audienceChanged = target !== existing.target_space_id || role !== existing.role;
    if (audienceChanged || access !== 'write') {
      cancelWork(user.tenant_id, 'grant_id = ?', [grantId]);
    } else if (!download || existing.resource_version !== version) {
      cancelExports(user.tenant_id, 'grant_id = ?', [grantId]);
    }
  } else {
    db.prepare(`
      INSERT INTO grants (id, tenant_id, shared_id, resource_id, resource_version,
        target_space_id, role, access, can_download, can_search, can_read, can_run) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(grantId, user.tenant_id, sharedId, resource.id, version, target, role, access, download, search, read, run);
  }
  audit(req, existing ? 'grant.update' : 'grant.create', {
    space_id: resource.space_id, shared_id: sharedId, resource_id: resource.id, version,
    target_id: grantId, detail: [target ?? 'all', role, permissionDetail(resource, access, download, search, read, run)].join(' / '),
  });
  return { id: grantId, version: (existing?.version ?? 0) + 1 };
}

// Conditions here are private SQL literals. User supplied data always travels as bound values.
function cancelExports(tenantId, condition, values) {
  db.prepare(`
    UPDATE exports SET status = 'cancelled', content = NULL
    WHERE tenant_id = ? AND status <> 'cancelled' AND ${condition}
  `).run(tenantId, ...values);
}

function cancelWork(tenantId, condition, values, userId = null) {
  const args = userId ? [...values, userId] : values;
  db.prepare(`
    UPDATE drafts SET status = 'cancelled', version = version + 1
    WHERE tenant_id = ? AND status = 'pending' AND ${condition} ${userId ? 'AND author_id = ?' : ''}
  `).run(tenantId, ...args);
  cancelExports(tenantId, condition + (userId ? ' AND user_id = ?' : ''), args);
}

function retireGrant(req, grant) {
  db.prepare('UPDATE grants SET active = 0, version = version + 1 WHERE id = ?').run(grant.id);
  cancelWork(req.user.tenant_id, 'grant_id = ?', [grant.id]);
  const resource = db.prepare('SELECT space_id FROM resources WHERE id = ?').get(grant.resource_id);
  audit(req, 'grant.revoke', {
    space_id: resource.space_id, shared_id: grant.shared_id, resource_id: grant.resource_id,
    version: grant.resource_version, target_id: grant.id,
  });
}

export function revokeParticipation(req, hubId, spaceId) {
  const tenantId = req.user.tenant_id;
  const grants = db.prepare(`
    SELECT g.* FROM grants g JOIN resources r ON r.id = g.resource_id
    WHERE g.tenant_id = ? AND g.shared_id = ? AND g.active = 1
      AND (r.space_id = ? OR g.target_space_id = ?)
  `).all(tenantId, hubId, spaceId, spaceId);
  for (const grant of grants) retireGrant(req, grant);
  cancelWork(tenantId, 'shared_id = ? AND space_id = ?', [hubId, spaceId]);
}

export function revokeMember(req, spaceId, userId, preserve = false, role = null) {
  const tenantId = req.user.tenant_id;
  cancelWork(tenantId, 'space_id = ?', [spaceId], userId);
  db.prepare(`DELETE FROM source_schedules WHERE tenant_id = ? AND owner_id = ?
    AND resource_id IN (SELECT id FROM resources WHERE space_id = ?)`).run(tenantId, userId, spaceId);
  if (!preserve) {
    db.prepare('DELETE FROM resource_acl WHERE tenant_id = ? AND space_id = ? AND user_id = ?')
      .run(tenantId, spaceId, userId);
  } else if (role === 'viewer') {
    db.prepare(`
      UPDATE resource_acl SET access = 'read', version = version + 1
      WHERE tenant_id = ? AND space_id = ? AND user_id = ? AND access = 'write'
    `).run(tenantId, spaceId, userId);
  }
}

export function revokeUserWork(req, userId) {
  cancelWork(req.user.tenant_id, '1 = 1', [], userId);
}

function exportAuthorized(job) {
  const user = { tenant_id: job.tenant_id, id: job.user_id };
  const current = visibleResources(user, job, job.resource_id)?.[0];
  return current?.can_download && current.grant_id === job.grant_id &&
    (!job.shared_id || current.version === job.resource_version);
}

function exportEvent(job) {
  return {
    space_id: job.space_id, shared_id: job.shared_id, resource_id: job.resource_id,
    version: job.resource_version, target_id: job.id,
  };
}

// The lock covers authorization, immutable version lookup and publishing the result.
export function processNextJob() {
  const job = db.prepare("SELECT * FROM exports WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1").get();
  if (!job) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const pending = db.prepare("SELECT 1 FROM exports WHERE id = ? AND status = 'queued'").get(job.id);
    if (pending) {
      const user = { tenant_id: job.tenant_id, id: job.user_id };
      if (exportAuthorized(job)) {
        const content = readVersion(user, job.resource_id, job.resource_version);
        db.prepare("UPDATE exports SET status = 'ready', content = ? WHERE id = ?").run(content, job.id);
        audit({ user, executor: 'worker' }, 'export.ready', exportEvent(job));
      } else {
        cancelExports(job.tenant_id, 'id = ?', [job.id]);
        audit({ user, executor: 'worker' }, 'export.cancel', { ...exportEvent(job), result: 'denied' });
      }
    }
    db.exec('COMMIT');
    return Boolean(pending);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function ownExport(req) {
  const job = db.prepare('SELECT * FROM exports WHERE tenant_id = ? AND user_id = ? AND id = ?')
    .get(req.user.tenant_id, req.user.id, req.params.id);
  if (!job) fail(404, '导出任务不存在');
  if (job.status !== 'cancelled' && !exportAuthorized(job)) fail(403, '导出授权已失效');
  return job;
}

function attachment(resourceId, version, content) {
  const report = db.prepare(`SELECT r.name FROM resources r WHERE r.id=? AND r.kind='file' AND
    EXISTS (SELECT 1 FROM artifact_inputs a WHERE a.output_id=r.id)`).get(resourceId);
  const name = report?.name.replace(/[^\p{L}\p{N} _-]/gu, '_').trim() || resourceId;
  return { fileName: name + '-v' + version + (report ? '.md' : '.txt'), fileContent: content };
}

export default function registerResources(app) {
  registerSpreadsheets(app);
  registerDrafts(app);
  app.get('/api/resources', readView('resource.list', req => {
    const path = context(req.query);
    const q = req.query.q ? requiredText(req.query.q, '搜索内容', 160) : '';
    const { limit, after, kind = null } = req.query;
    if (kind !== null && !['kb','file','agent','app'].includes(kind)) fail(400, '资源类型无效');
    let page;
    if (limit !== undefined || after !== undefined) {
      if (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit)) fail(400, '每页可查看 1 至 100 条资源');
      page = { limit: Number(limit) };
      if (after !== undefined) {
        if (typeof after !== 'string' || !/^[\w-]{1,80}:[1-9]\d{0,14}$/.test(after)) fail(400, '分页参数无效');
        const [id, version] = after.split(':');
        Object.assign(page, { after: id, version: Number(version) });
      }
    }
    const resources = visibleResources(req.user, path, null, q, kind, page);
    if (!resources) fail(403, '没有该空间的访问权限');
    return { data: resources, event: path };
  }));

  app.post('/api/resources', route(req => {
    const { user, body } = req;
    const path = context(body);
    const member = activeMember(user, path);
    if (path.shared_id || !member || member.role === 'viewer') fail(403, '没有该空间的资源创建权限');
    const resourceId = id();
    const name = requiredText(body.name, '资源名称');
    if (!['kb', 'agent', 'file', 'app'].includes(body.kind)) fail(400, '请选择有效的资源类型');
    db.prepare('INSERT INTO resources (id, tenant_id, space_id, name, kind) VALUES (?, ?, ?, ?, ?)')
      .run(resourceId, user.tenant_id, path.space_id, name, body.kind);
    const result = recordVersion(user, resourceId, 1, contentOf(body));
    if (body.kind === 'agent') saveAgentVersion(user, path, resourceId, 1, body.agent);
    audit(req, 'resource.create', { ...path, resource_id: resourceId, version: 1, detail: name });
    return result;
  }));

  app.get('/api/resources/:id', readView('resource.read', req => {
    const path = context(req.query);
    const data = resourceDetails(req, path, requireResource(req.user, path, req.params.id));
    return { data, event: { ...path, resource_id: data.id, version: data.version } };
  }));
  app.put('/api/resources/:id', route(editResource));
  app.delete('/api/resources/:id', route(req => {
    const path = context(req.body);
    const resource = requireResource(req.user, path, req.params.id);
    if (!resource.can_manage || resource.kind !== 'kb') fail(403, '仅来源空间所有者可删除知识库');
    checkVersion(resource, req.body.version);
    const key = [req.user.tenant_id, resource.id];
    for (const grant of db.prepare('SELECT * FROM grants WHERE tenant_id = ? AND resource_id = ? AND active = 1').all(...key)) {
      retireGrant(req, grant);
    }
    cancelWork(req.user.tenant_id, 'resource_id = ?', [resource.id]);
    db.prepare('UPDATE resources SET deleted_at = CURRENT_TIMESTAMP WHERE tenant_id = ? AND id = ?').run(...key);
    db.prepare(`UPDATE document_versions SET status = 'failed', error = '知识库已删除'
      WHERE tenant_id = ? AND resource_id = ? AND status = 'queued'`).run(...key);
    audit(req, 'kb.delete', { ...path, resource_id: resource.id, version: resource.version });
    return { ok: true };
  }));
  app.put('/api/resources/:id/members/:userId', route(setMemberAccess));
  app.post('/api/drafts/:id/review', route(reviewDraft));
  app.get('/api/grants/:id/compatible-agents', route(compatibleAgents));
  app.post('/api/resources/:id/grants/preview', route(req => previewGrant(req, null, () => saveGrant(req))));
  app.post('/api/grants/:id/preview', route(req => {
    const existing = existingGrant(req);
    return previewGrant(req, existing, () => req.body.revoke === true ? retireGrant(req, existing) : saveGrant(req, existing));
  }));
  app.post('/api/resources/:id/grants', route(req => saveGrant(req)));
  app.put('/api/grants/:id', route(req => saveGrant(req, existingGrant(req))));
  app.delete('/api/grants/:id', route(req => {
    retireGrant(req, existingGrant(req));
    return { ok: true };
  }));

  app.get('/api/resources/:id/download', route(req => {
    const path = context(req.query);
    const resource = requireResource(req.user, path, req.params.id);
    if (!resource.can_download) fail(403, '没有该资源的下载权限');
    const version = requestedVersion(path, resource, req.query);
    const content = readVersion(req.user, resource.id, version);
    audit(req, 'resource.download', { ...path, resource_id: resource.id, version });
    return attachment(resource.id, version, content);
  }));

  app.post('/api/resources/:id/exports', route(req => {
    const path = context(req.body);
    const resource = requireResource(req.user, path, req.params.id);
    if (!resource.can_download) fail(403, '没有该资源的导出权限');
    if (req.body.version !== undefined) checkVersion(resource, req.body.version);
    const jobId = id();
    db.prepare(`
      INSERT INTO exports (id, tenant_id, resource_id, resource_version, user_id, space_id, shared_id, grant_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(jobId, req.user.tenant_id, resource.id, resource.version, req.user.id,
      path.space_id, path.shared_id, resource.grant_id);
    audit(req, 'export.queue', { ...path, resource_id: resource.id, version: resource.version, target_id: jobId });
    wakeQueue('export');
    return { id: jobId, status: 'queued' };
  }));

  app.get('/api/exports/:id', route(req => {
    const job = ownExport(req);
    return { id: job.id, status: job.status };
  }));
  app.get('/api/exports/:id/download', route(req => {
    const job = ownExport(req);
    if (job.status === 'cancelled') fail(403, '导出任务已取消');
    if (job.status !== 'ready') fail(409, '导出任务尚未完成');
    audit(req, 'export.download', exportEvent(job));
    return attachment(job.resource_id, job.resource_version, job.content);
  }));
}
