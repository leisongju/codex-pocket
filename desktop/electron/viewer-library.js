import './viewer-library.css'

const bridge = window.imageViewer
const element = (name) => document.getElementById('viewer-library' + (name ? '-' + name : ''))
const dialog = element('')
const strip = element('strip')
const stripItems = element('strip-items')
const toggle = element('toggle')
const results = element('results')
const status = element('status')
const query = element('query')
const sort = element('sort')
const modes = element('modes')
const previous = element('previous-page')
const next = element('next-page')
const location = element('location')
const pageSize = 60
const stripSize = 25
const fileLabels = {
  image: '图片', pdf: 'PDF', markdown: 'Markdown', html: 'HTML',
  text: '文本', audio: '音频', video: '视频', binary: '文件',
}
const dateFormatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
let viewerState
let mode = 'chat'
let comparing = false
let selectFiltered = false
let selectingFiles = false
let savingFiles = false
const selectedFiles = new Map()
const progressRows = new Map()
const progress = element('batch-progress')
const saveFiles = element('save-files')
let offset = 0
let total = 0
let requestId = 0
let stripId = 0
let stripPage
let opener
let debounce
let feedbackTimer

function requestFor(entry, sourceMode) {
  return { mode: sourceMode, index: entry.index, key: entry.key }
}

function button(text, className) {
  const node = document.createElement('button')
  node.type = 'button'
  node.className = className
  node.textContent = text
  return node
}

function span(text, className) {
  const node = document.createElement('span')
  node.className = className
  node.textContent = text
  return node
}

function message(text, error = false) {
  status.textContent = text
  status.dataset.error = String(error)
  status.hidden = !text
}

function showError(error) {
  const text = error?.message?.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') || '无法打开文件。'
  if (dialog.open) {
    message(text, true)
    return
  }
  const feedback = document.getElementById('viewer-action-status')
  feedback.textContent = text
  feedback.dataset.error = 'true'
  feedback.hidden = false
  clearTimeout(feedbackTimer)
  feedbackTimer = setTimeout(() => { feedback.hidden = true }, 5000)
}

function validThumbnail(value) {
  return typeof value === 'string' && /^pocket-artifact:\/\/(?:cache|viewer-inline)\//.test(value)
}

const thumbnails = new WeakMap()
let loadingThumbs = 0
const visibleThumbs = new Set()
const observer = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (entry.isIntersecting) visibleThumbs.add(entry.target)
    else visibleThumbs.delete(entry.target)
  }
  loadThumbnails()
})

function loadThumbnails() {
  while (loadingThumbs < 4 && visibleThumbs.size) {
    const thumb = visibleThumbs.values().next().value
    visibleThumbs.delete(thumb)
    observer.unobserve(thumb)
    if (!thumb.isConnected) continue
    loadingThumbs++
    void bridge.libraryThumbnail(thumbnails.get(thumb)).then((value) => {
      const url = typeof value === 'string' ? value : value?.src || value?.url
      if (!validThumbnail(url) || !thumb.isConnected) return
      const image = document.createElement('img')
      image.alt = ''
      image.decoding = 'async'
      image.addEventListener('load', () => thumb.replaceChildren(image), { once: true })
      image.src = url
    }).catch(() => {}).finally(() => {
      loadingThumbs--
      loadThumbnails()
    })
  }
}

function removeTiles(container) {
  for (const tile of container.querySelectorAll('.viewer-library-thumb')) {
    visibleThumbs.delete(tile)
    observer.unobserve(tile)
  }
  container.replaceChildren()
}

function contextLabel(context) {
  if (typeof context === 'string') return context
  return [context?.workspaceName || context?.workspaceId, context?.chatTitle].filter(Boolean).join(' · ')
}

function currentEntry(entry, page, sourceMode) {
  return Boolean(entry.current || (page.currentKey && entry.key === page.currentKey) ||
    entry.index === (page.currentIndex ?? (sourceMode === (viewerState?.mode || 'chat') ? viewerState?.sourceIndex : undefined)))
}

function compareEntry(entry, sourceMode) {
  const target = requestFor(entry, sourceMode)
  closeLibrary()
  window.dispatchEvent(new CustomEvent('viewer-compare-image', { detail: target }))
}

