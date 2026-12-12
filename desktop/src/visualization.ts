import type { Root, RootContent } from 'mdast'
import type { Processor } from 'unified'

export const visualizationMarker = '\uE200visualize\uE202'

// Only recognize standalone Codex references. Read the original JSON, before
// Markdown interprets punctuation in filenames, titles or escape sequences.
function reference(line: string) {
  if (line.length > 8192 || !line.startsWith(visualizationMarker) || !line.endsWith('\uE201')) return
  try {
    const { path, title, mode } = JSON.parse(line.slice(visualizationMarker.length, -1))
    if (typeof path !== 'string' || path.length > 4096 || !/^\/(?!\/).+\.html?$/i.test(path) ||
        /[\\\x00-\x1f]/.test(path) || path.split('/').includes('..')) return
    // Artifact paths normally come from Markdown URLs and are decoded once.
    return {
      dataVisualization: path.replaceAll('%', '%25'),
      dataTitle: typeof title === 'string' ? title.trim().slice(0, 200) : '',
      dataWide: mode === 'wide',
    }
  } catch { return }
}

export function remarkVisualizations(this: Processor) {
  const parse = this.parser
  if (!parse) return
  this.parser = (source, file) => {
    const tree = parse(source, file) as Root
    if (!source.includes(visualizationMarker)) return tree
    tree.children = tree.children.flatMap((node): RootContent[] => {
      if (node.type !== 'paragraph' || !node.position) return [node]
      const start = node.position.start.offset!
      const text = source.slice(start, node.position.end.offset)
      if (!text.includes(visualizationMarker)) return [node]
      const blocks: RootContent[] = []
      let cursor = 0
      // A soft line break need not be a paragraph break. Split only the
      // containing paragraph and never interpret fenced/inline code as a file.
      for (const match of text.matchAll(/^ *\uE200visualize\uE202[^\r\n]*\uE201 *$/gm)) {
        const properties = reference(match[0].trim())
        if (!properties || !node.children.some(child => child.type === 'text' && child.position &&
            child.position.start.offset! <= start + match.index && child.position.end.offset! > start + match.index)) continue
        if (match.index > cursor) blocks.push(...(parse(text.slice(cursor, match.index), file) as Root).children)
        blocks.push({ type: 'paragraph', data: { hName: 'figure', hProperties: properties }, children: [] })
        cursor = match.index + match[0].length
      }
      if (!cursor) return [node]
      if (cursor < text.length) blocks.push(...(parse(text.slice(cursor), file) as Root).children)
      return blocks
    })
    return tree
  }
}
