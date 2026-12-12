// Reproducible single-process timings with synthetic data only. Dynamic
// imports keep this command away from the deployment database and services.
import assert from 'node:assert/strict';
process.env.DB_PATH = ':memory:';
const { initialize, db, digest } = await import('../server/core.js');
const { visibleResources, requireResource } = await import('../server/resource-access.js');
const { search } = await import('../server/knowledge.js');
const { split } = await import('../server/indexing.js');
const { workbench } = await import('../server/workbench.js');
initialize();

const actor = { id: 'reader', tenant_id: 'pilot' };
const path = { space_id: 'support', shared_id: null };
const count = 3000, documents = 400, rounds = 30;
const agents = 100, libraries = 250;

function seed() {
  db.exec(`BEGIN;
    INSERT INTO tenants VALUES('pilot','试点');
    INSERT INTO users(id,tenant_id,email,name,password_hash) VALUES('reader','pilot','reader@example.test','用户','fixture');
    INSERT INTO spaces(id,tenant_id,name,owner_id) VALUES('support','pilot','售后','reader');
    INSERT INTO members(tenant_id,space_id,user_id,role) VALUES('pilot','support','reader','owner');`);
  const addResource = db.prepare("INSERT INTO resources(id,tenant_id,space_id,name,kind) VALUES(?,'pilot','support',?,?)");
  const version = db.prepare(`INSERT INTO resource_versions(tenant_id,resource_id,version,content,digest,author_id,name)
    VALUES('pilot',?,1,'',?,'reader',?)`);
  const doc = db.prepare(`INSERT INTO document_versions(tenant_id,resource_id,document_id,revision,valid_from,
    scope,name,content,size,digest,author_id,index_user_id,status,chunk_count)
    VALUES('pilot','kb',?,1,1,'shared',?,?,?,?,'reader','reader','ready',?)`);
  const chunk = db.prepare('INSERT INTO document_chunks(version_id,ordinal,offset,body) VALUES(?,?,?,?)');
  const agent = db.prepare("INSERT INTO agent_versions(tenant_id,resource_id,version,config) VALUES('pilot',?,1,?)");
  const config = JSON.stringify({ engine: 'local', sources: [{ id: 'kb', version: 1, mode: 'search' }] });
  for (let n = 0; n < count; n++) {
    const id = n ? 'file-' + n : 'kb';
    const kind = n < libraries ? 'kb' : n < libraries + agents ? 'agent' : 'file';
    const name = n ? kind + ' ' + n : '服务指南';
    addResource.run(id, name, kind);
    version.run(id, digest(''), name);
    if (kind === 'agent') agent.run(id, config);
  }
  for (let i = 0; i < documents; i++) {
    const title = i === 0 ? '保修政策.md' : '售后记录-' + i + '.md';
    const body = (i === 0 ? '家用产品的保修期为两年。错误码 E-502 表示离线。' : '售后服务回访 ' + i + '。') +
      '产品交付后记录服务时间、地区与回访进度。'.repeat(95);
    const pieces = split(body);
    const { lastInsertRowid } = doc.run('doc-' + i, title, body, Buffer.byteLength(body), digest(body), pieces.length);
    pieces.forEach((row, n) => chunk.run(lastInsertRowid, n + 1, row.offset, row.body));
  }
  db.exec('COMMIT');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

function measure(label, fn) {
  for (let i = 0; i < 4; i++) fn();
  const times = [];
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const percentile = n => times[Math.ceil(rounds * n) - 1].toFixed(2);
  console.log(label, '· P50', percentile(.5), 'ms · P95', percentile(.95), 'ms');
}

try {
  seed();
  console.log(process.version, '· 单进程内存 SQLite ·', count, '项资源 ·', documents, '篇文档 · 每项', rounds, '次');
  const page = options => visibleResources(actor, path, null, '', null, { limit: 20, ...options });
  const [after, version] = page().next.split(':');
  measure('单项权限', () => assert.equal(requireResource(actor, path, 'kb').id, 'kb'));
  measure('资源首页', () => assert.equal(page().items.length, 20));
  measure('资源次页', () => assert.equal(page({ after, version: +version }).items.length, 20));
  console.log('含', agents, '个 Agent 和', libraries, '个知识库，所有 Agent 使用同一份最新资料');
  const board = query => workbench({ user: actor, params: { spaceId: path.space_id }, query });
  measure('工作台提醒', () => assert.equal(board({ summary: '1' }).attention, false));
  measure('工作台首页', () => assert.equal(board({}).updates.items.length, 0));
  const run = (q, mode = 'hybrid') => search({ user: actor, params: { id: 'kb' }, method: 'GET', query: { ...path, q, mode } });
  measure('精确匹配', () => assert.equal(run('保修期', 'exact').results[0].id, 'doc-0'));
  measure('短中文组合检索', () => assert.equal(run('保修期').results[0].id, 'doc-0'));
  measure('组合检索', () => assert.equal(run('家用产品保修期多久').results[0].id, 'doc-0'));
  measure('高频短语', () => {
    const hits = run('服务时间');
    assert.equal(hits.truncated, true);
    assert.ok(hits.results.length && hits.results.every(hit => hit.match === '服务时间'));
  });
  measure('错误码查询', () => assert.equal(run('错误码 E-502').results[0].id, 'doc-0'));
  measure('短型号无命中', () => assert.equal(run('型号 A7 保修期').results.length, 0));
  measure('无命中查询', () => assert.equal(run('差旅报销标准').results.length, 0));
} finally {
  db.close();
}
