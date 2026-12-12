import { db, route, fail, audit, id, requiredText, checkVersion } from './core.js';
import { revokeMember, revokeParticipation } from './resources.js';

function getSpace(user, spaceId) {
  const row = db.prepare(`
    SELECT s.*, m.role
    FROM spaces s
    LEFT JOIN members m ON m.space_id = s.id AND m.user_id = ?
    WHERE s.tenant_id = ? AND s.id = ?
  `).get(user.id, user.tenant_id, spaceId);
  if (!row) fail(404, '找不到空间');
  return row;
}

function requireOwner(space) {
  if (space.role !== 'owner') fail(403, '只有空间所有者可以执行此操作');
}

function getHub(user, hubId) {
  const hub = db.prepare(`
    SELECT h.*, s.owner_id AS admin_id
    FROM hubs h JOIN spaces s ON s.id = h.host_space_id
    WHERE h.tenant_id = ? AND h.id = ? AND h.dissolved_at IS NULL
  `).get(user.tenant_id, hubId);
  if (!hub) fail(404, '找不到共享空间');
  return hub;
}

export function spaceDirectory({ user }) {
  const spaces = db.prepare(`
    SELECT s.id, s.name, s.owner_id, s.version, m.role,
           (SELECT count(*) FROM members WHERE space_id = s.id) AS member_count
    FROM members m JOIN spaces s ON s.id = m.space_id
    WHERE m.tenant_id = ? AND m.user_id = ?
    ORDER BY s.created_at, s.rowid
  `).all(user.tenant_id, user.id);
  const directory = db.prepare(`
    SELECT id, name FROM spaces WHERE tenant_id = ? ORDER BY name
  `).all(user.tenant_id);
  const hubs = db.prepare(`
    SELECT id, name, host_space_id, version FROM hubs
    WHERE tenant_id = ? AND dissolved_at IS NULL ORDER BY name
  `).all(user.tenant_id);
  const participation = db.prepare(`
    WITH my_spaces AS (SELECT space_id FROM members WHERE user_id = ?)
    SELECT p.hub_id, p.space_id, p.status, p.version
    FROM participation p
    JOIN hubs h ON h.id = p.hub_id
    JOIN spaces host ON host.id = h.host_space_id
    WHERE p.tenant_id = ? AND h.dissolved_at IS NULL AND (
      host.owner_id = ? OR p.space_id IN my_spaces OR
      (p.status = 'active' AND p.hub_id IN (
        SELECT hub_id FROM participation WHERE status = 'active' AND space_id IN my_spaces
      ))
    )
    ORDER BY p.updated_at DESC, p.rowid DESC
  `).all(user.id, user.tenant_id, user.id);
  const transfers = db.prepare(`
    SELECT id AS space_id, pending_owner_id AS to_user_id, version, recovery_by
    FROM spaces WHERE tenant_id = ? AND pending_owner_id IS NOT NULL
      AND (owner_id = ? OR pending_owner_id = ?)
  `).all(user.tenant_id, user.id, user.id);
  return { spaces, directory, hubs, participation, transfers };
}

function spaceName(user, name, exceptId = '') {
  const value = requiredText(name, '空间名称');
  const existing = db.prepare('SELECT id FROM spaces WHERE tenant_id = ? AND name = ? AND id <> ?')
    .get(user.tenant_id, value, exceptId);
  if (existing) fail(409, '当前企业已有同名空间');
  return value;
}

function createSpace(req) {
  const { user } = req;
  const name = spaceName(user, req.body.name);
  const spaceId = id();
  db.prepare('INSERT INTO spaces (id, tenant_id, name, owner_id) VALUES (?, ?, ?, ?)')
    .run(spaceId, user.tenant_id, name, user.id);
  db.prepare(`INSERT INTO members (tenant_id, space_id, user_id, role) VALUES (?, ?, ?, 'owner')`)
    .run(user.tenant_id, spaceId, user.id);
  audit(req, 'space.create', { space_id: spaceId, version: 1 });
  return { id: spaceId };
}

