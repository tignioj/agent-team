import { audit, checkVersion, db, fail, id, requiredText, route } from './core.js';

export function pendingAdmin(user) {
  return db.prepare(`SELECT id,from_user_id,to_user_id,reason,expires_at FROM admin_handoffs
    WHERE tenant_id=? AND expires_at>? AND (from_user_id=? OR to_user_id=?)`)
    .get(user.tenant_id, Date.now(), user.id, user.id);
}

function nominate(req) {
  const { user, body } = req;
  if (!user.is_admin) fail(403, '只有企业管理员可以交接自己的企业管理权限');
  checkVersion(user, body.version);
  const candidate = requiredText(body.to_user_id, '继任者');
  const reason = requiredText(body.reason, '交接原因', 200);
  const recipient = db.prepare('SELECT version FROM users WHERE id=? AND tenant_id=? AND active=1 AND is_admin=0')
    .get(candidate, user.tenant_id);
  if (!recipient) fail(400, '请选择本企业在用的普通成员');
  checkVersion(recipient, body.to_version);
  db.prepare('DELETE FROM admin_handoffs WHERE expires_at<=?').run(Date.now());
  if (db.prepare('SELECT 1 FROM admin_handoffs WHERE tenant_id=?').get(user.tenant_id)) fail(409, '已有待接受的企业交接');
  const key = id();
  db.prepare(`INSERT INTO admin_handoffs (id,tenant_id,from_user_id,to_user_id,reason,expires_at)
    VALUES(?,?,?,?,?,?)`).run(key, user.tenant_id, user.id, candidate, reason, Date.now()+7*86400000);
  audit(req, 'admin.nominate', { target_id: candidate, detail: reason });
  return { id: key };
}

function resolve(req) {
  const { user } = req;
  const pending = pendingAdmin(user);
  if (!pending || pending.id !== req.params.id) fail(404, '交接已失效或无权查看');
  const { from_user_id: from, to_user_id: to } = pending;
  const { decision } = req.params;
  if (!['accept','reject','cancel'].includes(decision)) fail(400, '请选择接受、拒绝或撤销');
  if (user.id !== (decision === 'cancel' ? from : to)) fail(403, '无权处理这项企业交接');
  db.prepare('DELETE FROM admin_handoffs WHERE id=?').run(pending.id);
  if (decision === 'accept') {
    // Atomic role swap. A pending handoff is invalidated on either account
    // changing state. Check both participants again before promoting anyone.
    const changed = db.prepare(`UPDATE users SET is_admin=1-is_admin, version=version+1
      WHERE tenant_id=? AND active=1 AND ((id=? AND is_admin=1) OR (id=? AND is_admin=0))`)
      .run(user.tenant_id, from, to);
    if (changed.changes !== 2) fail(409, '交接双方账号状态已变化');
    db.prepare('DELETE FROM invitations WHERE tenant_id=? AND created_by=?').run(user.tenant_id, from);
    db.prepare('DELETE FROM sessions WHERE user_id=? AND digest<>?').run(to, req.sessionDigest);
  }
  audit(req, 'admin.' + decision, { target_id: user.id === to ? from : to });
}

export function registerAdminHandoffs(app) {
  app.post('/api/admin-handoffs', route(nominate));
  app.post('/api/admin-handoffs/:id/:decision', route(resolve));
}
