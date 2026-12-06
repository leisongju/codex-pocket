import type { Element, ElementContent, Root, RootContent } from 'hast'
import type { VFile } from 'vfile'

type Raw = Extract<RootContent, { type: 'raw' }>

type DetailsFrame = {
  opening: Raw
  open: boolean
  summary?: Element
  summaryIndex?: number
  children: RootContent[]
}

const openTag = /^\s*<details(?:\s+(open)(?:\s*=\s*(?:"(?:open)?"|'(?:open)?'|open))?)?\s*>(?:\s*<summary>([\s\S]*?)<\/summary>)?\s*$/i
const summaryTag = /^\s*<summary>([\s\S]*?)<\/summary>\s*$/i
const closeTags = /^(?:\s*<\/details>)+\s*$/i
const containers = new Set(['blockquote', 'li'])

function summary(value: string, source: Raw): Element {
  return {
    type: 'element',
    tagName: 'summary',
    properties: {},
    position: source.position,
    children: [{ type: 'text', value: value.trim() }],
  }
}

function groupDetails(children: RootContent[]): ElementContent[] {
  if (!children.some(child => child.type === 'raw' && /<details[\s>]/i.test(child.value))) {
    return children as ElementContent[]
  }

  const output: RootContent[] = []
  const frames: DetailsFrame[] = []
  const currentChildren = () => frames.at(-1)?.children ?? output

  for (const child of children) {
    if (child.type === 'raw') {
      const opening = openTag.exec(child.value)
      if (opening) {
        frames.push({
          opening: child,
          open: Boolean(opening[1]),
          summary: opening[2] === undefined ? undefined : summary(opening[2], child),
          children: [],
        })
        continue
      }

      const frame = frames.at(-1)
      if (frame && !frame.summary && frame.children.every(node => node.type === 'text' && !node.value.trim())) {
        const label = summaryTag.exec(child.value)
        if (label) {
          frame.summary = summary(label[1], child)
          frame.summaryIndex = frame.children.length
        }
      }

      if (frame && closeTags.test(child.value)) {
        const count = child.value.match(/<\/details>/gi)?.length ?? 0
        if (count <= frames.length) {
          for (let index = 0; index < count; index++) {
            const completed = frames.pop()!
            if (completed.summary) {
              if (completed.summaryIndex === undefined) completed.children.unshift(completed.summary)
              else completed.children[completed.summaryIndex] = completed.summary
            }
            currentChildren().push({
              type: 'element',
              tagName: 'details',
              properties: { ...(completed.open && { open: true }), 'data-markdown-fold-open': String(completed.open) },
              children: completed.children as ElementContent[],
              position: completed.opening.position && child.position
                ? { start: completed.opening.position.start, end: child.position.end }
                : undefined,
            })
          }
          continue
        }
      }
    }
    currentChildren().push(child)
  }

  // Incomplete or malformed blocks remain visible as escaped source.
  while (frames.length) {
    const unfinished = frames.pop()!
    currentChildren().push(unfinished.opening)
    for (const child of unfinished.children) currentChildren().push(child)
  }
  return output as ElementContent[]
}

export function rehypeMarkdownDetails() {
  return (tree: Root, file: VFile) => {
    if (typeof file.value === 'string' && !/<details[\s>]/i.test(file.value)) return
    function visit(parent: Root | Element) {
      if (parent.type === 'root' || containers.has(parent.tagName)) parent.children = groupDetails(parent.children)
      for (const node of parent.children) if (node.type === 'element') visit(node)
    }
    visit(tree)
  }
}
