import { markdownFoldIds } from './markdownFoldState'

type BlockAnchor = { key: string; occurrence: number; offset: number }
type TablePosition = { key: string; occurrence: number; left: number }

export type ReadingPosition = {
  x: number
  y: number
  block?: { text: string; occurrence: number; offset: number }
  anchor?: BlockAnchor
  tables?: TablePosition[]
}

const tableScroller = '.session-table-scroll'
const blockContainers = new Set(['BLOCKQUOTE', 'DETAILS', 'OL', 'UL'])

function readingBlocks(article: HTMLElement) {
  const blocks: Element[] = []
  function collect(parent: Element) {
    for (const child of parent.children) {
      if (child instanceof HTMLDetailsElement && !child.open) {
        blocks.push(child.querySelector(':scope > summary') ?? child)
      } else if (child.matches(tableScroller) || child instanceof HTMLTableElement) {
        const table = child instanceof HTMLTableElement ? child : child.querySelector('table')
        if (table?.rows.length) {
          // Use the table's visual section order, including headers and footers.
          for (const row of table.rows) blocks.push(row)
        } else blocks.push(child)
      } else if (blockContainers.has(child.tagName) || child.matches('li:has(> p, > details, > div, > blockquote, > ol, > ul)')) {
        collect(child)
      } else blocks.push(child)
    }
  }
  collect(article)
  return blocks
}

function textLabel(element: Element) {
  return (element.textContent ?? '').trim().slice(0, 220).replace(/\s+/g, ' ')
}

function readingKeys(article: HTMLElement) {
  const folds = markdownFoldIds(article)
  const tableKeys = new Map<HTMLTableElement, string>()
  function containingFold(element: Element) {
    const fold = element.closest<HTMLDetailsElement>('details')
    return fold ? folds.get(fold) : undefined
  }
  function tableKey(table: HTMLTableElement) {
    let key = tableKeys.get(table)
    if (key === undefined) {
      const header = table.caption
        ? textLabel(table.caption)
        : Array.from(table.rows[0]?.cells ?? [], textLabel)
      key = JSON.stringify([containingFold(table), header])
      tableKeys.set(table, key)
    }
    return key
  }
  function blockKey(block: Element) {
    if (block instanceof HTMLTableRowElement) {
      const table = block.closest('table')
      if (table) {
        for (const cell of block.cells) {
          const label = textLabel(cell)
          if (label) return JSON.stringify([block.tagName, tableKey(table), label])
        }
      }
    }
    const label = textLabel(block) || block.querySelector('img')?.alt
    return label ? JSON.stringify([block.tagName, containingFold(block), label]) : undefined
  }
  return { tableKey, blockKey }
}

function scrollableTables(views: readonly HTMLElement[], tableKey: (table: HTMLTableElement) => string) {
  const counts = new Map<string, number>()
  return views.flatMap(view => {
    const table = view.querySelector('table')
    if (!table) return []
    const key = tableKey(table)
    const occurrence = counts.get(key) ?? 0
    counts.set(key, occurrence + 1)
    return [{ view, key, occurrence }]
  })
}

function tablePositions(article: HTMLElement, keys?: ReturnType<typeof readingKeys>) {
  const views = Array.from(article.querySelectorAll<HTMLElement>(tableScroller))
  if (!views.some(view => view.scrollLeft)) return []
  return scrollableTables(views, (keys ?? readingKeys(article)).tableKey).flatMap(({ view, key, occurrence }) =>
    view.scrollLeft ? [{ key, occurrence, left: view.scrollLeft }] : [],
  )
}

export function captureMarkdownTablePositions(view: HTMLElement): ReadingPosition['tables'] {
  const article = view.querySelector<HTMLElement>(':scope > .artifact-markdown')
  if (article && view.clientWidth && view.clientHeight) return tablePositions(article)
}

function firstVisibleBlock(blocks: readonly Element[], viewport: DOMRect) {
  let low = 0
  let high = blocks.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (blocks[middle].getBoundingClientRect().bottom <= viewport.top + 4) low = middle + 1
    else high = middle
  }
  const block = blocks[low]
  if (block && block.getBoundingClientRect().top < viewport.bottom) return low
  return -1
}

export function captureReadingPosition(view: HTMLElement): ReadingPosition {
  const position: ReadingPosition = { x: view.scrollLeft, y: view.scrollTop }
  const article = view.querySelector<HTMLElement>(':scope > .artifact-markdown')
  const viewport = view.getBoundingClientRect()
  if (!article || !viewport.width || !viewport.height) return position

  const keys = readingKeys(article)
  position.tables = tablePositions(article, keys)
  if (position.y <= 1) return position

  const blocks = readingBlocks(article)
  const index = firstVisibleBlock(blocks, viewport)
  if (index >= 0) {
    const anchor = blocks[index]
    const key = keys.blockKey(anchor)
    if (key) {
      position.anchor = {
        key,
        occurrence: blocks.slice(0, index).filter(block => keys.blockKey(block) === key).length,
        offset: anchor.getBoundingClientRect().top - viewport.top,
      }
    }
  }
  return position
}

export function restoreReadingPosition(view: HTMLElement, position: ReadingPosition) {
  let top = position.y
  const article = view.querySelector<HTMLElement>(':scope > .artifact-markdown')
  if (article) {
    const keys = readingKeys(article)
    if (Array.isArray(position.tables)) {
      const lefts = new Map<string, number>()
      for (const table of position.tables) {
        if (table && Number.isFinite(table.left)) lefts.set(JSON.stringify([table.key, table.occurrence]), table.left)
      }
      for (const table of scrollableTables(Array.from(article.querySelectorAll<HTMLElement>(tableScroller)), keys.tableKey)) {
        table.view.scrollLeft = lefts.get(JSON.stringify([table.key, table.occurrence])) ?? 0
      }
    }

    const { anchor, block } = position
    const element = anchor
      ? readingBlocks(article).filter(element => keys.blockKey(element) === anchor.key)[anchor.occurrence]
      : block
        ? Array.from(article.children).filter(element => element.textContent?.trim().slice(0, 220) === block.text)[block.occurrence]
        : undefined
    const saved = anchor ?? block
    if (element && saved) {
      top = view.scrollTop + element.getBoundingClientRect().top - view.getBoundingClientRect().top - saved.offset
    }
  }
  view.scrollTo({ left: position.x, top })
}
