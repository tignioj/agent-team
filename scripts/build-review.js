import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

// Bundle a data-free, offline reader. Only this build's code and stylesheet
// can run. Imported answers and excerpts never become part of the HTML.
async function main(args) {
  if (args.length > 1) throw new Error('用法 npm run eval:review -- [新文件.html]');
  const output = resolve(args[0] ?? 'output/evaluation/reviewer.html');
  if (!output.endsWith('.html')) throw new Error('请选择 .html 文件名');
  const root = fileURLToPath(new URL('./review/', import.meta.url));
  const result = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry: resolve(root, 'index.jsx'), formats: ['iife'], name: 'BusinessReview' } },
  });
  const files = [result].flat().flatMap(r => r.output);
  if (files.length !== 1 || files[0].type !== 'chunk') throw new Error('无法打包单文件评测页');
  const script = files[0].code.replace(/<\/script/gi, '<\\/script').replaceAll('\r\n', '\n');
  const style = (await readFile(resolve(root, 'review.css'), 'utf8')).replaceAll('\r\n', '\n');
  const hash = value => "'sha256-" + createHash('sha256').update(value).digest('base64') + "'";
  const policy = ["default-src 'none'", "base-uri 'none'", "form-action 'none'",
    'script-src ' + hash(script), 'style-src ' + hash(style)].join('; ');
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>作答与复核 · 同域团队协作</title><style>' + style + '</style></head>' +
    '<body><div id="root"></div><script>' + script + '</script></body></html>\n';
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  try { await writeFile(output, html, { flag: 'wx', mode: 0o600 }); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const existing = await lstat(output);
    if (!existing.isFile() || existing.size !== Buffer.byteLength(html) || await readFile(output, 'utf8') !== html) {
      throw new Error('目标文件已存在，请指定新的 .html 文件名');
    }
  }
  console.log('在浏览器打开本地作答与复核页 · ' + output);
}

main(process.argv.slice(2)).catch(error => {
  console.error('评测页生成失败 · ' + error.message);
  process.exitCode = 1;
});
