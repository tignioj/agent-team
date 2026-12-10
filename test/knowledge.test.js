import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './helpers.js';

test('知识库文档、检索与跨空间发布', async t => {
  const { account, call, request, db } = await setup(t);
  const { processNextIndex } = await import('../server/indexing.js');
  const owner = account('sales@example.com', '销售负责人');
  const partner = account('support@example.com', '售后负责人', owner.tenant_id);
  const editor = account('editor@example.com', '销售协作者', owner.tenant_id);
  const outsider = account('other@example.com', '其他企业');
  const sales = owner.cookie;
  const support = partner.cookie;
  const source = await call(sales, 'POST', '/spaces', { name: '销售' });
  const target = await call(support, 'POST', '/spaces', { name: '售后' });
  await call(sales, 'POST', '/spaces/' + source.id + '/members', { user_id: editor.id, role: 'editor' });
  const local = { space_id: source.id };
  const hub = await call(sales, 'POST', '/hubs', { ...local, name: '客户协作' });
  const join = '/hubs/' + hub.id + '/spaces/' + target.id;
  await call(support, 'POST', join + '/apply');
  await call(sales, 'POST', join + '/approve', { version: 1 });
  const shared = { space_id: target.id, shared_id: hub.id };
  const grant = { shared_id: hub.id, target_space_id: target.id, access: 'write', can_download: true };
  const file = { name: '产品手册.md', content: '# 保修说明\n标准保修期为一年。' };
  const query = params => '?' + new URLSearchParams(params);
  const here = query(local);
  const there = query(shared);
  const approve = { decision: 'approve', version: 1 };
  const review = draft => '/drafts/' + draft.id + '/review';

  async function create(name) {
    const kb = await call(sales, 'POST', '/resources', { ...local, name, kind: 'kb', content: '简介' });
    const url = '/resources/' + kb.id;
    return { url, docs: url + '/documents' };
  }

  await t.test('校验 UTF-8 字节数和文件类型，拒绝空文档、二进制和重复内容', async () => {
    const { docs } = await create('上传校验');
    const body = { ...local, version: 1, ...file };
    for (const change of [
      { name: '说明.pdf' }, { name: '../说明.md' }, { content: '  \r\n' }, { content: 'abc\0def' },
      { scope: 'public' },
    ]) {
      await call(sales, 'POST', docs, { ...body, ...change }, 400);
    }
    const content = '文'.repeat(174762) + 'ab';
    assert.equal(Buffer.byteLength(content), 512 * 1024);
    await call(sales, 'POST', docs, { ...body, content: content + '1' }, 413);
    const saved = await call(sales, 'POST', docs, { ...body, name: '完整说明.markdown', content });
    assert.equal(saved.version, 2);
    await call(sales, 'POST', docs, { ...body, version: 2, name: '重复.txt', content }, 409);
    const queued = await call(sales, 'GET', docs + here);
    assert.equal(queued.version, 2);
    assert.equal(queued.documents.length, 1);
    assert.equal(queued.documents[0].size, 512 * 1024);
    assert.equal(queued.documents[0].status, 'queued');
    assert.equal(processNextIndex(), true);
    assert.equal(processNextIndex(), false);
    const [ready] = (await call(sales, 'GET', docs + here)).documents;
    assert.equal(ready.status, 'ready');
    assert.ok(ready.chunk_count > 1);
  });

  await t.test('跨片段匹配不重复，保留表情偏移并按字面量查找特殊字符', async () => {
    const { docs } = await create('检索边界');
    const content = 'a'.repeat(797) + '跨段📕说明书 "API" + *';
    await call(sales, 'POST', docs, { ...local, version: 1, name: '边界.txt', content });
    assert.equal(processNextIndex(), true);
    for (const term of ['跨段📕说明书', '📕', '📕说明', '说明', '"api"', '+ *']) {
      const { results } = await call(sales, 'GET', docs + '/search' + query({ ...local, q: term }));
      assert.equal(results.length, 1, term);
      assert.equal(results[0].offset, content.toLowerCase().indexOf(term));
      assert.ok(results[0].snippet.isWellFormed());
    }
  });

  await t.test('未发布的名称和简介不会出现在共享目录、历史版本或目标空间审计', async () => {
    const { url } = await create('旧名称');
    await call(sales, 'POST', url + '/grants', { ...grant, resource_version: 1 });
    await call(sales, 'PUT', url, { ...local, version: 1, name: '未发布的新名称', content: '机密简介' });
    const pinned = await call(support, 'GET', url + there);
    assert.equal(pinned.name, '旧名称');
    assert.equal(pinned.content, '简介');
    assert.equal((await call(sales, 'GET', url + here + '&version=1')).name, '旧名称');
    assert.deepEqual(await call(support, 'GET', '/resources' + there + '&q=未发布'), []);
    const { events } = await call(support, 'GET', '/audit' + query({ space_id: target.id }));
    const event = events.find(row => row.action === 'resource.read' && url.endsWith(row.resource_id));
    assert.equal(event.resource_name, '旧名称');
  });

  await t.test('检索定位原文，内容、下载和删除均按知识库快照处理', async () => {
    const { url, docs } = await create('产品资料');
    const content = '📘设备说明。\n'.repeat(400) + '延保条款仅适用于指定机型。';
    const doc = await call(sales, 'POST', docs, { ...local, version: 1, name: '说明.txt', content });
    const item = docs + '/' + doc.id;
    const v2 = query({ ...local, version: 2 });
    assert.equal(processNextIndex(), true);
    const found = await call(sales, 'GET', docs + '/search' + v2 + '&q=延保条款');
    assert.equal(found.version, 2);
    const [hit] = found.results;
    assert.equal(hit.id, doc.id);
    assert.equal(hit.revision, 1);
    assert.ok(hit.chunk > 1);
    assert.equal(hit.offset, content.indexOf('延保条款'));
    assert.match(hit.snippet, /延保条款/);
    assert.equal((await call(sales, 'GET', item + v2)).content, content);
    const download = await request(sales, 'GET', item + '/download' + v2);
    assert.match(download.headers.get('content-disposition'), /^attachment/);
    assert.equal(download.data, content);
    await call(sales, 'PUT', item, { ...local, version: 1, ...file }, 409);
    await call(sales, 'PUT', item, { ...local, version: 2, ...file });
    assert.equal(processNextIndex(), true);
    await call(sales, 'PUT', url, { ...local, version: 3, name: '新版产品资料', content: '更新简介' });
    assert.equal((await call(sales, 'GET', url + here)).name, '新版产品资料');
    assert.equal((await call(sales, 'GET', url + v2)).name, '产品资料');
    const latest = await call(sales, 'GET', item + here);
    assert.equal(latest.revision, 2);
    assert.equal(latest.content, file.content);
    assert.deepEqual((await call(sales, 'GET', docs + '/search' + here + '&q=延保条款')).results, []);
    assert.equal((await call(sales, 'GET', docs + '/search' + v2 + '&q=延保条款')).results[0].id, doc.id);
    await call(sales, 'DELETE', item, { ...local, version: 4 });
    assert.deepEqual((await call(sales, 'GET', docs + here)).documents, []);
    await call(sales, 'GET', item + here, undefined, 404);
    assert.equal((await call(sales, 'GET', item + v2)).content, content);
  });

  await t.test('共享目录、片段、原文与下载均隔离本地文档、其他知识库和租户', async () => {
    const { url, docs } = await create('授权范围');
    const other = await create('另一知识库');
    const doc = await call(sales, 'POST', docs, { ...local, version: 1, ...file });
    const secret = { ...local, version: 2, name: '内部.txt', content: '内部报价底线', scope: 'local' };
    await call(editor.cookie, 'POST', docs, secret, 403);
    const hidden = await call(sales, 'POST', docs, secret);
    assert.equal(processNextIndex(), true);
    assert.equal(processNextIndex(), true);
    await call(sales, 'POST', url + '/grants', { ...grant, resource_version: 3 });
    const listing = await call(support, 'GET', docs + there);
    assert.deepEqual(listing.documents.map(row => row.id), [doc.id]);
    assert.equal(listing.documents[0].scope, 'shared');
    assert.equal((await call(support, 'GET', url + there)).content, '简介');
    assert.equal(await call(support, 'GET', url + '/download' + there), '简介');
    assert.equal((await call(sales, 'GET', docs + '/search' + here + '&q=报价底线')).results.length, 1);
    assert.deepEqual((await call(support, 'GET', docs + '/search' + there + '&q=报价底线')).results, []);
    const path = docs + '/' + hidden.id;
    await call(support, 'GET', path + there, undefined, 404);
    await call(support, 'GET', path + '/download' + there, undefined, 404);
    await call(support, 'DELETE', path, { ...shared, version: 3 }, 404);
    await call(sales, 'GET', other.docs + '/' + doc.id + here, undefined, 404);
    await call(outsider.cookie, 'GET', docs + '/' + doc.id + here, undefined, 403);
    await call(support, 'GET', docs + '/search' + here + '&q=保修', undefined, 403);
    await call(editor.cookie, 'GET', docs + '/' + doc.id + there, undefined, 403);
    await call(support, 'GET', docs + there + '&version=2', undefined, 403);
    await call(support, 'GET', docs + '/search' + there + '&version=2&q=保修', undefined, 403);
  });

  await t.test('本空间成员与共享授权可分别控制检索、读取原文、下载和写入', async () => {
    const { url, docs } = await create('独立动作');
    const doc = await call(sales, 'POST', docs, { ...local, version: 1, ...file });
    assert.equal(processNextIndex(), true);
    const item = docs + '/' + doc.id;
    await call(sales, 'PUT', url + '/members/' + editor.id, {
      version: 0, access: 'read', can_search: false, can_read: true, can_download: false,
    });
    await call(editor.cookie, 'GET', docs + '/search' + here + '&q=保修', undefined, 403);
    assert.equal((await call(editor.cookie, 'GET', item + here)).content, file.content);
    await call(editor.cookie, 'GET', item + '/download' + here, undefined, 403);
    await call(editor.cookie, 'DELETE', item, { ...local, version: 2 }, 403);
    const permission = await call(sales, 'POST', url + '/grants', {
      ...grant, resource_version: 2, access: 'read', can_search: true, can_read: false, can_download: false,
    });
    const result = await call(support, 'GET', docs + '/search' + there + '&q=保修');
    assert.equal(result.results[0].id, doc.id);
    assert.equal(Object.hasOwn(result.results[0], 'content'), false);
    assert.equal(Object.hasOwn((await call(support, 'GET', docs + there)).documents[0], 'content'), false);
    await call(support, 'GET', item + there, undefined, 403);
    await call(support, 'GET', item + '/download' + there, undefined, 403);
    await call(support, 'POST', docs, { ...shared, version: 2, ...file }, 403);
    await call(sales, 'PUT', '/grants/' + permission.id, {
      version: permission.version, can_search: false, can_read: true, can_download: true,
    });
    await call(support, 'GET', docs + '/search' + there + '&q=保修', undefined, 403);
    assert.equal((await call(support, 'GET', item + there)).content, file.content);
    assert.equal(await call(support, 'GET', item + '/download' + there), file.content);
  });

  await t.test('入队后撤销上传者写权限会阻止索引，来源所有者可以重新处理', async () => {
    const { url, docs } = await create('索引任务');
    const doc = await call(editor.cookie, 'POST', docs, { ...local, version: 1, ...file });
    const retry = docs + '/' + doc.id + '/retry';
    const body = { ...local, version: doc.version };
    await call(sales, 'PUT', url + '/members/' + editor.id, { access: 'read', version: 0 });
    assert.equal(processNextIndex(), true);
    const [failed] = (await call(sales, 'GET', docs + here)).documents;
    assert.equal(failed.status, 'failed');
    assert.ok(failed.error);
    assert.deepEqual((await call(sales, 'GET', docs + '/search' + here + '&q=标准保修')).results, []);
    await call(editor.cookie, 'POST', retry, body, 403);
    await call(sales, 'POST', retry, body);
    assert.equal(processNextIndex(), true);
    const [ready] = (await call(sales, 'GET', docs + here)).documents;
    assert.equal(ready.status, 'ready');
    assert.equal(ready.revision, failed.revision);
    assert.equal((await call(sales, 'GET', docs + '/search' + here + '&q=标准保修')).results[0].id, doc.id);
  });

  await t.test('收紧文档范围立即阻断已发布快照，重新放开仍须发布新版', async () => {
    const { url, docs } = await create('收紧范围');
    const doc = await call(sales, 'POST', docs, { ...local, version: 1, ...file });
    const item = docs + '/' + doc.id;
    assert.equal(processNextIndex(), true);
    const permission = await call(sales, 'POST', url + '/grants', { ...grant, resource_version: 2 });
    assert.equal((await call(support, 'GET', item + there)).content, file.content);
    const draft = await call(support, 'PUT', item, { ...shared, version: 2, ...file, content: '待审核的修订' });
    await call(sales, 'PUT', item, { ...local, version: 2, ...file, scope: 'local' });
    assert.deepEqual((await call(support, 'GET', url + there)).drafts, []);
    await call(sales, 'POST', review(draft), approve, 409);
    assert.equal(processNextIndex(), true);
    assert.deepEqual((await call(support, 'GET', docs + there)).documents, []);
    assert.deepEqual((await call(support, 'GET', docs + '/search' + there + '&q=标准保修')).results, []);
    await call(support, 'GET', item + there, undefined, 404);
    await call(support, 'GET', item + '/download' + there, undefined, 404);
    const content = '保修说明已完成复核。';
    await call(sales, 'PUT', item, { ...local, version: 3, name: file.name, content, scope: 'shared' });
    assert.equal(processNextIndex(), true);
    await call(support, 'GET', item + there, undefined, 404);
    await call(sales, 'PUT', '/grants/' + permission.id, { version: permission.version, resource_version: 4 });
    assert.equal((await call(support, 'GET', item + there)).content, content);
  });

  await t.test('共享文档的新增、修订与移除须审核，发布之前只使用原有快照', async () => {
    const { url, docs } = await create('文档审核');
    let permission = await call(sales, 'POST', url + '/grants', { ...grant, resource_version: 1 });
    async function publish(resource_version) {
      permission = await call(sales, 'PUT', '/grants/' + permission.id, {
        version: permission.version, resource_version,
      });
    }
    const draft = await call(support, 'POST', docs, { ...shared, version: 1, ...file });
    assert.equal(draft.status, 'pending');
    assert.equal((await call(sales, 'GET', url + here)).drafts[0].document.operation, 'create');
    assert.deepEqual((await call(sales, 'GET', docs + here)).documents, []);
    await call(support, 'POST', review(draft), approve, 403);
    await call(sales, 'POST', review(draft), approve);
    assert.equal(processNextIndex(), true);
    assert.deepEqual((await call(support, 'GET', docs + there)).documents, []);
    await publish(2);
    const [doc] = (await call(support, 'GET', docs + there)).documents;
    const item = docs + '/' + doc.id;
    const update = { ...shared, version: 2, name: file.name, content: '保修期调整为两年。' };
    const revision = await call(support, 'PUT', item, update);
    const conflict = await call(support, 'DELETE', item, { ...shared, version: 2 });
    await call(sales, 'POST', review(revision), approve);
    await call(sales, 'POST', review(conflict), approve, 409);
    assert.equal(processNextIndex(), true);
    assert.equal((await call(sales, 'GET', item + here)).content, update.content);
    assert.equal((await call(support, 'GET', item + there)).content, file.content);
    assert.deepEqual((await call(support, 'GET', docs + '/search' + there + '&q=两年')).results, []);
    await call(support, 'GET', item + '/download' + there + '&version=3', undefined, 403);
    await publish(3);
    assert.equal((await call(support, 'GET', item + there)).content, update.content);
    const removal = await call(support, 'DELETE', item, { ...shared, version: 3 });
    await call(sales, 'POST', review(removal), approve);
    assert.deepEqual((await call(sales, 'GET', docs + here)).documents, []);
    await publish(4);
    assert.deepEqual((await call(support, 'GET', docs + there)).documents, []);
  });

  await t.test('撤权阻断旧链接及待审核变更，删除知识库后所有入口都不可用', async () => {
    const { url, docs } = await create('撤权测试');
    const doc = await call(sales, 'POST', docs, { ...local, version: 1, ...file });
    assert.equal(processNextIndex(), true);
    const item = docs + '/' + doc.id;
    const permission = await call(sales, 'POST', url + '/grants', { ...grant, resource_version: 2 });
    const draft = await call(support, 'DELETE', item, { ...shared, version: 2 });
    await call(sales, 'DELETE', '/grants/' + permission.id, { version: permission.version });
    await call(sales, 'POST', review(draft), approve, 409);
    await call(support, 'GET', docs + there, undefined, 403);
    await call(support, 'GET', docs + '/search' + there + '&q=保修', undefined, 403);
    await call(support, 'GET', item + there, undefined, 403);
    await call(support, 'GET', item + '/download' + there, undefined, 403);
    await call(sales, 'POST', url + '/grants', { ...grant, resource_version: 2 });
    await call(editor.cookie, 'DELETE', url, { ...local, version: 2 }, 403);
    await call(sales, 'DELETE', url, { ...local, version: 1 }, 409);
    await call(sales, 'DELETE', url, { ...local, version: 2 });
    assert.deepEqual(await call(sales, 'GET', '/resources' + here + '&q=撤权测试'), []);
    await call(sales, 'GET', url + here, undefined, 403);
    await call(sales, 'GET', item + here + '&version=2', undefined, 403);
    await call(support, 'GET', item + '/download' + there, undefined, 403);
    const { events } = await call(sales, 'GET', '/audit');
    assert.ok(events.some(event => event.action === 'kb.delete' && url.endsWith(event.resource_id)));
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  });
});
