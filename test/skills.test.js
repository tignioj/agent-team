import test from 'node:test';
import assert from 'node:assert/strict';
import { workspace, enableModel } from './workspace.js';
import { changes } from '../shared/changes.ts';
import { parameters, renderSkill } from '../shared/skills.ts';

test('参数只替换一次，差异可还原两端原文，大文件不构建超大比较矩阵', () => {
  assert.deepEqual(parameters('列出 {{产品}} 的 {{ market }}，{{产品}}'), ['产品', 'market']);
  assert.equal(renderSkill('{{产品}} 的说明', { 产品: '{{market}}' }), '{{market}} 的说明');
  assert.throws(() => renderSkill('{{产品}}', {}));
  assert.throws(() => renderSkill('{{产品}}', { 产品: 'a\nb' }));
  assert.throws(() => renderSkill('{{产品}}', { 产品: 'a', hidden: true }));
  for (const [a, b] of [['', 'a'], ['before\n\nx\nafter', 'before\n\ny\nafter'], ['a\n'.repeat(2000), 'b\n'.repeat(3000)]]) {
    const rows = changes(a, b);
    assert.equal(rows.filter(r => r.type !== 'added').map(r => r.text).join('\n'), a);
    assert.equal(rows.filter(r => r.type !== 'removed').map(r => r.text).join('\n'), b);
  }
});

test('组合按固定顺序应用参数与末项格式，停用任一技能会中止后续使用', async t => {
  const state = await workspace(t, 'chain-skill');
  const { root, owner, editor, request, create, config, input } = state;
  const calls = await enableModel(t, state, () => '本地响应 [1]');
  const endpoint = root + '/skills';
  const first = await request(owner, 'POST', endpoint, { name: '核对', format: 'table', instructions: '查阅 {{品牌}} 资料' });
  const last = await request(owner, 'POST', endpoint, { name: '总结', format: 'checklist', instructions: '按 {{维度}} 汇总' });
  const skills = [
    { id: first.id, revision: 1, params: { 品牌: '同域' } },
    { id: last.id, revision: 1, params: { 维度: '地区' } },
  ];
  await create('agent', '重复绑定', { ...config, skills: [skills[0], skills[0]] }, 400);
  await create('agent', '参数缺失', { ...config, skills: [{ ...skills[0], params: {} }] }, 400);
  const agent = await create('agent', '组合', { ...config, engine: 'model', skills });
  const local = await create('agent', '本地组合', { ...config, skills });
  const run = (id, expected) => request(editor, 'POST', '/resources/' + id + '/runs', { ...input, confirm_model: true }, expected);
  assert.match((await run(local.id)).answer, /^- \[ \]/);
  await request(owner, 'PUT', endpoint + '/' + first.id, { version: 1, format: 'extract', instructions: '新版' });
  await run(agent.id);
  const prompt = calls[0].body.messages[0].content;
  assert.match(prompt, /检查清单[\s\S]*查阅 同域 资料[\s\S]*按 地区 汇总/);
  assert.doesNotMatch(prompt, /新版/);
  await request(owner, 'PATCH', endpoint + '/' + first.id, { version: 2, enabled: false });
  await run(agent.id, 403);
  assert.equal(calls.length, 1);
});

test('技能分享只在双方有效参与期间开放，接收一次得到停用副本，版本保持独立', async t => {
  const { request, root, owner, editor, local, viewer } = await workspace(t, 'offer');
  const dest = await request(editor, 'POST', '/spaces', { name: '售后' });
  const target = '/spaces/' + dest.id;
  const hub = await request(owner, 'POST', '/hubs', { ...local, name: '协作' });
  const join = '/hubs/' + hub.id + '/spaces/' + dest.id;
  await request(editor, 'POST', join + '/apply');
  await request(owner, 'POST', join + '/approve', { version: 1 });
  const spec = { name: '对照', format: 'table', instructions: '按 {{品牌}} 整理' };
  const skill = await request(owner, 'POST', root + '/skills', spec);
  const send = { skill_id: skill.id, version: 1, hub_id: hub.id, target_id: dest.id };
  const from = root + '/skill-offers', to = target + '/skill-offers';
  await request(viewer, 'GET', from, undefined, 403);
  await request(editor, 'POST', from, send, 403);
  const offer = await request(owner, 'POST', from, send);
  await request(owner, 'POST', from, send, 409);
  const url = to + '/' + offer.id;
  const accept = { action: 'accept', name: '审核副本' };
  await request(owner, 'PUT', root + '/skills/' + skill.id, { ...spec, instructions: '修订版', version: 1 });
  assert.equal((await request(editor, 'GET', to)).incoming[0].instructions, spec.instructions);
  await request(editor, 'POST', url, accept);
  await request(editor, 'POST', url, accept, 404);
  const copy = (await request(editor, 'GET', target + '/skills'))[0];
  assert.equal(copy.enabled, false);
  assert.equal(copy.instructions, spec.instructions);
  const next = await request(owner, 'POST', from, { ...send, version: 2 });
  await request(owner, 'PATCH', root + '/skills/' + skill.id, { enabled: false, version: 2 });
  await request(editor, 'POST', to + '/' + next.id, accept, 404);
});
