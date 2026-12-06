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

function indexReadingBlocks(blocks: Element[], blockKey: (element: Element) => string | undefined) {
  const byKey = new Map<string, Element[]>()
  const anchors: (Omit<BlockAnchor, 'offset'> | undefined)[] = []

  function indexNext() {
    const block = blocks[anchors.length]
    const key = blockKey(block)
    if (!key) { anchors.push(undefined); return }
    let matches = byKey.get(key)
    if (!matches) { matches = []; byKey.set(key, matches) }
    anchors.push({ key, occurrence: matches.length })
    matches.push(block)
  }

  return { blocks, anchorAt(index: number) {
    while (anchors.length <= index) indexNext()
    return anchors[index]
  }, find({ key, occurrence }: BlockAnchor) {
    while (anchors.length < blocks.length && !byKey.get(key)?.[occurrence]) indexNext()
    return byKey.get(key)?.[occurrence]
  } }
}

type ReadingIndex = {
  observer: MutationObserver
  keys?: ReturnType<typeof readingKeys>
  tables?: ReturnType<typeof scrollableTables>
  blocks?: ReturnType<typeof indexReadingBlocks>
}
const readingIndexes = new WeakMap<HTMLElement, ReadingIndex>()

function invalidate(index: ReadingIndex, changes: readonly MutationRecord[]) {
  if (!changes.length) return
  index.blocks = undefined
  if (changes.some(change => change.type !== 'attributes' || change.attributeName !== 'open')) {
    index.keys = undefined
    index.tables = undefined
  }
}

function readingIndex(article: HTMLElement) {
  let index = readingIndexes.get(article)
  if (!index) {
    const entry: ReadingIndex = { observer: new MutationObserver(changes => invalidate(entry, changes)) }
    entry.observer.observe(article, { subtree: true, childList: true, characterData: true, attributeFilter: ['open', 'alt'] })
    readingIndexes.set(article, entry)
    index = entry
  } else invalidate(index, index.observer.takeRecords())
  return index
}

function indexedTables(article: HTMLElement, index: ReadingIndex) {
  const keys = index.keys ??= readingKeys(article)
  return index.tables ??= scrollableTables(Array.from(article.querySelectorAll<HTMLElement>(tableScroller)), keys.tableKey)
}

function indexedBlocks(article: HTMLElement, index: ReadingIndex) {
  const keys = index.keys ??= readingKeys(article)
  return index.blocks ??= indexReadingBlocks(readingBlocks(article), keys.blockKey)
}

function tablePositions(article: HTMLElement, index: ReadingIndex) {
  return indexedTables(article, index).flatMap(({ view, key, occurrence }) => {
    const left = view.scrollLeft
    return left ? [{ key, occurrence, left }] : []
  })
}

export function captureMarkdownTablePositions(view: HTMLElement): ReadingPosition['tables'] {
  const article = view.querySelector<HTMLElement>(':scope > .artifact-markdown')
  if (article && view.clientWidth && view.clientHeight) return tablePositions(article, readingIndex(article))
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

  const index = readingIndex(article)
  position.tables = tablePositions(article, index)
  if (position.y <= 1) return position

  const blocks = indexedBlocks(article, index)
  const first = firstVisibleBlock(blocks.blocks, viewport)
  if (first >= 0) {
    const anchor = blocks.anchorAt(first)
    if (anchor) position.anchor = { ...anchor, offset: blocks.blocks[first].getBoundingClientRect().top - viewport.top }
  }
  return position
}

export function restoreReadingPosition(view: HTMLElement, position: ReadingPosition) {
  let top = position.y
  const article = view.querySelector<HTMLElement>(':scope > .artifact-markdown')
  if (article) {
    const index = readingIndex(article)
    if (Array.isArray(position.tables)) {
      const lefts = new Map<string, number>()
      for (const table of position.tables) {
        if (table && Number.isFinite(table.left)) lefts.set(JSON.stringify([table.key, table.occurrence]), table.left)
      }
      for (const table of indexedTables(article, index)) {
        table.view.scrollLeft = lefts.get(JSON.stringify([table.key, table.occurrence])) ?? 0
      }
    }

    const { anchor, block } = position
    const element = anchor
      ? indexedBlocks(article, index).find(anchor)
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
