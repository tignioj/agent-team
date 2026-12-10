import { db, fail, digest, requiredText } from './core.js';

export function context(input) {
  return {
    space_id: requiredText(input.space_id, '访问空间'),
    shared_id: input.shared_id == null ? null : requiredText(input.shared_id, '共享空间'),
  };
}

export function activeMember(user, path) {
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
export function visibleResources(user, path, resourceId = null, query = '') {
  const member = activeMember(user, path);
  if (!member) return null;

  const rows = db.prepare(`
    SELECT r.id, coalesce(v.name, r.name) AS name, r.kind, r.space_id, s.name AS space_name,
      v.version, v.created_at AS updated_at, g.id AS grant_id,
      g.access AS grant_access, g.can_download AS grant_download,
      acl.access AS local_access, acl.can_download AS local_download,
      g.can_search AS grant_search, g.can_read AS grant_read,
      acl.can_search AS local_search, acl.can_read AS local_read,
      (SELECT count(*) FROM drafts d WHERE d.resource_id = r.id AND d.status = 'pending'
        AND (($hub IS NULL AND ($role = 'owner' OR acl.access IS NULL OR acl.access = 'inherit'
              OR acl.can_read = 1 OR NOT EXISTS (SELECT 1 FROM document_drafts dd WHERE dd.draft_id = d.id)))
          OR (d.author_id = $user AND d.space_id = $space AND d.grant_id = g.id))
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
    WHERE r.tenant_id = $tenant AND r.deleted_at IS NULL AND ($resource IS NULL OR r.id = $resource)
      AND ($role = 'owner' OR coalesce(acl.access, 'inherit') <> 'none')
      AND (($hub IS NULL AND r.space_id = $space) OR
        (g.id IS NOT NULL AND EXISTS (
          SELECT 1 FROM participation src WHERE src.tenant_id = r.tenant_id
            AND src.hub_id = $hub AND src.space_id = r.space_id AND src.status = 'active'
        )))
      AND ($q = '' OR instr(lower(coalesce(v.name, r.name)), lower($q)) OR instr(lower(v.content), lower($q)))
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
    const can_search = (!custom || !!row.local_search) && (!path.shared_id || !!row.grant_search);
    const can_read = (!custom || !!row.local_read) && (!path.shared_id || !!row.grant_read);
    const can_review = !path.shared_id && can_write && ['owner', 'admin'].includes(member.role);
    return {
      id: row.id, name: row.name, kind: row.kind, space_id: row.space_id, space_name: row.space_name,
      version: row.version, updated_at: row.updated_at, can_write, can_download, can_review, can_search, can_read,
      can_manage: !path.shared_id && member.role === 'owner',
      pending_count: path.shared_id || can_review ? row.pending_count : 0, grant_id: row.grant_id,
    };
  });
}

export function requireResource(user, path, resourceId) {
  const resource = visibleResources(user, path, resourceId)?.[0];
  if (!resource) fail(403, '资源不可用或没有访问权限');
  return resource;
}

export function ownedResource(user, resourceId) {
  const resource = db.prepare(`
    SELECT r.* FROM resources r JOIN spaces s ON s.id = r.space_id
    WHERE r.tenant_id = ? AND r.id = ? AND s.owner_id = ? AND r.deleted_at IS NULL
  `).get(user.tenant_id, resourceId, user.id);
  if (!resource) fail(403, '仅来源空间所有者可管理资源授权');
  return resource;
}

export function recordVersion(user, resourceId, version, content) {
  db.prepare(`
    INSERT INTO resource_versions (tenant_id, resource_id, version, content, digest, author_id, name)
    SELECT tenant_id, id, ?, ?, ?, ?, name FROM resources WHERE tenant_id = ? AND id = ?
  `).run(version, content, digest(content), user.id, user.tenant_id, resourceId);
  db.prepare('UPDATE resources SET version = ?, updated_at = CURRENT_TIMESTAMP WHERE tenant_id = ? AND id = ?')
    .run(version, user.tenant_id, resourceId);
  return { id: resourceId, version };
}

export function readVersion(user, resourceId, version) {
  const record = db.prepare(`
    SELECT content FROM resource_versions WHERE tenant_id = ? AND resource_id = ? AND version = ?
  `).get(user.tenant_id, resourceId, version);
  if (!record) fail(404, '资源版本不存在');
  return record.content;
}

export function requestedVersion(path, resource, query) {
  if (query.version == null) return resource.version;
  if (typeof query.version !== 'string' || !/^[1-9]\d*$/.test(query.version)) fail(400, '版本号无效');
  const version = Number(query.version);
  if (!Number.isSafeInteger(version)) fail(400, '版本号无效');
  if (path.shared_id && version !== resource.version) fail(403, '当前共享授权仅允许访问指定版本');
  return version;
}