function openEntry(entry, sourceMode, node) {
  if (comparing) {
    compareEntry(entry, sourceMode)
    return
  }
  node.disabled = true
  const request = requestFor(entry, sourceMode)
  if (selectFiltered && entry.kind === 'image' && sourceMode !== 'navigation') request.filter = query.value.trim()
  void bridge.libraryOpen(request).then(closeLibrary, showError).finally(() => { node.disabled = false })
}

function updateBatchControls() {
  saveFiles.hidden = !selectingFiles
  saveFiles.disabled = !selectedFiles.size || savingFiles
  saveFiles.textContent = '保存所选（' + selectedFiles.size + '）…'
  element('select-files').setAttribute('aria-pressed', String(selectingFiles))
}

async function saveBatch(request) {
  savingFiles = true
  updateBatchControls()
  try {
    await bridge.saveBatch(request)
  } catch (error) { showError(error) }
  finally {
    savingFiles = false
    updateBatchControls()
    for (const row of progressRows.values()) {
      const retry = row.querySelector('button')
      if (retry) retry.disabled = false
    }
  }
}

function displayBatch(item) {
  let row = progressRows.get(item.id)
  if (!row) {
    row = document.createElement('div')
    progressRows.set(item.id, row)
    progress.append(row)
  }
  progress.hidden = false
  progress.dataset.directory = item.directory
  row.textContent = item.name + ' · ' + (item.status === 'saving' ? '正在保存…'
    : item.status === 'saved' ? '已保存：' + item.result : '保存失败：' + item.result)
  if (item.status === 'error') {
    const retry = button('重试', 'viewer-pin')
    retry.disabled = savingFiles
    retry.addEventListener('click', () => void saveBatch({ retry: item.id }))
    row.append(' ', retry)
  }
}

function makeTile(entry, page, sourceMode, compact = false) {
  const title = entry.name || '文件'
  const kind = fileLabels[entry.kind] || fileLabels.binary
  const picked = currentEntry(entry, page, sourceMode)
  const tile = document.createElement('div')
  tile.className = 'viewer-library-tile'
  tile.dataset.index = String(entry.index)
  const choose = button('', 'viewer-library-item')
  choose.title = title
  choose.setAttribute('aria-label', (comparing ? '对比 ' : '打开 ') + title)
  choose.setAttribute('aria-current', picked ? 'true' : 'false')
  choose.addEventListener('click', () => openEntry(entry, sourceMode, choose))
  if (!comparing && !compact && bridge.libraryQuick) choose.addEventListener('quick-preview', () => {
    void bridge.libraryQuick(requestFor(entry, sourceMode)).catch(showError)
  })
  const thumb = span(kind, 'viewer-library-thumb')
  if (entry.kind === 'image' && bridge.libraryThumbnail) {
    thumbnails.set(thumb, requestFor(entry, sourceMode))
    observer.observe(thumb)
  }
  choose.append(thumb, span(title, 'viewer-library-name'))
  if (!compact) {
    const meta = contextLabel(entry.context) || (Number.isFinite(entry.modifiedAt) ? dateFormatter.format(entry.modifiedAt) : '')
    if (meta) {
      const label = span(meta, 'viewer-library-meta')
      label.title = meta
      choose.append(label)
    }
  }
  tile.append(choose)
  if (entry.bookmarked && !comparing && !compact) {
    const restore = button('恢复阅读书签', 'viewer-pin')
    restore.addEventListener('click', () => {
      void bridge.libraryOpen({ ...requestFor(entry, sourceMode), restore: true }).then(closeLibrary, showError)
    })
    tile.append(restore)
  }
  if (selectingFiles && !comparing && !compact) {
    const key = sourceMode + ':' + entry.index
    const select = document.createElement('input')
    select.type = 'checkbox'
    select.checked = selectedFiles.get(key)?.key === entry.key
    select.setAttribute('aria-label', '选择 ' + title)
    select.addEventListener('change', () => {
      if (select.checked) selectedFiles.set(key, requestFor(entry, sourceMode))
      else selectedFiles.delete(key)
      updateBatchControls()
    })
    tile.append(select)
  }
  if (!comparing && !compact && entry.kind === 'image' && viewerState?.kind === 'image' && !picked) {
    const compare = button('对比', 'viewer-pin viewer-library-compare')
    compare.setAttribute('aria-label', '与 ' + title + ' 对比')
    compare.addEventListener('click', () => compareEntry(entry, sourceMode))
    tile.append(compare)
  }
  return tile
}

