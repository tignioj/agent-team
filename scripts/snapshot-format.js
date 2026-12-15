// The first releases predate schema version numbers. Recognize whole feature
// groups in release order so a damaged newer DB cannot pass as a legacy one.
const base = {
  tenants: 'id name',
  users: 'id tenant_id email name password_hash active is_admin version',
  sessions: 'digest user_id expires_at',
  invitations: 'id tenant_id email digest expires_at created_by',
  audit_events: 'id tenant_id executor action result created_at',
  spaces: 'id tenant_id name owner_id version pending_owner_id',
  members: 'space_id user_id tenant_id role version',
  hubs: 'id tenant_id name host_space_id version',
  participation: 'tenant_id hub_id space_id status version',
  resources: 'id tenant_id space_id name kind version updated_at',
  resource_versions: 'tenant_id resource_id version content digest author_id',
  resource_acl: 'tenant_id resource_id space_id user_id access can_download version',
  grants: 'id tenant_id shared_id resource_id resource_version target_space_id role access can_download active version',
  drafts: 'id tenant_id resource_id base_version content author_id space_id shared_id grant_id status version',
  exports: 'id tenant_id resource_id resource_version user_id space_id shared_id grant_id status content',
};

const groups = [
  ['document_versions', 'document_drafts', 'document_chunks', 'document_search'],
  ['agent_limits', 'agent_model_calls', 'agent_policies', 'agent_runs', 'agent_versions', 'app_deployments',
    'artifact_citations', 'artifact_inputs', 'data_connections', 'imported_documents', 'mcp_endpoints', 'mcp_tokens',
    'oidc_flows', 'oidc_identities', 'skill_versions', 'skills', 'source_schedules'],
  ['chat_agents', 'chat_denials', 'chat_members', 'chat_messages', 'chats', 'sandbox_instances', 'sandbox_settings'],
  ['agent_conversations', 'agent_memories', 'agent_tools', 'chat_tasks', 'conversation_turns',
    'skill_offers', 'tool_calls', 'tool_reconciliations'],
  ['space_sources'],
  ['chat_task_events'],
  ['tenant_models'],
];

export function snapshotFormat(db) {
  const tables = new Map(db.prepare("SELECT name,type FROM pragma_table_list WHERE schema='main'").all()
    .map(row => [row.name, row.type]));
  const columns = table => new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name));
  const valid = name => tables.get(name) === (name === 'document_search' ? 'virtual' : 'table');
  for (const [table, required] of Object.entries(base)) {
    const present = columns(table);
    if (!valid(table) || required.split(' ').some(key => !present.has(key))) {
      throw new Error('文件不是受支持的同域数据库，或基础表不完整');
    }
  }
  let last = groups.findLastIndex(group => group.some(name => tables.has(name)));
  // A removed module must not look like a clean pre-module installation.
  if (columns('resources').has('deleted_at') || columns('resource_versions').has('name')) last = Math.max(last, 0);
  if (columns('members').has('agent_access')) last = Math.max(last, 1);
  const importOrigins = columns('document_versions').has('source_connection_id');
  if (importOrigins) last = Math.max(last, 1);
  if (columns('data_connections').has('policy_version')) last = Math.max(last, 4);
  if (columns('chat_tasks').has('pilot') ||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='chat_task_failure_history'").get()) {
    last = Math.max(last, 5);
  }
  if (groups.slice(0, last + 1).flat().some(name => !valid(name)) ||
      (last >= 1 && !valid('owner_rejoins')) || (last >= 3 && !valid('admin_handoffs'))) {
    throw new Error('同域数据库表不完整，请检查备份来源');
  }
  if (last >= 0) {
    const fts = db.prepare("SELECT sql FROM sqlite_schema WHERE name='document_search'").get();
    if (!/USING\s+fts5\s*\(/i.test(fts?.sql) || !/content\s*=\s*'document_chunks'/i.test(fts?.sql)) {
      throw new Error('全文索引结构异常');
    }
  }
  const evidenceDigests = columns('resources').has('evidence_digest');
  const turnDigests = columns('conversation_turns').has('turn_digest');
  const runs = columns('agent_runs');
  const bindingTrials = runs.has('binding_trial');
  const linked = runs.has('conversation_id') && runs.has('tool_result_id');
  // Before first startup the raw SQL tables can exist without the ALTERs.
  // Existing conversations must never be upgraded past missing run links.
  if (last >= 3 && !linked &&
    db.prepare('SELECT 1 FROM agent_conversations UNION ALL SELECT 1 FROM conversation_turns UNION ALL SELECT 1 FROM agent_runs LIMIT 1').get()) {
    throw new Error('个人对话缺少运行关联字段');
  }
  const legacy = last < groups.length - 1 || !linked || !evidenceDigests || !turnDigests || !importOrigins || !columns('data_connections').has('policy_version') ||
    !bindingTrials || !columns('chat_tasks').has('pilot') || !columns('chat_task_events').has('return_category');
  return { indexed: last >= 0, artifacts: last >= 1, chats: last >= 2, taskPlans: last >= 3, taskHistory: last >= 5,
    conversations: last >= 3 && linked, turnDigests, bindingTrials, cited: columns('artifact_citations').has('cited'),
    evidenceDigests, importOrigins, legacy };
}
