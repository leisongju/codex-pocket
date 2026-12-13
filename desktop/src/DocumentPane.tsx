import { openExternalArtifact, prepareReport } from './reportResources'
import { reportImageRequest } from './reportImages'
import { PreviewTable } from './SelectablePreviewTable'
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ArrowUpRight, Bookmark, Check, Columns2, Copy, Download, Ellipsis, FileCode2, FileText, Info, ListTree, LoaderCircle, MessageSquare, PanelTop, RotateCw, Search, WrapText, X } from 'lucide-react'
import { pocket } from './desktop'
import type { ArtifactCitation, ArtifactInfo, ArtifactOpenOptions, ArtifactPreview, ArtifactReadingBookmark, ArtifactSource } from './desktop'
import { artifactDirectory } from './artifactPaths'
import { artifactKey, artifactName, artifactSources, createArtifactSource, prefetchArtifacts } from './sessionArtifacts'
import { Markdown } from './Sessions'
import { Dialog, errorText } from './components'
import { parsePreviewTable } from './previewTable'
import { useArtifactContextMenu } from './ArtifactContextMenu'
import { comparableDocument, DocumentCompare } from './DocumentCompare'
import { createDocumentFinder } from './documentFind'
import { useMarkdownAppearance } from './markdownAppearance'
import { MarkdownThemeSelect } from './MarkdownThemeSelect'
import { readMarkdownFolds, restoreMarkdownFolds, type MarkdownFoldState } from './markdownFoldState'
import { captureMarkdownTablePositions, captureReadingPosition, restoreReadingPosition, type ReadingPosition } from './markdownReadingPosition'
import './DocumentPane.css'
import './MarkdownThemes.css'
import './VSCodeMarkdown.css'

