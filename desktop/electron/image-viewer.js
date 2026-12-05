const bridge = window.imageViewer
const stage = document.querySelector('.viewer-stage')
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

let naturalSize = false
let zoom = 1
let offset = { x: 0, y: 0 }
let drag

function drawImage() {
  size.disabled = zoomOut.disabled = zoomIn.disabled = !visibleSource
  size.setAttribute('aria-pressed', String(naturalSize))
  size.textContent = naturalSize ? '适应' : '1:1'
  size.title = naturalSize ? '适应窗口' : '按像素显示原尺寸'
  if (!image.naturalWidth) return
  const fit = Math.min((stage.clientWidth - 20) / image.naturalWidth, (stage.clientHeight - 20) / image.naturalHeight)
  const width = image.naturalWidth * Math.max(.01, naturalSize ? zoom : fit * zoom)
  const height = width * image.naturalHeight / image.naturalWidth
  const maxX = Math.max(0, (width - stage.clientWidth) / 2)
  const maxY = Math.max(0, (height - stage.clientHeight) / 2)
  offset.x = Math.max(-maxX, Math.min(maxX, offset.x))
  offset.y = Math.max(-maxY, Math.min(maxY, offset.y))
  image.style.width = width + 'px'
  image.style.height = height + 'px'
  image.style.transform = `translate(calc(-50% + ${offset.x}px), calc(-50% + ${offset.y}px))`
  stage.classList.toggle('can-pan', Boolean(maxX || maxY))
}

function adjustZoom(factor) {
  if (!visibleSource) return
  zoom = Math.max(.25, Math.min(12, zoom * factor))
  drawImage()
}


let current
let requestedSource
let visibleSource
let preferOriginal = false
let decodeRevision = 0
let decoding = false
let decodeFailed = false

function previewSource(source) {
  if (typeof source !== 'string') return undefined
  if (/^pocket-artifact:/i.test(source) ||
      /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,/i.test(source)) return source
  return undefined
}

function originalSource(source) {
  if (!source?.startsWith('pocket-artifact://cache/')) return undefined
  const url = new URL(source)
  if (!url.searchParams.has('preview')) return undefined
  url.searchParams.delete('preview')
  return url.href
}

function refreshStatus() {
  const error = current?.error || (decodeFailed ? '无法显示图片。' : '')
  const working = !current || current.loading || decoding
  stage.setAttribute('aria-busy', String(working && !error))
  image.hidden = !visibleSource
  drawImage()
  status.hidden = !error && !working
  if (error) {
    status.dataset.mode = 'error'
    status.textContent = error
  } else if (working) {
    status.dataset.mode = visibleSource ? 'overlay' : 'stage'
    status.textContent = '正在加载图片…'
  }
}

function decodeImage(source) {
  const revision = ++decodeRevision
  decoding = Boolean(source)
  decodeFailed = false
  if (!source) return
  const decoded = new Image()
  decoded.src = source
  void decoded.decode().then(() => {
    if (revision !== decodeRevision) return
    image.src = source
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
}

function render(state) {
  if (!state) return
  const source = previewSource(state.src)
  if (current && current.index !== state.index) {
    zoom = 1
    offset = { x: 0, y: 0 }
  }
  const fullSource = originalSource(source)
  const desired = preferOriginal && fullSource ? fullSource : source
  const changed = requestedSource !== desired
  requestedSource = desired
  const error = state.error || (!source && !state.loading && state.count > 0 ? '图片文件不可用。' : '')
  current = { ...state, src: source, error }
  document.documentElement.dataset.theme = state.theme === 'light' ? 'light' : 'dark'
  document.title = state.title || '图片预览'
  gallery.hidden = state.count < 2
  previous.disabled = next.disabled = state.count < 2
  index.textContent = state.count ? (state.index + 1) + ' / ' + state.count : ''
  pin.disabled = !state.count
  pin.setAttribute('aria-pressed', String(Boolean(state.pinned)))
  pin.setAttribute('aria-label', state.pinned ? '解锁图片窗口' : '锁定图片窗口')
  pin.title = state.pinned ? '解锁图片窗口' : '锁定窗口，打开新图片时保留此窗口'
  pin.textContent = state.pinned ? '已锁定' : '锁定'
  original.hidden = !fullSource
  original.setAttribute('aria-pressed', String(Boolean(fullSource && preferOriginal)))
  original.title = preferOriginal ? '切换到优化预览' : '查看原图'
  if (changed) decodeImage(desired)
  else if (visibleSource === desired) image.alt = state.title || '图片预览'
  refreshStatus()
}

function navigate(step) {
  if (current?.count > 1) void bridge.navigate(step).catch(() => {})
}

if (bridge) {
  new ResizeObserver(drawImage).observe(stage)
  image.addEventListener('load', drawImage)
  size.addEventListener('click', () => {
    naturalSize = !naturalSize
    zoom = 1
    offset = { x: 0, y: 0 }
    if (naturalSize && originalSource(current?.src)) {
      preferOriginal = true
      render(current)
    }
    drawImage()
  })
  zoomOut.addEventListener('click', () => adjustZoom(1 / 1.25))
  zoomIn.addEventListener('click', () => adjustZoom(1.25))
  stage.addEventListener('wheel', (event) => {
    if (!visibleSource) return
    event.preventDefault()
    adjustZoom(event.deltaY < 0 ? 1.12 : 1 / 1.12)
  }, { passive: false })
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !stage.classList.contains('can-pan')) return
    drag = { id: event.pointerId, x: event.clientX - offset.x, y: event.clientY - offset.y }
    stage.setPointerCapture(event.pointerId)
    stage.classList.add('panning')
  })
  stage.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return
    offset = { x: event.clientX - drag.x, y: event.clientY - drag.y }
    drawImage()
  })
  stage.addEventListener('lostpointercapture', () => {
    drag = undefined
    stage.classList.remove('panning')
  })
  previous.addEventListener('click', () => navigate(-1))
  next.addEventListener('click', () => navigate(1))
  pin.addEventListener('click', () => void bridge.togglePin().catch(() => {}))
  original.addEventListener('click', () => {
    preferOriginal = !preferOriginal
    if (!preferOriginal && naturalSize) { naturalSize = false; zoom = 1 }
    render(current)
  })
  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
    if (event.key === 'Escape') {
      event.preventDefault()
      void bridge.close().catch(() => {})
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      navigate(event.key === 'ArrowLeft' ? -1 : 1)
    }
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
    if (!receivedState) render({ count: 0, error: '无法读取图片预览。', theme: 'dark' })
  })
}
