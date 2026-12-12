import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './helpers.js';
import { citationNumbers, inspectCitations, markdown } from '../shared/evidence.ts';
import { queryTerms } from '../server/retrieval.ts';

const { processNextIndex } = await import('../server/indexing.js');

async function knowledge(t, suffix) {
  const { account, call, db } = await setup(t);
  const user = account('retrieval-' + suffix + '@example.com', '知识库所有者');
  const { id: space_id } = await call(user.cookie, 'POST', '/spaces', { name: '产品中心' });
  const request = (verb, path, body, expected) => call(user.cookie, verb, path, body, expected);
  const create = (name, kind, agent) => request('POST', '/resources', { space_id, name, kind, content: '', agent });
  const kb = await create('服务指南', 'kb');
  const docs = '/resources/' + kb.id + '/documents';
  let version = 1;
  const add = (name, content) => request('POST', docs, { space_id, name, content, version: version++ });
  const search = async (q, mode = 'hybrid') => (await request('GET', docs + '/search?' +
    new URLSearchParams({ space_id, mode, q }))).results;
  return { space_id, request, create, kb, docs, add, search, db };
}

test('中文检索评测覆盖问题、英文标识、干扰文档、跨片段定位和无答案', async t => {
  const { add, search } = await knowledge(t, 'quality');
  const guide = '保修政策.md';
  const contents = new Map([
    [guide, '标准保修期为两年。产品保修政策按发票日期生效。'],
    ['售后维修.txt', '返厂维修地址为创新大道。报修时请提供订单编号。'],
    ['物流服务.txt', '退货运费由商家承担。退货商品需保持包装完整。'],
    ['开发手册.md', 'SDK error E-502 表示设备暂时离线。'],
    ['升级说明.md', '兼容'.repeat(398) + '😀离线升级包仅适用于桌面端。'],
    ['联系信息.md', ('电话咨询请联系值班经理。' + '例'.repeat(805)).repeat(5)],
    ['紧急联系.txt', '其他电话咨询方式将更新。'],
    ...Array.from({ length: 5 }, (_, i) => ['会议' + i + '.md', '本周会议日程，核查保修政策第 ' + i + ' 次讨论。']),
  ]);
  for (const [name, content] of contents) await add(name, content);
  while (processNextIndex()) {}
  const queries = [
    ['保修政策', guide], ['产品的保修期是多久', guide], ['请问如何报修', '售后维修.txt'],
    ['维修地址在哪里', '售后维修.txt'], ['退货的运费', '物流服务.txt'], ['SDK E-502', '开发手册.md'],
    ['e-502', '开发手册.md'], ['离线升级包', '升级说明.md'], ['员工餐补标准', null], ['流星雨观测', null],
  ];
  for (const [q, name] of queries) {
    const hits = await search(q);
    assert.equal(hits[0]?.name ?? null, name, q);
    for (const hit of hits) assert.equal(contents.get(hit.name).slice(hit.offset, hit.offset + hit.length), hit.match);
  }
  assert.equal((await search('保修政策', 'exact'))[0].name, guide);
  assert.equal((await search('离线升级包', 'exact')).length, 1);
  assert.equal(new Set((await search('电话咨询')).slice(0, 2).map(r => r.name)).size, 2);
  assert.deepEqual(await search('产品的保修期是多久', 'exact'), []);
});

test('组合检索先筛选必要词，保留分散的词和扩展汉字，标点不当作通配符', async t => {
  const { add, search } = await knowledge(t, 'literal');
  await add('条款.md', '保修范围广，修期单列。𠀀学 USB_C。标点 ?*[]');
  await add('干扰.md', '保修承诺。𠀀文 USBxC。标点 [ ]');
  while (processNextIndex()) {}
  for (const query of ['保修期', '𠀀学', 'usb_c', '𠀀学 USB_C', '?*[]', '*']) {
    const hits = await search(query);
    assert.deepEqual(hits.map(hit => hit.name), ['条款.md'], query);
  }
  assert.deepEqual(await search('保修期', 'exact'), []);
  assert.deepEqual(await search('保修范围 ?*[]', 'exact'), []);
  for (const q of ['请问保修期有几个月', '𠀀学 USB_C', '型号 E-502 1.2', 'A7 维修怎么报修', 'X.4% 2026-12']) {
    const folded = q.replace(/[A-Z]/g, c => c.toLowerCase());
    for (const term of queryTerms(q)) assert.ok(folded.includes(term), q + ' / ' + term);
  }
});