interface DocProps {
  initialBookmark?: ArtifactReadingBookmark
  source: ArtifactSource
  onClose: () => void
  onBack?: () => void
  onForward?: () => void
  standalone?: boolean
  active?: boolean
  visible?: boolean
  gallery?: readonly ArtifactSource[]
  comparisonFiles?: () => Promise<ArtifactSource[]>
  onCite?: (source: ArtifactSource, citation: ArtifactCitation) => void | Promise<void>
  onOpenArtifact: (source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => void
}

const toolbarWidths: Partial<Record<ArtifactSource['kind'], number>> = { markdown: 720, text: 570, pdf: 420, html: 460 }

type DocumentPosition = ReadingPosition & { folds?: MarkdownFoldState }

export function DocumentPane({ source, initialBookmark, onClose, onOpenArtifact, onBack, onForward, standalone, active, visible = true, gallery, comparisonFiles, onCite }: DocProps) {
  const [preview, setPreview] = useState<ArtifactPreview>()
  const previewRef = useRef<ArtifactPreview | undefined>(undefined)
  const pendingPosition = useRef<DocumentPosition | undefined>(undefined)
  const markdownView = useRef<Pick<DocumentPosition, 'folds' | 'tables'>>({})
  const refreshEpoch = useRef(0)
  const manualRefresh = useRef(false)
  const appearance = useMarkdownAppearance()
  const [loadError, setLoadError] = useState('')
  const [externalError, setExternalError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [opening, setOpening] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [pdfRevision, setPdfRevision] = useState(0)
  const [pdfPage, setPdfPage] = useState(initialBookmark?.kind === 'pdf' ? initialBookmark.page : 0)
  const appliedBookmark = useRef(false)
  const [bookmarkMessage, setBookmarkMessage] = useState('')
  const [infoOpen, setInfoOpen] = useState(false)
  const [info, setInfo] = useState<ArtifactInfo>()
  const [infoError, setInfoError] = useState('')
  const [comparing, setComparing] = useState(false)
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [outline, setOutline] = useState<{ element: HTMLElement; title: string; level: number }[]>([])
  const [activeHeading, setActiveHeading] = useState(0)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [request, setRequest] = useState(0)
  const [match, setMatch] = useState({ count: 0, index: 0, limited: false })
  const [citePage, setCitePage] = useState<{ page: string; total?: number; copy: boolean }>()
  const [sendingQuote, setSendingQuote] = useState(false)
  const findSerial = useRef(0)
  const frameReady = useRef(false)
  const currentFinder = useRef<ReturnType<typeof createDocumentFinder> | undefined>(undefined)
  const lastFindQuery = useRef('')
  const requestedMatch = useRef(request)
  requestedMatch.current = request
  const searchInput = useRef<HTMLInputElement>(null)
  const pane = useRef<HTMLElement>(null)
  const highlightId = useId().replace(/[^a-z0-9]/gi, '-')
  const matchName = 'doc-found-' + highlightId
  const selectedMatchName = 'doc-found-current-' + highlightId
  const key = artifactKey(source)
  const positionKey = 'pocket-report-position:' + artifactKey({ ...source, id: undefined })
  const body = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [missingResources, setMissingResources] = useState<string[]>([])
  const reportImages = useRef(new Set<string>())
  const [resourceAttempt, setResourceAttempt] = useState(0)
  const retryResources = useRef<string[]>([])
  const [loadingResources, setLoadingResources] = useState(false)
  const [interactive, setInteractive] = useState(false)
  const [requiresInteraction, setRequiresInteraction] = useState(false)
  const [scriptFailed, setScriptFailed] = useState(false)
  const [frameUrl, setFrameUrl] = useState<string>()
  const [raw, setRaw] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [sort, setSort] = useState<{ index: number; descending: boolean }>()
  const isTable = source.kind === 'text' && /\.(csv|tsv)$/i.test(source.path)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const canFind = source.kind === 'markdown' || source.kind === 'text' || source.kind === 'html'
  const canCite = onCite && ['markdown', 'text', 'pdf'].includes(source.kind)
  const toolsId = useId()
  const hasNavigation = !!(onBack || onForward)
  const [toolsInMenu, setToolsInMenu] = useState(false)
  useLayoutEffect(() => {
    const element = pane.current
    if (standalone || !element) return
    // Split panes can be much narrower than the window. Keep the same controls
    // and handlers when moving them between the header and its overflow menu.
    const threshold = (toolbarWidths[source.kind] ?? 360) + (hasNavigation ? 64 : 0)
    const observer = new ResizeObserver(([entry]) => setToolsInMenu(entry.contentRect.width < threshold))
    observer.observe(element)
    return () => observer.disconnect()
  }, [standalone, source.kind, hasNavigation])
  useEffect(() => () => clearTimeout(copyTimer.current), [])
  async function saveReadingBookmark() {
    const view = body.current
    if (!preview || !view) return
    try {
      if (source.kind === 'pdf' && preview.url) {
        const location = await pocket.artifactPdfLocation(preview.url)
        const page = location?.page || pdfPage
        if (!page) throw new Error('无法读取当前 PDF 页码。')
        await pocket.artifactBookmark({ source, bookmark: { kind: 'pdf', page } })
      } else if (source.kind === 'markdown') {
        await pocket.artifactBookmark({ source, bookmark: { kind: 'markdown',
          position: markdownSnapshot(view), title: findHeading()?.title } })
      }
      setBookmarkMessage('已保存阅读书签，可从最近文件恢复。')
    } catch (cause) { setExternalError(errorText(cause)) }
  }

  async function copyPath() {
    try {
      await pocket.copyArtifactPath(source)
      setExternalError('')
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 1500)
    } catch (error) { setExternalError(errorText(error)) }
  }

  const positionWriter = useMemo(() => {
    let position: DocumentPosition | undefined
    let measure: (() => DocumentPosition | undefined) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    function read(): DocumentPosition {
      position = measure?.() ?? position
      measure = undefined
      if (position) return position
      try {
        const saved = JSON.parse(localStorage.getItem(positionKey) || 'null') as DocumentPosition | null
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) return saved
      } catch { /* An invalid saved position falls back to the start of the document. */ }
      return { x: 0, y: 0 }
    }
    function flush() {
      if (timer === undefined) return
      clearTimeout(timer)
      timer = undefined
      try { localStorage.setItem(positionKey, JSON.stringify(read())) }
      catch { /* A full store must not prevent reading. */ }
    }
    return { read, flush, record(next: DocumentPosition, capture?: () => DocumentPosition | undefined) {
      if (!Number.isFinite(next.x) || !Number.isFinite(next.y)) return
      position = next
      measure = capture
      if (timer === undefined) timer = setTimeout(flush, 160)
    } }
  }, [positionKey])
  useEffect(() => {
    const hidden = () => { if (document.hidden) positionWriter.flush() }
    window.addEventListener('pagehide', positionWriter.flush)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      positionWriter.flush()
      window.removeEventListener('pagehide', positionWriter.flush)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [positionWriter])

  function markdownSnapshot(view: HTMLElement): DocumentPosition {
    const position = captureReadingPosition(view)
    const folds = readMarkdownFolds(view)
    markdownView.current = { folds, tables: position.tables }
    return { ...position, folds }
  }

  function rememberMarkdownViewport(view: HTMLElement) {
    // Preserve the coordinates immediately, and measure the content anchor once scrolling settles.
    positionWriter.record({ x: view.scrollLeft, y: view.scrollTop, ...markdownView.current }, () =>
      view.clientHeight && view.querySelector(':scope > .artifact-markdown') ? markdownSnapshot(view) : undefined)
  }

  const noteFoldToggle = useEffectEvent((event: Event) => {
    const view = body.current
    const fold = event.target
    if (!view || !(fold instanceof HTMLDetailsElement) || !fold.closest('.artifact-markdown')) return
    const folds = readMarkdownFolds(view)
    markdownView.current.folds = folds
    if (view.clientHeight) rememberMarkdownViewport(view)
    else positionWriter.record({ ...positionWriter.read(), folds })
  })

  useLayoutEffect(() => {
    if (source.kind !== 'markdown') return
    const view = body.current
    const listener = (event: Event) => noteFoldToggle(event)
    view?.addEventListener('toggle', listener, true)
    return () => view?.removeEventListener('toggle', listener, true)
  }, [source.kind])

  function saveMarkdownViewport() {
    if (source.kind === 'markdown' && !raw && !comparing && body.current?.clientHeight) {
      positionWriter.record(markdownSnapshot(body.current))
    }
  }

  function updatePreview(file: ArtifactPreview) {
    const previous = previewRef.current
    previewRef.current = file
    // Leave the rendered DOM and text selection intact when the file contents are unchanged.
    if (source.kind === 'markdown' && previous && previous.text === file.text && previous.truncated === file.truncated) return
    if (source.kind === 'markdown' && previous && body.current?.clientHeight && !raw && !comparing) {
      pendingPosition.current = markdownSnapshot(body.current)
    }
    setPreview(file)
  }

  useLayoutEffect(() => {
    const view = body.current
    if (!preview || !visible || !view?.clientHeight || source.kind === 'html' || comparing || source.kind === 'markdown' && raw) return
    const bookmark = !appliedBookmark.current && initialBookmark?.kind === 'markdown'
      ? initialBookmark.position : undefined
    if (bookmark) appliedBookmark.current = true
    const position: DocumentPosition = bookmark ?? pendingPosition.current ?? positionWriter.read()
    if (source.kind === 'markdown') restoreMarkdownFolds(view, position.folds)
    restoreReadingPosition(view, position)
    pendingPosition.current = undefined
    if (source.kind === 'markdown') positionWriter.record(markdownSnapshot(view))
  }, [preview, source.kind, positionWriter, comparing, appearance, raw, visible, initialBookmark])

  useEffect(() => {
    let alive = true
    const epoch = ++refreshEpoch.current
    previewRef.current = undefined
    pendingPosition.current = undefined
    setPreview(undefined)
    setMissingResources([])
    retryResources.current = []
    setInteractive(false)
    setRequiresInteraction(false)
    setLoadError('')
    setExternalError('')
    void pocket.prepareArtifact(source).then((file) => {
      if (alive && refreshEpoch.current === epoch) updatePreview(file)
    }).catch((error) => {
      if (alive && refreshEpoch.current === epoch) setLoadError(errorText(error))
    })
    return () => { alive = false; refreshEpoch.current += 1 }
  }, [key, attempt])

  const pollMarkdown = useEffectEvent(async (stillWatching: () => boolean) => {
    const visible = () => !document.hidden && !!pane.current?.getClientRects().length
    if (!pocket.refreshMarkdown || !previewRef.current || manualRefresh.current || !visible()) return
    const epoch = refreshEpoch.current
    try {
      const file = await pocket.refreshMarkdown(source, previewRef.current.revision)
      if (file && stillWatching() && refreshEpoch.current === epoch && visible()) updatePreview(file)
    } catch { /* Keep the available preview and retry on the next tick. */ }
  })

  const hasPreview = !!preview
  useEffect(() => {
    if (source.kind !== 'markdown' || !hasPreview || !visible || !pane.current) return
    const element = pane.current
    let alive = true
    let pending = false
    let onscreen = false
    let timer: ReturnType<typeof setTimeout>
    const interval = source.host ? 5500 : 950
    const canWatch = () => alive && onscreen && !document.hidden
    async function check() {
      clearTimeout(timer)
      if (!canWatch() || pending) return
      pending = true
      try { await pollMarkdown(canWatch) }
      finally {
        pending = false
        if (canWatch()) timer = setTimeout(check, interval)
      }
    }
    const observer = new IntersectionObserver(([entry]) => {
      onscreen = entry?.isIntersecting ?? false
      void check()
    })
    observer.observe(element)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      alive = false
      clearTimeout(timer)
      observer.disconnect()
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [key, hasPreview, source.kind, source.host, visible])

  async function refresh() {
    if (manualRefresh.current) return
    manualRefresh.current = true
    const epoch = ++refreshEpoch.current
    setRefreshing(true)
    setExternalError('')
    positionWriter.flush()
    try {
      const location = source.kind === 'pdf' && preview?.url
        ? await pocket.artifactPdfLocation(preview.url).catch(() => null) : null
      const file = await pocket.prepareArtifact({ ...source, refresh: true })
      if (epoch !== refreshEpoch.current) return
      updatePreview(file)
      if (source.kind === 'pdf') {
        setPdfPage(location?.page || 0)
        setPdfRevision(value => value + 1)
      }
      setLoadError('')
    } catch (error) {
      if (epoch === refreshEpoch.current) setExternalError((preview ? '继续显示已打开的版本。' : '') + errorText(error))
    } finally {
      manualRefresh.current = false
      setRefreshing(false)
    }
  }

  useEffect(() => {
    if (!standalone) return
    const listener = () => { void refresh() }
    document.addEventListener('viewer-refresh-document', listener)
    return () => document.removeEventListener('viewer-refresh-document', listener)
  }, [standalone, refreshing, key, preview, positionWriter])

  useEffect(() => {
    if (!infoOpen) return
    let active = true
    setInfo(undefined)
    setInfoError('')
    const pdf = source.kind === 'pdf' && preview?.url
      ? pocket.artifactPdfLocation(preview.url).catch(() => null) : null
    void Promise.all([pocket.artifactInfo(source), pdf]).then(([value, location]) => {
      if (active) setInfo({ ...value, pages: location?.pages ?? value.pages })
    }).catch(error => { if (active) setInfoError(errorText(error)) })
    return () => { active = false }
  }, [key, infoOpen, preview])

  useEffect(() => {
    if (source.kind !== 'html' || preview?.text === undefined || preview !== previewRef.current) return
    const controller = new AbortController()
    const { signal } = controller
    setLoadingResources(true)
    setScriptFailed(false)
    frameReady.current = false
    setFrameUrl(undefined)
    reportImages.current.clear()
    const retry = retryResources.current
    retryResources.current = []
    let currentUrl: string | undefined
    const release = (url: string) => { void pocket.releaseReportFrame(url).catch(() => {}) }
    void prepareReport(preview.text, source, preview.path, interactive, positionKey, retry, signal)
      .then(async ({ markup, images, missing, requiresInteraction }) => {
        if (signal.aborted) return
        const url = await pocket.stageReportFrame({ markup, source, images, revision: preview.revision, retry })
        if (signal.aborted) return release(url)
        currentUrl = url
        reportImages.current = new Set(images)
        setRequiresInteraction(requiresInteraction)
        setMissingResources(missing)
        setFrameUrl(url)
      })
      .catch(error => { if (!signal.aborted) setLoadError(errorText(error)) })
      .finally(() => { if (!signal.aborted) setLoadingResources(false) })
    return () => { controller.abort(); if (currentUrl) release(currentUrl) }
  }, [preview, key, interactive, positionKey, resourceAttempt])

  function openFind() {
    setSearchOpen(true)
    searchInput.current?.select()
  }

  function closeFind() {
    setSearchOpen(false)
    setQuery('')
    setRequest(0)
    pane.current?.focus({ preventScroll: true })
  }

  function changeMatch(step: number) {
    if (match.count) setRequest(match.index + step)
  }

  useEffect(() => { if (searchOpen) searchInput.current?.focus() }, [searchOpen])

  useEffect(() => {
    function onFindShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || !canFind || (!event.metaKey && !event.ctrlKey) || event.altKey) return
      const inPane = pane.current?.contains(document.activeElement)
      if (!standalone && active !== true && !inPane) return
      if (event.key.toLowerCase() === 'f') {
        event.preventDefault()
        openFind()
      } else if (searchOpen && event.key.toLowerCase() === 'g') {
        event.preventDefault()
        changeMatch(event.shiftKey ? -1 : 1)
      }
    }
    window.addEventListener('keydown', onFindShortcut, true)
    return () => window.removeEventListener('keydown', onFindShortcut, true)
  }, [active, canFind, match, searchOpen, standalone])

