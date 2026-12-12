import { limitDefaults, policyDefaults } from '../server/agent-defaults.ts';

// Compare the policies that would come back, even when an audit event is
// missing or multiple edits cancel each other out. No identity strings,
// credentials or audit detail leave SQL. These are policy differences,
// not an assertion that a particular user can reach a particular document.
function columns(db, schema, table) {
  return new Set(db.prepare('SELECT name FROM pragma_table_info(?,?)').all(table, schema).map(row => row.name));
}

function* accounts(db) {
  yield* db.prepare(`WITH changes AS (
      SELECT b.tenant_id,b.id AS target_id,b.version AS backup_version,n.version AS latest_version,
        n.id IS NULL AS missing,n.active=0 AS disabled,b.is_admin=1 AND n.is_admin=0 AS demoted,
        n.id IS NOT NULL AND (b.email,b.password_hash) IS NOT (n.email,n.password_hash) AS login_changed
      FROM prior.users b LEFT JOIN recent.users n ON (n.tenant_id,n.id)=(b.tenant_id,b.id)
      WHERE b.active=1
    )
    SELECT tenant_id,target_id,backup_version,latest_version,'account' AS access_type,
      CASE WHEN missing THEN 'missing' ELSE 'disabled' END AS change FROM changes WHERE missing OR disabled
    UNION ALL SELECT tenant_id,target_id,backup_version,latest_version,'account','admin_transferred' FROM changes WHERE demoted
    UNION ALL SELECT tenant_id,target_id,backup_version,latest_version,'account','login_changed' FROM changes WHERE login_changed
    ORDER BY tenant_id,target_id,change`).iterate();
  if (!columns(db, 'prior', 'oidc_identities').size) return;
  if (!columns(db, 'recent', 'oidc_identities').size) throw new Error('较新快照缺少企业身份绑定表');
  yield* db.prepare(`SELECT b.tenant_id,b.user_id AS target_id,'account' AS access_type,'identity_changed' AS change
    FROM prior.oidc_identities b JOIN prior.users u ON u.id=b.user_id AND u.active=1
    LEFT JOIN recent.oidc_identities n ON (n.tenant_id,n.user_id)=(b.tenant_id,b.user_id)
    WHERE (b.issuer,b.subject) IS NOT (n.issuer,n.subject) ORDER BY b.user_id`).iterate();
}

// Use the same defaults as initialize() on pre-feature databases. The SQL
// identifiers below are fixed by this module, never taken from a snapshot.
function flags(db, schema, table) {
  const names = columns(db, schema, table);
  const alias = schema === 'prior' ? 'b.' : 'n.';
  const field = (name, fallback) => names.has(name) ? alias + name : fallback;
  return [alias + 'can_download', field('can_read', 1), field('can_search', 1), field('can_run', 0)].join(',');
}

function* localRules(db) {
  const run = schema => columns(db, schema, 'members').has('agent_access')
    ? (schema === 'prior' ? 'b' : 'n') + '.agent_access' : "'inherit'";
  // Even a promotion may remove access to a publication restricted to the
  // old role. Compare roles by equality rather than by an assumed ranking.
  yield* db.prepare(`SELECT b.tenant_id,b.space_id,b.user_id AS target_id,'membership' AS access_type,
      b.version AS backup_version,n.version AS latest_version,
      CASE WHEN n.user_id IS NULL THEN 'removed' WHEN b.role<>n.role THEN 'role_changed' ELSE 'run_changed' END AS change
    FROM prior.members b LEFT JOIN recent.members n USING(tenant_id,space_id,user_id)
    WHERE n.user_id IS NULL OR (b.role,${run('prior')}) IS NOT (n.role,${run('recent')})
    ORDER BY b.space_id,b.user_id`).iterate();

  // A new explicit restriction has no row in the backup. Include both
  // directions, but only for a resource and membership that already existed.
  yield* db.prepare(`WITH candidates AS (
      SELECT tenant_id,space_id,resource_id,user_id FROM prior.resource_acl
      UNION SELECT tenant_id,space_id,resource_id,user_id FROM recent.resource_acl
    )
    SELECT k.tenant_id,k.space_id,k.resource_id,k.user_id AS target_id,'local_rule' AS access_type,
      b.version AS backup_version,n.version AS latest_version,
      CASE WHEN n.access='none' THEN 'denied' ELSE 'changed' END AS change
    FROM candidates k JOIN prior.resources r ON (r.tenant_id,r.space_id,r.id)=(k.tenant_id,k.space_id,k.resource_id)
    JOIN prior.members m ON (m.tenant_id,m.space_id,m.user_id)=(k.tenant_id,k.space_id,k.user_id)
    JOIN recent.members a ON (a.tenant_id,a.space_id,a.user_id)=(k.tenant_id,k.space_id,k.user_id)
    LEFT JOIN prior.resource_acl b ON (b.tenant_id,b.resource_id,b.user_id)=(k.tenant_id,k.resource_id,k.user_id)
    LEFT JOIN recent.resource_acl n ON (n.tenant_id,n.resource_id,n.user_id)=(k.tenant_id,k.resource_id,k.user_id)
    WHERE coalesce(b.access,'inherit')<>coalesce(n.access,'inherit') OR
      (b.access IN ('read','write') AND (${flags(db,'prior','resource_acl')}) IS NOT (${flags(db,'recent','resource_acl')}))
    ORDER BY k.resource_id,k.user_id`).iterate();
}

