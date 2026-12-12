import { createHash, randomUUID } from 'node:crypto';
import { isolatedServer } from '../helpers.js';
import { assess, revision, validateSuite } from './score.js';
import { parseAliases } from '../../shared/search-aliases.ts';

// helpers.js selects :memory: before the application opens SQLite. No model,
// upstream server, scheduler or persistent tenant participates in these runs.
const { processNextIndex, split } = await import('../../server/indexing.js');
const { excerpt } = await import('../../server/retrieval.ts');
const { syncDocuments } = await import('../../server/knowledge.js');
const check = (condition, issue) => { if (!condition) throw new Error(issue); };

function checkedRef(ref, path, documents, item) {
  const doc = documents.get(ref.document_id);
  const expected = doc && revision(doc, item.team);
  const invalid = item.id + ' 返回了权限外的资料、错误版本或无效引文';
  check(expected && ref.kb_id === path.kb && ref.version === path.version && ref.shared_id === path.shared
    && ref.name === doc.name && ref.revision === expected.revision && ref.can_read === !path.shared, invalid);
  const { length, offset, snippet, cited } = ref;
  check(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(length)
    && length > 0 && offset + length <= expected.text.length, invalid);
  check(split(expected.text).some(chunk => {
    const at = offset - chunk.offset;
    return at >= 0 && at + length <= chunk.body.length && excerpt(chunk.body, at, length) === snippet;
  }), invalid);
  return { doc: doc.id, revision: ref.revision, offset, length, snippet, cited };
}

