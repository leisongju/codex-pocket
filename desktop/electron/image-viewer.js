import './image-viewer.css'

const bridge = window.imageViewer
const stage = document.querySelector('.viewer-stage')
const documentPane = document.getElementById('viewer-document')
const image = document.getElementById('viewer-image')
const status = document.getElementById('viewer-status')
const gallery = document.getElementById('viewer-gallery')
const index = document.getElementById('viewer-index')
const previous = document.getElementById('viewer-previous')
const next = document.getElementById('viewer-next')
const pin = document.getElementById('viewer-pin')
const original = document.getElementById('viewer-original')
const size = document.getElementById('viewer-size')
const zoomOut = document.getElementById('viewer-zoom-out')
const zoomIn = document.getElementById('viewer-zoom-in')
const zoomLabel = document.getElementById('viewer-zoom')
const sizeControls = document.getElementById('viewer-size-controls')
const menu = document.getElementById('viewer-file-actions')
const more = document.getElementById('viewer-more')
const rotate = document.getElementById('viewer-rotate')
const feedback = document.getElementById('viewer-action-status')

let current
let requestedSource
let visibleSource
let preferOriginal = false
let naturalSize = false
let zoom = 1
let rotation = 0
let offset = { x: 0, y: 0 }
let drag
let raf
let feedbackTimer
let decodeRevision = 0
let decoding = false
let decodeFailed = false

function zoomableDocument() {
  return current?.file && ['markdown', 'html', 'text'].includes(current.kind)
}

function imageLayout() {
  const width = current?.width || image.naturalWidth
  const height = current?.height || image.naturalHeight
  if (!width || !height) return
  const rotated = rotation % 180 !== 0
  const fitWidth = rotated ? height : width
  const fitHeight = rotated ? width : height
  const fit = Math.min(1, Math.max(.01, (stage.clientWidth - 20) / fitWidth), Math.max(.01, (stage.clientHeight - 20) / fitHeight))
  return { width, height, fitWidth, fitHeight, scale: (naturalSize ? 1 : fit) * zoom }
}

function draw() {
  raf = undefined
  const layout = visibleSource && imageLayout()
  const textZoom = zoomableDocument()
  sizeControls.hidden = !!current?.file && !textZoom
  zoomOut.disabled = zoomIn.disabled = size.disabled = !layout && !textZoom
  size.hidden = !!textZoom
  size.setAttribute('aria-pressed', String(naturalSize))
  size.textContent = naturalSize ? '适应窗口' : '原尺寸'
  size.title = naturalSize ? '适应窗口 (0)' : '按像素显示原尺寸 (1)'
  const scale = textZoom ? zoom : layout?.scale
  zoomLabel.value = scale ? Math.round(scale * 100) + '%' : '—'
  if (textZoom) {
    documentPane.style.setProperty('--viewer-document-zoom', String(zoom))
    return
  }
  if (!layout) return
  const width = layout.width * layout.scale
  const height = layout.height * layout.scale
  const maxX = Math.max(0, (layout.fitWidth * layout.scale - stage.clientWidth) / 2)
  const maxY = Math.max(0, (layout.fitHeight * layout.scale - stage.clientHeight) / 2)
  offset.x = Math.max(-maxX, Math.min(maxX, offset.x))
  offset.y = Math.max(-maxY, Math.min(maxY, offset.y))
  image.style.width = width + 'px'
  image.style.height = height + 'px'
  image.style.transform = `translate(calc(-50% + ${offset.x}px), calc(-50% + ${offset.y}px)) rotate(${rotation}deg)`
  stage.classList.toggle('can-pan', Boolean(maxX || maxY))
  if (current?.originalSrc && visibleSource === current.src && layout.scale > image.naturalWidth / layout.width * 1.3 && zoom > 1) {
    preferOriginal = true
    setImageSource()
  }
}

function scheduleDraw() {
  if (raf === undefined) raf = requestAnimationFrame(draw)
}

