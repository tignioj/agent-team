import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace } from './workspace.js';

async function collaboration(t, title) {
  const state = await workspace(t, title);
  const { owner, editor, viewer, local, request, kb, docs, doc } = state;
  const hub = await request(owner, 'POST', '/hubs', { ...local, name: '跨团队' });
  const team = await request(editor, 'POST', '/spaces', { name: '售后' });
  await request(editor, 'POST', '/spaces/' + team.id + '/members', { user_id: viewer.id, role: 'editor' });
  const join = '/hubs/' + hub.id + '/spaces/' + team.id;
  await request(editor, 'POST', join + '/apply');
  await request(owner, 'POST', join + '/approve', { version: 1 });
  const shared = { space_id: team.id, shared_id: hub.id };
  const remote = '?' + new URLSearchParams(shared);
  const path = '/resources/' + kb.id;
  const item = docs + '/' + doc.id;
  const grant = await request(owner, 'POST', path + '/grants',
    { shared_id: hub.id, target_space_id: team.id, resource_version: 2, access: 'write' });
  const detail = () => request(editor, 'GET', path + remote);
  const submit = (body, code) => request(editor, 'PUT', item, {
    ...shared, content: '改为三年', name: '修订.md', version: 2, ...body,
  }, code);
  const review = (draft, decision, note, code) => request(owner, 'POST', '/drafts/' + draft.id + '/review',
    { version: 1, decision, note }, code);
  return { ...state, path, item, grant, shared, remote, detail, submit, review };
}

test('来源审核对照旧稿，提交者仅能核对当前授权版本并依据退回意见重提，审核和发布分别通知', async t => {
  const { owner, viewer, editor, local, here, request, path, item, shared, remote, grant, submit, review, detail, db }
    = await collaboration(t, 'review');
  const first = await submit();
  const board = async (user, target) => (await request(user, 'GET', '/spaces/' + target.space_id + '/workbench')).notifications.items;
  assert.equal((await board(owner, local))[0].kind, 'review');
  assert.deepEqual(await board(editor, shared), []);
  const compare = path + '/drafts/' + first.id;
  const stale = { ...shared, version: 2, supersedes: first.id, draft_version: 1 };
  await submit(stale, 409);
  await request(viewer, 'GET', compare + remote, undefined, 404);
  await request(owner, 'PUT', item, { ...local, version: 2, name: '修订版.md', content: '未发布的第四条' });
  assert.match((await request(owner, 'GET', compare + here)).before.content, /两年/);
  assert.doesNotMatch(JSON.stringify(await request(editor, 'GET', compare + remote)), /未发布/);
  await review(first, 'approve', undefined, 409);
  await review(first, 'reject', '  ', 400);
  await review(first, 'reject', '请补充起算日');
  assert.deepEqual(await board(owner, local), []);
  assert.equal((await board(editor, shared))[0].shared_id, shared.shared_id);
  assert.deepEqual(await board(viewer, shared), []);
  assert.doesNotMatch(JSON.stringify(await board(editor, shared)), /请补充起算日|未发布的第四条/);
  const message = (await detail()).draft_history[0];
  assert.equal(message.resolution_note, '请补充起算日');
  assert.equal(message.unread, 1);
  assert.equal(message.content, undefined);
  assert.equal((await request(editor, 'GET', '/resources' + remote))[0].review_count, 1);
  assert.deepEqual((await request(viewer, 'GET', path + remote)).draft_history, []);
  const seen = (id, version) => request(editor, 'POST', path + '/drafts/seen', { ...shared, version, ids: [id] });
  await seen(first.id, 2);
  assert.deepEqual(await board(editor, shared), []);
  assert.equal((await detail()).draft_history[0].unread, 0);
  const publish = (version, resource_version) => request(owner, 'PUT', '/grants/' + grant.id, { version, resource_version });
  await publish(1, 3);
  const newer = await request(editor, 'GET', compare + remote);
  assert.equal(newer.before.content, '未发布的第四条');
  assert.equal(newer.before.revision, 2);
  const merge = { supersedes: first.id, draft_version: 2, version: 3, revision: 2, content: '从购买日起三年' };
  await submit({ ...merge, draft_version: 1 }, 409);
  const second = await submit(merge);
  await submit(merge, 404);
  assert.equal((await detail()).draft_history[0].replaced, 1);
  await review(second, 'approve');
  const approved = (await detail()).draft_history[0];
  assert.equal(approved.result_version, 4);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.unread, 1);
  assert.equal((await detail()).version, 3);
  await seen(second.id, 3);
  assert.deepEqual(await board(editor, shared), []);
  assert.equal((await detail()).draft_history[0].unread, 0);
  await publish(2, 4);
  assert.equal((await board(editor, shared))[0].kind, 'result');
  assert.equal((await detail()).draft_history[0].unread, 1);
  assert.equal((await request(editor, 'GET', item + remote)).content, merge.content);
  await seen(second.id, 4);
  assert.equal((await detail()).review_count, undefined);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM audit_events').all()), /请补充起算日|从购买日起三年/);
  await request(owner, 'PUT', item, { ...local, version: 4, name: '内部.md', content: '只读', scope: 'local' });
  assert.deepEqual((await detail()).draft_history, []);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('失效待审核修订可原子替换，不能换成其他文档，撤权后无法读取比较或意见', async t => {
  const { grant, owner, local, request, shared, editor, path, remote, submit, review, detail, db } = await collaboration(t, 'stale');
  const first = await submit();
  await request(owner, 'PUT', path, { ...local, version: 2, content: '简介更新' });
  const url = '/grants/' + grant.id;
  await request(owner, 'PUT', url, { version: 1, resource_version: 3 });
  const merge = { ...shared, version: 3, supersedes: first.id, draft_version: 1 };
  await request(editor, 'PUT', path, { ...merge, content: '简介' }, 409);
  const next = await submit(merge);
  assert.equal(db.prepare('SELECT status FROM drafts WHERE id=?').get(first.id).status, 'cancelled');
  assert.deepEqual((await detail()).drafts.map(d => d.id), [next.id]);
  await review(next, 'reject', '非公开评语');
  await request(owner, 'PUT', url, { version: 2, can_read: false });
  assert.deepEqual((await detail()).draft_history, []);
  assert.equal((await detail()).review_count, undefined);
  await request(editor, 'GET', path + '/drafts/' + next.id + remote, undefined, 404);
  await request(owner, 'DELETE', url, { version: 3 });
  await request(editor, 'GET', path + '/drafts/' + next.id + remote, undefined, 403);
});
