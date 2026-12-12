import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('报告预览仅生成受控的展示元素', async t => {
  const vite = await createServer({
    root: 'client', configFile: false, logLevel: 'error',
    server: { middlewareMode: true, watch: null, hmr: false }, optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { default: Report } = await vite.ssrLoadModule('/Report.jsx');
  const render = content => renderToStaticMarkup(createElement(Report, { content }));

  await t.test('支持本地技能格式、引文编号、转义分隔符和常见 Markdown', () => {
    const html = render([
      '## [1] 产品.md · v3', '', '> **注意** *适用范围*', '',
      '| 来源 | 摘录 |', '| --- | --- |', '| [1] 产品.md | 型号 A \\| B |', '',
      '- [x] 完成', '- [ ] 待确认', '', '1. 下一步', '', '```js', 'a < b', '```',
    ].join('\n'));
    assert.match(html, /<h3><span class="report-cite">\[1\]<\/span> 产品.md · v3<\/h3>/);
    assert.match(html, /<blockquote><p><strong>注意<\/strong> <em>适用范围<\/em>/);
    assert.match(html, /<table><thead><tr><th>来源<\/th><th>摘录<\/th>/);
    assert.match(html, /<td>型号 A \| B<\/td>/);
    assert.match(html, /type="checkbox" disabled="" aria-label="已完成" checked=""/);
    assert.match(html, /type="checkbox" disabled="" aria-label="未完成"\/>/);
    assert.match(html, /<ol start="1"><li>下一步<\/li>/);
    assert.match(html, /<pre><code>a &lt; b<\/code><\/pre>/);
  });

  await t.test('HTML 保持为文本，链接和图片只保留描述', () => {
    const html = render([
      '<script>untrusted()</script>', '', '<iframe src="/frame"></iframe>', '',
      '<style>body { display: none }</style>', '', '![图示](https://cdn.example.test/img.png)',
      '[参考](https://external.example.test)', '[本地](/api/session)', '[脚本](javascript:example())',
    ].join('\n'));
    assert.match(html, /&lt;script&gt;untrusted\(\)&lt;\/script&gt;/);
    assert.match(html, /图示.*参考.*本地.*脚本/);
    assert.doesNotMatch(html, /<(?:script|img|a|iframe|link|style|object|embed)\b/i);
    assert.doesNotMatch(html, /example\.test|javascript:|\/api\/session/);
  });

  await t.test('过宽表格回退为转义后的源码', () => {
    const html = render('<img src="/pixel">' + '|列'.repeat(140));
    assert.match(html, /<pre class="report-source">&lt;img/);
    assert.doesNotMatch(html, /<img/);
    assert.match(render(''), /空内容/);
  });
});