async function exercise({ db, account, call }, suite, { mode, group, aliases, team: audience }) {
  const selected = suite.cases.filter(item => (group === 'all' || item.split === group) &&
    (audience === 'all' || item.team === audience));
  check(selected.length > 0, '当前分组没有题目');
  // Multiple passes in one process share an in-memory database. Keep each
  // pass in a separate tenant with its own users, grants and usage counters.
  const suffix = '+' + randomUUID() + '@example.test';
  const owner = account('product' + suffix, '产品');
  const support = account('support' + suffix, '售后', owner.tenant_id);
  const editor = account('editor' + suffix, '售后成员', owner.tenant_id);
  const aliasesHash = aliases.length && createHash('sha256').update(JSON.stringify(aliases)).digest('hex');
  const post = (actor, url, body, status) => call(actor.cookie, 'POST', url, body, status);
  async function team(actor, name) {
    const { id } = await post(actor, '/spaces', { name });
    const root = '/spaces/' + id;
    await call(actor.cookie, 'PUT', root + '/agent-policy', { version: 0, daily: 1000, per_member: 1000 });
    return { space_id: id };
  }
  const product = await team(owner, '产品');
  const target = await team(support, '售后');
  await post(support, '/spaces/' + target.space_id + '/members', { user_id: editor.id, role: 'editor' });
  const hub = await post(owner, '/hubs', { ...product, name: '试点' });
  const join = '/hubs/' + hub.id + '/spaces/' + target.space_id;
  await post(support, join + '/apply');
  await post(owner, join + '/approve', { version: 1 });
  const library = await post(owner, '/resources', { ...product, kind: 'kb', name: '售后手册', content: '' });
  const resource = '/resources/' + library.id;
  const docs = new Map();
  let version = 1;
  for (const doc of suite.documents) {
    const result = await post(owner, resource + '/documents', { ...product, version,
      scope: doc.local ? 'local' : 'shared', name: doc.name, content: doc.text });
    docs.set(result.id, doc);
    version = result.version;
  }
  const published = version;
  const grant = await post(owner, resource + '/grants', { shared_id: hub.id,
    target_space_id: target.space_id, resource_version: published, access: 'read', can_search: true, can_read: false });
  for (const [id, doc] of docs) {
    if (!doc.next) continue;
    const updated = await call(owner.cookie, 'PUT', resource + '/documents/' + id, {
      ...product, version, scope: doc.local ? 'local' : 'shared', name: doc.name, content: doc.next });
    version = updated.version;
  }
  while (processNextIndex()) {}
  async function bind(actor, space, kb, version, shared) {
    const agent = await post(actor, '/resources', { ...space, name: '引用核实', kind: 'agent', content: '', agent: {
      engine: 'local', search_mode: mode, ...(aliases.length && { aliases }), max_results: 5,
      sources: [{ id: kb, version, shared_id: shared }], outputs: ['file'],
    } });
    const run = (q, status, output = 'preview') => post(actor, '/resources/' + agent.id + '/runs',
      { ...space, version: 1, q, output, name: '核实结论' }, status);
    return { run, kb, version, shared };
  }
  const paths = {
    product: await bind(owner, product, library.id, version, null),
    support: await bind(editor, target, library.id, published, hub.id),
  };
  const rows = [];
  for (const item of selected) {
    const path = paths[item.team];
    const start = performance.now();
    const response = await path.run(item.q);
    const ms = performance.now() - start;
    check(!response.warnings.length && response.references.length <= 5, item.id + ' 未得到完整的检索结果');
    const references = response.references.map(ref => checkedRef(ref, path, docs, item));
    const sample = { ...item, mode, version: path.version, access: path.shared ? 'shared-search' : 'local-owner',
      ...(aliasesHash && { aliasesHash, retried: !!response.retrieval[0].alias }),
      answer: response.answer, references };
    rows.push({ sample, ms, metrics: assess(item, references) });
  }

  // Negative controls use a synthetic required import after all scored queries.
  // Bypass transport only, then let the same snapshot and Agent checks run.
  const source = await post(owner, '/spaces/' + product.space_id + '/sources',
    { name: '时效验证', kind: 'api', url: 'https://docs.example.org/fixture', ttl_minutes: 5 });
  const connection = await post(owner, resource + '/connectors', { ...product, source_key: source.id, version });
  const marker = 'TX-2098847';
  const latest = syncDocuments({ user: owner }, { id: library.id, version }, connection,
    [{ id: 'fresh', name: '时效检查专用.md', content: marker + ' 仅存在于外部来源。' }]);
  db.prepare('UPDATE data_connections SET expires_at=?, synced_at=? WHERE id=?')
    .run(Date.now() + 300000, Date.now(), connection.id);
  while (processNextIndex()) {}
  const current = await bind(owner, product, library.id, latest.version, null);
  const fresh = await current.run(marker);
  check(fresh.references.some(row => row.name === '时效检查专用.md'), '时效探针未找到有效的外部资料');
  db.prepare('UPDATE data_connections SET expires_at=0 WHERE id=?').run(connection.id);
  const expired = await current.run(marker);
  check(!expired.references.some(row => row.name === '时效检查专用.md') && expired.warnings.some(w => w.includes('必需资料不可用')),
    '未隔离过期资料或未提示缺少必需资料');
  await current.run(marker, 409, 'file');
  await call(owner.cookie, 'PUT', '/grants/' + grant.id, { version: 1, resource_version: latest.version });
  await paths.support.run(marker, 403);
  await call(owner.cookie, 'DELETE', '/grants/' + grant.id, { version: 2 });
  await paths.support.run(marker, 403);
  const calls = db.prepare('SELECT count(*) AS n FROM agent_model_calls c JOIN agent_runs r ON r.id=c.run_id WHERE r.tenant_id=?')
    .get(owner.tenant_id).n;
  check(calls === 0, '离线评测不应包含模型调用');
  return { rows, version, published, mode, group, team: audience,
    controls: { expired: true, wrongVersion: true, revoked: true }, calls };
}

export async function evaluate(input, { mode = 'hybrid', group = 'dev', aliases = [], team = 'all' } = {}) {
  const suite = validateSuite(input);
  check(['hybrid','exact'].includes(mode) && ['dev','holdout','all'].includes(group), '未知检索模式或分组');
  check(['product','support','all'].includes(team), '未知团队');
  aliases = parseAliases(aliases);
  check(!aliases.length || mode === 'hybrid', '用语对照仅支持组合检索');
  const server = await isolatedServer();
  try { return await exercise(server, suite, { mode, group, aliases, team }); }
  finally { await server.close(); }
}
