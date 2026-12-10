import { db, route, fail, audit, id, digest, requiredText, checkVersion } from './core.js';

function context(input) {
  return {
    space_id: requiredText(input.space_id, '访问空间'),
    shared_id: input.shared_id == null ? null : requiredText(input.shared_id, '共享空间'),
  };
}

function contentOf(input) {
  if (typeof input.content !== 'string' || input.content.length > 65536 || input.content.includes('\0')) {
    fail(400, '资源内容须为 65536 字以内的文本');
  }
  return input.content;
}

function activeMember(user, path) {
  return db.prepare(`
    SELECT m.role FROM members m
    JOIN users u ON u.tenant_id = m.tenant_id AND u.id = m.user_id AND u.active = 1
    WHERE m.tenant_id = ? AND m.user_id = ? AND m.space_id = ?
      AND (? IS NULL OR EXISTS (
        SELECT 1 FROM participation p JOIN hubs h ON h.id = p.hub_id
        WHERE p.tenant_id = m.tenant_id AND p.hub_id = ? AND p.space_id = m.space_id
          AND p.status = 'active' AND h.dissolved_at IS NULL
      ))
  `).get(user.tenant_id, user.id, path.space_id, path.shared_id, path.shared_id);
}

// Resolve a single path and a single publication before searching or fetching any content.
// Space-specific grants take precedence over global ones, then role-specific over all roles.
function visibleResources(user, path, resourceId = null, query = '') {
  const member = activeMember(user, path);
  if (!member) return null;

  const rows = db.prepare(`
    SELECT r.id, r.name, r.kind, r.space_id, s.name AS space_name,
      v.version, v.created_at AS updated_at, g.id AS grant_id,
      g.access AS grant_access, g.can_download AS grant_download,
      acl.access AS local_access, acl.can_download AS local_download,
      (SELECT count(*) FROM drafts d WHERE d.resource_id = r.id AND d.status = 'pending'
        AND ($hub IS NULL OR (d.author_id = $user AND d.space_id = $space AND d.grant_id = g.id))
      ) AS pending_count
    FROM resources r
    JOIN spaces s ON s.id = r.space_id
    LEFT JOIN resource_acl acl ON acl.resource_id = r.id AND acl.user_id = $user AND acl.space_id = $space
    LEFT JOIN grants g ON g.id = (
      SELECT candidate.id FROM grants candidate
      WHERE candidate.tenant_id = r.tenant_id AND candidate.shared_id = $hub
        AND candidate.resource_id = r.id AND candidate.active = 1
        AND (candidate.target_space_id IS NULL OR candidate.target_space_id = $space)
        AND candidate.role IN ('all', $role)
      ORDER BY (candidate.target_space_id IS NOT NULL) DESC, (candidate.role <> 'all') DESC
      LIMIT 1
    )
    JOIN resource_versions v ON v.tenant_id = r.tenant_id AND v.resource_id = r.id
      AND v.version = coalesce(g.resource_version, r.version)
    WHERE r.tenant_id = $tenant AND ($resource IS NULL OR r.id = $resource)
      AND ($role = 'owner' OR coalesce(acl.access, 'inherit') <> 'none')
      AND (($hub IS NULL AND r.space_id = $space) OR
        (g.id IS NOT NULL AND EXISTS (
          SELECT 1 FROM participation src WHERE src.tenant_id = r.tenant_id
            AND src.hub_id = $hub AND src.space_id = r.space_id AND src.status = 'active'
        )))
      AND ($q = '' OR instr(lower(r.name), lower($q)) OR instr(lower(v.content), lower($q)))
    ORDER BY v.created_at DESC, r.rowid DESC
  `).all({
    tenant: user.tenant_id, user: user.id, role: member.role,
    space: path.space_id, hub: path.shared_id, resource: resourceId, q: query,
  });

  return rows.map(row => {
    const custom = member.role !== 'owner' && row.local_access && row.local_access !== 'inherit';
    const localWrite = custom ? row.local_access === 'write' : member.role !== 'viewer';
    const localDownload = custom ? Boolean(row.local_download) : member.role !== 'viewer';
    const can_write = path.shared_id
      ? member.role !== 'viewer' && localWrite && row.grant_access === 'write'
      : localWrite;
    const can_download = path.shared_id
      ? (!custom || localDownload) && Boolean(row.grant_download)
      : localDownload;
    const can_review = !path.shared_id && can_write && ['owner', 'admin'].includes(member.role);
    return {
      id: row.id, name: row.name, kind: row.kind, space_id: row.space_id, space_name: row.space_name,
      version: row.version, updated_at: row.updated_at, can_write, can_download, can_review,
      can_manage: !path.shared_id && member.role === 'owner',
      pending_count: path.shared_id || can_review ? row.pending_count : 0, grant_id: row.grant_id,
    };
  });
}

