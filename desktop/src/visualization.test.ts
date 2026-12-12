import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { remarkVisualizations, visualizationMarker } from './visualization.ts'
import { visualizationFrame } from './visualizationFrame.ts'

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkVisualizations)
const marker = (path: string) => visualizationMarker + JSON.stringify({ path }) + '\uE201'
const sample = marker('/mnt/disk/model/stereo-dual-pixel/agent/runs/pd_device_calib_domains/E13/analysis/domain-contrast.html')
const figures = (text: string) => parser.parse(text).children.flatMap(node =>
  node.data?.hName === 'figure' ? [node.data.hProperties] : [])

test('visualize references preserve executor paths, wide mode and surrounding Markdown', () => {
  const other = visualizationMarker + JSON.stringify({ path: '/project/100%20/图 1.html', title: 'A "B" C', mode: 'wide' }) + '\uE201'
  const text = '## 结果\n\n**切换来源**\n' + sample + '\r\n' + other + '\n后文\n\n- 结论'
  assert.deepEqual(parser.parse(text).children.map(node => node.data?.hName || node.type),
    ['heading', 'paragraph', 'figure', 'figure', 'paragraph', 'list'])
  const items = figures(text)
  assert.equal(items[0]?.dataVisualization, JSON.parse(sample.slice(visualizationMarker.length, -1)).path)
  assert.deepEqual(items[1], { dataVisualization: '/project/100%2520/图 1.html', dataWide: true, dataTitle: 'A "B" C' })
})

test('incomplete markers, examples, ordinary HTML links and unsafe paths stay inert', () => {
  for (const text of [sample.slice(0, -1), visualizationMarker + '{bad}\uE201', 'prefix ' + sample, '> ' + sample,
    '~~~text\n' + sample + '\n~~~', '\x60example\n' + sample + '\n\x60', '    ' + sample, '[报告](/tmp/report.html)',
    'visualize{"path":"/tmp/report.html"}', ...['/tmp/data.json', '/dir/../file.html', '//share/file.html',
      'https://example.org/test.html', '/a\u0000b.html', './file.html', 'file:///tmp/a.html'].map(marker)]) {
    assert.deepEqual(figures(text), [], text)
  }
})

test('the chat Markdown pipeline gets a figure without leaking the JSON marker or breaking surrounding references', () => {
  const text = '[详情][more]\n\n' + sample + '\n\n**结论**\n\n[more]: report.md'
  const html = renderToStaticMarkup(createElement(Markdown, {
    remarkPlugins: [remarkGfm, remarkVisualizations],
    components: {
      figure: ({ node }) => createElement('figure', null, String(node?.properties.dataVisualization)),
    },
  }, text))
  assert.match(html, /href="report.md">详情<\/a>/)
  assert.match(html, /<figure>\/mnt\/disk\/[^<]+domain-contrast.html<\/figure>/)
  assert.match(html, /<strong>结论<\/strong>/)
  assert.ok(!html.includes(visualizationMarker))
})

test('the sandbox measures the widget and can restore small local selections without injecting markup', async () => {
  const initial = { privateContent: { selection: '</script><script>example</script>' } }
  const { script } = visualizationFrame('fixture', JSON.stringify(initial))
  assert.doesNotMatch(script, /<\/script/i)
  const messages: { visualization: string; height?: number; state?: string }[] = []
  const listeners = new Map<string, () => void>()
  const context = {
    window: { addEventListener: (type: string, listener: () => void) => listeners.set(type, listener) },
    document: { body: { getBoundingClientRect: () => ({ height: 245.4 }) } },
    parent: { postMessage: (value: typeof messages[number]) => messages.push(value) },
    ResizeObserver: class { observe() {} },
  }
  runInNewContext(script, context)
  listeners.get('DOMContentLoaded')!()
  assert.equal(messages[0].height, 246)
  assert.equal(messages[0].visualization, 'fixture')
  assert.equal(runInNewContext('window.openai.widgetState.privateContent.selection', context), initial.privateContent.selection)
  await runInNewContext('window.openai.setWidgetState({privateContent: {stage: "pre"}})', context)
  assert.deepEqual(JSON.parse(messages[1].state!), { privateContent: { stage: 'pre' } })
  await runInNewContext('window.openai.setWidgetState({privateContent: "x".repeat(17000)})', context)
  assert.equal(messages.length, 2)
})
