import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'

export const knowledgeHeadings = 'h1, h2, h3, h4, h5, h6'

export function markdownBlocks(text: string) {
  const { children } = unified().use(remarkParse).use(remarkGfm).parse(text)
  return children
}

function headingText(node: { children?: unknown[]; value?: unknown; alt?: string }): string {
  if (typeof node.value === 'string') return node.value
  if (node.alt) return node.alt
  return node.children?.map(child => headingText(child as Parameters<typeof headingText>[0])).join('') || ''
}

export function outlineSections(text: string, blocks = markdownBlocks(text)) {
  const nodes = blocks.filter(node => node.type === 'heading')
  return nodes.map((node, index) => {
    const start = node.position!.start.offset!
    const following = nodes.slice(index + 1).find(candidate => candidate.depth <= node.depth)
    const end = following?.position?.start.offset ?? text.length
    return { line: node.position!.start.line,
      title: headingText(node) || text.slice(start, node.position!.end.offset),
      excerpt: text.slice(start, end).trim(), depth: node.depth }
  })
}

export function anchorSlug(value: string) {
  return value.toLowerCase().trim().replace(/[^\p{L}\p{N}\p{M} _-]/gu, '').replace(/ /g, '-')
}

export function relativeKnowledgeFile(current: string, link: string) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(link)) return undefined
  try {
    const [value, anchor] = link.split('#', 2)
    if (!value) return { relative: current, anchor: anchor && decodeURIComponent(anchor) }
    const parts = current.split('/').slice(0, -1)
    for (const part of decodeURIComponent(value).split('/')) {
      if (part === '..') {
        if (!parts.length) return undefined
        parts.pop()
      } else if (part && part !== '.') parts.push(part)
    }
    return { relative: parts.join('/'), anchor: anchor && decodeURIComponent(anchor) }
  } catch { return undefined }
}

export function markdownLinkTargets(text: string) {
  const destinations: { href: string; start: number; end: number; raw: string }[] = []
  type Node = { type: string; url?: string; children?: Node[]; position?: { start: { offset?: number }; end: { offset?: number } } }
  function visit(node: Node) {
    if (['link', 'image', 'definition'].includes(node.type) && node.url &&
        typeof node.position?.start.offset === 'number' && typeof node.position.end.offset === 'number') {
      const start = node.position.start.offset
      const end = node.position.end.offset
      const raw = text.slice(start, end)
      if (raw.startsWith('[') || raw.startsWith('![')) {
        destinations.push({ href: node.url, raw, start, end })
      }
    }
    node.children?.forEach(visit)
  }
  markdownBlocks(text).forEach(visit)
  return destinations
}
