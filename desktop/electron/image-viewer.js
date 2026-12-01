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
  image.hidden = !visibleSource || Boolean(error)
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
  if (image.getAttribute('src') !== source) image.src = source
  // Keep the existing image element and its current resource during decoding.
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
}

function render(state) {
  if (!state) return
  const source = previewSource(state.src)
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
  previous.addEventListener('click', () => navigate(-1))
  next.addEventListener('click', () => navigate(1))
  pin.addEventListener('click', () => void bridge.togglePin().catch(() => {}))
  original.addEventListener('click', () => {
    preferOriginal = !preferOriginal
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
