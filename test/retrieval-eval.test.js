import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './helpers.js';
import { cases, documents, revision } from './fixtures/retrieval.js';

const { processNextIndex } = await import('../server/indexing.js');

async function corpus(t) {
  const { account, call } = await setup(t);
  const source = account('source@example.com', '产品负责人');
  const support = account('support@example.com', '售后负责人', source.tenant_id);
  const post = (actor, path, body) => call(actor.cookie, 'POST', path, body);
  const local = { space_id: (await post(source, '/spaces', { name: '产品' })).id };
  const target = await post(support, '/spaces', { name: '售后' });
  const hub = await post(source, '/hubs', { ...local, name: '产品协作' });
  const remote = { space_id: target.id, shared_id: hub.id };
  const membership = '/hubs/' + hub.id + '/spaces/' + target.id;
  await post(support, membership + '/apply');
  await post(source, membership + '/approve', { version: 1 });
  const kb = await post(source, '/resources', { ...local, kind: 'kb', name: '售后手册', content: '' });
  const resource = '/resources/' + kb.id;
  const path = resource + '/documents';
  const snapshots = { source: new Map(), support: new Map() };
  let version = 1;
  for (const [name, content, scope] of documents) {
    const doc = await post(source, path, { ...local, version, name, content, scope });
    version = doc.version;
    const entry = { name, content, id: doc.id, revision: 1 };
    snapshots.source.set(name, entry);
    if (scope !== 'local') snapshots.support.set(name, entry);
  }
  await post(source, resource + '/grants', { ...remote, target_space_id: target.id,
    resource_version: version, access: 'read', can_read: false });
  const [name, content] = revision;
  const prev = snapshots.source.get(name);
  await call(source.cookie, 'PUT', path + '/' + prev.id, { ...local, version, name, content });
  snapshots.source.delete(name);
  snapshots.source.set(name, { ...prev, content, revision: 2 });
  while (processNextIndex()) {}
  async function search(role, version, q, mode) {
    const snapshot = snapshots[role];
    // Reproduce the old literal, most-recent-version-first behavior. The
    // evaluation corpus contains at most one occurrence-bearing chunk per doc.
    if (mode === 'recent') return [...snapshot.values()].reverse()
      .filter(doc => doc.content.toLowerCase().includes(q.toLowerCase())).map(doc => doc.name);
    const [who, context] = role === 'source' ? [source, local] : [support, remote];
    const result = await call(who.cookie, 'GET', path + '/search?' + new URLSearchParams({ ...context, version, q, mode }));
    assert.equal(result.version, version);
    assert.equal(result.index, undefined);
    for (const hit of result.results) {
      const expected = snapshot.get(hit.name);
      assert.equal(expected?.id, hit.id, '越权结果 ' + hit.name);
      assert.equal(hit.revision, expected.revision);
      assert.equal(expected.content.slice(hit.offset, hit.offset + hit.length), hit.match);
    }
    return result.results.map(hit => hit.name);
  }
  return search;
}

test('42 题售后检索回归，按身份和版本检查前五条召回、首条命中、拒答与引文定位', async t => {
  const search = await corpus(t);
  const metrics = {};
  const percent = n => (100*n).toFixed(1) + '%';
  for (const mode of ['recent', 'exact', 'hybrid']) {
    const missed = [];
    let recall = 0, mrr = 0, first = 0, correct = 0, answers = 0, none = 0;
    for (const [role, version, q, expected] of cases) {
      const hits = (await search(role, version, q, mode)).slice(0, 5);
      if (expected.length) {
        answers++;
        const rank = hits.findIndex(name => expected.includes(name));
        const found = expected.filter(name => hits.includes(name)).length;
        if (rank === 0) first++;
        if (rank !== -1) mrr += 1 / (rank + 1);
        recall += found / expected.length;
        if (found !== expected.length || rank !== 0) missed.push(q);
      } else {
        none++;
        if (!hits.length) correct++;
        else missed.push(q);
      }
      if (q === '保修期' && mode !== 'recent') assert.ok(expected.every(name => hits.includes(name)));
    }
    metrics[mode] = { first, recall, correct, answers, none };
    t.diagnostic(mode + ' 首条 ' + first + '/' + answers + ' · Recall@5 ' + percent(recall/answers) +
      ' · MRR@5 ' + (mrr/answers).toFixed(3) + ' · 无答案返回空 ' + correct + '/' + none);
    if (mode === 'hybrid' && missed.length) t.diagnostic('需复核 ' + missed.join('、'));
  }
  const { first, recall, correct, answers, none } = metrics.hybrid;
  assert.ok(first >= answers * 0.9);
  assert.ok(recall >= answers * 0.95 && recall >= metrics.exact.recall);
  assert.equal(correct, none);
});
