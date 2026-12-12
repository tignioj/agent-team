import { strToU8, zipSync } from 'fflate';
import report from './runtime/report.cjs';
import { audit, fail, withSession } from './core.js';
import { context, readVersion, requestedVersion, requireResource } from './resource-access.js';

export function tablePreview(content) {
  const { columns, rows } = report.tableFor(content);
  if (!columns) return undefined;
  const measures = columns.flatMap((_, i) =>
    rows.some(row => row[i]) && rows.every(row => !row[i] || report.decimal(row[i]) != null) ? [i] : []);
  return { columns, rows, measures };
}

const xml = value => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function workbook({ columns, rows, measures }) {
  // Text is always an inline string. A value beginning with '=' or '@'
  // cannot become an executable formula or a hyperlink relationship.
  const sheetData = [columns, ...rows].map((row, r) => {
    const cells = row.map((value, i) => {
      const address = String.fromCharCode(65 + i) + (r + 1);
      const numeric = r > 0 && measures.includes(i) && value && value.replace(/[+.-]/g, '').length <= 15;
      return '<c r="' + address + '" ' + (numeric ? 't="n"><v>' + xml(value) + '</v>'
        : 't="inlineStr"><is><t xml:space="preserve">' + xml(value) + '</t></is>') + '</c>';
    }).join('');
    return '<row r="' + (r + 1) + '">' + cells + '</row>';
  }).join('');
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const types = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  const link = (kind, target) => strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="' + rel + '/' + kind + '" Target="' + target + '"/></Relationships>');
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="' + types + 'sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="' + types + 'worksheet+xml"/></Types>'),
    '_rels/.rels': link('officeDocument', 'xl/workbook.xml'),
    'xl/workbook.xml': strToU8('<workbook xmlns="' + ns + '" xmlns:r="' + rel + '">' +
      '<sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': link('worksheet', 'worksheets/sheet1.xml'),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="' + ns + '">' +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews>' +
      '<cols><col min="1" max="' + columns.length + '" width="22" customWidth="1"/></cols>' +
      '<sheetData>' + sheetData + '</sheetData><autoFilter ref="A1:' +
      String.fromCharCode(64 + columns.length) + (rows.length + 1) + '"/></worksheet>'),
  }, { level: 3 }));
}

export default function registerSpreadsheets(app) {
  app.get('/api/resources/:id/table.xlsx', (req, res) => {
    const { content, version } = withSession(req, () => {
      const path = context(req.query);
      const resource = requireResource(req.user, path, req.params.id);
      if (!resource.can_download || !['file','app'].includes(resource.kind)) fail(403, '没有此表格的下载权限');
      const version = requestedVersion(path, resource, req.query);
      const content = readVersion(req.user, resource.id, version);
      audit(req, 'resource.download', { ...path, resource_id: resource.id, version, detail: 'Excel' });
      return { content, version };
    });
    const table = tablePreview(content);
    if (!table) fail(400, '没有找到可导出的完整表格');
    res.attachment('report-v' + version + '.xlsx').send(workbook(table));
  });
}
