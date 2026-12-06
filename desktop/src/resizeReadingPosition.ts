const scrollerSelector = '.session-transcript, .artifact-body:has(> .artifact-markdown)'
const marker = 'data-reading-resize'

type ReadingAnchor = { node: Element; box: Element } | { node: Text; box: Range }
type ReadingPosition = { view: HTMLElement; anchor?: ReadingAnchor; offset: number }
type TrackedPosition = ReadingPosition & { release: (notify: boolean) => void }

const tracking = new WeakMap<HTMLElement, TrackedPosition>()

function textAtPoint(view: HTMLElement, x: number, y: number): ReadingAnchor | undefined {
  const document = view.ownerDocument
  const caret = document.caretPositionFromPoint?.(x, y)
  const legacy = !caret ? document.caretRangeFromPoint?.(x, y) : null
  const node = caret?.offsetNode ?? legacy?.startContainer
  const offset = caret?.offset ?? legacy?.startOffset ?? 0
  if (!(node instanceof Text) || !node.length || !view.contains(node)) return

  const box = document.createRange()
  // At a line break the caret may be next to a character on the adjacent line.
  for (const start of [offset, offset - 1]) {
    if (start < 0 || start >= node.length) continue
    box.setStart(node, start)
    box.setEnd(node, start + 1)
    const rect = box.getBoundingClientRect()
    if (rect.width && rect.top - 3 <= y && rect.bottom + 3 >= y) return { node, box }
  }
}

function firstVisibleBlock(view: HTMLElement, viewport: DOMRect): ReadingAnchor | undefined {
  const body = view.querySelector(':scope > .session-transcript-inner, :scope > .artifact-markdown')
  const children = body?.children
  if (!children) return
  let low = 0
  let high = children.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (children[middle].getBoundingClientRect().bottom <= viewport.top) low = middle + 1
    else high = middle
  }
  const block = children[low]
  if (block && block.getBoundingClientRect().top < viewport.bottom) return { node: block, box: block }
}

function scrolledTableRow(view: HTMLElement, viewport: DOMRect): ReadingAnchor | undefined {
  if (!view.classList.contains('artifact-body')) return
  const tables = view.querySelectorAll<HTMLElement>(':scope > .artifact-markdown .session-table-scroll')
  let best: { rows: HTMLCollectionOf<HTMLTableRowElement>; top: number; bottom: number } | undefined
  for (const table of tables) {
    if (!table.scrollLeft) continue
    const bounds = table.getBoundingClientRect()
    const top = Math.max(viewport.top, bounds.top)
    const bottom = Math.min(viewport.bottom, bounds.bottom)
    if (bottom - top <= (best ? best.bottom - best.top : 0)) continue
    const rows = table.querySelector('table')?.rows
    if (rows?.length) best = { rows, top, bottom }
  }
  if (!best) return

  let low = 0
  let high = best.rows.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (best.rows[middle].getBoundingClientRect().top < best.top - 1) low = middle + 1
    else high = middle
  }
  // Prefer the first complete row. A single tall row can fill the visible area.
  const row = best.rows[low]
  if (row && row.getBoundingClientRect().top < best.bottom) return { node: row, box: row }
  const partial = best.rows[low - 1]
  if (partial && partial.getBoundingClientRect().bottom > best.top) return { node: partial, box: partial }
}

function visibleAnchor(view: HTMLElement, viewport: DOMRect): ReadingAnchor | undefined {
  const document = view.ownerDocument
  const left = Math.max(0, viewport.left)
  const top = Math.max(0, viewport.top)
  const width = Math.min(document.documentElement.clientWidth, viewport.right) - left
  const height = Math.min(document.documentElement.clientHeight, viewport.bottom) - top
  if (width <= 0 || height <= 0) return

  for (const distance of [5, 14, 26, 42, 62]) {
    if (distance >= height) break
    const y = top + distance
    for (const fraction of [.18, .4, .62, .82]) {
      const x = left + width * fraction
      const row = document.elementFromPoint(x, y)?.closest('tr')
      if (row && view.contains(row) && row.getBoundingClientRect().top >= top - 30) return { node: row, box: row }
      const text = textAtPoint(view, x, y)
      if (text) return text
    }
  }
  return firstVisibleBlock(view, viewport)
}

