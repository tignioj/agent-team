export const supportedFiles = '.txt,.md,.markdown,.csv,.tsv,.pdf,.docx,.xlsx';
export const maxBytes = 512 * 1024;
export const textDocument = /^.+\.(txt|md|markdown)$/i;
export const bytes = value => new TextEncoder().encode(value).length;

export async function extractText(file, limit = maxBytes) {
  const type = file.name.match(/(\.[a-z]+)$/i)?.[1].toLowerCase();
  if (!supportedFiles.split(',').includes(type)) throw new Error('暂不支持此格式，请先另存为受支持的文件');
  const binary = ['.pdf', '.docx', '.xlsx'].includes(type);
  if (file.size > (binary ? 12 * 1024 * 1024 : limit)) {
    throw new Error('文件不能超过 ' + (binary ? '12 MB' : limit / 1024 + ' KB'));
  }
  const data = new Uint8Array(await file.arrayBuffer());
  let content;
  if (type === '.pdf') {
    const { pdfText } = await import('./pdf-text.js');
    content = await pdfText(data, limit);
  } else if (binary) {
    const { officeText } = await import('./office-text.js');
    content = officeText(data, type, limit);
  } else {
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { throw new Error('无法解码文件，请另存为 UTF-8 后重试'); }
  }
  if (!content.trim() || /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(content)) throw new Error('未提取到有效正文，请检查文件');
  if (bytes(content) > limit) throw new Error('提取的正文超过 ' + limit / 1024 + ' KB，请分拆后重试');
  const name = textDocument.test(file.name) ? file.name : file.name.slice(0, 116).toWellFormed() + '.txt';
  return { name, content, binary };
}