function* publications(db) {
  yield* db.prepare(`SELECT b.tenant_id,b.space_id,b.hub_id AS shared_id,'participation' AS access_type,'ended' AS change,
      b.version AS backup_version,n.version AS latest_version
    FROM prior.participation b LEFT JOIN recent.participation n USING(tenant_id,space_id,hub_id)
    WHERE b.status='active' AND n.status IS NOT 'active' ORDER BY b.hub_id,b.space_id`).iterate();
  yield* db.prepare(`SELECT b.tenant_id,b.shared_id,b.id AS grant_id,b.resource_id,b.target_space_id,
      b.resource_version,b.version AS backup_version,n.version AS latest_version,'grant' AS access_type,
      CASE WHEN n.id IS NULL THEN 'missing' WHEN n.active=0 THEN 'revoked' ELSE 'changed' END AS change
    FROM prior.grants b LEFT JOIN recent.grants n ON (n.tenant_id,n.shared_id,n.resource_id,n.id)
      =(b.tenant_id,b.shared_id,b.resource_id,b.id)
    WHERE b.active=1 AND (n.active IS NOT 1 OR
      (b.resource_version,b.target_space_id,b.role,b.access,${flags(db,'prior','grants')})
        IS NOT (n.resource_version,n.target_space_id,n.role,n.access,${flags(db,'recent','grants')}))
    ORDER BY b.id`).iterate();

  // A new targeted rule can supersede a general grant without updating
  // the latter. The older rule could apply again after a rollback.
  yield* db.prepare(`SELECT b.tenant_id,b.shared_id,b.id AS grant_id,b.resource_id,b.resource_version,
      n.id AS override_id,n.target_space_id,'grant' AS access_type,'override_added' AS change
    FROM recent.grants n JOIN prior.grants b USING(tenant_id,shared_id,resource_id)
    WHERE n.active=1 AND b.active=1 AND b.id<>n.id AND (b.role='all' OR n.role='all' OR n.role=b.role)
      AND ((b.target_space_id IS NULL AND n.target_space_id IS NOT NULL)
        OR (b.target_space_id IS n.target_space_id AND b.role='all' AND n.role<>'all'))
      AND NOT EXISTS (SELECT 1 FROM prior.grants g WHERE g.active=1 AND g.tenant_id=n.tenant_id
        AND g.shared_id=n.shared_id AND g.resource_id=n.resource_id AND g.role=n.role
        AND g.target_space_id IS n.target_space_id)
    ORDER BY b.id,n.id`).iterate();
}