function pageMenu() {
  previous.disabled = offset <= 0
  next.disabled = offset + pageSize >= total
  element('page').textContent = total ? `${offset + 1}–${Math.min(total, offset + pageSize)} / ${total}` : ''
}

async function loadPage({ reselect = false, refresh = false } = {}) {
  if (!dialog.open || !bridge.libraryPage) return
  const request = ++requestId
  const sourceMode = mode
  const search = query.value.trim()
  const filters = { mode: sourceMode, sort: sort.value, query: search, imagesOnly: comparing }
  element('browse-filter').hidden = !search || comparing
  message('正在读取文件…')
  removeTiles(results)
  previous.disabled = next.disabled = true
  try {
    let page = await bridge.libraryPage({ ...filters, offset, limit: pageSize, refresh })
    if (request !== requestId || !dialog.open) return
    if (reselect && sourceMode === 'chat' && !comparing && !search && Number.isSafeInteger(page.currentIndex)) {
      const selectedOffset = Math.floor(page.currentIndex / pageSize) * pageSize
      if (selectedOffset !== offset) {
        offset = selectedOffset
        page = await bridge.libraryPage({ ...filters, offset, limit: pageSize })
        if (request !== requestId || !dialog.open) return
      }
    }
    total = page.total
    const entries = comparing
      ? page.entries.filter((entry) => entry.kind === 'image' && !currentEntry(entry, page, sourceMode))
      : page.entries
    results.append(...entries.map((entry) => makeTile(entry, page, sourceMode)))
    const label = page.title || page.directory || ''
    location.textContent = label
    location.title = label
    location.hidden = !label
    message(entries.length ? (page.truncated ? '目录较大，仅列出首批文件。' : '') :
      search ? '没有匹配的文件。' : comparing ? '此处没有其他可对比图片。' : '这里还没有文件。')
    pageMenu()
  } catch (error) {
    if (request !== requestId || !dialog.open) return
    total = 0
    pageMenu()
    showError(error)
  }
}

async function loadStrip() {
  if (strip.hidden || !bridge.libraryPage || !viewerState) return
  const index = viewerState.index || 0
  const sourceIndex = viewerState.sourceIndex
  const offset = Math.max(0, Math.min(index - Math.floor(stripSize / 2), viewerState.count - stripSize))
  const key = `${viewerState.navigationId}:${offset}`
  if (stripPage?.key === key) {
    setStripSelection(sourceIndex)
    return
  }
  const request = ++stripId
  try {
    const page = await bridge.libraryPage({ mode: 'navigation', offset, limit: stripSize })
    if (strip.hidden || request !== stripId) return
    stripPage = { key }
    removeTiles(stripItems)
    stripItems.append(...page.entries.map((entry) => makeTile(entry, page, 'navigation', true)))
    setStripSelection(viewerState.sourceIndex)
  } catch (error) {
    if (request === stripId && !strip.hidden) showError(error)
  }
}

