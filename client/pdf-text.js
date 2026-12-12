import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = worker;

export async function pdfText(data, limit) {
  const task = getDocument({ data, disableFontFace: true, useSystemFonts: false, useWasm: false,
    stopAtErrors: true, verbosity: 0 });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void task.destroy(); }, 20000);
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 200) throw new RangeError('最多支持 200 页，请分拆后重试');
    const pages = [];
    let size = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const reader = page.streamTextContent().getReader();
      const parts = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const item of value.items) {
          if (item.str == null) continue;
          size += item.str.length + 1;
          if (size > limit) throw new RangeError('PDF 正文过长，请分拆后重试');
          parts.push(item.str, item.hasEOL ? '\n' : '');
        }
      }
      const text = parts.join('').trim();
      if (text) pages.push('〔第 ' + n + ' 页〕\n' + text);
      page.cleanup();
    }
    if (!pages.length) throw new RangeError('没有可提取的 PDF 文字，扫描件请先做文字识别');
    return pages.join('\n\n');
  } catch (error) {
    if (timedOut) throw new Error('PDF 提取超时，请分拆后重试');
    if (error instanceof RangeError) throw error;
    throw new Error('无法提取 PDF，请检查文件是否损坏或加密');
  } finally {
    clearTimeout(timer);
    await task.destroy();
  }
}
