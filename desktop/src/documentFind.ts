type MatchSummary = { count: number; index: number; limited: boolean }

// This helper also runs inside the HTML preview's sandboxed document. Keep it self-contained.
export function createDocumentFinder(root: HTMLElement, matchName: string, activeName: string) {
  const matches: Range[] = []
  const matchLimit = 3000
  let limited = false

  function clear() {
    matches.length = 0
    limited = false
    CSS.highlights.delete(matchName)
    CSS.highlights.delete(activeName)
  }

  function find(value: string) {
    clear()
    if (!value) return
    const pattern = new RegExp(value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'), 'giu')
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement
        return !node.nodeValue?.length || !parent ||
          parent.closest('script, style, template, noscript, svg, math, button, input, select, textarea, [hidden], [aria-hidden=true], [data-doc-search-ignore]') ||
          getComputedStyle(parent).visibility === 'hidden' || !parent.getClientRects().length
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
      },
    })
    type Piece = { node: Node; start: number; end: number }
    let pieces: Piece[] = []
    let text = ''
    let group: Element | null = null

    function addMatches() {
      pattern.lastIndex = 0
      let first = 0
      let next: RegExpExecArray | null
      while ((next = pattern.exec(text))) {
        if (matches.length >= matchLimit) { limited = true; break }
        const start = next.index
        const end = start + next[0].length
        while (pieces[first] && pieces[first].end <= start) first++
        let last = first
        while (pieces[last] && pieces[last].end < end) last++
        if (!pieces[first] || !pieces[last]) break
        const range = document.createRange()
        range.setStart(pieces[first].node, start - pieces[first].start)
        range.setEnd(pieces[last].node, end - pieces[last].start)
        matches.push(range)
      }
      pieces = []
      text = ''
    }

    let node: Node | null
    while (!limited && (node = walker.nextNode())) {
      const parent = node.parentElement
      const block = parent?.closest('address, article, aside, blockquote, dd, details, div, dt, h1, h2, h3, h4, h5, h6, label, li, p, pre, section, summary, td, th') || root
      if (block !== group) { addMatches(); group = block }
      const start = text.length
      text += node.nodeValue
      pieces.push({ node, start, end: text.length })
    }
    if (!limited) addMatches()
    if (matches.length) CSS.highlights.set(matchName, new Highlight(...matches))
  }

  function select(requested: number, scroll = true): MatchSummary {
    const count = matches.length
    const index = count ? (requested % count + count) % count : 0
    const range = matches[index]
    if (range) {
      const selected = new Highlight(range)
      selected.priority = 1
      CSS.highlights.set(activeName, selected)
      if (scroll) {
        const origin = range.getBoundingClientRect()
        if (root === document.body) {
          window.scrollBy({ top: origin.top - innerHeight / 2, behavior: 'instant' })
        } else {
          const view = root.getBoundingClientRect()
          const left = origin.left < view.left || origin.right > view.right ? origin.left - view.left - root.clientWidth / 3 : 0
          root.scrollBy({ top: origin.top - view.top - root.clientHeight / 2, left, behavior: 'instant' })
        }
      }
    }
    return { count, index, limited }
  }

  return { clear, find, select }
}

function installHtmlDocumentBridge(key: string, createFinder: typeof createDocumentFinder) {
  let finder: ReturnType<typeof createDocumentFinder> | undefined
  let query = ''
  let watch: MutationObserver | undefined
  let update: ReturnType<typeof setTimeout> | undefined
  let request: { serial: number; index: number; value: string } | undefined
  const post = (data: object) => parent.postMessage({ report: key, ...data }, '*')

  function report(scroll = true) {
    if (!request) return
    finder ??= createFinder(document.body, 'artifact-match', 'artifact-match-active')
    if (query !== request.value || !scroll) finder.find(request.value)
    query = request.value
    const result = finder.select(request.index, scroll)
    post({ match: { ...result, serial: request.serial } })
  }

  addEventListener('error', event => {
    if (event instanceof ErrorEvent) post({ scriptFailed: true })
    if (!(event.target instanceof HTMLImageElement)) return
    const src = event.target.getAttribute('src')
    if (src && src.length <= 8192 && !src.startsWith('data:')) post({ missingImage: src })
  }, true)
  addEventListener('message', event => {
    if (event.source !== parent || event.data?.report !== key) return
    const { restore, find } = event.data
    if (restore && Number.isFinite(restore.x) && Number.isFinite(restore.y)) {
      requestAnimationFrame(() => scrollTo(restore.x, restore.y))
    }
    if (!find || typeof find.value !== 'string' || find.value.length > 500 ||
        !Number.isSafeInteger(find.serial) || !Number.isSafeInteger(find.index)) return
    request = find
    report()
    watch?.disconnect()
    if (find.value) {
      watch ??= new MutationObserver(() => {
        clearTimeout(update)
        update = setTimeout(() => report(false), 160)
      })
      watch.observe(document.body, { childList: true, subtree: true, characterData: true })
    }
  })
  addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      post({ showSearch: true })
    }
  }, true)
  addEventListener('load', () => requestAnimationFrame(() => post({ ready: true })), { once: true })
  addEventListener('scroll', () => post({ position: { x: scrollX, y: scrollY } }), { passive: true })
}

export function htmlSearchBridge(key: string) {
  // Both functions close over neither project state nor the parent page. The frame receives only its own query and position.
  return '(' + installHtmlDocumentBridge.toString() + ')(' +
    JSON.stringify(key).replaceAll('<', '\\u003c') + ', ' + createDocumentFinder.toString() + ')'
}