// A membership loss may result from leaving the space, or from an edit
// logged only as chat.update. A denial outlives removal and re-adding.
function* chatRules(db) {
  if (!columns(db, 'prior', 'chats').size) return;
  if (!columns(db, 'recent', 'chats').size) throw new Error('较新快照缺少群聊表');
  yield* db.prepare(`SELECT b.tenant_id,b.space_id,b.id AS chat_id,b.creator_id AS target_id,
      'chat_leader' AS access_type,'transferred' AS change
    FROM prior.chats b JOIN recent.chats n USING(tenant_id,space_id,id)
    JOIN prior.chat_members m ON m.chat_id=b.id AND m.user_id=b.creator_id
    WHERE b.creator_id<>n.creator_id ORDER BY b.id`).iterate();
  yield* db.prepare(`SELECT b.tenant_id,b.space_id,b.chat_id,b.user_id AS target_id,
      'chat_member' AS access_type,'removed' AS change
    FROM prior.chat_members b LEFT JOIN recent.chat_members n USING(tenant_id,space_id,chat_id,user_id)
    WHERE n.user_id IS NULL ORDER BY b.chat_id,b.user_id`).iterate();
  yield* db.prepare(`SELECT b.tenant_id,b.space_id,b.chat_id,b.agent_id AS resource_id,
      'chat_agent' AS access_type,'removed' AS change
    FROM prior.chat_agents b LEFT JOIN recent.chat_agents n USING(tenant_id,space_id,chat_id,agent_id)
    WHERE n.agent_id IS NULL ORDER BY b.chat_id,b.agent_id`).iterate();
  yield* db.prepare(`SELECT n.tenant_id,n.space_id,n.chat_id,n.agent_id AS resource_id,n.user_id AS target_id,
      'chat_run' AS access_type,'denied' AS change
    FROM recent.chat_denials n JOIN prior.chat_agents a USING(tenant_id,space_id,chat_id,agent_id)
    JOIN prior.chat_members m USING(tenant_id,space_id,chat_id,user_id)
    LEFT JOIN prior.chat_denials b USING(tenant_id,space_id,chat_id,agent_id,user_id)
    WHERE b.user_id IS NULL ORDER BY n.chat_id,n.agent_id,n.user_id`).iterate();
}

// A new limit is significant even when the old policy row was absent.
// Compare a fixed list of flags and ceilings. lock_config has reversed
// polarity, and restoration always forcibly disables the space model.
function* agentRules(db, perAgent) {
  const table = perAgent ? 'agent_limits' : 'agent_policies';
  const key = perAgent ? 'resource_id' : 'space_id';
  const prior = columns(db, 'prior', table);
  if (!prior.size) return;
  const recent = columns(db, 'recent', table);
  if (!recent.size) throw new Error('较新快照缺少 Agent 权限表');
  const defaults = perAgent ? limitDefaults : policyDefaults;
  const fields = Object.keys(defaults).filter(name => name !== 'version' && (perAgent || name !== 'allow_model'));
  const comparisons = fields.map(name => {
    const fallback = Number(defaults[name]);
    const before = prior.has(name) ? 'coalesce(b.' + name + ',' + fallback + ')' : fallback;
    const after = recent.has(name) ? 'n.' + name : fallback;
    const operator = name === 'lock_config' ? '<' : '>';
    return before + operator + after + ' AS ' + name;
  });
  const scope = perAgent ? 'resources' : 'spaces';
  const rows = db.prepare(`SELECT n.tenant_id,${perAgent ? 's.space_id,n.resource_id' : 'n.space_id'},
      b.version AS backup_version,n.version AS latest_version,${comparisons.join(',')}
    FROM recent.${table} n JOIN prior.${scope} s ON (s.tenant_id,s.id)=(n.tenant_id,n.${key})
    LEFT JOIN prior.${table} b ON (b.tenant_id,b.${key})=(n.tenant_id,n.${key})
    ORDER BY n.${key}`).iterate();
  for (const row of rows) {
    const relaxed = fields.filter(name => row[name]);
    if (!relaxed.length) continue;
    for (const name of fields) delete row[name];
    yield { ...row, access_type: perAgent ? 'agent_limits' : 'agent_policy', change: 'relaxed', relaxed };
  }
}

export function* restoredAccess(db) {
  yield* accounts(db);
  yield* localRules(db);
  yield* publications(db);
  yield* chatRules(db);
  yield* agentRules(db, false);
  yield* agentRules(db, true);
}
