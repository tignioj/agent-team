import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './helpers.js';

test('技能历史按角色只读，恢复生成新版本并保留原绑定和启停状态', async t => {
  const { account, call } = await setup(t);
  const owner = account('skill-owner@example.test', '所有者');
  const admin = account('skill-admin@example.test', '管理员', owner.tenant_id);
  const editor = account('skill-editor@example.test', '协作者', owner.tenant_id);
  const viewer = account('skill-viewer@example.test', '访客', owner.tenant_id);
  const { id } = await call(owner.cookie, 'POST', '/spaces', { name: '技能测试' });
  const path = '/spaces/' + id;
  for (const [role, user] of Object.entries({ admin, editor, viewer })) {
    await call(owner.cookie, 'POST', path + '/members', { role, user_id: user.id });
  }
  const list = path + '/skills';
  const initial = { format: 'table', instructions: '## 售后政策\n\n按列对照保修条款。' };
  const skill = await call(admin.cookie, 'POST', list, { name: '售后说明', ...initial });
  const url = list + '/' + skill.id;
  await call(admin.cookie, 'PUT', url, { version: 1, format: 'checklist', instructions: '按条款逐项核对。' });
  const local = { space_id: id, content: '' };
  const kb = await call(owner.cookie, 'POST', '/resources', { ...local, kind: 'kb', name: '售后条款' });
  const agent = await call(owner.cookie, 'POST', '/resources', {
    ...local, kind: 'agent', name: '条款核对',
    agent: { sources: [{ id: kb.id, version: 1 }], skill: { id: skill.id, revision: 2 } },
  });

  const before = await call(editor.cookie, 'GET', url + '/versions');
  assert.equal(before[1].instructions, initial.instructions);
  assert.equal((await call(viewer.cookie, 'GET', list))[0].instructions, undefined);
  await call(viewer.cookie, 'GET', url + '/versions', undefined, 403);
  await call(editor.cookie, 'PUT', url, { version: 2, ...initial }, 403);
  const disabled = await call(admin.cookie, 'PATCH', url, { version: 2, enabled: false });
  const { format, instructions } = before[1];
  await call(owner.cookie, 'PUT', url, { version: 2, format, instructions }, 409);
  const restored = await call(owner.cookie, 'PUT', url, { version: disabled.version, format, instructions });
  assert.equal(restored.revision, 3);
  assert.equal((await call(admin.cookie, 'GET', list))[0].enabled, false);
  const after = await call(editor.cookie, 'GET', url + '/versions');
  assert.deepEqual(after.slice(1), before);
  assert.equal(after[0].author, '所有者');
  assert.equal(after[0].format, initial.format);
  assert.equal(after[0].instructions, initial.instructions);
  const saved = await call(owner.cookie, 'GET', '/resources/' + agent.id + '?space_id=' + id);
  assert.deepEqual(saved.agent.config.skill, { id: skill.id, revision: 2 });
});