function setStripSelection(index) {
  for (const tile of stripItems.children) {
    const selected = Number(tile.dataset.index) === index
    tile.querySelector('button').setAttribute('aria-current', String(selected))
    if (selected) tile.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

function closeLibrary() {
  if (dialog.open) dialog.close()
}

function chooseMode(value) {
  mode = value
  offset = 0
  total = 0
  element('sort-wrap').hidden = mode !== 'directory'
  element('refresh').hidden = mode !== 'directory'
  for (const item of modes.querySelectorAll('[data-mode]')) {
    item.setAttribute('aria-pressed', String(item.dataset.mode === mode))
  }
  location.hidden = true
  void loadPage({ reselect: true })
}

function openLibrary({ sourceMode = 'chat', forComparison = false, trigger } = {}) {
  if (!bridge.libraryPage) return
  comparing = forComparison
  element('select-files').hidden = comparing
  if (comparing) { selectingFiles = false; updateBatchControls() }
  opener = trigger || document.activeElement
  element('title').textContent = comparing ? '选择对比图片' : '浏览文件'
  query.value = ''
  if (!dialog.open) dialog.showModal()
  chooseMode(sourceMode)
  query.focus()
}

function onState(value) {
  element('exit-filter').hidden = !value?.filteredCount
  const changed = viewerState?.navigationId !== value?.navigationId
  viewerState = value
  if (changed) stripPage = undefined
  if (strip.hidden) return
  if (value?.count < 2) {
    setStripOpen(false)
    return
  }
  void loadStrip()
}

function setStripOpen(open) {
  strip.hidden = !open
  toggle.setAttribute('aria-expanded', String(open))
  toggle.setAttribute('aria-label', open ? '隐藏附件缩略图' : '显示附件缩略图')
  if (open) void loadStrip()
  else {
    stripId++
    stripPage = undefined
    removeTiles(stripItems)
  }
}

function chooseFiles() {
  element('choose').closest('[popover]')?.hidePopover()
  void bridge.libraryChoose().catch(showError)
}

if (bridge?.libraryPage) {
  let initial = true
  const unsubscribe = bridge.onState((state) => { initial = false; onState(state) })
  void bridge.getState().then((state) => { if (initial) onState(state) }).catch(() => {})
  window.addEventListener('pagehide', unsubscribe, { once: true })

  element('open').addEventListener('click', () => openLibrary({ sourceMode: viewerState?.mode, trigger: element('open') }))
  element('grid').addEventListener('click', () => openLibrary({ sourceMode: viewerState?.mode, trigger: element('grid') }))
  element('close').addEventListener('click', closeLibrary)
  const unsubscribeBatch = bridge.onBatchProgress(displayBatch)
  window.addEventListener('pagehide', unsubscribeBatch, { once: true })
  element('select-files').addEventListener('click', () => {
    selectingFiles = !selectingFiles
    if (!selectingFiles) selectedFiles.clear()
    updateBatchControls()
    void loadPage()
  })
  saveFiles.addEventListener('click', () => {
    progressRows.clear()
    progress.replaceChildren()
    progress.hidden = true
    void saveBatch({ entries: [...selectedFiles.values()] })
  })
  element('browse-filter-toggle').addEventListener('change', event => { selectFiltered = event.target.checked })
  element('exit-filter').addEventListener('click', () => void bridge.exitFilter().catch(showError))
  element('choose').addEventListener('click', chooseFiles)
  toggle.addEventListener('click', () => setStripOpen(strip.hidden))
  window.addEventListener('viewer-pick-comparison', () => openLibrary({ forComparison: true }))
  previous.addEventListener('click', () => { offset = Math.max(0, offset - pageSize); void loadPage() })
  next.addEventListener('click', () => { offset += pageSize; void loadPage() })
  const searchLibrary = () => {
    offset = 0
    clearTimeout(debounce)
    debounce = setTimeout(loadPage, 130)
  }
  query.addEventListener('input', event => { if (!event.isComposing) searchLibrary() })
  query.addEventListener('compositionend', searchLibrary)
  sort.addEventListener('change', () => { offset = 0; void loadPage() })
  element('refresh').addEventListener('click', () => { offset = 0; void loadPage({ refresh: true }) })
  modes.addEventListener('click', (event) => {
    const sourceMode = event.target.closest('[data-mode]')?.dataset.mode
    if (sourceMode) chooseMode(sourceMode)
  })
  dialog.addEventListener('close', () => {
    requestId++
    removeTiles(results)
    opener?.focus()
    comparing = false
  })
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      const bounds = dialog.getBoundingClientRect()
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) {
        closeLibrary()
      }
    }
  })
  window.addEventListener('keydown', (event) => {
    if (dialog.open) {
      // Prevent viewer-wide photo shortcuts from navigating behind its modal.
      if (event.key === 'Escape') { event.preventDefault(); closeLibrary() }
      const tile = event.target.closest?.('.viewer-library-item')
      if (event.key === ' ' && !event.isComposing && tile) {
        event.preventDefault()
        tile.dispatchEvent(new CustomEvent('quick-preview'))
      }
      event.stopImmediatePropagation()
    } else if (event.metaKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'o') {
      event.preventDefault()
      event.stopImmediatePropagation()
      chooseFiles()
    }
  }, true)
  window.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  })
  window.addEventListener('drop', (event) => {
    const files = Array.from(event.dataTransfer?.files || [])
    if (!files.length) return
    event.preventDefault()
    void bridge.libraryDrop(files).then(closeLibrary, showError)
  })
}
