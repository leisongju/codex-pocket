export type DiffLine = { number: number; text: string }
export type DiffRow = { left?: DiffLine; right?: DiffLine; changed?: true }
export type DiffDisplayRow = DiffRow | { hidden: number }

type Match = readonly [number, number]

function patienceMatches(left: string[], right: string[], from: number, to: number, start: number, end: number) {
  function uniqueIndices(lines: string[], a: number, b: number) {
    const indices = new Map<string, number>()
    for (let index = a; index < b; index++) indices.set(lines[index], indices.has(lines[index]) ? -1 : index)
    return indices
  }
  const leftIndices = uniqueIndices(left, from, to)
  const rightIndices = uniqueIndices(right, start, end)
  const candidates: Match[] = []
  for (const [line, index] of leftIndices) {
    const other = rightIndices.get(line)
    if (index >= 0 && other !== undefined && other >= 0) candidates.push([index, other])
  }

  // Find ascending matches in the right file while traversing the left file in order.
  const tails: number[] = []
  const previous = new Int32Array(candidates.length).fill(-1)
  for (let i = 0; i < candidates.length; i++) {
    const match = candidates[i][1]
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (candidates[tails[middle]][1] < match) low = middle + 1
      else high = middle
    }
    if (low > 0) previous[i] = tails[low - 1]
    tails[low] = i
  }
  const matches: Match[] = []
  for (let current = tails.at(-1) ?? -1; current >= 0; current = previous[current]) matches.push(candidates[current])
  return matches.reverse()
}

export function compareDocumentLines(before: string, after: string) {
  const left = before ? before.split(/\r\n|\n|\r/) : []
  const right = after ? after.split(/\r\n|\n|\r/) : []
  const rows: DiffRow[] = []
  const leftLine = (index: number) => ({ number: index + 1, text: left[index] })
  const rightLine = (index: number) => ({ number: index + 1, text: right[index] })
  const match = (a: number, b: number) => rows.push({ left: leftLine(a), right: rightLine(b) })
  let budget = 2_000_000

  function replacement(a: number, b: number, x: number, y: number) {
    for (let i = 0; i < Math.max(b - a, y - x); i++) {
      rows.push({ left: a + i < b ? leftLine(a + i) : undefined, right: x + i < y ? rightLine(x + i) : undefined, changed: true })
    }
  }

  function exact(a: number, b: number, x: number, y: number, cells: number) {
    budget -= cells
    const stride = y - x + 1
    const lengths = new Uint32Array(cells)
    const index = (i: number, j: number) => (i - a) * stride + j - x
    for (let i = b - 1; i >= a; i--) {
      for (let j = y - 1; j >= x; j--) {
        lengths[index(i, j)] = left[i] === right[j]
          ? 1 + lengths[index(i + 1, j + 1)]
          : Math.max(lengths[index(i + 1, j)], lengths[index(i, j + 1)])
      }
    }
    let i = a
    let j = x
    let pendingLeft = a
    let pendingRight = x
    while (i < b && j < y) {
      if (left[i] === right[j]) {
        replacement(pendingLeft, i, pendingRight, j)
        match(i++, j++)
        pendingLeft = i
        pendingRight = j
      } else if (lengths[index(i + 1, j)] >= lengths[index(i, j + 1)]) i++
      else j++
    }
    replacement(pendingLeft, b, pendingRight, y)
  }

  function align(from: number, to: number, start: number, end: number, allowAnchors: boolean) {
    while (from < to && start < end && left[from] === right[start]) match(from++, start++)
    let suffix = 0
    while (from < to - suffix && start < end - suffix &&
        left[to - suffix - 1] === right[end - suffix - 1]) suffix++
    const b = to - suffix
    const y = end - suffix
    const cells = (b - from + 1) * (y - start + 1)

    if (from < b && start < y && cells <= budget) {
      exact(from, b, start, y, cells)
    } else if (allowAnchors && from < b && start < y) {
      const anchors = patienceMatches(left, right, from, b, start, y)
      let a = from
      let x = start
      for (const [i, j] of anchors) {
        align(a, i, x, j, false)
        match(i, j)
        a = i + 1
        x = j + 1
      }
      align(a, b, x, y, false)
    } else {
      replacement(from, b, start, y)
    }
    for (let i = 0; i < suffix; i++) match(b + i, y + i)
  }
  align(0, left.length, 0, right.length, true)
  return rows
}

export function linesWithContext(rows: DiffRow[], context = 3): DiffDisplayRow[] {
  const result: DiffDisplayRow[] = []
  let hidden = 0
  let lastChange = -Infinity
  let following = rows.findIndex(row => row.changed)
  rows.forEach((row, index) => {
    if (row.changed) {
      lastChange = index
      following = index + 1
      while (following < rows.length && !rows[following].changed) following++
      if (following === rows.length) following = -1
    }
    if (index - lastChange <= context || (following >= 0 && following - index <= context)) {
      if (hidden) result.push({ hidden })
      hidden = 0
      result.push(row)
    } else hidden++
  })
  if (hidden) result.push({ hidden })
  return result
}

type DiffNode = {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  position?: { start: { line: number }; end: { line: number } }
  children?: DiffNode[]
}

export function markDocumentChanges(lines: number[]) {
  const blocks = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'pre', 'tr', 'li', 'blockquote', 'hr'])
  function hasChange(from: number, to: number) {
    let low = 0
    let high = lines.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (lines[middle] < from) low = middle + 1
      else high = middle
    }
    return lines[low] !== undefined && lines[low] <= to
  }
  function mark(node: DiffNode) {
    if (node.tagName && blocks.has(node.tagName) && node.position &&
        hasChange(node.position.start.line, node.position.end.line)) {
      node.properties = { ...node.properties, dataDocumentChanged: true }
      return
    }
    node.children?.forEach(mark)
  }

  return mark
}
