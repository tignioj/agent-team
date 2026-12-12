import { permissions } from './permissions.ts';
import { db, fail, digest, requiredText } from './core.js';
import { artifactReader } from './artifact-evidence.js';
import { getDocument } from './document-access.js';

// d is a proposal by this recipient, v is the version available through their
// effective grant. Revoking the original document also hides review comments.
export const draftVisible = `d.base_version <= v.version AND NOT EXISTS (
  SELECT 1 FROM document_drafts dd JOIN document_versions private
    ON private.tenant_id=d.tenant_id AND private.resource_id=d.resource_id AND private.document_id=dd.document_id
  WHERE dd.draft_id=d.id AND private.scope='local' AND private.valid_from > d.base_version
)`;
export const draftUnread = `d.resolved_at IS NOT NULL AND (d.seen_version IS NULL OR
  (d.result_version IS NOT NULL AND d.seen_version < d.result_version AND v.version >= d.result_version))`;

export function context(input) {
  return {
    space_id: requiredText(input.space_id, '访问空间'),
    shared_id: input.shared_id == null ? null : requiredText(input.shared_id, '共享空间'),
  };
}

export function activeMember(user, path) {
  return db.prepare(`
    SELECT m.role, m.agent_access FROM members m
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
export function visibleResources(user, path, resourceId = null, query = '', kind = null, page = null) {
  return selectResources(user, path, resourceId, query, kind, page);
}

// Fetch only the reports referenced by this page. Share directory lookups
// and prepared statements within this transaction, never across readers.
export function visibleById(user, path, ids, kind) {
  if (!ids.length) return new Map();
  const rows = selectResources(user, path, null, '', kind, null, ids);
  return new Map(rows?.map(item => [item.id, item]));
}

function selectResources(user, path, resourceId, query, kind, page, ids) {
  const member = activeMember(user, path);
  if (!member) return null;

  const anchor = page?.after && visibleResources(user, path, page.after, query, kind)?.[0];
  if (page?.after && anchor?.version !== page.version) fail(409, '资源或权限已更新，请从第一页重新查看');
  // Local pages use the space/update index. Shared pages must sort by the
  // published version's timestamp, never by an unpublished local edit.
  const stamp = path.shared_id ? 'v.created_at' : 'r.updated_at';
  const rows = db.prepare(`
    SELECT r.id, coalesce(v.name, r.name) AS name, r.kind, r.space_id, s.name AS space_name,
      CASE WHEN r.kind IN ('file','app') THEN
        r.evidence_digest IS NOT NULL OR
        EXISTS (SELECT 1 FROM artifact_inputs a WHERE a.tenant_id=r.tenant_id AND a.output_id=r.id) OR
        EXISTS (SELECT 1 FROM agent_runs run WHERE run.tenant_id=r.tenant_id AND run.output_id=r.id) OR
        EXISTS (SELECT 1 FROM chat_tasks t WHERE t.tenant_id=r.tenant_id AND t.artifact_id=r.id)
      END AS derived,
      v.version, ${stamp} AS updated_at, g.id AS grant_id,
      g.access AS grant_access, g.can_download AS grant_download, g.can_run AS grant_run,
      acl.can_run AS local_run, coalesce(limits.enabled, 1) AS agent_enabled,
      coalesce(limits.lock_config, 0) AS agent_locked,
      acl.access AS local_access, acl.can_download AS local_download,
      g.can_search AS grant_search, g.can_read AS grant_read,
      acl.can_search AS local_search, acl.can_read AS local_read,
      (SELECT count(*) FROM drafts d WHERE d.tenant_id = r.tenant_id AND d.resource_id = r.id AND d.status = 'pending'
        AND (($hub IS NULL AND ($role = 'owner' OR acl.access IS NULL OR acl.access = 'inherit'
              OR acl.can_read = 1 OR NOT EXISTS (SELECT 1 FROM document_drafts dd WHERE dd.draft_id = d.id)))
          OR (d.author_id = $user AND d.space_id = $space AND d.grant_id = g.id AND ${draftVisible}))
      ) AS pending_count,
      CASE WHEN g.id IS NULL THEN 0 ELSE (
        SELECT count(*) FROM drafts d WHERE d.tenant_id=$tenant AND d.author_id=$user
          AND d.space_id=$space AND d.grant_id=g.id AND ${draftUnread} AND ${draftVisible}
          AND ((g.can_read AND ($role='owner' OR acl.access IS NULL OR acl.access='inherit' OR acl.can_read))
            OR NOT EXISTS (SELECT 1 FROM document_drafts dd WHERE dd.draft_id=d.id AND dd.operation <> 'create'))
      ) END AS review_count
    FROM resources r
    JOIN spaces s ON s.id = r.space_id
    LEFT JOIN agent_limits limits ON limits.resource_id=r.id AND limits.tenant_id=r.tenant_id
    LEFT JOIN resource_acl acl ON acl.tenant_id=r.tenant_id AND acl.resource_id = r.id AND acl.user_id = $user AND acl.space_id = $space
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
    WHERE r.tenant_id = $tenant AND r.deleted_at IS NULL
      ${resourceId == null ? '' : 'AND r.id = $resource'}
      ${ids ? 'AND r.id IN (SELECT value FROM json_each($ids))' : ''}
      ${kind == null ? '' : 'AND r.kind = $kind'}
      AND ($role = 'owner' OR coalesce(acl.access, 'inherit') <> 'none')
      AND ${path.shared_id ? `g.id IS NOT NULL AND EXISTS (
          SELECT 1 FROM participation src WHERE src.tenant_id = r.tenant_id
            AND src.hub_id = $hub AND src.space_id = r.space_id AND src.status = 'active'
        )` : 'r.space_id = $space'}
      AND ($q = '' OR instr(lower(coalesce(v.name, r.name)), lower($q)) OR instr(lower(v.content), lower($q)))
    ${anchor ? 'AND (' + stamp + ',r.rowid)<($stamp,(SELECT rowid FROM resources WHERE id=$after))' : ''}
    ${ids ? '' : 'ORDER BY ' + stamp + ' DESC, r.rowid DESC'}
  `).iterate({
    ...(anchor && { stamp: anchor.updated_at, after: anchor.id }),
    tenant: user.tenant_id, user: user.id, role: member.role,
    space: path.space_id, hub: path.shared_id, q: query,
    ...(ids && { ids: JSON.stringify(ids) }),
    ...(resourceId != null && { resource: resourceId }), ...(kind != null && { kind }),
  });

  const cache = { libraries: new Map(), documents: new Map() };
  const items = [];
  let evidence;
  // An artifact can fail the live upstream check after the SQL selection.
  // Advance to the next *authorized* row before deciding whether there is another page.
  for (const row of rows) {
    if (row.derived) evidence ??= artifactReader(db);
    const inputs = row.derived ? inspectInputs(user, path, row.id, cache, !!resourceId, evidence) : null;
    if (row.derived && !inputs) continue;
    if (page && items.length === page.limit) {
      const last = items.at(-1);
      return { items, next: last.id + ':' + last.version };
    }
    const access = permissions(member, row, !!path.shared_id, inputs?.download ?? true);
    items.push({
      id: row.id, name: row.name, kind: row.kind, space_id: row.space_id, space_name: row.space_name,
      version: row.version, updated_at: row.updated_at, ...access,
      ...(inputs?.references && { references: inputs.references }),
      pending_count: path.shared_id || access.can_review ? row.pending_count : 0, grant_id: row.grant_id,
      ...(row.review_count && { review_count: row.review_count }),
    });
  }
  return page ? { items, next: null } : items;
}

// Per transaction and path only. Most inboxes need no Agent details, and
// many Agents share the same few libraries. Start with point reads, then
// switch to one directory scan for large sets to avoid per-row queries.
export function resourceLookup(user, path, kind) {
  const rows = new Map();
  let complete = false;
  function get(id) {
    if (!id) return undefined;
    if (!complete && !rows.has(id)) {
      if (rows.size < 4) rows.set(id, visibleResources(user, path, id, '', kind)?.[0]);
      else {
        for (const item of visibleResources(user, path, null, '', kind) ?? []) rows.set(item.id, item);
        complete = true;
      }
    }
    return rows.get(id);
  }
  return { get, has: id => !!get(id) };
}

// A local copy of a shared report must retain its original hub. A downstream
// publication may never join authorizations from two different hubs.
function inspectInputs(user, path, resourceId, cache, includeReferences, read = artifactReader(db)) {
  const evidence = read(user.tenant_id, resourceId);
  if (!evidence) return false;
  const { inputs, citations } = evidence;
  let download = true;
  const documents = new Map();
  for (const input of inputs) {
    if (path.shared_id && input.shared_id && path.shared_id !== input.shared_id) return false;
    const source = { space_id: path.space_id, shared_id: path.shared_id ?? input.shared_id };
    const key = source.shared_id + '/' + input.kb_id;
    if (!cache.libraries.has(key)) cache.libraries.set(key, visibleResources(user, source, input.kb_id, '', 'kb')?.[0]);
    const kb = cache.libraries.get(key);
    if (!kb?.can_search || (input.mode === 'read' && !kb.can_read) ||
        (source.shared_id && kb.version !== input.kb_version)) return false;
    try {
      const revision = JSON.stringify([key, input.kb_version, input.document_id]);
      if (!cache.documents.has(revision)) cache.documents.set(revision,
        getDocument({ tenant: user.tenant_id, resource: kb.id,
          version: input.kb_version, shared: Number(!!source.shared_id) }, input.document_id));
      const doc = cache.documents.get(revision);
      if (doc.revision !== input.revision) return false;
      if (!kb.can_download) download = false;
      if (includeReferences) documents.set(input.kb_id + '/' + doc.id, {
        name: doc.name, version: input.kb_version, revision: doc.revision,
        can_read: kb.can_read, shared_id: source.shared_id,
      });
    } catch (error) {
      if (error.status === 404 || error.status === 403) return false;
      throw error;
    }
  }
  const references = includeReferences ? citations.map(({ ordinal, ...row }) =>
    ({ ...row, ...documents.get(row.kb_id + '/' + row.document_id) })) : undefined;
  return { download, references };
}

export function requireInputs(user, path, resourceId) {
  const cache = { libraries: new Map(), documents: new Map() };
  if (!inspectInputs(user, path, resourceId, cache, false)) fail(403, '产物来源已不可访问');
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
