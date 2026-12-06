const test = require('node:test')
const assert = require('node:assert/strict')
const { readArtifactPdfLocation } = require('./artifact-pdf.cjs')
const { compareDocumentLines, linesWithContext } = require('../src/documentDiff.ts')
const { rehypeMarkdownDetails } = require('../src/markdownDetails.ts')

async function renderMarkdown(text) {
  const [{ createElement }, { renderToStaticMarkup }, { default: Markdown }, { default: remarkGfm }] = await Promise.all([
    import('react'), import('react-dom/server'), import('react-markdown'), import('remark-gfm'),
  ])
  return renderToStaticMarkup(createElement(Markdown, {
    remarkPlugins: [remarkGfm],
    rehypePlugins: [rehypeMarkdownDetails],
  }, text))
}

test('Markdown disclosure preserves tables and links in a collapsed section', async () => {
  const html = await renderMarkdown([
    '<details>',
    '<summary>调度器回填字段</summary>',
    '',
    '| 指标 | 数据域 |',
    '| --- | --- |',
    '| EPE | 合成 |',
    '',
    '[原报告](report.md)',
    '',
    '</details>',
  ].join('\n'))
  assert.match(html, /^<details data-markdown-fold-open="false"><summary>调度器回填字段<\/summary>[\s\S]*<table>/)
  assert.match(html, /<tr><td>EPE<\/td><td>合成<\/td><\/tr>/)
  assert.match(html, /<a href="report.md">原报告<\/a>[\s\S]*<\/details>$/)
})

test('nested Markdown disclosures honor the open attribute and preserve markup samples', async () => {
  const html = await renderMarkdown([
    '<details open>',
    '<summary>外层</summary>',
    '',
    '<details>',
    '',
    '<summary>内层</summary>',
    '',
    '```html',
    '<details>示例</details>',
    '```',
    '',
    '</details>',
    '</details>',
  ].join('\n'))
  assert.match(html, /<details open="" data-markdown-fold-open="true"><summary>外层<\/summary>\s*<details data-markdown-fold-open="false">\s*<summary>内层<\/summary>/)
  assert.match(html, /<code class="language-html">&lt;details&gt;示例&lt;\/details&gt;\s*<\/code>/)
  assert.match(html, /<\/details><\/details>$/)
})

test('Markdown disclosures keep arbitrary HTML and malformed wrappers escaped', async () => {
  const html = await renderMarkdown([
    '<details>',
    '<summary>标题 <script>文本</script></summary>',
    '',
    '<img src="remote.png" onerror="alert(1)">',
    '',
    '</details>',
    '',
    '<details ontoggle="alert(1)">',
    '',
    '</details>',
    '',
    '<details>',
    '<summary>尚未闭合</summary>',
  ].join('\n'))
  assert.match(html, /<summary>标题 &lt;script&gt;文本&lt;\/script&gt;<\/summary>/)
  assert.match(html, /&lt;img src=&quot;remote\.png&quot;/)
  assert.match(html, /&lt;details ontoggle=/)
  assert.match(html, /&lt;summary&gt;尚未闭合&lt;\/summary&gt;/)
  assert.doesNotMatch(html, /<script|<img|<details\s+ontoggle/)
})

test('line comparisons align insertions, replacements and following lines', () => {
  const diff = compareDocumentLines('head\r\nold\r\ncontext', 'head\nnew\nadded\ncontext')
  assert.deepEqual(diff, [
    { left: { number: 1, text: 'head' }, right: { number: 1, text: 'head' } },
    { left: { number: 2, text: 'old' }, right: { number: 2, text: 'new' }, changed: true },
    { left: undefined, right: { number: 3, text: 'added' }, changed: true },
    { left: { number: 3, text: 'context' }, right: { number: 4, text: 'context' } },
  ])
  assert.deepEqual(linesWithContext(diff, 0), [{ hidden: 1 }, ...diff.slice(1, 3), { hidden: 1 }])
  assert.equal(compareDocumentLines('', 'x').filter(row => row.changed).length, 1)
})

test('a large document preserves unique alignment anchors without a quadratic allocation', () => {
  const middle = Array.from({ length: 1600 }, (_, index) => 'line ' + index)
  const left = ['old first', ...middle, 'old last'].join('\n')
  const right = ['new first', ...middle, 'new last'].join('\n')
  const diff = compareDocumentLines(left, right)
  assert.equal(diff.filter(row => row.changed).length, 2)
  assert.equal(diff[1].right.text, 'line 0')
  assert.equal(diff.at(-2).left.text, 'line 1599')
})

test('PDF location uses only the bundled viewer and validates its page number', async () => {
  const root = { url: 'file:///root' }
  const calls = []
  const webContents = { mainFrame: root }
  const frame = (url, page) => ({
    url,
    async executeJavaScript(script) {
      calls.push(script)
      return { page, pages: 3 }
    },
  })
  root.framesInSubtree = [
    root, frame('chrome-extension://another-pdf/index.html', 1),
    frame('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html', 4),
    frame('', 2),
  ]
  const url = 'pocket-artifact://cache/123-a7/Report%20a.pdf'
  assert.equal(await readArtifactPdfLocation(webContents, 'https://example.com/document.pdf'), null)
  assert.deepEqual(await readArtifactPdfLocation(webContents, url), { page: 2, pages: 3 })
  assert.equal(calls.length, 2)
  assert.match(calls[0], /original-url/)
  assert.match(calls[0], /Report%20a\.pdf/)
})