function renameSpace(req) {
  const space = getSpace(req.user, req.params.spaceId);
  requireOwner(space);
  checkVersion(space, req.body.version);
  const name = spaceName(req.user, req.body.name, space.id);
  db.prepare('UPDATE spaces SET name = ?, version = version + 1 WHERE id = ?').run(name, space.id);
  audit(req, 'space.rename', { space_id: space.id, version: space.version + 1 });
  return { ok: true };
}

function listMembers(req) {
  const space = getSpace(req.user, req.params.spaceId);
  if (!space.role) fail(403, '仅空间成员可以查看成员列表');
  const members = db.prepare(`
    SELECT m.user_id, u.name, u.email, u.active, m.role, m.version, m.agent_access
    FROM members m JOIN users u ON u.id = m.user_id
    WHERE m.space_id = ?
    ORDER BY m.role = 'owner' DESC, m.role = 'admin' DESC, u.name
  `).all(space.id);
  const owner_rejoins = ['owner', 'admin'].includes(space.role) ? db.prepare(`
    SELECT user_id, agent_denied FROM owner_rejoins WHERE tenant_id = ? AND space_id = ?
  `).all(space.tenant_id, space.id) : [];
  return { members, owner_rejoins };
}

function requireManager(space, role) {
  if (role === 'owner') fail(403, '请通过所有权转移变更空间所有者');
  if (space.role === 'owner') return;
  if (space.role !== 'admin' || role === 'admin') fail(403, '没有管理此成员的权限');
}

function assignableRole(space, role) {
  requireManager(space, role);
  if (!['admin', 'editor', 'viewer'].includes(role)) fail(400, '角色无效');
  return role;
}

function agentAccess(space, body, previous = 'inherit') {
  if (body.agent_access === undefined) return previous;
  requireOwner(space);
  if (!['inherit', 'allow', 'deny'].includes(body.agent_access)) fail(400, 'Agent 运行权限无效');
  return body.agent_access;
}

// A space-wide revision keeps a re-added membership distinct from its deleted predecessor.
function nextMembershipVersion(spaceId) {
  return db.prepare('UPDATE spaces SET version = version + 1 WHERE id = ? RETURNING version')
    .get(spaceId).version;
}

