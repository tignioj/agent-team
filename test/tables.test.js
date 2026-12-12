import test from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import { workspace } from './workspace.js';
const { tablePreview, workbook } = await import('../server/spreadsheets.js');
const { default: report } = await import('../server/runtime/report.cjs');

test('应用与静态产物共用表格识别，保留带引号的换行、编号和负数，Excel 不写公式', () => {
  const content = '编码,名称,数量,说明\r\n001,"东,区",12.5,"第一行\n第二行"\r\n002,北京,-2,=2+2\r\n';
  const preview = tablePreview(content);
  assert.deepEqual(preview.measures, [2]);
  assert.equal(preview.rows[0][1], '东,区');
  assert.equal(preview.rows[0][3], '第一行\n第二行');
  assert.deepEqual(report.search({ content, q: '', view: 'table', column: -1, sort: -1, offset: 0 }).sums, [null,null,'10.5',null]);
  const sheet = strFromU8(unzipSync(workbook(preview))['xl/worksheets/sheet1.xml']);
  assert.match(sheet, /t="inlineStr"[^>]*><is><t[^>]*>001</);
  assert.match(sheet, /<v>-2<\/v>/);
  assert.match(sheet, />=2\+2</);
  assert.doesNotMatch(sheet, /<f[ >]/);
  assert.deepEqual(tablePreview('区域\t数量\n北京\t2\n上海\t').rows.at(-1), ['上海', '']);
  assert.deepEqual(tablePreview('|城市|数量|\n|---|---|\n|上海|2|').measures, [1]);
  for (const invalid of ['第一行', 'A,B\n1,"', 'A,B\n1,2\n3', 'A,B\n' + '1,2\n'.repeat(1001)]) assert.equal(tablePreview(invalid), undefined);
});

test('Excel 导出按当前授权和选取的版本校验', async t => {
  const { owner, editor, create, request, base, local, here } = await workspace(t, 'table-download');
  const file = await create('file', '表格');
  const path = '/resources/' + file.id;
  await request(owner, 'PUT', path, { version: 1, ...local, content: '姓名,金额\n甲,260' });
  const url = path + '/table.xlsx' + here;
  await request(editor, 'GET', url + '&version=1', undefined, 400);
  const response = await fetch(base + url + '&version=2', { headers: { cookie: editor.cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /spreadsheetml/);
  const sheet = strFromU8(unzipSync(new Uint8Array(await response.arrayBuffer()))['xl/worksheets/sheet1.xml']);
  assert.match(sheet, />260</);
  await request(owner, 'PUT', path + '/members/' + editor.id, { version: 0, access: 'read', can_download: false });
  await request(editor, 'GET', url + '&version=2', undefined, 403);
});
