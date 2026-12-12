import assert from 'node:assert/strict';
import test from 'node:test';
import { workspace } from './workspace.js';
const { cleanupSandboxes } = await import('../server/sandbox.js');
const { default: providers } = await import('../server/sandbox-providers.js');

async function sandbox(t, prefix, real = false) {
  const state = await workspace(t, prefix);
  const { owner, editor, root, create, request, local, kb, doc, here } = state;
  const before = process.env;
  process.env = { ...before, SANDBOX_TENANT_ID: owner.tenant_id, SANDBOX_DOCKER: '1' };
  t.after(async () => { await cleanupSandboxes(); process.env = before; });
  if (!real) {
    t.mock.method(providers, 'createSandbox', async (_, id) => id);
    t.mock.method(providers, 'destroySandbox', async () => {});
    t.mock.method(providers, 'runScript', async () => ({ stdout: '保修分析', stderr: '', exitCode: 0 }));
  }
  await request(owner, 'PUT', root + '/sandbox', { version: 0, provider: 'docker' });
  const agent = await create('agent', '分析员', { sources: [{ id: kb.id, version: 2, mode: 'read' }], outputs: ['file'] });
  const endpoint = '/resources/' + agent.id;
  const selected = { kind: 'document', kb_id: kb.id, document_id: doc.id, version: 2, revision: 1 };
  const files = { input: selected, output: 'stdout', confirm: true };
  const run = (extra, code) => request(editor, 'POST', endpoint + '/runs', {
    ...local, version: 1, task: 'print(open("input.txt").read())', use_sandbox: true, file_job: files, ...extra }, code);
  const path = result => endpoint + '/runs/' + result.id + '/artifacts';
  const save = (result, extra, code, actor = editor) => request(actor, 'POST', path(result),
    { ...local, version: 1, name: '分析结果', output: 'file', confirm_save: true, ...extra }, code);
  const targets = result => request(editor, 'GET', path(result) + here);
  return { ...state, selected, endpoint, run, save, targets, files };
}

test('沙箱只读指定绑定版本，临时结果限本人保存且产物继承文档权限，更新仅限相同来源', async t => {
  const { request, db, editor, viewer, owner, here, files, run, save, targets, endpoint, kb } = await sandbox(t, 'sandbox-input');
  const list = await request(editor, 'GET', endpoint + '/sandbox-inputs' + here);
  assert.equal(list[0].name, '政策.md');
  await run({ file_job: { ...files, confirm: false } }, 400);
  await run({ file_job: { ...files, output: 'unknown' } }, 400);
  await run({ file_job: { ...files, input: { ...files.input, revision: 2 } } }, 409);
  await run({ session_id: 'previous' }, 400);
  const result = await run();
  assert.equal(result.session_id, undefined);
  assert.equal(result.file.content, '保修分析');
  assert.equal(db.prepare('SELECT count(*) n FROM sandbox_instances WHERE session_key IS NOT NULL').get().n, 0);
  await save(result, {}, 403, owner);
  await save(result, { output: 'app' }, 403);
  await save(result, { confirm_save: false }, 403);
  const output = await save(result);
  const url = '/resources/' + output.id + here;
  await save(result, {}, 409);
  const stored = await request(editor, 'GET', url);
  assert.equal(stored.content, '保修分析');
  assert.equal(stored.references[0].name, '政策.md');
  const second = await run();
  assert.equal((await targets(second))[0].id, output.id);
  await save(second, { target_id: output.id, target_version: 2 }, 409);
  const next = await save(second, { target_id: output.id, target_version: 1 });
  assert.equal(next.version, 2);
  const third = await run({ file_job: { output: 'stdout', confirm: true } });
  assert.deepEqual(await targets(third), []);
  await save(third, { target_id: output.id, target_version: 2 }, 403);
  const waiting = await run();
  const acl = '/resources/' + kb.id + '/members/';
  await request(owner, 'PUT', acl + editor.id, { version: 0, access: 'read', can_download: false, can_read: true });
  assert.deepEqual(await request(editor, 'GET', endpoint + '/sandbox-inputs' + here), []);
  await save(waiting, {}, 403);
  await run({}, 403);
  await request(owner, 'PUT', acl + viewer.id, { version: 0, access: 'read', can_read: false });
  await request(viewer, 'GET', url, undefined, 403);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.prepare('DELETE FROM artifact_citations WHERE output_id=?').run(output.id);
  db.prepare('DELETE FROM artifact_inputs WHERE output_id=?').run(output.id);
  await request(owner, 'GET', url, undefined, 403);
});

test('真实 Docker 读入 CSV、Python 分组汇总、导出文本文件并提交为版本化产物',
  { skip: process.env.SANDBOX_DOCKER_TEST !== '1', timeout: 90000 }, async t => {
    const { run, save, request, editor, here, db } = await sandbox(t, 'sandbox-csv', true);
    const job = { confirm: true, output: 'result.csv', input: {
      kind: 'text', format: 'csv', content: '城市,订单\n上海,100\n北京,80\n上海,25\n' } };
    const result = await run({ file_job: job, task: `import csv, collections
totals = collections.Counter()
with open("input.csv", encoding="utf-8") as f:
    for row in csv.DictReader(f):
        totals[row["城市"]] += int(row["订单"])
with open("result.csv", "w", encoding="utf-8") as f:
    out = csv.writer(f, lineterminator="\\n")
    out.writerow(["城市","总订单"])
    out.writerows(totals.items())
print("已完成")` });
    assert.equal(result.file.content, '城市,总订单\n上海,125\n北京,80\n');
    assert.match(result.answer, /已完成/);
    const output = await save(result);
    const stored = await request(editor, 'GET', '/resources/' + output.id + here);
    assert.equal(stored.content, result.file.content);
    await cleanupSandboxes();
    assert.equal(db.prepare('SELECT count(*) n FROM sandbox_instances').get().n, 0);
  });
