import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { setTimeout as wait } from 'node:timers/promises';
import { instance } from '../instance.js';

export const button = (page, name) => page.getByRole('button', { name, exact: true });
export const focus = page => page.evaluate(() => window.dispatchEvent(new Event('focus')));

export async function fixture(t) {
  const start = await instance(t);
  let base = await start();
  const browser = await chromium.launch();
  const errors = [];
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []); });
  async function page() {
    const tab = await browser.newPage({ baseURL: base, viewport: { width: 1280, height: 840 } });
    tab.setDefaultTimeout(7000);
    tab.on('pageerror', err => errors.push(err.message));
    return tab;
  }
  const admin = await page();
  const owner = await page();
  async function api(tab, method, path, data, expected = 200) {
    const response = await tab.request.fetch(base + '/api' + path, { method, data });
    const result = await response.json();
    assert.equal(response.status(), expected, path + ' ' + JSON.stringify(result));
    return result;
  }
  const post = (tab, path, data) => api(tab, 'POST', path, data);
  const password = 'test-only-1234';
  const a = await post(admin, '/register', { tenant: '试点企业', name: '管理员甲', email: 'admin@example.test', password });
  const invitation = await post(admin, '/invitations', { email: 'owner@example.test' });
  const b = await post(owner, '/invitations/accept', { token: invitation.token, name: '负责人乙', password });
  const source = await post(owner, '/spaces', { name: '产品团队' });
  const local = { space_id: source.id };
  const root = '/spaces/' + source.id;
  await post(owner, root + '/members', { user_id: a.id, role: 'editor' });
  const kb = await post(owner, '/resources', { ...local, kind: 'kb', name: '产品手册', content: '' });
  const docs = '/resources/' + kb.id + '/documents';
  const doc = await post(owner, docs, { ...local, name: '售后.md', content: '保修期两年。', version: 1 });
  const path = docs + '/' + doc.id;
  const list = docs + '?' + new URLSearchParams(local);
  let status;
  while ((status = (await api(owner, 'GET', list)).documents[0].status) === 'queued') {
    await wait(50, null, { signal: t.signal });
  }
  assert.equal(status, 'ready');
  const restart = async env => { base = await start(env); return base; };
  return { base, restart, newPage: page, admin, owner, a, b, api, post, root, local, kb, docs, doc, path };
}