function requireResource(user, path, resourceId) {
  const resource = visibleResources(user, path, resourceId)?.[0];
  if (!resource) fail(403, '资源不可用或没有访问权限');
  return resource;
}

function ownedResource(user, resourceId) {
  const resource = db.prepare(`
    SELECT r.* FROM resources r JOIN spaces s ON s.id = r.space_id
    WHERE r.tenant_id = ? AND r.id = ? AND s.owner_id = ?
  `).get(user.tenant_id, resourceId, user.id);
  if (!resource) fail(403, '仅来源空间所有者可管理资源授权');
  return resource;
}

function recordVersion(user, resourceId, version, content) {
  db.prepare(`
    INSERT INTO resource_versions (tenant_id, resource_id, version, content, digest, author_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(user.tenant_id, resourceId, version, content, digest(content), user.id);
  db.prepare('UPDATE resources SET version = ?, updated_at = CURRENT_TIMESTAMP WHERE tenant_id = ? AND id = ?')
    .run(version, user.tenant_id, resourceId);
  return { id: resourceId, version };
}

function readVersion(user, resourceId, version) {
  const record = db.prepare(`
    SELECT content FROM resource_versions WHERE tenant_id = ? AND resource_id = ? AND version = ?
  `).get(user.tenant_id, resourceId, version);
  if (!record) fail(404, '资源版本不存在');
  return record.content;
}

function requestedVersion(path, resource, query) {
  if (query.version == null) return resource.version;
  if (typeof query.version !== 'string' || !/^[1-9]\d*$/.test(query.version)) fail(400, '版本号无效');
  const version = Number(query.version);
  if (!Number.isSafeInteger(version)) fail(400, '版本号无效');
  if (path.shared_id && version !== resource.version) fail(403, '当前共享授权仅允许访问指定版本');
  return version;
}

function resourceDetails(req, path, resource) {
  const { user } = req;
  const version = requestedVersion(path, resource, req.query);
  const content = readVersion(user, resource.id, version);
  const versions = db.prepare(`
    SELECT v.version, v.created_at, u.name AS author_name FROM resource_versions v
    JOIN users u ON u.id = v.author_id
    WHERE v.tenant_id = ? AND v.resource_id = ? AND (? IS NULL OR v.version = ?)
    ORDER BY v.version DESC
  `).all(user.tenant_id, resource.id, path.shared_id, version);
  const members = resource.can_manage ? db.prepare(`
    SELECT m.user_id, u.name, m.role, coalesce(a.access, 'inherit') AS access,
      coalesce(a.version, 0) AS version, coalesce(a.can_download, 0) AS can_download
    FROM members m JOIN users u ON u.id = m.user_id
    LEFT JOIN resource_acl a ON a.resource_id = ? AND a.user_id = m.user_id
    WHERE m.tenant_id = ? AND m.space_id = ? AND m.role <> 'owner' ORDER BY u.name
  `).all(resource.id, user.tenant_id, path.space_id) : [];
  const grants = resource.can_manage ? db.prepare(`
    SELECT g.id, g.shared_id, h.name AS shared_name, g.target_space_id, s.name AS target_space_name,
      g.role, g.access, g.can_download, g.resource_version, g.version
    FROM grants g JOIN hubs h ON h.id = g.shared_id LEFT JOIN spaces s ON s.id = g.target_space_id
    WHERE g.tenant_id = ? AND g.resource_id = ? AND g.active = 1 AND h.dissolved_at IS NULL
    ORDER BY h.name, s.name, g.role
  `).all(user.tenant_id, resource.id) : [];
  const drafts = db.prepare(`
    SELECT d.id, d.content, u.name AS author_name, d.status, d.base_version, d.shared_id,
      d.version, d.created_at, s.name AS space_name
    FROM drafts d JOIN users u ON u.id = d.author_id JOIN spaces s ON s.id = d.space_id
    WHERE d.tenant_id = ? AND d.resource_id = ? AND d.status = 'pending'
      AND (? OR (d.author_id = ? AND d.space_id = ? AND d.grant_id = ?))
    ORDER BY d.created_at DESC
  `).all(user.tenant_id, resource.id, Number(resource.can_review), user.id, path.space_id, resource.grant_id);
  audit(req, 'resource.read', { ...path, resource_id: resource.id, version });
  return {
    ...resource, content, versions, members, grants, drafts, version,
    can_write: resource.can_write && version === resource.version,
  };
}

function editResource(req) {
  const { user, body } = req;
  const path = context(body);
  const resource = requireResource(user, path, req.params.id);
  if (!resource.can_write) fail(403, '没有该资源的写入权限');
  checkVersion(resource, body.version);
  const content = contentOf(body);

  if (path.shared_id) {
    const draftId = id();
    db.prepare(`
      INSERT INTO drafts (id, tenant_id, resource_id, base_version, content, author_id, space_id, shared_id, grant_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(draftId, user.tenant_id, resource.id, resource.version, content, user.id,
      path.space_id, path.shared_id, resource.grant_id);
    audit(req, 'draft.submit', { ...path, resource_id: resource.id, version: resource.version, target_id: draftId });
    return { id: draftId, status: 'pending' };
  }

  const result = recordVersion(user, resource.id, resource.version + 1, content);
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

  const approved = body.decision === 'approve';
  if (approved) {
    const author = { id: draft.author_id, tenant_id: user.tenant_id };
    const current = requireResource(author, draft, draft.resource_id);
    if (!current.can_write || current.grant_id !== draft.grant_id) fail(403, '提交者已失去该授权');
    if (resource.version !== draft.base_version || current.version !== draft.base_version) {
      fail(409, '基准版本已变化，请基于最新发布版本合并并重新提交');
    }
    recordVersion(author, resource.id, resource.version + 1, draft.content);
  }
  const status = approved ? 'approved' : 'rejected';
  db.prepare('UPDATE drafts SET status = ?, version = version + 1 WHERE id = ?').run(status, draft.id);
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
  return { access, download: Number(download) };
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
  const { access, download } = accessOptions(body, true);
  db.prepare(`
    INSERT INTO resource_acl (tenant_id, resource_id, space_id, user_id, access, can_download)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (tenant_id, resource_id, user_id) DO UPDATE SET
      access = excluded.access, can_download = excluded.can_download, version = version + 1
  `).run(user.tenant_id, resource.id, resource.space_id, params.userId, access, download);
  cancelWork(user.tenant_id, 'space_id = ? AND resource_id = ?', [resource.space_id, resource.id], params.userId);
  audit(req, 'resource.acl', {
    space_id: resource.space_id, resource_id: resource.id, target_id: params.userId,
    version: resource.version, detail: access + (download ? ' + download' : ''),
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

function saveGrant(req, existing) {
  const { body, user } = req;
  const resource = ownedResource(user, existing?.resource_id ?? req.params.id);
  const sharedId = requiredText(body.shared_id ?? existing?.shared_id, '共享空间');
  if (existing && sharedId !== existing.shared_id) fail(400, '请在目标共享空间新建授权');
  const targetId = Object.hasOwn(body, 'target_space_id') ? body.target_space_id : existing?.target_space_id;
  const target = targetId == null ? null : requiredText(targetId, '授权对象');
  const role = body.role ?? existing?.role ?? 'all';
  if (!['all', 'owner', 'admin', 'editor', 'viewer'].includes(role)) fail(400, '授权角色无效');
  const { access, download } = accessOptions({
    access: existing?.access, can_download: Boolean(existing?.can_download), ...body,
  }, false);
  const version = body.resource_version ?? existing?.resource_version;
  if (!Number.isSafeInteger(version) || version < 1) fail(400, '请选择有效版本');
  readVersion(user, resource.id, version);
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
      UPDATE grants SET target_space_id = ?, role = ?, access = ?, can_download = ?, resource_version = ?,
        version = version + 1 WHERE id = ?
    `).run(target, role, access, download, version, grantId);
    const audienceChanged = target !== existing.target_space_id || role !== existing.role;
    if (audienceChanged || access !== 'write') {
      cancelWork(user.tenant_id, 'grant_id = ?', [grantId]);
    } else if (!download || existing.resource_version !== version) {
      cancelExports(user.tenant_id, 'grant_id = ?', [grantId]);
    }
  } else {
    db.prepare(`
      INSERT INTO grants (id, tenant_id, shared_id, resource_id, resource_version,
        target_space_id, role, access, can_download) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(grantId, user.tenant_id, sharedId, resource.id, version, target, role, access, download);
  }
  audit(req, existing ? 'grant.update' : 'grant.create', {
    space_id: resource.space_id, shared_id: sharedId, resource_id: resource.id, version,
    target_id: grantId, detail: [target ?? 'all', role, access, download ? 'download' : ''].filter(Boolean).join(' / '),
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
  return { fileName: resourceId + '-v' + version + '.txt', fileContent: content };
}

export default function registerResources(app) {
  app.get('/api/resources', route(req => {
    const path = context(req.query);
    const q = req.query.q ? requiredText(req.query.q, '搜索内容', 160) : '';
    const resources = visibleResources(req.user, path, null, q);
    if (!resources) fail(403, '没有该空间的访问权限');
    audit(req, 'resource.list', path);
    return resources;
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
    audit(req, 'resource.create', { ...path, resource_id: resourceId, version: 1, detail: name });
    return result;
  }));

  app.get('/api/resources/:id', route(req => {
    const path = context(req.query);
    return resourceDetails(req, path, requireResource(req.user, path, req.params.id));
  }));
  app.put('/api/resources/:id', route(editResource));
  app.put('/api/resources/:id/members/:userId', route(setMemberAccess));
  app.post('/api/drafts/:id/review', route(reviewDraft));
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