  useEffect(() => {
    if (source.kind !== 'html') return
    function postToReport() {
      frame.current?.contentWindow?.postMessage({
        report: positionKey, find: { serial: ++findSerial.current, value: query, index: request },
      }, '*')
    }
    function onReportMessage(event: MessageEvent) {
      const current = frame.current?.contentWindow
      if (!current || event.source !== current || event.data?.report !== positionKey) return
      if (typeof event.data.missingImage === 'string' && event.data.missingImage.length <= 8192) {
        const path = reportImageRequest(event.data.missingImage, previewRef.current?.path)
        if (path && reportImages.current.has(path)) {
          setMissingResources(previous => previous.includes(path) ? previous : [...previous, path])
        }
      }
      if (event.data.scriptFailed === true) setScriptFailed(true)
      if (event.data.ready === true) {
        frameReady.current = true
        positionWriter.flush()
        current.postMessage({ report: positionKey, restore: positionWriter.read() }, '*')
        postToReport()
      }
      if (event.data.position) positionWriter.record({ x: event.data.position.x, y: event.data.position.y })
      if (event.data.showSearch === true) openFind()
      const found = event.data.match
      if (found?.serial === findSerial.current && Number.isSafeInteger(found.count) &&
          found.count >= 0 && found.count <= 3000 && Number.isSafeInteger(found.index)) {
        setMatch({ count: found.count, index: found.index, limited: found.limited === true })
      }
    }
    window.addEventListener('message', onReportMessage)
    const timer = setTimeout(() => { if (frameReady.current) postToReport() }, 100)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('message', onReportMessage)
    }
  }, [query, request, frameUrl, source.kind, positionKey, positionWriter])

  useEffect(() => {
    if (!body.current || source.kind === 'html') return
    const current = createDocumentFinder(body.current, matchName, selectedMatchName)
    currentFinder.current = current
    function update(scroll: boolean) {
      current.find(query)
      setMatch(current.select(requestedMatch.current, scroll))
    }
    const shouldScroll = lastFindQuery.current !== query
    lastFindQuery.current = query
    let timer = setTimeout(() => update(shouldScroll), 100)
    const watcher = new MutationObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(() => update(false), 120)
    })
    if (query) watcher.observe(body.current, { childList: true, subtree: true, characterData: true, attributeFilter: ['open'] })
    return () => {
      clearTimeout(timer)
      watcher.disconnect()
      current.clear()
      currentFinder.current = undefined
    }
  }, [query, preview, raw, comparing, matchName, selectedMatchName, source.kind])

  useEffect(() => {
    if (currentFinder.current) setMatch(currentFinder.current.select(request))
  }, [request])
  const table = useMemo(() => isTable && preview?.text != null
    ? parsePreviewTable(preview.text, /\.tsv$/i.test(source.path) ? '\t' : ',') : undefined, [isTable, preview, source.path])
  const tableRows = useMemo(() => {
    const rows = table?.rows.slice(1) || []
    if (sort) {
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
      rows.sort((left, right) => collator.compare(left[sort.index] || '', right[sort.index] || '') * (sort.descending ? -1 : 1))
    }
    return rows
  }, [sort, table])
  const columnCount = Math.min(120, table?.rows.reduce((width, row) => Math.max(width, row.length), 0) || 0)
  const visibleRows = tableRows.slice(0, Math.floor(50000 / Math.max(1, columnCount)))
  const directory = preview ? artifactDirectory(preview.path, source.host) || source.cwd : source.cwd
  const related = useMemo(() => {
    if (source.kind !== 'markdown' || preview?.text == null) return []
    return artifactSources(preview.text, { ...source, cwd: directory })
  }, [directory, preview, source])

  useEffect(() => { if (related.length) prefetchArtifacts(related) }, [related])

  const compareFiles = useMemo(() => [...(gallery || []), ...related], [gallery, related])
  useEffect(() => {
    const headings = source.kind === 'markdown' && !raw && !comparing
      ? Array.from(body.current?.querySelectorAll<HTMLElement>('.artifact-markdown :is(h1,h2,h3,h4,h5,h6)') || [])
      : []
    setOutline(headings.map(element => ({
      element, title: element.textContent.trim(), level: Number(element.tagName.slice(1)),
    })).filter(item => item.title))
    const top = body.current?.getBoundingClientRect().top ?? 0
    let index = -1
    for (let next = 0; next < headings.length; next += 1) {
      if (headings[next].closest('details:not([open])')) continue
      if (index >= 0 && headings[next].getBoundingClientRect().top > top + 30) break
      index = next
    }
    setActiveHeading(index)
  }, [preview, comparing, raw, source.kind])

  const { host, cacheHost, id } = source
  const resolveReference = useCallback((path: string) => (
    createArtifactSource(path, { host, cacheHost, id, cwd: directory })
  ), [host, cacheHost, id, directory])

  function openDocument(reference: ArtifactSource, options?: ArtifactOpenOptions) {
    const gallery = related.filter((entry) => (entry.kind === 'image') === (reference.kind === 'image'))
    onOpenArtifact(reference, gallery, options)
  }

  function openReference(path: string) {
    const reference = resolveReference(path)
    if (reference) openDocument(reference)
  }

  async function openExternally() {
    setOpening(true)
    setExternalError('')
    try { await openExternalArtifact(source, previewRef.current) }
    catch (error) { setExternalError(errorText(error)) }
    finally { setOpening(false) }
  }

  async function saveCopy() {
    try { await pocket.saveArtifactAs(source) }
    catch (error) { setExternalError(errorText(error)) }
  }

  function findHeading(anchor?: Node | null) {
    let match: (typeof outline)[number] | undefined
    if (anchor && body.current?.contains(anchor)) {
      let previous: (typeof outline)[number] | undefined
      for (const item of outline) {
        if (item.element.closest('details:not([open])')) continue
        if (item.element.contains(anchor)) return item
        if (!(item.element.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING)) break
        previous = item
      }
      return previous
    }
    const top = body.current?.getBoundingClientRect().top ?? 0
    for (const item of outline) {
      if (item.element.closest('details:not([open])')) continue
      if (match && item.element.getBoundingClientRect().top > top + 30) break
      match = item
    }
    return match
  }

  function lineAtViewport(textRange?: Range) {
    const code = body.current?.querySelector<HTMLElement>('.artifact-text > code')
    const text = code?.firstChild
    if (!code || !text || text.nodeType !== Node.TEXT_NODE) return undefined
    if (textRange?.startContainer === text) {
      return (text.nodeValue?.slice(0, textRange.startOffset).match(/\r\n|\n|\r/g) || []).length + 1
    }
    const top = body.current!.getBoundingClientRect().top + 1
    const value = text.nodeValue || ''
    const positions = [0, ...Array.from(value.matchAll(/\r\n|\n|\r/g), line => line.index + line[0].length)]
    const caret = document.createRange()
    let low = 0
    let high = positions.length - 1
    while (low < high) {
      const middle = (low + high + 1) >>> 1
      caret.setStart(text, positions[middle])
      caret.setEnd(text, Math.min(value.length, positions[middle] + 1))
      if (caret.getBoundingClientRect().top <= top) low = middle
      else high = middle - 1
    }
    return low + 1
  }

  async function sendCitation(citation: ArtifactCitation) {
    if (!onCite) return
    setExternalError('')
    setSendingQuote(true)
    try {
      await onCite(source, citation)
      setCitePage(undefined)
    } catch (error) { setExternalError(errorText(error)) }
    finally { setSendingQuote(false) }
  }

  async function copyCitation(citation: ArtifactCitation) {
    const place = [
      citation.page && '第 ' + citation.page + ' 页',
      citation.heading && '章节「' + citation.heading + '」',
      citation.line && '第 ' + citation.line + ' 行',
    ].filter(Boolean).join(' · ')
    const reference = [
      (preview?.path || source.path) + (place ? ' · ' + place : ''),
      citation.text && citation.text.split('\n').map(line => '> ' + line).join('\n'),
    ].filter(Boolean).join('\n\n')
    try {
      await pocket.copyText(reference)
      setCitePage(undefined)
    } catch (error) { setExternalError(errorText(error)) }
  }

  async function quoteLocation(copy = false) {
    const submit = copy ? copyCitation : sendCitation
    if (source.kind === 'pdf') {
      setSendingQuote(true)
      let location: { page: number; pages: number } | null = null
      try {
        if (preview?.url) location = await pocket.artifactPdfLocation(preview.url)
      } catch { /* Ask for the page number if the native PDF frame cannot be inspected. */ }
      setSendingQuote(false)
      if (location) void submit({ page: location.page })
      else setCitePage({ page: '', total: info?.pages, copy })
      return
    }
    const selection = window.getSelection()
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
    const readable = range && body.current?.contains(range.commonAncestorContainer) ? range : undefined
    const text = readable?.toString().trim().slice(0, 1500) || undefined
    const heading = source.kind === 'markdown' && !raw ? findHeading(readable?.startContainer)?.title : undefined
    void submit({ heading, line: !heading ? lineAtViewport(readable) : undefined, text })
  }

  const context = useArtifactContextMenu({
    resolve: resolveReference, open: openDocument, onError: setExternalError, allowSplit: !standalone,
  })
  const title = preview?.name || artifactName(source)
  const Icon = source.kind === 'html' || source.kind === 'text' ? FileCode2 : FileText
  const externalLabel = source.kind === 'text' ? '用文本编辑器打开' : source.kind === 'html' ? '用浏览器打开' : '用外部应用打开'
  const citeNumber = Number(citePage?.page)
  const validPage = !!citePage && /^[1-9]\d*$/.test(citePage.page.trim()) && Number.isSafeInteger(citeNumber) &&
    (citePage.total == null || citeNumber <= citePage.total)
  return <section className="artifact-document" aria-label="文档预览" data-markdown-appearance={source.kind === 'markdown' ? appearance : undefined}
    tabIndex={-1} ref={pane} onKeyDown={event => {
    if (event.key === 'Escape' && searchOpen && !citePage && !infoOpen && !event.currentTarget.querySelector(':popover-open')) {
      event.preventDefault()
      event.stopPropagation()
      closeFind()
    }
  }}>
    <style>{'::highlight(' + matchName + '){background:#ffe488;color:#17120b}::highlight(' + selectedMatchName + '){background:#eea84a;color:#17120b}'}</style>
    {(canFind || canCite || !standalone) && <header className="artifact-header" data-kind={source.kind}
      data-standalone={standalone || undefined} onContextMenu={standalone ? undefined : event => context.showSourceMenu(source, event)}>
      {!standalone && <>
        {hasNavigation && <div className="artifact-navigation">
          <button className="icon-button" type="button" aria-label="上一份文档" disabled={!onBack} onClick={onBack}><ArrowLeft size={14} /></button>
          <button className="icon-button" type="button" aria-label="下一份文档" disabled={!onForward} onClick={onForward}><ArrowRight size={14} /></button>
        </div>}
        <Icon size={17} />
        <h2 title={source.path}>{title}</h2>
      </>}
      {canFind && <button className="button secondary compact artifact-find" type="button" aria-pressed={searchOpen}
        aria-label="查找" title="在文档中查找（⌘F）" onClick={searchOpen ? closeFind : openFind}><Search size={14} /><span>查找</span></button>}
      {toolsInMenu && <button className="icon-button artifact-more" type="button" aria-label="更多文档操作" title="更多文档操作"
        onMouseDown={event => event.preventDefault()} popoverTarget={toolsId}><Ellipsis size={17} /></button>}
      <div id={toolsId} className="artifact-tools" aria-label="文档工具" popover={toolsInMenu ? 'auto' : undefined}
        onClick={event => {
          if (toolsInMenu && (event.target as Element).closest('button')) event.currentTarget.hidePopover()
        }}>
        {(source.kind === 'markdown' || source.kind === 'pdf') && <button aria-label="阅读书签" title="阅读书签" type="button" className="button secondary compact"
          disabled={!preview || raw || comparing} onClick={() => void saveReadingBookmark()}><Bookmark size={14} /><span>阅读书签</span></button>}
        {outline.length > 0 && !comparing && <button aria-label="目录" title="目录" className="button secondary compact" type="button" aria-pressed={outlineOpen}
          onClick={() => setOutlineOpen(!outlineOpen)}><ListTree size={14} /><span>目录</span></button>}
        {!standalone && <>
          <button className="icon-button" type="button" aria-label="文件信息" title="文件信息" onClick={() => setInfoOpen(true)}><Info size={15} /></button>
          <button className="icon-button" type="button" aria-label="刷新源文件" title="刷新源文件" disabled={refreshing}
            onClick={() => void refresh()}><RotateCw size={15} className={refreshing ? 'artifact-spinner' : undefined} /></button>
        </>}
        {canCite && !comparing && <>
          <button aria-label="带到会话" title="带到会话" className="button secondary compact" type="button" disabled={!preview || sendingQuote}
            onMouseDown={event => event.preventDefault()} onClick={() => void quoteLocation()}><MessageSquare size={14} /><span>带到会话</span></button>
          <button className="icon-button" type="button" disabled={!preview || sendingQuote} aria-label="复制位置引用"
            title="复制位置引用" onMouseDown={event => event.preventDefault()} onClick={() => void quoteLocation(true)}><Copy size={15} /></button>
        </>}
        {comparableDocument(source) && preview?.text != null && <button aria-label="版本对比" title="版本对比" type="button" className="button secondary compact"
          aria-pressed={comparing} onClick={() => { saveMarkdownViewport(); positionWriter.flush(); setComparing(!comparing) }}><Columns2 size={14} /><span>版本对比</span></button>}
        {source.kind === 'markdown' && <MarkdownThemeSelect toolbar beforeChange={() => {
          if (!comparing && !raw && body.current?.clientHeight) pendingPosition.current = markdownSnapshot(body.current)
        }} />}
        {!comparing && <>
          {(isTable || source.kind === 'markdown') && <button className="button secondary compact" type="button"
            onClick={() => { saveMarkdownViewport(); setRaw(!raw) }}>{raw ? isTable ? '查看表格' : '查看排版' : '查看原文'}</button>}
          {(raw || (source.kind === 'text' && !isTable)) && <button className="button secondary compact" type="button" aria-label="自动换行" title="自动换行"
            aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={14} /><span>自动换行</span></button>}
          {source.kind === 'html' && <button className="button secondary compact" type="button" aria-pressed={interactive} onClick={() => setInteractive(!interactive)}>{interactive ? '返回静态预览' : '启用交互预览'}</button>}
        </>}
        {!standalone && <div className="artifact-file-actions">
          <button className="icon-button" type="button" aria-label="独立窗口打开" title="独立窗口打开"
            onClick={() => openDocument(source, { independent: true })}><PanelTop size={15} /></button>
          <button type="button" className="icon-button" title={copied ? '已复制路径' : '复制文件路径'} aria-label={copied ? '已复制路径' : '复制文件路径'} onClick={() => void copyPath()}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>
          <button className="button secondary compact artifact-external" aria-label={externalLabel} title={externalLabel} disabled={opening} onClick={() => void openExternally()}>
            <ArrowUpRight size={14} /><span>{externalLabel}</span>
          </button>
        </div>}
      </div>
      {!standalone && <button className="icon-button" aria-label="关闭文档预览" title="关闭文档预览" onClick={onClose}><X size={17} /></button>}
    </header>}
    {searchOpen && <div className="artifact-search" role="search" aria-label="文档查找">
      <Search size={14} />
      <input ref={searchInput} type="search" aria-label="查找文档内容" value={query} placeholder="查找文档内容" maxLength={500}
        onChange={event => { setQuery(event.target.value); setRequest(0) }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Escape') {
            event.stopPropagation()
            event.preventDefault()
            closeFind()
          } else if (event.key === 'Enter') {
            event.preventDefault()
            changeMatch(event.shiftKey ? -1 : 1)
          }
        }} />
      {query && <output aria-live="polite">{match.count ? (match.index + 1) + ' / ' + match.count + (match.limited ? '+' : '') : '无匹配'}</output>}
      <button className="icon-button" type="button" aria-label="上一个匹配" title="上一个匹配（Shift + Enter）"
        disabled={!match.count} onClick={() => changeMatch(-1)}><ArrowUp size={15} /></button>
      <button className="icon-button" type="button" aria-label="下一个匹配" title="下一个匹配（Enter）"
        disabled={!match.count} onClick={() => changeMatch(1)}><ArrowDown size={15} /></button>
      <button className="icon-button" type="button" aria-label="关闭查找" title="关闭查找（Esc）"
        onClick={closeFind}><X size={15} /></button>
    </div>}
    {source.kind === 'html' && requiresInteraction && !interactive && <div className="artifact-warning" role="status">
      此报告的图片由脚本生成。确认来源可信后，请<button className="session-inline-link" type="button" onClick={() => setInteractive(true)}>启用交互预览</button>。
    </div>}
    {source.kind === 'html' && interactive && scriptFailed && <div className="artifact-warning" role="alert">
      报告脚本运行出错，部分图片或控件可能无法显示。
    </div>}
    {source.kind === 'html' && !!missingResources.length && <details className="artifact-warning">
      <summary>{missingResources.length} 个报告资源缺失 · {source.host || '本机'}</summary>
      <ul>{missingResources.map(resource => <li key={resource}><code>{resource}</code></li>)}</ul>
      <button type="button" className="button secondary compact" disabled={loadingResources} onClick={() => {
        retryResources.current = missingResources
        setResourceAttempt(value => value + 1)
      }}>
        {loadingResources ? '正在重新加载…' : '重新加载关联资源'}
      </button>
    </details>}
    {bookmarkMessage && <div role="status" className="artifact-warning">{bookmarkMessage}</div>}
    {externalError && <div role="alert" className="artifact-warning">{externalError}</div>}
    {preview?.truncated && <div className="artifact-warning">这里只显示文件的开头。可用外部应用查看完整文件。</div>}
    <div className="artifact-content">
      {outlineOpen && outline.length > 0 && !comparing && <nav className="artifact-outline" aria-label="Markdown 目录">
        {outline.map(({ element, title, level }, index) => <button type="button" key={index} title={title}
          aria-current={index === activeHeading ? 'location' : undefined}
          style={{ paddingInlineStart: (level - 1) * 9 + 8 }} onClick={() => {
            const view = body.current
            if (!view) return
            for (const fold of view.querySelectorAll<HTMLDetailsElement>('details:not([open])')) {
              if (fold.contains(element)) fold.open = true
            }
            view.scrollBy({ top: element.getBoundingClientRect().top - view.getBoundingClientRect().top - 12 })
            setActiveHeading(index)
          }}>{title}</button>)}
      </nav>}
    <div className="artifact-body" ref={body} onScrollCapture={(event) => {
      const view = event.currentTarget
      const scroller = event.target
      if (source.kind === 'markdown' && !raw && !comparing && view.clientHeight &&
        scroller instanceof HTMLElement && scroller.classList.contains('session-table-scroll')) {
        markdownView.current.tables = captureMarkdownTablePositions(view)
        rememberMarkdownViewport(view)
      }
    }} onScroll={(event) => {
      const view = event.currentTarget
      if (!view.clientHeight || view.hasAttribute('data-reading-resize')) return
      if (!comparing && source.kind === 'markdown' && !raw && view.querySelector(':scope > .artifact-markdown')) rememberMarkdownViewport(view)
      else if (!comparing && source.kind !== 'markdown' && source.kind !== 'html') positionWriter.record({ x: view.scrollLeft, y: view.scrollTop })
      if (outlineOpen && outline.length > 0) {
        const heading = findHeading()
        const index = heading ? outline.indexOf(heading) : -1
        if (index >= 0) setActiveHeading(index)
      }
    }}>
      {comparing && preview?.text != null ? <DocumentCompare key={key} source={source} preview={preview} files={compareFiles}
        loadFiles={comparisonFiles} onClose={() => setComparing(false)} /> :
        loadError ? <div className="center-state artifact-message">
        <FileText size={23} /><h3>无法打开文件</h3><p>{loadError}</p>
        <button className="button secondary compact" onClick={() => setAttempt((value) => value + 1)}><RotateCw size={14} />重试</button>
      </div> : !preview ? <div className="center-state artifact-message" role="status">
        <LoaderCircle size={19} className="artifact-spinner" />正在读取附件…
      </div> : source.kind === 'markdown' && !raw ? <article className="artifact-markdown session-message-body">
        <Markdown tableTools text={preview.text || ''} openFile={openReference} onFileContextMenu={context.showMenu} imageSource={resolveReference} />
      </article> : isTable && !raw && columnCount ? <>
        {(table?.limited || visibleRows.length < tableRows.length || table?.rows.some((row) => row.length > columnCount)) &&
          <div className="artifact-warning">表格仅显示部分内容，可切换到原文。</div>}
        <PreviewTable className="artifact-table">
          <thead><tr>{Array.from({ length: columnCount }, (_, index) => <th key={index}
            aria-sort={sort?.index === index ? sort.descending ? 'descending' : 'ascending' : 'none'}>
            <div><button type="button" onClick={() => setSort(sort?.index === index && sort.descending ? undefined : { index, descending: sort?.index === index })}>
              {table?.rows[0]?.[index] || `第 ${index + 1} 列`}{sort?.index === index && (sort.descending ? ' ↓' : ' ↑')}
            </button></div>
          </th>)}</tr></thead>
          <tbody>{visibleRows.map((row, index) => <tr key={index}>{Array.from({ length: columnCount }, (_, column) =>
            <td key={column}>{row[column]}</td>)}</tr>)}</tbody>
        </PreviewTable>
      </> : (source.kind === 'text' || source.kind === 'markdown') ? <pre className={'artifact-text' + (wrap ? ' artifact-text-wrap' : '')}><code>{preview.text || ''}</code></pre> :
        source.kind === 'html' ? frameUrl && <iframe key={frameUrl} ref={frame} sandbox="allow-scripts" src={frameUrl} title={title} /> :
        source.kind === 'audio' ? <div className="artifact-media"><audio controls preload="metadata" src={preview.url} aria-label={title} />
          <button className="button secondary compact" onClick={() => void openExternally()}>{externalLabel}</button></div> :
        source.kind === 'video' ? <div className="artifact-media"><video controls playsInline preload="metadata" src={preview.url} aria-label={title} />
          <button className="button secondary compact" onClick={() => void openExternally()}>{externalLabel}</button></div> :
        source.kind === 'binary' ? <div className="artifact-file-info">
          {preview.thumbnail ? <img src={preview.thumbnail} alt={title + ' 缩略预览'} /> : <FileText size={30} />}
          <h3>{title}</h3>
          <p>{[preview.size != null && new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 }).format(preview.size) + ' 字节',
            preview.thumbnail ? '缩略预览' : '可用外部应用查看'].filter(Boolean).join(' · ')}</p>
          <div><button className="button secondary compact" onClick={() => void openExternally()} disabled={opening}><ArrowUpRight size={14} />{externalLabel}</button>
            <button className="button secondary compact" onClick={() => void saveCopy()}><Download size={14} />保存副本</button></div>
        </div> :
        preview.url || preview.dataUrl ? <iframe key={pdfRevision} src={preview.url && pdfPage
          ? preview.url + '#page=' + pdfPage : preview.url || preview.dataUrl} title={title} /> : null}
    </div>
    </div>
    {infoOpen && <Dialog title="文件信息" onClose={() => setInfoOpen(false)}>
      {infoError ? <p role="alert">{infoError}</p> : !info ? <p role="status">正在读取文件信息…</p> :
        <dl className="artifact-info">
          <dt>名称</dt><dd>{info.name}</dd>
          <dt>来源</dt><dd>{info.host || '本机'}</dd>
          <dt>路径</dt><dd>{info.path}</dd>
          <dt>格式</dt><dd>{info.mime}</dd>
          {info.size != null && <><dt>大小</dt><dd>{info.size.toLocaleString('zh-CN')} 字节</dd></>}
          {info.modifiedAt != null && <><dt>修改时间</dt><dd>{new Date(info.modifiedAt).toLocaleString()}</dd></>}
          {info.cachedAt != null && <><dt>缓存时间</dt><dd>{new Date(info.cachedAt).toLocaleString()}</dd></>}
          <dt>缓存状态</dt><dd>{{ local: '本机文件', cached: '已有本地副本', remote: '远端文件', unavailable: '暂不可用' }[info.cacheState]}</dd>
          {info.width != null && info.height != null && <><dt>像素尺寸</dt><dd>{info.width} × {info.height}</dd></>}
          {info.pages != null && <><dt>页数</dt><dd>{info.pages.toLocaleString('zh-CN')}</dd></>}
        </dl>}
    </Dialog>}
    {citePage && <Dialog title="引用 PDF 页码" onClose={() => setCitePage(undefined)}>
      <form className="form-stack" onSubmit={event => {
        event.preventDefault()
        if (validPage) void (citePage.copy ? copyCitation : sendCitation)({ page: citeNumber })
      }}>
        <label>页码{citePage.total ? '（共 ' + citePage.total + ' 页）' : ''}<input inputMode="numeric" autoFocus
          value={citePage.page} onChange={event => setCitePage({ ...citePage, page: event.target.value })} /></label>
        <button type="submit" className="button primary" disabled={!validPage || sendingQuote}>{citePage.copy ? '复制引用' : '带到会话'}</button>
      </form>
    </Dialog>}
    {context.menu}
  </section>
}
