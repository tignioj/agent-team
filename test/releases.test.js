import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace } from './workspace.js';

const { processNextIndex } = await import('../server/indexing.js');

test('知识库和 Agent 配套预演、原子发布与回退，过期授权、未完成索引或缺失依赖完整回滚', async t => {
  const { owner, editor, request, kb, agent, local, create, path, docs, db } = await workspace(t, 'paired');
  const hub = await request(owner, 'POST', '/hubs', { ...local, name: '跨团队' });
  const team = await request(editor, 'POST', '/spaces', { name: '售后' });
  const member = '/hubs/' + hub.id + '/spaces/' + team.id;
  await request(editor, 'POST', member + '/apply');
  await request(owner, 'POST', member + '/approve', { version: 1 });
  const shared = { space_id: team.id, shared_id: hub.id };
  const settings = { shared_id: hub.id, target_space_id: team.id, access: 'read' };
  const resource = '/resources/' + kb.id;
  const kg = await request(owner, 'POST', resource + '/grants', { ...settings, resource_version: 2 });
  const ag = await request(owner, 'POST', path + '/grants', { ...settings, resource_version: 1, can_run: true });
  const url = '/grants/' + kg.id;
  const switchTo = (version, resource_version, item) => ({ version, resource_version, agent_updates: [{ grant_id: ag.id, ...item }] });
  const update = switchTo(1, 3, { version: 1, resource_version: 2 });
  const run = version => request(editor, 'POST', path + '/runs', { ...shared, version, q: '保修期' });
  assert.equal((await run(1)).references[0].version, 2);
  await request(owner, 'POST', docs, { ...local, name: '补充.md', content: '补充保修期说明。', version: 2 });
  const config = { sources: [{ id: kb.id, version: 3, mode: 'read' }], outputs: [] };
  await request(owner, 'PUT', path, { ...local, content: '第二版', version: 1, agent: config });
  await request(owner, 'PUT', url, update, 409);
  while (processNextIndex()) {}
  const privateKb = await create('kb', '另一个未授权的知识库');
  await request(owner, 'PUT', path, { ...local, version: 2, content: '第三版',
    agent: { ...config, sources: [...config.sources, { id: privateKb.id, version: 1 }] } });
  const options = url + '/compatible-agents';
  await request(editor, 'GET', options, undefined, 403);
  assert.deepEqual((await request(owner, 'GET', options)).map(item => item.agent_version), [3,2]);
  const count = () => db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='grant.update'").get().n;
  const before = count();
  const single = await request(owner, 'POST', url + '/preview', { version: 1, resource_version: 3, include_affected: true });
  assert.equal(single.agents.lost, 1);
  assert.equal(single.affected[0].name, '售后助手');
  const impact = await request(owner, 'POST', url + '/preview', update);
  assert.equal(impact.agents.lost, 0);
  assert.equal(impact.agent_updates[0].checked, 1);
  assert.equal(count(), before);
  await request(owner, 'PUT', url, { ...update, can_read: false }, 409);
  await request(owner, 'PUT', url, { ...update, role: 'owner' }, 400);
  await request(owner, 'PUT', url, switchTo(1, 3, { version: 3, resource_version: 2 }), 409);
  await request(owner, 'PUT', url, switchTo(1, 3, { version: 1, resource_version: 3 }), 409);
  await request(owner, 'PUT', url, switchTo(1, 2, { version: 1, resource_version: 2 }), 409);
  await request(owner, 'PUT', url, switchTo(1, 3, { version: 1, resource_version: 2, grant_id: kg.id }), 403);
  assert.equal(count(), before);
  assert.equal((await run(1)).references[0].version, 2);
  const saved = await request(owner, 'PUT', url, update);
  assert.equal(saved.agent_updates[0].version, 2);
  assert.equal(count(), before + 2);
  assert.equal((await run(2)).references[0].version, 3);
  await request(owner, 'PUT', url, switchTo(2, 2, { version: 2, resource_version: 1 }));
  assert.equal((await run(1)).references[0].version, 2);
  assert.equal(db.prepare('SELECT version FROM resources WHERE id=?').get(agent.id).version, 3);
});