function resetZoom(actual = false) {
  naturalSize = actual
  zoom = 1
  offset = { x: 0, y: 0 }
  if (actual && current?.originalSrc) {
    preferOriginal = true
    setImageSource()
  }
  scheduleDraw()
}

function rotateImage() {
  if (!visibleSource) return
  rotation = (rotation + 90) % 360
  offset = { x: 0, y: 0 }
  scheduleDraw()
}

function adjustZoom(factor, mouse) {
  if (!visibleSource && !zoomableDocument()) return
  const before = zoom
  zoom = Math.max(.25, Math.min(12, zoom * factor))
  if (mouse && stage.contains(mouse.target)) {
    const rect = stage.getBoundingClientRect()
    const x = mouse.clientX - rect.left - rect.width / 2
    const y = mouse.clientY - rect.top - rect.height / 2
    const ratio = zoom / before
    offset = { x: x + (offset.x - x) * ratio, y: y + (offset.y - y) * ratio }
  }
  scheduleDraw()
}

function previewSource(source) {
  if (typeof source === 'string' && /^pocket-artifact:\/\/(?:cache|viewer-inline)\//.test(source)) return source
}

function refreshStatus() {
  const error = current?.error || (decodeFailed ? '无法显示图片。' : '')
  const working = !current || current.loading || decoding
  stage.setAttribute('aria-busy', String(working && !error))
  image.hidden = !visibleSource
  rotate.hidden = !visibleSource
  more.disabled = !visibleSource && !Object.values(current?.controls || {}).some(Boolean)
  status.hidden = !error && !working
  stage.hidden = Boolean(current?.file)
  documentPane.hidden = !current?.file
  if (error) {
    status.dataset.mode = 'error'
    status.textContent = error
  } else if (working) {
    status.dataset.mode = visibleSource ? 'overlay' : 'stage'
    status.textContent = '正在加载文件…'
  }
  scheduleDraw()
}

function setImageSource() {
  const source = preferOriginal && current?.originalSrc ? current.originalSrc : current?.src
  original.hidden = !current?.originalSrc
  original.setAttribute('aria-pressed', String(Boolean(current?.originalSrc && preferOriginal)))
  original.title = preferOriginal ? '切换到优化预览' : '查看原图'
  if (requestedSource === source) return
  requestedSource = source
  const revision = ++decodeRevision
  decoding = Boolean(source)
  decodeFailed = false
  if (!source) {
    image.removeAttribute('src')
    return
  }
  image.src = source
  void image.decode().then(() => {
    if (revision !== decodeRevision) return
    visibleSource = source
    image.alt = current?.title || '图片预览'
    decoding = false
    refreshStatus()
  }, () => {
    if (revision !== decodeRevision) return
    decoding = false
    decodeFailed = true
    refreshStatus()
  })
  refreshStatus()
}

function render(state) {
  if (!state) return
  if (current?.revision !== state.revision) {
    visibleSource = undefined
    preferOriginal = false
    rotation = 0
    resetZoom()
    feedback.hidden = true
  }
  const src = previewSource(state.src)
  current = {
    ...state, src, originalSrc: previewSource(state.originalSrc),
    error: state.error || (!src && !state.file && !state.loading && state.count ? '文件不可用。' : ''),
  }
  document.documentElement.dataset.theme = state.theme === 'light' ? 'light' : 'dark'
  document.title = state.title || '文件预览'
  gallery.hidden = state.count < 2
  previous.disabled = next.disabled = state.count < 2
  index.value = state.count ? (state.index + 1) + ' / ' + state.count : ''
  pin.hidden = state.kind !== 'image'
  pin.disabled = !state.count
  pin.setAttribute('aria-pressed', String(Boolean(state.pinned)))
  pin.setAttribute('aria-label', state.pinned ? '解锁窗口' : '锁定窗口')
  pin.title = state.pinned ? '解锁窗口' : '锁定窗口，打开新图片时保留此窗口'
  pin.textContent = state.pinned ? '已锁定' : '锁定'
  for (const item of menu.querySelectorAll('[data-action]')) item.hidden = !state.controls?.[item.dataset.action]
  setImageSource()
  refreshStatus()
}

function notify(message, error = false) {
  clearTimeout(feedbackTimer)
  feedback.dataset.error = String(error)
  feedback.textContent = message
  feedback.hidden = false
  feedbackTimer = setTimeout(() => { feedback.hidden = true }, error ? 5000 : 1600)
}

function navigate(step) {
  if (current?.count > 1) void bridge.navigate(step).catch(error => notify(error.message, true))
}

if (bridge) {
  new ResizeObserver(scheduleDraw).observe(stage)
  size.addEventListener('click', () => resetZoom(!naturalSize))
  zoomOut.addEventListener('click', () => adjustZoom(1 / 1.2))
  zoomIn.addEventListener('click', () => adjustZoom(1.2))
  zoomLabel.addEventListener('dblclick', () => resetZoom())
  stage.addEventListener('wheel', (event) => {
    if (!visibleSource || !event.deltaY) return
    event.preventDefault()
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
    adjustZoom(Math.exp(Math.max(-.25, Math.min(.25, -delta * .004))), event)
  }, { passive: false })
  stage.addEventListener('dblclick', event => {
    if (visibleSource && event.button === 0) resetZoom(!naturalSize)
  })
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !stage.classList.contains('can-pan')) return
    drag = { id: event.pointerId, x: event.clientX - offset.x, y: event.clientY - offset.y }
    stage.setPointerCapture(event.pointerId)
    stage.classList.add('panning')
  })
  stage.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return
    offset = { x: event.clientX - drag.x, y: event.clientY - drag.y }
    scheduleDraw()
  })
  stage.addEventListener('lostpointercapture', () => {
    drag = undefined
    stage.classList.remove('panning')
  })
  previous.addEventListener('click', () => navigate(-1))
  next.addEventListener('click', () => navigate(1))
  pin.addEventListener('click', () => void bridge.togglePin().catch(error => notify(error.message, true)))
  original.addEventListener('click', () => {
    preferOriginal = !preferOriginal
    if (!preferOriginal) resetZoom()
    setImageSource()
  })
  rotate.addEventListener('click', () => {
    menu.hidePopover()
    rotateImage()
  })
  menu.addEventListener('click', (event) => {
    const action = event.target.closest('[data-action]')?.dataset.action
    if (!action) return
    menu.hidePopover()
    void bridge.fileAction(action).then(() => {
      if (action === 'copyPath') notify('已复制文件路径')
    }).catch(error => notify(error.message, true))
  })

  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey ||
        event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable], video, audio')) return
    const command = {
      escape: () => bridge.close(),
      arrowleft: () => navigate(-1),
      arrowright: () => navigate(1),
      '+': () => adjustZoom(1.2),
      '=': () => adjustZoom(1.2),
      '-': () => adjustZoom(1 / 1.2),
      '0': () => resetZoom(),
      '1': () => { if (visibleSource) resetZoom(true) },
      r: rotateImage,
    }[event.key.toLowerCase()]
    const zoomKey = ['+', '=', '-', '0', '1'].includes(event.key)
    if (!command || (!zoomKey && (event.metaKey || event.ctrlKey || event.shiftKey)) ||
        (event.key === 'Escape' && menu.matches(':popover-open')) ||
        (event.key.startsWith('Arrow') && !(current?.count > 1)) ||
        (event.key.toLowerCase() === 'r' && !visibleSource) ||
        (zoomKey && !visibleSource && !zoomableDocument())) return
    event.preventDefault()
    void Promise.resolve(command()).catch(error => notify(error.message, true))
  })
  let receivedState = false
  const unsubscribe = bridge.onState((state) => {
    receivedState = true
    render(state)
  })
  window.addEventListener('pagehide', unsubscribe, { once: true })
  void bridge.getState().then((state) => {
    if (!receivedState) render(state)
  }).catch(() => {
    if (!receivedState) render({ count: 0, error: '无法读取文件预览。', theme: 'dark' })
  })
}
