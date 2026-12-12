import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace, enableModel } from './workspace.js';
import { selectEvidence } from '../server/retrieval.ts';

const { processNextIndex } = await import('../server/indexing.js');

test('五库五条引用，调换规划词序都能保留常规条款与例外，引用上限和授权始终生效', async t => {
  const state = await workspace(t, 'multi-source');
  const { create, request, editor, owner, local, kb } = state;
  const sources = [{ id: kb.id, version: 2 }];
  for (let i = 1; i <= 4; i++) {
    const library = await create('kb', '产品' + i);
    const path = '/resources/' + library.id + '/documents';
    const add = (version, name, content) => request(owner, 'POST', path, { ...local, version, name, content });
    await add(1, '常规政策' + i + '.md', '产品' + i + '保修期三年');
    if (i === 4) await add(2, '例外.md', '例外规定，样机只有三个月。');
    sources.push({ id: library.id, version: i === 4 ? 3 : 2 });
  }
  while (processNextIndex()) {}
  let terms;
  const reports = [];
  const calls = await enableModel(t, state, body => {
    if (body.max_tokens === 160) return JSON.stringify(terms);
    reports.push(JSON.parse(body.messages.at(-1).content).documents);
    return '需注意样机 [1]';
  });
  const ask = (agent, code) => request(editor, 'POST', '/resources/' + agent.id + '/runs',
    { ...local, version: 1, task: '保修期有哪些例外', confirm_model: true }, code);
  for (const mode of ['exact', 'hybrid']) {
    const config = { sources, engine: 'model', search_mode: mode };
    const agent = await create('agent', mode + '多库问答', config);
    for (terms of [['保修期', '例外'], ['例外', '保修期'], ['不存在的规则', '保修期', '例外']]) {
      const { references } = await ask(agent);
      assert.equal(references.length, 5);
      assert.equal(new Set(references.map(ref => ref.kb_id)).size, 5);
      assert.equal(references.filter(ref => ref.name === '例外.md').length, 1);
      assert.ok(references.some(ref => ref.snippet.includes('保修期')));
      const inputs = reports.at(-1);
      assert.deepEqual(inputs.map(doc => doc.name), references.map(ref => ref.name));
      assert.ok(inputs.some(doc => doc.excerpt.includes('样机只有三个月')));
    }
    const limited = await create('agent', mode + '限额问答', { ...config, max_results: 1 });
    terms = ['保修期', '例外'];
    assert.deepEqual((await ask(limited)).references.map(ref => ref.name), ['例外.md']);
  }
  const hidden = await create('agent', '撤权检查', { sources, engine: 'model' });
  await request(owner, 'PUT', '/resources/' + sources.at(-1).id + '/members/' + editor.id, { version: 0, access: 'none' });
  const used = calls.length;
  await ask(hidden, 403);
  assert.equal(calls.length, used);
});

test('同一片段的邻近命中去重，远距离条款各自保留片段、定位和产物依据', async t => {
  const state = await workspace(t, 'far-apart');
  const { create, kb, request, owner, editor, local, here, docs } = state;
  const content = '保修约定，样机适用' + '其他说明。'.repeat(65) + '延保例外条款';
  await request(owner, 'POST', docs, { ...local, name: '样机.md', content, version: 2 });
  while (processNextIndex()) {}
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id,
    { version: 0, access: 'read', can_search: true, can_read: false });
  const calls = await enableModel(t, state, body =>
    body.max_tokens === 160 ? '["保修约定","样机","例外条款"]' : '样机 [1]，延保另见 [2]');
  const agent = await create('agent', '双条款', { sources: [{ id: kb.id, version: 3 }], engine: 'model', outputs: ['file'] });
  const reply = await request(editor, 'POST', '/resources/' + agent.id + '/runs',
    { ...local, version: 1, task: '样机保修和延保', output: 'file', name: '样机政策', confirm_model: true });
  const inputs = JSON.parse(calls.at(-1).body.messages.at(-1).content).documents;
  assert.equal(inputs.length, 2);
  assert.match(inputs[0].excerpt, /样机/);
  assert.doesNotMatch(inputs[0].excerpt, /例外/);
  assert.match(inputs[1].excerpt, /例外/);
  const file = await request(editor, 'GET', '/resources/' + reply.artifact.id + here);
  for (const refs of [reply.references, file.references]) {
    assert.equal(refs.length, 2);
    assert.equal(refs[0].document_id, refs[1].document_id);
    assert.deepEqual(refs.map(r => content.slice(r.offset, r.offset + r.length)), ['保修约定', '例外条款']);
    assert.ok(refs.every(ref => ref.cited && !ref.can_read));
  }
});

test('没有独立命中的检索词让出名额，按库内名次和来源均衡补齐，空结果和零预算直接返回', () => {
  const hit = (id, doc) => ({ source: { id }, hit: { id: doc, chunk: 1, offset: 0, length: 1 } });
  const a = hit('a', 'a1'), b = hit('b', 'b1'), a2 = hit('a', 'a2'), b2 = hit('b', 'b2');
  const groups = [[[a, a2], [b, b2]], [[a], []], [[], []]];
  assert.deepEqual(selectEvidence(groups, 10), [a, b, a2, b2]);
  assert.deepEqual(selectEvidence(groups, 2), [a, b]);
  assert.deepEqual(selectEvidence(groups, 0), []);
  assert.deepEqual(selectEvidence([[[], []]], 1), []);
});
