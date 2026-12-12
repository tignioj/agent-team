import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { button, fixture } from './fixture.js';

const archive = parts => Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([name, text]) => [name, strToU8(text)]))));

test('本地提取 PDF、DOCX、XLSX 和 CSV，校验预览后仅保存纯文本', { timeout: 45000 }, async t => {
  const { owner, admin, api, docs, local } = await fixture(t);
  await admin.setContent('<p style="break-after: page">Service manual</p><p>Warranty 2026</p>');
  const pdf = await admin.pdf();
  const docx = archive({ 'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:r><w:t>版本</w:t></w:r><w:r><w:t>记录</w:t></w:r><w:del><w:r><w:t>已删除</w:t></w:r></w:del></w:p>' +
    '<w:p><w:moveFrom><w:r><w:t>移动前</w:t></w:r></w:moveFrom>' +
    '<w:r><w:rPr><w:vanish/></w:rPr><w:t>隐藏文本</w:t></w:r>' +
    '<w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t>售后条款</w:t></w:r></w:p></w:body></w:document>' });
  const xlsx = archive({
    'xl/workbook.xml': '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
      '<sheet name="季度收入" r:id="a"/><sheet name="私密" state="hidden" r:id="b"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="a" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="b" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>华东</t><rPh><t>huadong</t></rPh></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><cols><col min="2" max="2" hidden="true"/></cols><sheetData>' +
      '<row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>1234</v></c><c><f>2+3</f><v>5</v></c></row>' +
      '<row hidden="1"><c><v>99</v></c></row><row hidden="true"><c><v>98</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row><c><v>77</v></c></row></sheetData></worksheet>',
  });
  await owner.goto('/');
  await button(owner, '查看 产品手册').click();
  await button(owner, '上传文档').click();
  const dialog = owner.getByRole('dialog');
  const field = dialog.getByLabel('选择文档文件');
  const choose = (name, buffer) => field.setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
  for (const [name, data, value] of [
    ['说明.pdf', pdf, '〔第 1 页〕\nService manual\n\n〔第 2 页〕\nWarranty 2026'],
    ['清单.csv', Buffer.from('甲,乙\n1,2'), '甲,乙\n1,2'],
    ['记录.docx', docx, '版本记录\n售后条款'],
    ['报表.xlsx', xlsx, '〔工作表 · 季度收入〕\n华东\t\t5'],
  ]) {
    await choose(name, data);
    await dialog.getByText(name, { exact: true }).waitFor();
    assert.equal(await dialog.getByLabel('文档正文').inputValue(), value);
    assert.equal(await dialog.getByLabel('文档名称').inputValue(), name + '.txt');
  }
  await choose('坏文件.docx', archive({ 'word/document.xml': '<!DOCTYPE root><root />' }));
  await dialog.getByText(/无法解析 Office 文档/).waitFor();
  assert.equal(await dialog.getByLabel('文档名称').inputValue(), '报表.xlsx.txt');
  await choose('报表.xlsx', xlsx);
  await button(dialog, '上传文档').click();
  await dialog.waitFor({ state: 'hidden' });
  const q = '?' + new URLSearchParams(local);
  const stored = (await api(owner, 'GET', docs + q)).documents.find(row => row.name === '报表.xlsx.txt');
  const doc = await api(owner, 'GET', docs + '/' + stored.id + q);
  assert.equal(doc.content, '〔工作表 · 季度收入〕\n华东\t\t5');
});
