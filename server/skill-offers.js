import { audit, checkVersion, db, fail, id, requiredText, route } from './core.js';
import { activeMember } from './resource-access.js';

function manage(req, owner = false) {
  const member = activeMember(req.user, { space_id: req.params.spaceId, shared_id: null });
  if (member?.role !== 'owner' && (owner || member?.role !== 'admin')) fail(403, '无权管理技能分享');
  return member.role;
}

function targets(req) {
  return db.prepare(`SELECT h.id hub_id,h.name hub,s.id target_id,s.name target,
      p.version source_version, t.version target_version FROM participation p
    JOIN hubs h ON h.id=p.hub_id AND h.dissolved_at IS NULL
    JOIN participation t ON t.hub_id=h.id AND t.space_id<>p.space_id AND t.status='active'
    JOIN spaces s ON s.id=t.space_id WHERE p.tenant_id=? AND p.space_id=? AND p.status='active'
    ORDER BY h.name,s.name`).all(req.user.tenant_id, req.params.spaceId);
}

function offers(req) {
  const role = manage(req);
  const { spaceId } = req.params;
  const rows = db.prepare(`SELECT o.id,o.skill_id,o.revision,o.source_id,o.target_id,o.hub_id,o.expires_at,
      src.name source,dst.name target,h.name hub,s.name,v.instructions,v.format
    FROM skill_offers o JOIN hubs h ON h.id=o.hub_id AND h.dissolved_at IS NULL
    JOIN participation p ON p.hub_id=h.id AND p.space_id=o.source_id AND p.status='active' AND p.version=o.source_version
    JOIN participation t ON t.hub_id=h.id AND t.space_id=o.target_id AND t.status='active' AND t.version=o.target_version
    JOIN spaces src ON src.id=o.source_id JOIN spaces dst ON dst.id=o.target_id
    JOIN skills s ON s.id=o.skill_id AND s.enabled AND s.space_id=o.source_id
    JOIN skill_versions v ON v.skill_id=s.id AND v.revision=o.revision
    WHERE o.tenant_id=? AND (o.source_id=? OR o.target_id=?) AND o.expires_at>CURRENT_TIMESTAMP`)
    .all(req.user.tenant_id, spaceId, spaceId);
  return { targets: role === 'owner' ? targets(req) : [],
    incoming: rows.filter(r => r.target_id === spaceId), outgoing: rows.filter(r => r.source_id === spaceId) };
}

function send(req) {
  manage(req, true);
  const { body, user, params: { spaceId } } = req;
  const { targets, outgoing } = offers(req);
  const dest = targets.find(t => t.hub_id === body.hub_id && t.target_id === body.target_id);
  if (!dest) fail(403, '请选择同一共享空间内的参与空间');
  const skill = db.prepare('SELECT id,version,revision FROM skills WHERE id=? AND space_id=? AND tenant_id=? AND enabled=1')
    .get(requiredText(body.skill_id, '技能'), spaceId, user.tenant_id);
  if (!skill) fail(403, '技能已停用或不可用');
  checkVersion(skill, body.version);
  if (outgoing.some(o => o.skill_id === skill.id && o.revision === skill.revision && o.target_id === dest.target_id)) {
    fail(409, '此版本已向该空间发出邀请');
  }
  const key = id();
  db.prepare(`INSERT INTO skill_offers(id,tenant_id,hub_id,source_id,target_id,source_version,target_version,skill_id,revision)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(key, user.tenant_id, dest.hub_id, spaceId, dest.target_id,
    dest.source_version, dest.target_version, skill.id, skill.revision);
  audit(req, 'skill.share', { space_id: spaceId, shared_id: dest.hub_id, target_id: key, version: skill.revision });
  return { id: key };
}

export function registerOffers(app, root, saveSkill) {
  const path = root + '/skill-offers';
  app.get(path, route(offers));
  app.post(path, route(send));
  app.post(path + '/:offerId', route(req => {
    const { incoming, outgoing } = offers(req);
    const action = req.body.action;
    if (!['accept', 'decline', 'cancel'].includes(action)) fail(400, '请选择有效操作');
    if (action === 'cancel') manage(req, true);
    const offer = (action === 'cancel' ? outgoing : incoming).find(row => row.id === req.params.offerId);
    if (!offer) fail(404, '邀请已处理、过期或不再有效');
    let result;
    if (action === 'accept') {
      const { format, instructions } = offer;
      result = saveSkill({ ...req, user: req.user, method: 'POST', params: { spaceId: req.params.spaceId },
        body: { name: req.body.name, format, instructions } });
      db.prepare('UPDATE skills SET enabled=0 WHERE id=?').run(result.id);
    }
    db.prepare('DELETE FROM skill_offers WHERE id=?').run(offer.id);
    audit(req, 'skill.offer', { space_id: req.params.spaceId, shared_id: offer.hub_id,
      target_id: offer.id, detail: action, version: offer.revision });
    return result;
  }));
}
