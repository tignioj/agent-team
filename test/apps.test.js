import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { setup } from './helpers.js';
import runtime from '../server/app-runtime.js';
import report from '../server/runtime/report.cjs';
import { processNextIndex } from '../server/indexing.js';

const text = '# 客户服务\n退换货说明\n## 技术支持\n售后服务\n<script>alert(1)</script>\n' + 'FAQ\n'.repeat(12);
const deployments = path => '/spaces/' + path.space_id + '/deployments';
const table = ['## 服务台数据', '', '| 城市 | 工单 | 工时 |', '| --- | :---: | ---: |',
  '| 北京 | 2 | 0.1 |', '| 北京 | 10 | 0.2 |', '| 广州 | 1 | -1.2 |', '| 上海 |  |  |',
  '', '其他说明', 'A | B', '--- | ---', '1 | 2'].join('\n');

test('看板只提取首个普通表格，过滤后汇总再分页，拒绝超限和不规则数据', () => {
  const inspect = (content, opts = {}) => report.search({
    q: '', view: 'table', column: -1, sort: -1, offset: 0, content, ...opts,
  });
  const demo = '~~~\na | b\n--- | ---\n1 | 2\n~~~\n' + table;
  const ordered = inspect(demo, { sort: 1, descending: true });
  assert.deepEqual(ordered.columns, ['城市', '工单', '工时']);
  assert.deepEqual(ordered.items.map(row => row[1]), ['10', '2', '1', '']);
  assert.deepEqual(ordered.sums, [null, '13', '-0.9']);
  assert.deepEqual(inspect(table, { column: 0, q: '北京' }).sums, [null, '12', '0.3']);
  assert.equal(inspect(table, { column: 2, q: '北京' }).total, 0);
  const header = '名称 | 数量\n--- | ---\n';
  const escaped = inspect(header + '图\\|表 | 0.000001\n'.repeat(12), { offset: 10 });
  assert.deepEqual(escaped.items, [['图|表', '0.000001'], ['图|表', '0.000001']]);
  assert.equal(escaped.sums[1], '0.000012');
  assert.equal(inspect(header + 'x | 10元').sums[1], null);
  assert.equal(inspect(header + 'x | 001').sums[1], null);
  assert.equal(inspect(header + 'x | 1 | 2', { view: 'text' }).table_issue, 'shape');
  assert.equal(inspect(header + 'x | 1\n'.repeat(1001), { view: 'text' }).table_issue, 'limit');
  assert.equal(inspect(header + 'x | 1', { sort: 3 }).invalid, true);
});

async function fixture(t, label) {
  const { account, call, db } = await setup(t);
  const owner = account(label + '-owner@test.cn', '所有者');
  const partner = account(label + '-partner@test.cn', '合作方', owner.tenant_id);
  const source = await call(owner.cookie, 'POST', '/spaces', { name: '服务' });
  const target = await call(partner.cookie, 'POST', '/spaces', { name: '客户' });
  const local = { space_id: source.id, version: 1 };
  const resource = await call(owner.cookie, 'POST', '/resources', {
    ...local, name: '资料查询', kind: 'app', content: text,
  });
  const app = '/resources/' + resource.id;
  const url = app + '/deployment';
  const query = app + '/app-query';
  const here = url + '?' + new URLSearchParams(local);
  const hub = await call(owner.cookie, 'POST', '/hubs', { ...local, name: '资料' });
  const join = '/hubs/' + hub.id + '/spaces/' + target.id;
  await call(partner.cookie, 'POST', join + '/apply');
  await call(owner.cookie, 'POST', join + '/approve', { version: 1 });
  const shared = { space_id: target.id, shared_id: hub.id, version: 1 };
  const grant = await call(owner.cookie, 'POST', app + '/grants', {
    shared_id: hub.id, access: 'write', target_space_id: target.id, resource_version: 1,
  });
  return { call, db, owner: owner.cookie, partner: partner.cookie, local, shared, app, url, query, here, grant };
}

