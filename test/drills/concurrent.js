import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { drill, ms, until } from './fixture.js';

const { values } = parseArgs({ options: {
  clients: { type: 'string', default: '8' }, rounds: { type: 'string', default: '30' },
  documents: { type: 'string', default: '240' }, imports: { type: 'string', default: '16' },
  exports: { type: 'string', default: '3' }, json: { type: 'boolean' },
} });
function count(key, max) {
  const value = values[key];
  if (!/^[1-9]\d*$/.test(value) || +value > max) throw new Error('--' + key + ' 须为 1 到 ' + max + ' 的整数');
  return +value;
}
const config = { clients: count('clients', 16), rounds: count('rounds', 120),
  documents: count('documents', 500), imports: count('imports', 32), exports: count('exports', 20) };
const records = Array.from({ length: config.imports }, (_, i) => ({
  id: String(i), name: '目录-' + i + '.md', content: '同步标记 ' + i + '。' + '批次更新时覆盖旧的售后服务区域。'.repeat(1800),
}));
const feed = JSON.stringify(records);
let requests = 0;
function upstream(req, res) {
  if (req.method !== 'GET' || req.url !== '/catalog') return res.writeHead(404).end();
  requests++;
  res.setHeader('Content-Type', 'application/json');
  res.end(feed);
}

function stats(times) {
  if (!times.length) return { count: 0 };
  times.sort((a, b) => a - b);
  const p = q => times[Math.ceil(q * times.length) - 1];
  return { count: times.length, p50_ms: p(.5), p95_ms: p(.95), p99_ms: p(.99), max_ms: p(1) };
}

async function prepare({ owner, invite, resource, root, local, here }) {
  const users = [owner];
  for (let i = 1; i < config.clients; i++) users.push(await invite(i));
  const quota = (config.rounds * 2 + 1) * config.clients;
  await owner.api('PUT', root + '/agent-policy', { version: 0, per_member: quota, daily: quota, concurrent: config.clients });
  const kb = await resource('kb', '保修条款');
  const docs = '/resources/' + kb.id + '/documents';
  let policy;
  for (let i = 0; i < config.documents; i++) {
    const doc = await owner.post(docs, { ...local, version: i + 1, name: '服务记录-' + i + '.md',
      content: (i === 0 ? '家用产品的保修期为两年。' : '回访编号 ' + i + '。') + '产品交付后记录服务时间、地区与回访进度。'.repeat(95) });
    policy ??= doc;
  }
  const version = config.documents + 1;
  const agent = await resource('agent', '售后核实', { agent: { search_mode: 'hybrid', sources: [{ id: kb.id, version }] } });
  const room = await owner.post(root + '/chats', { name: '核实群', member_ids: users.map(u => u.id), agent_ids: [agent.id] });
  const actions = {
    resources: async user => assert.equal((await user.get('/resources' + here + '&limit=3')).items.length, 3),
    search: async user => {
      const result = await user.get(docs + '/search' + here + '&mode=hybrid&q=家用产品保修期多久');
      assert.equal(result.version, version);
      assert.equal(result.results[0]?.id, policy.id);
    },
    write: async user => assert.ok((await user.post(root + '/chats/' + room.id + '/messages', { content: '请核实保修条款' })).id),
    agent: async user => {
      const result = await user.post('/resources/' + agent.id + '/runs', { ...local, version: 1, q: '保修期' });
      assert.equal(result.references[0]?.document_id, policy.id);
      assert.equal(result.references[0].version, version);
      assert.match(result.answer, /两年/);
    },
    workbench: async user => assert.ok(Array.isArray((await user.get(root + '/workbench')).recent)),
  };
  return { users, actions };
}

async function measure({ users, actions }, rounds, start) {
  const names = Object.keys(actions);
  const timings = Object.fromEntries(names.map(name => [name, []]));
  const errors = {};
  // Closed loop. Each user has exactly one outstanding foreground request.
  // Rotate the order so a round contains reads, writes and previews together.
  await Promise.all(users.map(async (user, i) => {
    for (let j = 0; j < rounds * names.length; j++) {
      const name = names[(i + j) % names.length];
      const before = performance.now();
      try {
        await actions[name](user);
        timings[name].push(ms(before));
      } catch (error) {
        if (!error.status) throw error;
        const key = name + '_' + error.status;
        errors[key] = (errors[key] ?? 0) + 1;
      }
    }
  }));
  const duration_ms = ms(start);
  const all = stats(Object.values(timings).flat());
  return { ...all, duration_ms, success_per_s: Number((1000 * all.count / duration_ms).toFixed(1)), errors,
    operations: Object.fromEntries(names.map(name => [name, stats(timings[name])])) };
}

