const test = require('node:test')
const assert = require('node:assert/strict')
const { readArtifactPdfLocation } = require('./artifact-pdf.cjs')
const { compareDocumentLines, linesWithContext } = require('../src/documentDiff.ts')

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