test('应用仅限来源所有者管理，容器不可用时拒绝请求，切换和查询提交前重新鉴权', async t => {
  process.env.APP_DOCKER = '0';
  const { call, db, owner, partner, local, shared, app, url, query, here, grant } = await fixture(t, 'auth');
  assert.equal((await call(owner, 'GET', here)).enabled, false);
  await call(null, 'GET', here, null, 401);
  await call(owner, 'POST', url, local, 424);
  await call(partner, 'POST', url, shared, 403);
  await call(partner, 'POST', query, { ...shared, version: 2 }, 403);
  await call(owner, 'POST', query, local, 409);
  await call(owner, 'POST', url, { ...local, version: 99 }, 404);

  process.env.APP_DOCKER = '1';
  const removed = [];
  t.mock.method(runtime, 'remove', async token => { removed.push(token); });
  const start = t.mock.method(runtime, 'start', async () => 'test-image');
  await call(owner, 'POST', url, local);
  const { deployment } = await call(owner, 'GET', here);
  const stop = deployments(local) + '/' + deployment.id;
  await call(partner, 'GET', deployments(local), null, 403);
  await call(partner, 'DELETE', stop, {}, 403);
  await call(partner, 'DELETE', deployments(shared) + '/' + deployment.id, {}, 409);
  await call(owner, 'POST', url, local, 409);
  await call(owner, 'POST', query, { ...local, q: {}, section: -1 }, 400);
  await call(owner, 'PUT', app, { ...local, content: '第二版' });
  const replace = { ...local, deployment_id: deployment.id, version: 2 };
  start.mock.mockImplementationOnce(async () => {
    await call(owner, 'DELETE', stop);
    return 'test-image';
  });
  await call(owner, 'POST', url, replace, 409);
  assert.equal((await call(owner, 'GET', here)).deployment, null);
  assert.equal(removed.length, 2);
  await call(owner, 'POST', url, local);
  await call(owner, 'DELETE', stop, {}, 409);
  t.mock.method(runtime, 'query', async () => {
    await call(owner, 'DELETE', '/grants/' + grant.id, { version: grant.version });
    return { items: ['不可放行'] };
  });
  await call(partner, 'POST', query, shared, 403);
  await call(partner, 'POST', query, shared, 403);
  for (let n = 1; n <= 4; n++) {
    const item = await call(owner, 'POST', '/resources', { ...local, name: '资料' + n, kind: 'app', content: 'a' });
    await call(owner, 'POST', '/resources/' + item.id + '/deployment', local, n === 4 ? 429 : 200);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM app_deployments WHERE space_id=?').get(local.space_id).n, 4);
});

test('Agent 生成的应用随知识库撤权，所有者仍可回收已不可见的部署', async t => {
  process.env.APP_DOCKER = '1';
  const { call, db, owner, partner, local, shared } = await fixture(t, 'generated');
  if (process.env.APP_DOCKER_TEST !== '1') {
    t.mock.method(runtime, 'start', async () => 'test-image');
    t.mock.method(runtime, 'remove', async () => {});
    t.mock.method(runtime, 'query', async (id, body) => report.search(body));
  } else t.after(async () => {
    const rows = db.prepare('SELECT id FROM app_deployments WHERE space_id IN (?,?)').all(local.space_id, shared.space_id);
    for (const row of rows) {
      await runtime.remove(row.id);
    }
  });
  const kb = await call(owner, 'POST', '/resources', { ...local, name: '内部资料', kind: 'kb', content: '' });
  const source = '/resources/' + kb.id;
  const file = { name: '导入.txt', content: text };
  const doc = await call(owner, 'POST', source + '/documents', { ...local, ...file });
  assert.equal(processNextIndex(), true);
  const { id, revision } = await call(owner, 'POST', '/spaces/' + local.space_id + '/skills',
    { name: '资料对照', format: 'table', instructions: '按来源汇总' });
  const agent = await call(owner, 'POST', '/resources', { ...local, name: '客户助手', kind: 'agent', content: '',
    agent: { sources: [{ id: kb.id, version: 2, mode: 'read' }], outputs: ['app'], skill: { id, revision } } });
  const { artifact } = await call(owner, 'POST', '/resources/' + agent.id + '/runs', {
    ...local, q: '服务', output: 'app', name: '服务查询',
  });
  const app = '/resources/' + artifact.id;
  const query = app + '/app-query';
  await call(owner, 'POST', app + '/deployment', local);
  const handle = (await call(owner, 'GET', deployments(local))).items[0].id;
  const grant = { shared_id: shared.shared_id, access: 'read', resource_version: 1 };
  await call(owner, 'POST', app + '/grants', grant);
  await call(partner, 'POST', query, shared, 403);
  const permission = await call(owner, 'POST', source + '/grants', { ...grant, resource_version: 2 });
  const result = await call(partner, 'POST', query, { ...shared, q: '售后服务' });
  assert.match(result.items[0].text, /售后服务/);
  assert.equal(result.has_table, true);
  const dashboard = await call(partner, 'POST', query, { ...shared, view: 'table', column: 1, q: '售后' });
  assert.deepEqual(dashboard.columns, ['来源', '摘录']);
  assert.match(dashboard.items[0][1], /售后服务/);

  // Running the shared Agent creates a second, independently deployed app in the receiving space.
  const runs = '/resources/' + agent.id + '/runs';
  await call(owner, 'POST', '/resources/' + agent.id + '/grants', { ...grant, can_run: true });
  const request = { ...shared, q: '服务', output: 'app', name: '售后中心' };
  const received = await call(partner, 'POST', runs, request);
  const copy = '/resources/' + received.artifact.id;
  const receiver = { space_id: shared.space_id, version: 1 };
  await call(partner, 'POST', copy + '/deployment', receiver);
  const search = status => call(partner, 'POST', copy + '/app-query', { ...receiver, q: '售后服务' }, status);
  assert.match((await search(200)).items[0].text, /售后服务/);
  const acl = '/grants/' + permission.id;
  const limited = await call(owner, 'PUT', acl, { version: permission.version, can_read: false });
  await search(403);
  await call(partner, 'POST', query, { ...shared, view: 'table' }, 403);
  await call(partner, 'POST', query, shared, 403);
  await call(partner, 'POST', runs, request, 403);
  const restored = await call(owner, 'PUT', acl, { version: limited.version, can_read: true });
  await search(200);
  await call(owner, 'DELETE', acl, { version: restored.version });
  await search(403);
  await call(partner, 'GET', copy + '?' + new URLSearchParams(receiver), null, 403);
  await call(partner, 'POST', query, shared, 403);
  await call(owner, 'POST', source + '/grants', { ...grant, resource_version: 2 });
  await search(200);
  await call(owner, 'PUT', source + '/documents/' + doc.id, { ...local, ...file, version: 2, scope: 'local' });
  await search(403);
  await call(partner, 'POST', query, shared, 403);
  await call(owner, 'POST', query, local);
  const [entry] = (await call(partner, 'GET', deployments(receiver))).items;
  assert.deepEqual(Object.keys(entry).sort(), ['created_at', 'id', 'state']);
  await call(partner, 'DELETE', deployments(receiver) + '/' + entry.id);

  await call(owner, 'DELETE', source, { ...local, version: 3 });
  await call(partner, 'POST', query, shared, 403);
  await call(owner, 'POST', query, local, 403);
  const hidden = (await call(owner, 'GET', deployments(local))).items.find(row => row.id === handle);
  assert.deepEqual(Object.keys(hidden).sort(), ['created_at', 'id', 'state']);
  await call(owner, 'DELETE', deployments(local) + '/' + handle);
  assert.equal((await call(owner, 'GET', deployments(local))).items.length, 0);
});

test('真实 Docker 隔离、查询、共享、健康检查失败保护与回滚', {
  skip: process.env.APP_DOCKER_TEST !== '1' && '使用 APP_DOCKER_TEST=1 运行容器集成测试',
}, async t => {
  process.env.APP_DOCKER = '1';
  const { call, db, owner, partner, local, shared, app, url, query, here } = await fixture(t, 'docker');
  t.after(async () => {
    for (const row of db.prepare('SELECT id FROM app_deployments WHERE space_id=?').all(local.space_id)) {
      await runtime.remove(row.id);
    }
  });
  const current = async () => (await call(owner, 'GET', here)).deployment;
  await call(owner, 'POST', url, local);
  const first = await current();
  const [container] = JSON.parse(execFileSync('docker', ['inspect', 'team-app-' + first.id], { encoding: 'utf8' }));
  assert.equal(container.HostConfig.NetworkMode, 'none');
  assert.equal(container.HostConfig.ReadonlyRootfs, true);
  assert.equal(container.Config.User, '65532:65532');
  assert.deepEqual(container.HostConfig.CapDrop, ['ALL']);
  assert.equal(container.HostConfig.Memory, 128 * 1024 * 1024);
  assert.equal(container.HostConfig.PidsLimit, 48);
  assert.equal(container.HostConfig.NanoCpus, 500000000);
  assert.deepEqual(container.Mounts, []);
  assert.ok(!JSON.stringify(container).includes('退换货说明'));
  const result = await call(partner, 'POST', query, { ...shared, section: 3, q: '服务' });
  assert.deepEqual(result.items, [{ line: 4, text: '售后服务' }]);
  const page = await call(owner, 'POST', query, { ...local, q: 'faq', offset: 10 });
  assert.equal(page.items.length, 2);
  await call(owner, 'POST', query, { ...local, view: 'table' }, 400);
  await call(owner, 'PUT', app, { ...local, content: table });
  const next = { ...local, deployment_id: first.id, version: 2 };
  const oldImage = process.env.APP_IMAGE;
  process.env.APP_IMAGE = 'sha256:' + '0'.repeat(64);
  try {
    await call(owner, 'POST', url, next, 424);
  } finally {
    if (oldImage) process.env.APP_IMAGE = oldImage;
    else delete process.env.APP_IMAGE;
  }
  assert.equal((await current()).id, first.id);
  assert.equal((await call(partner, 'POST', query, shared)).count, 17);
  await call(owner, 'POST', url, next);
  const filter = { ...local, version: 2, view: 'table', column: 0, sort: 1, descending: true, q: '北京' };
  const dashboard = await call(owner, 'POST', query, filter);
  assert.deepEqual(dashboard.sums, [null, '12', '0.3']);
  assert.deepEqual(dashboard.items.map(row => row[1]), ['10', '2']);
  for (const change of [{ column: 4 }, { sort: -2 }, { view: 'exec' }, { descending: 1 }]) {
    await call(owner, 'POST', query, { ...filter, ...change }, 400);
  }
  await call(partner, 'POST', query, shared, 409);
  await call(partner, 'POST', query, { ...shared, version: 2 }, 403);
  const visible = await call(partner, 'GET', url + '?' + new URLSearchParams(shared));
  assert.equal(visible.deployment, null);
  await call(owner, 'POST', url, { ...local, deployment_id: (await current()).id });
  assert.equal((await call(partner, 'POST', query, shared)).count, 17);
  await call(owner, 'DELETE', deployments(local) + '/' + (await current()).id);
  await call(owner, 'POST', query, local, 409);
  assert.equal(db.prepare('SELECT count(*) AS n FROM app_deployments WHERE space_id=?').get(local.space_id).n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_events WHERE space_id=? AND action='app.rollback'").get(local.space_id).n, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
