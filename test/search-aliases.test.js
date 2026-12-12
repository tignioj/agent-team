import test from 'node:test';
import assert from 'node:assert/strict';
import { alternateQuery, parseAliases } from '../shared/search-aliases.ts';
import { workspace, enableModel } from './workspace.js';

const { processNextIndex } = await import('../server/indexing.js');
const aliases = [{ from: '质保时长', to: '保修期' }, { from: '内部用语', to: '专属说法' }];
const q = '质保时长';

test('检索用语只按最靠前的最长短语替换一次，保留编号和限定符，拒绝含糊配置', () => {
  const rules = parseAliases([{ from: '质保', to: '服务' }, ...aliases, { from: '保修期', to: '质保' }]);
  assert.equal(alternateQuery('ZX-17 的质保时长，质保 3 年？', rules), 'ZX-17 的保修期，质保 3 年？');
  assert.equal(alternateQuery('质保还是质保时长', rules), '服务还是质保时长');
  assert.equal(alternateQuery('保修期', rules), '质保');
  assert.equal(alternateQuery('期限', rules), null);
  assert.equal(alternateQuery('保'.repeat(76) + '内部用语', [{ from: '内部用语', to: '资料中的说法' }]), null);
  for (const value of [null, {}, [null], ['质保'], [...aliases, aliases[0]], Array(17).fill(aliases[0]),
    [{ ...aliases[0], extra: 'ignored' }], ...['', '修', '质保时长', '保修3年', ' ZX-17', '保.修', '保'.repeat(21), 23]
      .map(to => [{ from: q, to }])]) assert.throws(() => parseAliases(value), /检索用语/);
});

test('用语对照属于 Agent 版本，仅未命中的组合检索补查，产物沿用固定修订和当前权限', async t => {
  const { create, config, owner, editor, viewer, local, here, request, kb, doc, docs, input, run } = await workspace(t, 'aliases');
  const spec = { ...config, aliases, search_mode: 'hybrid' };
  await create('agent', '无效配置', { ...spec, aliases: [{ from: q, to: 'ZX-17' }] }, 400);
  await create('agent', '重复配置', { ...spec, aliases: [...aliases, aliases[0]] }, 400);
  assert.equal((await run(owner, { q })).references.length, 0);
  const { id } = await create('agent', '售后用语', spec);
  const path = '/resources/' + id;
  const ask = (actor, data, status) => request(actor, 'POST', path + '/runs', { ...input, q, ...data }, status);
  const detail = async actor => (await request(actor, 'GET', path + here)).agent;
  assert.deepEqual((await detail(owner)).config.aliases, aliases);
  assert.equal((await detail(viewer)).config, undefined);
  assert.equal((await detail(viewer)).has_aliases, undefined);
  await ask(viewer, {}, 403);
  await request(owner, 'PUT', path + '/members/' + viewer.id, { version: 0, access: 'read', can_run: true });
  assert.equal((await detail(viewer)).has_aliases, true);
  await ask(editor, { aliases: [] }, 400);
  await request(owner, 'PUT', docs + '/' + doc.id, { ...local, version: 2, name: '政策.md', content: '保修期三年。' });
  while (processNextIndex()) {}
  const result = await ask(editor, { output: 'file', name: '质保说明' });
  assert.deepEqual(result.terms, [q]);
  assert.deepEqual(result.retrieval, [{ status: 'cited', references: [1], used: [1], alias: true }]);
  assert.match(result.answer, /1 个原词未命中，已用预设说法补查/);
  assert.match(result.answer, /保修期两年/);
  assert.doesNotMatch(JSON.stringify(result), /内部用语|专属说法|三年/);
  assert.equal(result.references[0].version, 2);
  assert.equal(result.references[0].revision, 1);
  const file = '/resources/' + result.artifact.id + here;
  assert.equal((await request(editor, 'GET', file)).content, result.answer);
  const miss = await ask(viewer, { q: '内部用语' });
  assert.deepEqual(miss.retrieval, [{ status: 'missing', references: [], used: [], alias: true }]);
  assert.match(miss.answer, /补查[\s\S]+未找到可用资料/);
  assert.doesNotMatch(JSON.stringify(miss), /专属说法/);
  const code = await ask(viewer, { q: 'ZX-17 质保时长' });
  assert.deepEqual(code.references, []);
  await request(owner, 'PUT', '/resources/' + kb.id + '/members/' + editor.id,
    { version: 0, access: 'read', can_search: false, can_read: false });
  await ask(editor, {}, 403);
  await request(editor, 'GET', file, undefined, 403);
  await request(owner, 'PUT', path, { ...local, version: 1, content: '', agent: { ...spec, search_mode: 'exact' } });
  await ask(owner, {}, 409);
  assert.equal((await detail(viewer)).has_aliases, undefined);
  assert.deepEqual((await detail(owner)).config.aliases, aliases);
  const exact = await ask(owner, { version: 2 });
  assert.deepEqual(exact.references, []);
  assert.equal(exact.retrieval[0].alias, undefined);
});

test('任一绑定库有原词时不补查，模型规划中优先保留原词，补查不额外请求模型', async t => {
  const state = await workspace(t, 'alias-terms');
  const { owner, create, local, request, config, input } = state;
  const second = await create('kb', '条款');
  await request(owner, 'POST', '/resources/' + second.id + '/documents', { ...local, version: 1,
    name: '约定.md', content: '质保时长按协议约定。' });
  while (processNextIndex()) {}
  const spec = { ...config, search_mode: 'hybrid', aliases, sources: [...config.sources, { id: second.id, version: 2 }] };
  const { id } = await create('agent', '汇总', spec);
  const original = await request(owner, 'POST', '/resources/' + id + '/runs', { ...input, q });
  assert.equal(original.retrieval[0].alias, undefined);
  assert.deepEqual(original.references.map(ref => ref.kb_id), [second.id]);
  const terms = ['质保期限', '协议约定'];
  const requests = await enableModel(t, state, body => body.max_tokens === 160 ? JSON.stringify(terms) : '以约定为准 [1]');
  const model = await create('agent', '核实', { ...spec, engine: 'model', max_results: 1,
    aliases: [{ from: '质保期限', to: '保修期' }, aliases[1]] });
  const task = '请分别查两种政策';
  const ask = data => request(owner, 'POST', '/resources/' + model.id + '/runs', { ...local, version: 1, confirm_model: true, ...data });
  const report = await ask({ task });
  assert.deepEqual(report.terms, terms);
  assert.equal(report.references[0].kb_id, second.id);
  assert.deepEqual(report.retrieval, [{ status: 'omitted', references: [], used: [], alias: true },
    { status: 'cited', references: [1], used: [1] }]);
  assert.equal(requests.length, 2);
  const messages = requests[1].body.messages;
  assert.match(messages[0].content, /补查/);
  const sent = JSON.parse(messages[1].content);
  assert.equal(sent.question, task);
  assert.deepEqual(sent.keywords, terms);
  assert.deepEqual(sent.keyword_sources, [[],[1]]);
  assert.doesNotMatch(JSON.stringify(messages), /专属说法|内部用语|保修期/);
  const none = await ask({ q: '内部用语' });
  assert.equal(none.retrieval[0].status, 'missing');
  assert.equal(requests.length, 2);
});