async function background({ owner, local, here, idle, health }, { endpoint, kb, upload, file, content }, start) {
  const jobs = [];
  let syncMs, queueMs, peakIndex = 0, peakExports = 0, indexMs, exportMs;
  const samples = [];
  const sync = owner.post(endpoint + '/sync', { ...local, version: 1 }).then(data => {
    assert.deepEqual(data, { version: 2, changed: config.imports });
    syncMs = ms(start);
  });
  const publish = owner.post('/resources/' + upload.id + '/documents',
    { ...local, version: 1, name: '库存.md', content: '到货日期。'.repeat(22000) });
  const enqueue = async () => {
    for (let i = 0; i < config.exports; i++) {
      jobs.push(await owner.post('/resources/' + file.id + '/exports', { ...local, version: 1 }));
    }
    queueMs = ms(start);
  };
  await Promise.all([sync, publish, enqueue()]);
  await until(async () => {
    const state = await health();
    const at = ms(start);
    const index = state.index.queued, pending = state.exports.queued;
    samples.push({ at, index, exports: pending });
    peakIndex = Math.max(peakIndex, index);
    peakExports = Math.max(peakExports, pending);
    if (!index) indexMs ??= at;
    if (!pending) exportMs ??= at;
    return indexMs != null && exportMs != null;
  }, '后台任务');
  assert.ok(await idle());
  assert.equal(requests, 1);
  for (const { id } of jobs) {
    assert.equal((await owner.get('/exports/' + id)).status, 'ready');
    assert.equal(await owner.get('/exports/' + id + '/download'), content);
  }
  for (const [id, number] of [[kb.id, config.imports], [upload.id, 1]]) {
    const { documents, version } = await owner.get('/resources/' + id + '/documents' + here);
    assert.equal(version, 2);
    assert.equal(documents.length, number);
    assert.ok(documents.every(row => row.status === 'ready'));
  }
  const result = await owner.get('/resources/' + kb.id + '/documents/search' + here + '&q=同步标记');
  assert.ok(result.results.length);
  return { samples, sync_ms: syncMs, exports_queued_ms: queueMs, index_drained_ms: indexMs, exports_drained_ms: exportMs,
    observed_index_queue: peakIndex, observed_export_queue: peakExports, imported_bytes: Buffer.byteLength(feed) };
}

// The 512-request window is useful for recent latency but can drop errors
// early in a run. Subtract snapshots taken outside each timed interval.
function serverCounts(before, after) {
  assert.ok(before.since && before.since === after.since, '服务端指标已重置，请重跑演练');
  const delta = {};
  for (const key of ['count', 'server_errors', 'busy']) {
    assert.ok(after[key] >= before[key], '服务端计数倒退，请重跑演练');
    delta[key] = after[key] - before[key];
  }
  return delta;
}

async function run(state) {
  const { owner, connect, resource, idle } = state;
  const work = await prepare(state);
  const source = await connect();
  const upload = await resource('kb', '新入库');
  const content = '演练导出内容。'.repeat(8000);
  const file = await resource('file', '只读报告', { content });
  await until(idle, '准备索引');
  const warm = await measure(work, 1, performance.now());
  assert.deepEqual(warm.errors, {});
  const before = await owner.get('/operations');
  const baseline = await measure(work, config.rounds, performance.now());
  const middle = await owner.get('/operations');
  baseline.server = serverCounts(before.totals, middle.totals);
  const start = performance.now();
  const [loaded, { samples, ...jobs }] = await Promise.all([
    measure(work, config.rounds, start), background(state, { ...source, upload, file, content }, start),
  ]);
  jobs.last_in_load_sample = samples.findLast(item => item.at <= loaded.duration_ms) ?? null;
  const { totals, ...window } = await owner.get('/operations');
  loaded.server = serverCounts(middle.totals, totals);
  for (const phase of [baseline, loaded]) assert.ok(phase.server.count >= phase.count, '服务端样本缺失');
  const final = await owner.get(state.root + '/health');
  assert.equal(final.index.queued + final.exports.queued + final.connections.expired + final.agents.running, 0);
  return { node: process.version, config, baseline, loaded, jobs, window };
}

const report = await drill(run, upstream);
if (values.json) console.log(JSON.stringify(report));
else {
  console.log(report.node, '· 独立磁盘库 · 两轮相同的前台操作', report.config);
  for (const [title, row] of [['仅前台', report.baseline], ['叠加后台', report.loaded]]) {
    console.log(title, '· 前台耗时', row.duration_ms, 'ms · 成功请求/秒', row.success_per_s, '· HTTP 错误', row.errors);
    console.log('本轮服务端计数（含后台接口调用）', row.server);
    console.table({ ...row.operations, overall: statsForDisplay(row) });
  }
  console.log('后台任务（从第二轮开始计时）', report.jobs);
  console.log('服务端最近一次滚动窗口（含准备、查询与队列采样）', report.window);
}
if ([report.baseline, report.loaded].some(row => Object.keys(row.errors).length ||
  row.server.server_errors || row.server.busy) || report.window.server_errors || report.window.busy) process.exitCode = 1;

function statsForDisplay({ count, p50_ms, p95_ms, p99_ms, max_ms }) {
  return { count, p50_ms, p95_ms, p99_ms, max_ms };
}
