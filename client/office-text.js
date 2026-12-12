import { Unzip, UnzipInflate } from 'fflate';

const workbookParts = /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/;
const elements = (root, name) => root ? [...root.getElementsByTagNameNS('*', name)] : [];
const strings = root => elements(root, 't').filter(node => node.parentElement?.localName !== 'rPh')
  .map(node => node.textContent).join('');
const hidden = node => ['1', 'true'].includes(node.getAttribute('hidden'));

// Only read named XML parts into memory. Limit actual streaming output,
// independently of the sizes claimed by the ZIP directory.
function unpack(data, docx) {
  const parts = new Map();
  let files = 0, size = 0;
  const archive = new Unzip(part => {
    if (++files > 1024) throw new RangeError('压缩包包含过多文件');
    if (docx ? part.name !== 'word/document.xml' : !workbookParts.test(part.name)) return;
    if (parts.has(part.name)) throw new Error();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let xml = '';
    part.ondata = (error, chunk, final) => {
      if (error) throw error;
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw new RangeError('文档结构过大，请分拆后重试');
      xml += decoder.decode(chunk, { stream: !final });
      if (!final) return;
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error();
      const tree = new DOMParser().parseFromString(xml, 'application/xml');
      if (elements(tree, 'parsererror').length) throw new Error();
      parts.set(part.name, tree);
    };
    part.start();
  });
  archive.register(UnzipInflate);
  for (let i = 0; i < data.length; i += 4096) {
    archive.push(data.subarray(i, i + 4096), i + 4096 >= data.length);
  }
  return parts;
}

function word(parts) {
  const body = parts.get('word/document.xml');
  // Exclude deleted runs and the obsolete half of tracked moves. A hidden
  // flag without an explicit value means "on" in WordprocessingML.
  for (const name of ['del', 'moveFrom']) for (const node of elements(body, name)) node.remove();
  for (const run of elements(body, 'r')) {
    const props = Array.from(run.children).find(child => child.localName === 'rPr');
    if (props && Array.from(props.children).some(flag => {
      if (!['vanish', 'webHidden', 'specVanish'].includes(flag.localName)) return false;
      const value = Array.from(flag.attributes).find(a => a.localName === 'val')?.value;
      return !['0', 'false', 'off'].includes(value);
    })) run.remove();
  }
  return elements(body, 'p').map(p => {
    const text = [];
    for (const node of p.getElementsByTagName('*')) {
      if (node.localName === 't') text.push(node.textContent);
      if (node.localName === 'tab') text.push('\t');
      if (node.localName === 'br') text.push('\n');
    }
    return text.join('');
  }).join('\n').trim();
}

function excel(parts, limit) {
  const shared = elements(parts.get('xl/sharedStrings.xml'), 'si').map(strings);
  const links = new Map(elements(parts.get('xl/_rels/workbook.xml.rels'), 'Relationship')
    .filter(rel => rel.getAttribute('TargetMode') !== 'External')
    .map(rel => [rel.getAttribute('Id'), rel.getAttribute('Target')]));
  const result = [];
  let size = 0;
  for (const sheet of elements(parts.get('xl/workbook.xml'), 'sheet')) {
    if (!['visible', null].includes(sheet.getAttribute('state'))) continue;
    const target = links.get(sheet.getAttribute('r:id'));
    if (!target) continue;
    const part = parts.get(target.startsWith('/') ? target.slice(1) : 'xl/' + target);
    if (!part) continue;
    const excluded = elements(part, 'col').filter(hidden)
      .map(col => [Number(col.getAttribute('min')), Number(col.getAttribute('max'))]);
    const lines = [];
    for (const row of elements(part, 'row')) {
      if (hidden(row)) continue;
      const values = [];
      let col = 0;
      for (const cell of elements(row, 'c')) {
        const ref = cell.getAttribute('r')?.match(/^[A-Z]{1,3}/)?.[0];
        col = ref ? [...ref].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) : col + 1;
        if (excluded.some(([min, max]) => col >= min && col <= max)) continue;
        if (col > 256) throw new RangeError('仅支持前 256 列，请先精简工作表');
        const type = cell.getAttribute('t');
        let value = elements(cell, 'v')[0]?.textContent ?? '';
        if (type === 'inlineStr') value = strings(cell);
        if (type === 's') value = /^\d+$/.test(value) ? shared[Number(value)] ?? '' : '';
        if (type === 'b') value = value === '1' ? 'TRUE' : 'FALSE';
        size += value.length + 1;
        if (size > limit) throw new RangeError('表格正文过长，请分拆后重试');
        values[col - 1] = value.replace(/[\r\n\t]/g, ' ');
      }
      if (values.some(Boolean)) lines.push(values.join('\t'));
    }
    if (lines.length) result.push('〔工作表 · ' + sheet.getAttribute('name') + '〕\n' + lines.join('\n'));
  }
  return result.join('\n\n');
}

export function officeText(data, type, limit) {
  try {
    const docx = type === '.docx';
    const parts = unpack(data, docx);
    return docx ? word(parts) : excel(parts, limit);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new Error('无法解析 Office 文档，请检查是否加密或已损坏');
  }
}