test('组合检索区分型号、近似错误码和点分版本号，无证据时 Agent 不生成产物', async t => {
  const { add, search, kb, request, create, space_id } = await knowledge(t, 'codes');
  const line = '故障码 E-5021 和 XE-502，适用 SDK v1.20。';
  await add('错误处理.md', line);
  await add('手册.md', '故障码 E-5021 不同于 E-502，适用 SDK v1.2。');
  while (processNextIndex()) {}
  const [hit, next] = await search('E-502');
  assert.equal(hit.name, '手册.md');
  assert.equal(hit.offset, '故障码 E-5021 不同于 '.length);
  assert.equal(next, undefined);
  assert.deepEqual((await search('SDK v1.2')).map(d => d.name), ['手册.md']);
  assert.equal((await search('E-502', 'exact')).length, 2);
  const agent = await create('错误码助手', 'agent', { sources: [{ id: kb.id, version: 3 }], search_mode: 'hybrid', outputs: ['file'] });
  const result = await request('POST', '/resources/' + agent.id + '/runs',
    { space_id, version: 1, q: 'SDK 故障码 E-900', output: 'file', name: '核实' });
  assert.equal(result.artifact, null);
  assert.match(result.answer, /未找到可用资料/);
  assert.deepEqual(result.references, []);
});

test('知识库与会话附件保留分段两侧的型号边界，只有完整编号可以命中', async t => {
  const { add, search, kb, request, create, space_id } = await knowledge(t, 'code-edges');
  const suffix = '😀'.repeat(398) + ' X-E-502 无效。';
  const joined = '文'.repeat(798) + 'X-' + 'E-502 故障码，适用于 X-502。';
  const overlap = '故障码'.padEnd(875, ' ') + 'E-5021';
  await add('相近型号.md', joined);
  await add('重叠区.txt', overlap);
  while (processNextIndex()) {}
  assert.deepEqual(await search('E-502'), []);
  assert.deepEqual(await search('故障码 E-502'), []);
  const agent = await create('编号助手', 'agent', { sources: [{ id: kb.id, version: 3 }], search_mode: 'hybrid' });
  const ask = content => request('POST', '/resources/' + agent.id + '/runs',
    { space_id, version: 1, q: 'E-502', attachment: { name: '附件.md', content } });
  assert.deepEqual((await ask(joined)).references, []);
  assert.deepEqual((await ask(suffix)).references, []);
  assert.equal((await ask(suffix + ' E-502 有效。')).references[0].extra, 'attachment');
  const line = '😀'.repeat(399) + 'X-E-502 与 E-502 不同。';
  await add('有效型号.md', line);
  while (processNextIndex()) {}
  const [hit, extra] = await search('e-502');
  assert.equal(hit.offset, line.lastIndexOf('E-502'));
  assert.equal(extra, undefined);
});

test('高频相近编号不能把文末的完整型号挤出候选集', async t => {
  const { add, search } = await knowledge(t, 'code-noise');
  const line = 'E-5021 '.padEnd(800, 'x').repeat(520) + ' E-502 已修复。';
  await add('记录.txt', line);
  while (processNextIndex()) {}
  const [hit] = await search('E-502');
  assert.equal(hit?.offset, line.lastIndexOf('E-502'));
});

