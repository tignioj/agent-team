import test from 'node:test';
import assert from 'node:assert/strict';
import { workspace } from './workspace.js';

async function read(base, user, path, tag, status = 200) {
  const headers = {};
  if (user) headers.Cookie = user.cookie;
  if (tag) headers['If-None-Match'] = tag;
  const result = await fetch(base + path, { headers });
  assert.equal(result.status, status, path);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  const next = result.headers.get('ETag');
  const body = await result.text();
  if (status === 304) {
    assert.equal(body, '');
    assert.equal(next, tag);
    return;
  }
  if (status >= 400) {
    assert.equal(next, null);
    assert.doesNotMatch(body, /保修期两年|政策.md|服务承诺/);
    return;
  }
  assert.match(next, /^"[a-f0-9]{64}"$/);
  assert.notEqual(next, tag);
  return { data: JSON.parse(body), tag: next };
}

test('仅相同会话和路径的未变化资源返回空响应，校验不会覆盖实际阅读和拒绝记录', async t => {
  const { owner, editor, db, base, here, kb, doc, docs, request } = await workspace(t, 'view');
  const library = '/resources/' + kb.id;
  const detail = library + here;
  const original = docs + '/' + doc.id + here;
  const count = (action, result = 'allowed') => db.prepare('SELECT count(*) AS n FROM audit_events WHERE action=? AND result=?')
    .get(action, result).n;
  const tokens = new Map();
  for (const [path, action] of [['/resources' + here + '&limit=20', 'resource.list'], [detail, 'resource.read'],
    [docs + here, 'document.list'], [original, 'document.read']]) {
    const before = count(action);
    const { tag } = await read(base, editor, path);
    tokens.set(action, tag);
    for (let i = 0; i < 3; i++) await read(base, editor, path, tag, 304);
    assert.equal(count(action), before + 1);
    assert.equal((await read(base, editor, path)).tag, tag);
    assert.equal(count(action), before + 2);
    await read(base, null, path, tag, 401);
  }
  // Same public document text, but another actor or request context.
  await read(base, owner, original, tokens.get('document.read'));
  await read(base, editor, original + '&version=2', tokens.get('document.read'));
  const acl = library + '/members/' + editor.id;
  await request(owner, 'PUT', acl, { version: 0, access: 'read', can_search: true, can_read: false });
  const changed = await read(base, editor, detail, tokens.get('resource.read'));
  assert.equal(changed.data.can_read, false);
  assert.equal(changed.data.version, 2);
  await read(base, editor, original, tokens.get('document.read'), 403);
  await request(owner, 'PUT', acl, { version: 1, access: 'none' });
  await read(base, editor, detail, changed.tag, 403);
  await read(base, editor, docs + here, tokens.get('document.list'), 403);
  assert.equal(count('GET /api/resources/:id', 'denied'), 1);
  const list = await read(base, editor, '/resources' + here + '&limit=20', tokens.get('resource.list'));
  assert.equal(list.data.items.some(item => item.id === kb.id), false);
});

test('报告版本不变时也会重验所有来源，降为片段和禁止访问均不能复用旧响应', async t => {
  const { base, here, owner, editor, request, run, kb } = await workspace(t, 'report-access');
  const report = await run(owner, { name: '质保核对', output: 'file' });
  const path = '/resources/' + report.artifact.id + here;
  const acl = '/resources/' + kb.id + '/members/' + editor.id;
  const initial = await read(base, editor, path);
  assert.equal(initial.data.references[0].can_read, true);
  await read(base, editor, path, initial.tag, 304);
  await request(owner, 'PUT', acl, { access: 'read', version: 0, can_search: true, can_read: false });
  const limited = await read(base, editor, path, initial.tag);
  assert.equal(limited.data.version, initial.data.version);
  assert.equal(limited.data.references[0].can_read, false);
  await request(owner, 'PUT', acl, { access: 'none', version: 1 });
  await read(base, editor, path, limited.tag, 403);
});