function capture(view: HTMLElement): ReadingPosition | undefined {
  if (view.dataset.followLiveEnd === 'true') return
  const viewport = view.getBoundingClientRect()
  if (!viewport.width || !viewport.height) return
  if (view.scrollTop <= 1) return { view, offset: 0 }
  const anchor = scrolledTableRow(view, viewport) ?? visibleAnchor(view, viewport)
  if (anchor) return { view, anchor, offset: anchor.box.getBoundingClientRect().top - viewport.top }
}

function restore(positions: readonly TrackedPosition[]) {
  const writes: { view: HTMLElement; top: number }[] = []
  for (const position of positions) {
    const { view, anchor, offset } = position
    if (tracking.get(view) !== position || !view.isConnected) continue
    const viewport = view.getBoundingClientRect()
    if (!viewport.width || !viewport.height) continue

    const scrollTop = view.scrollTop
    if (!anchor) {
      if (scrollTop) writes.push({ view, top: 0 })
      continue
    }
    if (!view.contains(anchor.node)) continue
    if (anchor.box instanceof Range && (anchor.box.startContainer !== anchor.node || anchor.box.collapsed)) continue
    const delta = anchor.box.getBoundingClientRect().top - viewport.top - offset
    if (Math.abs(delta) > .5) writes.push({ view, top: scrollTop + delta })
  }
  // Read both panes' geometry before scrolling either one.
  for (const { view, top } of writes) view.scrollTop = top
}

function deferDistantTranscriptRows(views: readonly HTMLElement[]) {
  const deferred: { row: HTMLElement; height: number }[] = []
  for (const view of views) {
    if (!view.classList.contains('session-transcript')) continue
    const viewport = view.getBoundingClientRect()
    if (!viewport.height || view.scrollHeight < viewport.height * 4) continue
    const rows = view.querySelectorAll<HTMLElement>(':scope > .session-transcript-inner > :is(.session-message, .session-activity)')
    for (const row of rows) {
      const rect = row.getBoundingClientRect()
      if (rect.height && (rect.bottom < viewport.top - viewport.height || rect.top > viewport.bottom + viewport.height)) {
        deferred.push({ row, height: rect.height })
      }
    }
  }
  // Far-away rows keep their measured height and defer reflow until needed.
  for (const { row, height } of deferred) {
    row.style.setProperty('--resize-row-height', height + 'px')
    row.setAttribute('data-resize-offscreen', '')
  }
  return () => {
    for (const { row } of deferred) {
      row.removeAttribute('data-resize-offscreen')
      row.style.removeProperty('--resize-row-height')
    }
  }
}

export function trackResizeReadingPosition(root: HTMLElement): () => void {
  const views = Array.from(root.querySelectorAll<HTMLElement>(scrollerSelector))
  for (const view of views) tracking.get(view)?.release(false)
  const snapshots = views.map(capture).filter((position): position is ReadingPosition => position !== undefined)
  const restoreRows = deferDistantTranscriptRows(views)
  if (!snapshots.length) return restoreRows

  const positions = new Map<Element, TrackedPosition>()
  for (const snapshot of snapshots) {
    const { view } = snapshot
    const markerValue = view.getAttribute(marker)
    const overflowAnchor = view.style.getPropertyValue('overflow-anchor')
    const overflowPriority = view.style.getPropertyPriority('overflow-anchor')
    const position: TrackedPosition = {
      ...snapshot,
      release(notify) {
        if (tracking.get(view) !== position) return
        tracking.delete(view)
        if (markerValue === null) view.removeAttribute(marker)
        else view.setAttribute(marker, markerValue)
        if (overflowAnchor) view.style.setProperty('overflow-anchor', overflowAnchor, overflowPriority)
        else view.style.removeProperty('overflow-anchor')
        if (notify && view.isConnected) view.dispatchEvent(new Event('scroll'))
      },
    }
    tracking.set(view, position)
    positions.set(view, position)
    view.setAttribute(marker, '')
    view.style.setProperty('overflow-anchor', 'none')
  }

  const observer = new ResizeObserver(entries => {
    const changed = entries.flatMap(({ target }) => {
      const position = positions.get(target)
      return position ? [position] : []
    })
    restore(changed)
  })
  for (const view of positions.keys()) observer.observe(view)

  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    observer.disconnect()
    restoreRows()
    const finish = () => {
      const captured = Array.from(positions.values())
      restore(captured)
      for (const position of captured) position.release(true)
    }
    // A sidebar or editor ratio may still be committing when the pointer is released.
    if (root.ownerDocument.hidden) finish()
    else requestAnimationFrame(finish)
  }
}