test('大文档的检索覆盖提示随正式报告保留，补充资料占满预算时说明知识库未参与', async t => {
  const { add, request, kb, docs, space_id, create } = await knowledge(t, 'scope');
  await add('events.txt', 'policy '.padEnd(800, 'x').repeat(514) + ' final-record');
  while (processNextIndex()) {}
  const search = await request('GET', docs + '/search?' + new URLSearchParams({ space_id, q: 'policy' }));
  assert.ok(search.truncated);
  const agent = await create('核实助手', 'agent', { sources: [{ id: kb.id, version: 2 }], outputs: ['file'], max_results: 1 });
  const run = body => request('POST', '/resources/' + agent.id + '/runs', { space_id, q: 'policy', version: 1, ...body });
  const { artifact } = await run({ output: 'file', name: '核实结果' });
  const report = await request('GET', '/resources/' + artifact.id + '?' + new URLSearchParams({ space_id }));
  assert.match(report.content, /512 个片段/);
  assert.doesNotMatch((await run({ q: 'final-record' })).answer, /512 个片段/);
  const reply = await run({ attachment: { name: '参考.md', content: 'policy details' } });
  assert.match(reply.answer, /本轮未检索知识库/);
  assert.equal(reply.references[0].extra, 'attachment');
});

test('超过 512 个弱候选时，文档末尾的多词政策仍能进入候选集', async t => {
  const { add, search } = await knowledge(t, 'long-policy');
  const body = '产品 '.padEnd(800, 'x').repeat(520) + '家用产品保修期为三年。';
  await add('历史手册.txt', body);
  while (processNextIndex()) {}
  const [hit] = await search('请问家用产品的保修期是多久');
  assert.ok(hit?.snippet.includes('家用产品保修期为三年'));
  assert.equal(body.slice(hit.offset, hit.offset + hit.length), hit.match);
});

test('索引不完整时可预览但不落库，重试历史快照不影响新版', async t => {
  const { add, request, db, kb, docs, space_id, create } = await knowledge(t, 'stale');
  const first = await add('首版.md', '保修期两年');
  const agent = await create('检查员', 'agent', { sources: [{ id: kb.id, version: 2 }], outputs: ['file'], search_mode: 'hybrid' });
  const run = (body, expected) => request('POST', '/resources/' + agent.id + '/runs',
    { space_id, q: '保修期多久', version: 1, ...body }, expected);
  const output = { output: 'file', name: '保修对照' };
  await run(output, 409);
  assert.equal(db.prepare('SELECT count(*) n FROM agent_runs WHERE agent_id=?').get(agent.id).n, 0);
  assert.match((await run()).warnings[0], /正在索引/);
  db.prepare("UPDATE document_versions SET status='failed' WHERE document_id=?").run(first.id);
  const item = docs + '/' + first.id;
  await request('PUT', item, { space_id, version: 2, name: '二版.md', content: '保修期三年' });
  assert.match((await run()).warnings[0], /索引失败/);
  await request('POST', item + '/retry', { space_id, version: 2, revision: 2 }, 409);
  await request('POST', item + '/retry', { space_id, version: 2, revision: 1 });
  while (processNextIndex()) {}
  const result = await run(output);
  assert.ok(result.artifact);
  assert.match(result.answer, /两年/);
  assert.doesNotMatch(result.answer, /三年/);
});

test('引用号按可见 Markdown 文本解析，拒绝越界、组合和非标准编号', () => {
  assert.deepEqual([...citationNumbers('**依据 [1]** [2] [1] `[99]`\n\n```\n[0]\n```', 2).numbers], [1, 2]);
  for (const invalid of ['[0]', '[-1]', '[01]', '[3]', '[1,2]']) assert.equal(citationNumbers(invalid, 2).invalid, true);
  assert.equal(citationNumbers('`[1]`', 1).numbers.size, 0);
  for (const content of ['![海报 [1]](broken)', '~~撤回 [1]~~', '<div>[1]</div>', '\\[1]', '[1](https://example.org)']) {
    assert.equal(citationNumbers(content, 1).numbers.size, 0, content);
  }
});