function addMember(req) {
  const space = getSpace(req.user, req.params.spaceId);
  const role = assignableRole(space, req.body.role);
  const userId = requiredText(req.body.user_id, '用户编号');
  const user = db.prepare('SELECT id FROM users WHERE tenant_id = ? AND id = ? AND active = 1')
    .get(space.tenant_id, userId);
  if (!user) fail(404, '找不到该企业的有效用户');
  if (db.prepare('SELECT 1 FROM members WHERE space_id = ? AND user_id = ?').get(space.id, userId)) {
    fail(409, '该用户已是空间成员');
  }
  const key = [space.tenant_id, space.id, userId];
  const prior = db.prepare('SELECT agent_denied FROM owner_rejoins WHERE tenant_id=? AND space_id=? AND user_id=?')
    .get(...key);
  if (prior && space.role !== 'owner') fail(403, '该成员曾有单独权限限制，仅空间所有者可重新添加');
  const version = nextMembershipVersion(space.id);
  const access = agentAccess(space, req.body, prior?.agent_denied ? 'deny' : 'inherit');
  db.prepare(`INSERT INTO members (tenant_id, space_id, user_id, role, version, agent_access) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(...key, role, version, access);
  if (prior) db.prepare('DELETE FROM owner_rejoins WHERE tenant_id=? AND space_id=? AND user_id=?').run(...key);
  audit(req, 'member.add', { space_id: space.id, target_id: userId, version, detail: role + ' / ' + access });
  return { ok: true };
}

function changeMember(req) {
  const space = getSpace(req.user, req.params.spaceId);
  const { userId } = req.params;
  const leaving = req.method === 'DELETE' && userId === req.user.id;
  if (!space.role) fail(403, '需要空间成员权限');
  const member = db.prepare(`
    SELECT m.role, m.version, m.agent_access, u.active FROM members m JOIN users u ON m.user_id = u.id
    WHERE m.space_id = ? AND m.user_id = ?
  `).get(space.id, userId);
  if (!member) fail(404, '找不到该成员');
  if (!leaving || member.role === 'owner') requireManager(space, member.role);
  checkVersion(member, req.body.version);
  const version = nextMembershipVersion(space.id);
  const event = { space_id: space.id, target_id: userId, version };
  if (req.method === 'DELETE') {
    if (space.pending_owner_id === userId) {
      db.prepare('UPDATE spaces SET pending_owner_id = NULL, recovery_by = NULL WHERE id = ?').run(space.id);
      audit(req, 'transfer.cancel', event);
    }
    // A replacement editor membership would restore every default action.
    // Guard only lost restrictions, so ordinary departures remain reversible by admins.
    const key = [space.tenant_id, space.id, userId];
    const restricted = db.prepare(`SELECT 1 FROM resource_acl a JOIN resources r ON r.id=a.resource_id
      WHERE a.tenant_id=? AND a.space_id=? AND a.user_id=? AND r.deleted_at IS NULL
        AND a.access <> 'inherit' AND (a.access <> 'write' OR NOT a.can_download
          OR (r.kind='agent' AND NOT a.can_run)
          OR (r.kind='kb' AND (NOT a.can_search OR NOT a.can_read))) LIMIT 1`).get(...key);
    if (member.agent_access === 'deny' || restricted) {
      db.prepare('INSERT INTO owner_rejoins (tenant_id, space_id, user_id, agent_denied) VALUES (?,?,?,?)')
        .run(...key, Number(member.agent_access === 'deny'));
    }
    revokeMember(req, space.id, userId);
    db.prepare('DELETE FROM members WHERE space_id = ? AND user_id = ?').run(space.id, userId);
    audit(req, leaving ? 'member.leave' : 'member.remove', { ...event, detail: member.role });
  } else {
    if (!member.active) fail(409, '该用户已停用');
    const role = assignableRole(space, req.body.role);
    if (member.role !== role) revokeMember(req, space.id, userId, true, role);
    const access = agentAccess(space, req.body, member.agent_access);
    db.prepare('UPDATE members SET role = ?, version = ?, agent_access = ? WHERE space_id = ? AND user_id = ?')
      .run(role, version, access, space.id, userId);
    audit(req, 'member.role', { ...event, detail: member.role + ' → ' + role + ' / ' + access });
  }
  return { ok: true };
}

function eligibleMembers(spaceId) {
  return db.prepare(`SELECT m.user_id FROM members m JOIN users u ON u.id=m.user_id
    WHERE m.space_id=? AND m.role<>'owner' AND u.active=1 ORDER BY u.name`).all(spaceId).map(m => m.user_id);
}

// Only the enterprise administrator sees the offboarding summary. No resource
// contents or membership access are granted by reviewing or requesting a handoff.
function ownership(req) {
  if (!req.user.is_admin) fail(403, '需要企业管理员权限');
  const owner = db.prepare('SELECT id,active,version FROM users WHERE tenant_id=? AND id=?')
    .get(req.user.tenant_id, req.params.id);
  if (!owner) fail(404, '找不到该用户');
  const spaces = db.prepare(`SELECT s.id,s.name,s.version,s.pending_owner_id,
    (SELECT count(*) FROM grants g JOIN resources r ON r.id=g.resource_id
      WHERE r.space_id=s.id AND g.active=1) AS grants,
    (SELECT count(*) FROM source_schedules p JOIN resources r ON r.id=p.resource_id
      WHERE r.space_id=s.id AND p.owner_id=s.owner_id) AS schedules
    FROM spaces s WHERE s.tenant_id=? AND s.owner_id=? ORDER BY s.name`).all(req.user.tenant_id, owner.id);
  if (!owner.active) for (const space of spaces) space.candidates = eligibleMembers(space.id);
  return { owner, spaces };
}

export function cancelInvalidTransfers(req, userId, active) {
  const rows = db.prepare(`SELECT id,version,pending_owner_id FROM spaces
    WHERE tenant_id=$tenant AND pending_owner_id IS NOT NULL AND (
      ($active=1 AND owner_id=$user AND recovery_by IS NOT NULL)
      OR ($active=0 AND (pending_owner_id=$user OR recovery_by=$user)))`)
    .all({ tenant: req.user.tenant_id, user: userId, active });
  for (const row of rows) {
    db.prepare('UPDATE spaces SET pending_owner_id=NULL,recovery_by=NULL,version=version+1 WHERE id=?').run(row.id);
    audit(req, 'transfer.cancel', { space_id: row.id, target_id: row.pending_owner_id,
      version: row.version + 1, detail: active ? '原所有者已恢复' : '交接相关账号已停用' });
  }
}

function requestRecovery(req) {
  if (!req.user.is_admin) fail(403, '仅企业管理员可发起应急交接');
  const space = getSpace(req.user, req.params.spaceId);
  checkVersion(space, req.body.version);
  const owner = db.prepare('SELECT active,version FROM users WHERE id=?').get(space.owner_id);
  checkVersion(owner, req.body.owner_version);
  if (owner.active || space.owner_id !== req.body.owner_id) fail(409, '原所有者仍在使用或已变更');
  if (space.pending_owner_id) fail(409, '已有待确认的交接，请先撤销或等待确认');
  const toUser = requiredText(req.body.to_user_id, '继任者');
  const reason = requiredText(req.body.reason, '交接原因', 200);
  const candidates = eligibleMembers(space.id);
  if (candidates.length ? !candidates.includes(toUser) :
      !db.prepare('SELECT 1 FROM users WHERE id=? AND tenant_id=? AND active=1').get(toUser, space.tenant_id)) {
    fail(400, '请指定有效继任者，有在用成员的空间须在空间内交接');
  }
  db.prepare('UPDATE spaces SET pending_owner_id=?,recovery_by=?,version=version+1 WHERE id=?')
    .run(toUser, req.user.id, space.id);
  audit(req, 'transfer.recovery', { space_id: space.id, target_id: toUser, version: space.version + 1,
    detail: '原所有者 ' + space.owner_id + ' · ' + reason });
  return { version: space.version + 1 };
}

function requestTransfer(req) {
  const space = getSpace(req.user, req.params.spaceId);
  requireOwner(space);
  checkVersion(space, req.body.version);
  if (space.pending_owner_id) fail(409, '已有待确认的所有权转移');
  const toUser = requiredText(req.body.to_user_id, '继任者');
  const candidate = db.prepare(`
    SELECT 1 FROM members m JOIN users u ON u.id = m.user_id
    WHERE m.space_id = ? AND m.user_id = ? AND m.role <> 'owner' AND u.active = 1
  `).get(space.id, toUser);
  if (!candidate) fail(400, '请选择空间内其他有效成员');
  db.prepare('UPDATE spaces SET pending_owner_id = ?, version = version + 1 WHERE id = ?')
    .run(toUser, space.id);
  audit(req, 'transfer.request', { space_id: space.id, target_id: toUser, version: space.version + 1 });
  return { ok: true };
}

function decideTransfer(req) {
  const { decision, spaceId } = req.params;
  const space = getSpace(req.user, spaceId);
  if (!['accept', 'reject', 'cancel'].includes(decision)) fail(400, '无效的转移操作');
  const inactive = !db.prepare('SELECT active FROM users WHERE id=?').get(space.owner_id).active;
  if (decision === 'cancel') {
    if (!(req.user.is_admin && inactive)) requireOwner(space);
  } else if (space.pending_owner_id !== req.user.id || (!space.role && !space.recovery_by)) {
    fail(403, '仅指定继任者可以确认');
  }
  if (!space.pending_owner_id) fail(409, '所有权转移已失效');
  checkVersion(space, req.body.version);
  const version = space.version + 1;
  if (decision === 'accept') {
    if (space.recovery_by && (!inactive || (!space.role && eligibleMembers(space.id).length))) {
      fail(409, '成员状态已变化，请重新发起交接');
    }
    revokeMember(req, spaceId, space.owner_id, true);
    revokeMember(req, spaceId, req.user.id, true);
    const updateRole = db.prepare('UPDATE members SET role = ?, version = ? WHERE space_id = ? AND user_id = ?');
    updateRole.run('admin', version, spaceId, space.owner_id);
    if (space.role) updateRole.run('owner', version, spaceId, req.user.id);
    else {
      // An empty space can be recovered without admitting the nominee before acceptance.
      db.prepare(`INSERT INTO members (tenant_id,space_id,user_id,role,version) VALUES (?,?,?,'owner',?)`)
        .run(space.tenant_id, spaceId, req.user.id, version);
      db.prepare('DELETE FROM owner_rejoins WHERE space_id=? AND user_id=?').run(spaceId, req.user.id);
    }
    // Outstanding approvals initiated by the previous owner cannot outlive their mandate.
    const outgoing = db.prepare(`
      UPDATE participation SET status = 'rejected', version = version + 1, updated_at = CURRENT_TIMESTAMP
      WHERE (space_id = ? AND status = 'pending') OR
        (status = 'invited' AND hub_id IN (SELECT id FROM hubs WHERE host_space_id = ?))
      RETURNING hub_id, space_id, version
    `).all(spaceId, spaceId);
    for (const row of outgoing) {
      audit(req, 'hub.cancel', { shared_id: row.hub_id, space_id: row.space_id, version: row.version });
    }
  }
  const ownerId = decision === 'accept' ? space.pending_owner_id : space.owner_id;
  db.prepare('UPDATE spaces SET pending_owner_id = NULL, recovery_by=NULL, owner_id = ?, version = ? WHERE id = ?')
    .run(ownerId, version, spaceId);
  audit(req, 'transfer.' + decision, { space_id: spaceId, target_id: space.pending_owner_id, version });
  return { ok: true };
}

function createHub(req) {
  const host = getSpace(req.user, requiredText(req.body.space_id, '发起空间'));
  requireOwner(host);
  const name = requiredText(req.body.name, '共享空间名称');
  const existing = db.prepare('SELECT 1 FROM hubs WHERE tenant_id = ? AND name = ? AND dissolved_at IS NULL')
    .get(host.tenant_id, name);
  if (existing) fail(409, '当前企业已有同名共享空间');
  const hubId = id();
  db.prepare('INSERT INTO hubs (id, tenant_id, name, host_space_id) VALUES (?, ?, ?, ?)')
    .run(hubId, host.tenant_id, name, host.id);
  db.prepare(`INSERT INTO participation (tenant_id, hub_id, space_id, status) VALUES (?, ?, ?, 'active')`)
    .run(host.tenant_id, hubId, host.id);
  audit(req, 'hub.create', { shared_id: hubId, space_id: host.id, version: 1 });
  return { id: hubId };
}

function dissolveHub(req) {
  const hub = getHub(req.user, req.params.hubId);
  if (hub.admin_id !== req.user.id) fail(403, '仅发起空间所有者可以解散共享空间');
  checkVersion(hub, req.body.version);
  const active = db.prepare(`SELECT space_id FROM participation WHERE hub_id = ? AND status = 'active'`)
    .all(hub.id);
  for (const row of active) revokeParticipation(req, hub.id, row.space_id);
  db.prepare(`
    UPDATE participation SET status = 'left', version = version + 1, updated_at = CURRENT_TIMESTAMP
    WHERE hub_id = ? AND status IN ('pending', 'invited', 'active')
  `).run(hub.id);
  db.prepare('UPDATE hubs SET dissolved_at = CURRENT_TIMESTAMP, version = version + 1 WHERE id = ?')
    .run(hub.id);
  audit(req, 'hub.dissolve', { shared_id: hub.id, space_id: hub.host_space_id, version: hub.version + 1 });
  return { ok: true };
}

// Every approval must come from the party opposite the initiator.
const transitions = {
  apply:   { from: ['new', 'left', 'rejected'], to: 'pending', by: 'owner' },
  invite:  { from: ['new', 'left', 'rejected'], to: 'invited', by: 'host' },
  approve: { from: ['pending'], to: 'active', by: 'host' },
  reject:  { from: ['pending'], to: 'rejected', by: 'host' },
  accept:  { from: ['invited'], to: 'active', by: 'owner' },
  decline: { from: ['invited'], to: 'rejected', by: 'owner' },
  leave:   { from: ['active'], to: 'left', by: 'owner' },
  remove:  { from: ['active'], to: 'left', by: 'host' },
};

function changeParticipation(req) {
  const { hubId, spaceId, decision } = req.params;
  const hub = getHub(req.user, hubId);
  const space = getSpace(req.user, spaceId);
  if (spaceId === hub.host_space_id) fail(409, '发起空间需要通过解散共享空间结束参与');
  const current = db.prepare('SELECT status, version FROM participation WHERE hub_id = ? AND space_id = ?')
    .get(hubId, spaceId);
  const status = current?.status ?? 'new';
  let transition = Object.hasOwn(transitions, decision) && transitions[decision];
  if (decision === 'cancel') {
    transition = { from: ['pending', 'invited'], to: 'rejected', by: status === 'pending' ? 'owner' : 'host' };
  }
  if (!transition) fail(400, '无效的参与操作');
  if (transition.by === 'owner') requireOwner(space);
  else if (hub.admin_id !== req.user.id) fail(403, '仅共享空间管理员可以执行此操作');
  if (!transition.from.includes(status)) fail(409, '参与状态已变更，请刷新后重试');
  if (current) checkVersion(current, req.body.version);
  if (transition.to === 'left') revokeParticipation(req, hubId, spaceId);
  const next = db.prepare(`
    INSERT INTO participation (tenant_id, hub_id, space_id, status) VALUES (?, ?, ?, ?)
    ON CONFLICT (hub_id, space_id) DO UPDATE SET
      status = excluded.status, version = version + 1, updated_at = CURRENT_TIMESTAMP
    RETURNING version
  `).get(space.tenant_id, hubId, spaceId, transition.to);
  db.prepare('UPDATE hubs SET version = version + 1 WHERE id = ?').run(hubId);
  audit(req, 'hub.' + decision, {
    shared_id: hubId, space_id: spaceId, version: next.version, detail: status + ' → ' + transition.to,
  });
  return { ok: true };
}

export default function registerSpaces(app) {
  app.get('/api/users/:id/ownership', route(ownership));
  app.post('/api/spaces/:spaceId/recovery', route(requestRecovery));
  app.get('/api/spaces', route(spaceDirectory));
  app.post('/api/spaces', route(createSpace));
  app.patch('/api/spaces/:spaceId', route(renameSpace));
  app.get('/api/spaces/:spaceId/members', route(listMembers));
  app.post('/api/spaces/:spaceId/members', route(addMember));
  app.patch('/api/spaces/:spaceId/members/:userId', route(changeMember));
  app.delete('/api/spaces/:spaceId/members/:userId', route(changeMember));
  app.post('/api/spaces/:spaceId/transfer', route(requestTransfer));
  app.post('/api/spaces/:spaceId/transfer/:decision', route(decideTransfer));
  app.post('/api/hubs', route(createHub));
  app.delete('/api/hubs/:hubId', route(dissolveHub));
  app.post('/api/hubs/:hubId/spaces/:spaceId/:decision', route(changeParticipation));
}