test('正文、嵌套列表、表格逐块检查标注，标题与引用说明不算正文，不推断事实正确性', () => {
  const tokens = markdown(['## 标题', '核实结果 **[2]**', '另一段',
    '- 甲 [1]\n  - 子项未标\n- [x] 乙 [2]', '| 事项 | 政策 |\n|---|---|\n| 优待 | 无 |\n| 特例 | 有 [2] |',
    '> 资料范围提示', '```\n[0]\n```'].join('\n\n'));
  const result = inspectCitations(tokens, 2);
  assert.deepEqual([...result.numbers], [2,1]);
  assert.equal(result.blocks, 7);
  assert.equal(result.gaps.size, 3);
  assert.equal(result.invalid, false);
  assert.ok(result.gaps.has(tokens.find(token => token.type === 'table').rows[0]));
  assert.ok(result.gaps.has(tokens.find(token => token.text === '另一段')));
  assert.equal(inspectCitations(null, 0).invalid, true);
});

test('自然问句中的型号与错误标签不影响精确编号，仍要求额外属性和数字约束', async t => {
  const { add, search } = await knowledge(t, 'labels');
  const code = 'L-617 表示缓存目录不可用。';
  const later = '支持单屏操作。' + '其他说明。'.repeat(70) + 'KT-318 支持双屏。';
  await add('提示.md', code);
  await add('终端.md', later);
  await add('数值.md', '批次日期为 2025 年。');
  await add('近似.md', '错误代码 L-6170 与 X-L-617。KT-3182 支持四屏。');
  while (processNextIndex()) {}
  for (const q of ['报错 L-617', '错误代码 l-617', 'error L-617', '编号 L-617']) {
    const hits = await search(q);
    assert.equal(hits.length, 1, q);
    assert.equal(hits[0].match, 'L-617');
  }
  for (const q of ['支持几块屏幕 KT-318', 'KT-318 支持几台设备']) {
    const [hit] = await search(q);
    assert.equal(hit.match, 'KT-318', q);
    assert.ok(hit.snippet.includes('KT-318 支持双屏'));
    assert.equal(hit.offset, later.indexOf('KT-318'));
  }
  assert.deepEqual(await search('型号 KT-318 续航'), []);
  assert.deepEqual(await search('错误 2025'), []);
  assert.deepEqual(await search('报错 L-617', 'exact'), []);
});

test('组合检索保留远处重复条款，优先不同文档，不重复临近命中或下段重叠区', async t => {
  const { add, search, create, request, kb, space_id } = await knowledge(t, 'twice');
  const body = '值班交接说明。值班交接一般规则。' + '清点事项。'.repeat(40) + '值班交接假期例外须在十六点前完成。';
  await add('手册.md', body);
  await add('清单.md', '值班交接清单。');
  await add('边界.md', '例外'.padEnd(775, '文') + '设备'.padEnd(30, ' ') + 'TX-70');
  await add('交叉.md', '设备 TX-60'.padEnd(803, ' ') + 'TX-60');
  while (processNextIndex()) {}
  const hits = await search('值班交接');
  assert.equal(hits.length, 3);
  assert.equal(new Set(hits.slice(0, 2).map(hit => hit.name)).size, 2);
  assert.equal(hits[2].offset, body.lastIndexOf('值班交接'));
  assert.equal((await search('值班交接', 'exact')).length, 2);
  const [boundary] = await search('设备 TX-70');
  assert.ok(boundary.snippet.includes('TX-70'));
  assert.equal(boundary.offset, 775);
  assert.deepEqual((await search('TX-60')).map(row => row.offset), [3, 803]);
  const agent = await create('复核', 'agent', { sources: [{ id: kb.id, version: 5 }], search_mode: 'hybrid', outputs: ['file'] });
  const result = await request('POST', '/resources/' + agent.id + '/runs', {
    space_id, version: 1, q: '值班交接', output: 'file', name: '交接要求',
  });
  assert.equal(result.references.length, 3);
  assert.match(result.answer, /十六点前/);
  assert.ok(result.artifact);
});
