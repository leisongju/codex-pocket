import './image-viewer.css'
import { defaultImageView, makeImageViewport } from './image-viewport.js'
import { allowedImageUrl, createImageComparison, decodePreviewImage } from './image-comparison.js'

const byId = id => document.getElementById(id)
const bridge = window.imageViewer
const stage = document.querySelector('.viewer-stage')
const images = byId('viewer-images')
const primaryPane = byId('viewer-primary-pane')
const secondaryPane = byId('viewer-secondary-pane')
const documentPane = byId('viewer-document')
const image = byId('viewer-image')
const imageB = byId('viewer-image-b')
const captionA = byId('viewer-caption-a')
const captionB = byId('viewer-caption-b')
const difference = byId('viewer-difference')
const status = byId('viewer-status')
const gallery = byId('viewer-gallery')
const index = byId('viewer-index')
const previous = byId('viewer-previous')
const next = byId('viewer-next')
const pin = byId('viewer-pin')
const original = byId('viewer-original')
const size = byId('viewer-size')
const zoomOut = byId('viewer-zoom-out')
const zoomIn = byId('viewer-zoom-in')
const zoomLabel = byId('viewer-zoom')
const sizeControls = byId('viewer-size-controls')
const menu = byId('viewer-file-actions')
const more = byId('viewer-more')
const rotate = byId('viewer-rotate')
const feedback = byId('viewer-action-status')
const compare = byId('viewer-compare')
const viewOptions = byId('viewer-view-options')
const viewMenu = byId('viewer-view-menu')
const viewMemory = byId('viewer-view-memory')
const imageBackground = byId('viewer-image-background')
const copyImage = byId('viewer-copy-image')
const copyRegion = byId('viewer-copy-region')
const alignComparison = byId('viewer-align-comparison')
const ocrImage = byId('viewer-ocr-image')
const ocrRegion = byId('viewer-ocr-region')
const ocrDialog = byId('viewer-ocr-dialog')
const ocrStatus = byId('viewer-ocr-status')
const ocrText = byId('viewer-ocr-text')
const ocrCopy = byId('viewer-ocr-copy')
let alignment
let alignmentStep
let ocrRequest = 0
const referenceImage = byId('viewer-reference-image')
const referenceRegion = byId('viewer-reference-region')

let current
let requestedSource
let visibleSource
let preferOriginal = false
let documentZoom = 1
let activeView
let raf
let feedbackTimer
let decodeRevision = 0
let decoding = false
let decodeFailed = false
let displayedRevision
let viewCarry
let referenceBusy = false
let selectedRegion
const fileViews = new Map()

function readPreference(key, options, fallback) {
  try {
    const value = localStorage.getItem('pocket-viewer:' + key)
    return options.includes(value) ? value : fallback
  } catch { return fallback }
}

function writePreference(key, value) {
  try { localStorage.setItem('pocket-viewer:' + key, value) }
  catch { /* Viewer state remains usable when storage is unavailable. */ }
}

const primary = makeImageViewport(primaryPane, image, {
  onChange: (state, resized) => changedView(primary, state, resized),
  onFocus: () => focusView(primary),
  onDoubleClick: toggleActual,
  onSelection: (mode, region) => void useImageSelection(mode, region, current),
})
const secondary = makeImageViewport(secondaryPane, imageB, {
  onChange: (state, resized) => changedView(secondary, state, resized),
  onFocus: () => focusView(secondary),
  onDoubleClick: toggleActual,
  onSelection: (mode, region) => void useImageSelection(mode, region, comparison.asset()),
})
activeView = primary

const comparison = createImageComparison({
  bridge,
  getCurrent: () => current && { ...current, width: current.width || image.naturalWidth, height: current.height || image.naturalHeight },
  onMode: chooseLayout,
  onCandidate: (asset, preserve) => {
    resetAlignment()
    secondary.clearSelection()
    if (asset) {
      imageB.src = asset.url
      imageB.alt = asset.name || '对比图片'
    } else imageB.removeAttribute('src')
    secondary.setAsset(asset && { ...asset, thumbnail: asset.url })
    if (asset && !preserve) secondary.update({ ...primary.snapshot(), rotation: 0 }, false)
  },
  notify,
})

function zoomableDocument() {
  return current?.file && ['markdown', 'html', 'text'].includes(current.kind)
}

function focusView(view) {
  activeView = view
  if (comparison.mode() === 'side' && !comparison.linked()) {
    primaryPane.dataset.active = String(view === primary)
    secondaryPane.dataset.active = String(view === secondary)
  } else {
    delete primaryPane.dataset.active
    delete secondaryPane.dataset.active
  }
  scheduleDraw()
}

function chooseLayout({ view, showB }) {
  images.dataset.mode = view
  primaryPane.hidden = view === 'ab' && showB
  secondaryPane.hidden = view === 'single' || view === 'difference' || view === 'ab' && !showB
  captionA.hidden = view === 'single'
  captionA.textContent = 'A · ' + (current?.title || '当前图片')
  alignComparison.hidden = !['side', 'wipe', 'ab'].includes(view)
  captionB.textContent = 'B · ' + (comparison.asset()?.name || '对比图片')
  if (view !== 'side') secondary.clearSelection()
  const focus = view === 'ab' && showB ? secondary : primary
  if (comparison.asset() && comparison.linked() && view !== 'ab') {
    const { mode, scale, x, y } = primary.snapshot()
    secondary.update({ mode, scale, x, y, ...(view !== 'side' ? { rotation: primary.snapshot().rotation } : {}) }, false)
  }
  applyAlignment()
  focusView(focus)
  primary.schedule()
  secondary.schedule()
}

function changedView(view, state, resized) {
  if (view === primary) queueMicrotask(applyAlignment)
  if (!resized && comparison.asset() && comparison.linked()) {
    const other = view === primary ? secondary : primary
    const { mode, scale, x, y, rotation } = state
    other.update({ mode, scale, x, y, ...(comparison.mode() === 'side' ? {} : { rotation }) }, false)
  }
  scheduleDraw()
}

function draw() {
  raf = undefined
  const layout = visibleSource && activeView.geometry()
  const textZoom = zoomableDocument()
  const primaryBox = visibleSource && primary.geometry()
  sizeControls.hidden = !!current?.file && !textZoom
  zoomOut.disabled = zoomIn.disabled = size.disabled = zoomLabel.disabled = !layout && !textZoom
  size.hidden = !!textZoom
  const actual = activeView.snapshot().mode === 'actual'
  size.setAttribute('aria-pressed', String(actual))
  size.textContent = actual ? '适应窗口' : '原尺寸'
  size.title = actual ? '适应窗口 (0)' : '按像素显示原尺寸 (1)'
  const scale = textZoom ? documentZoom : layout?.scale
  if (document.activeElement !== zoomLabel) zoomLabel.value = scale ? Number((scale * 100).toFixed(1)) + '%' : '—'
  if (textZoom) documentPane.style.setProperty('--viewer-document-zoom', String(documentZoom))
  if (primaryBox && comparison.mode() === 'difference') {
    const { width, height, left, top, displayWidth, displayHeight, scale } = primaryBox
    Object.assign(difference.style, { width: width * scale + 'px', height: height * scale + 'px',
      left: left + displayWidth / 2 + 'px', top: top + displayHeight / 2 + 'px',
      transform: 'translate(-50%, -50%) rotate(' + primary.snapshot().rotation + 'deg)' })
  }
  if (primaryBox && current.originalSrc && current.originalSrc !== current.src &&
      visibleSource === current.src && primaryBox.scale > image.naturalWidth / primaryBox.width * 1.3) {
    preferOriginal = true
    setImageSource()
  }
  const candidate = comparison.asset()
  const candidateBox = candidate && !secondaryPane.hidden && secondary.geometry()
  const candidateOriginal = allowedImageUrl(candidate?.originalUrl)
  if (candidateBox && candidateOriginal && imageB.src !== candidateOriginal &&
      candidateBox.scale > imageB.naturalWidth / candidateBox.width * 1.3) imageB.src = candidateOriginal
}

function scheduleDraw() {
  if (raf === undefined) raf = requestAnimationFrame(draw)
}

function applyPreset(mode) {
  if (visibleSource) activeView.applyPreset(mode)
  else if (zoomableDocument()) documentZoom = 1
  if (mode === 'actual' && activeView === primary && current?.originalSrc) {
    preferOriginal = true
    setImageSource()
  }
  scheduleDraw()
}

function toggleActual() {
  applyPreset(activeView.snapshot().mode === 'actual' ? 'fit' : 'actual')
}

function rotateImage() {
  if (visibleSource) activeView.rotate()
}

function adjustZoom(factor) {
  if (visibleSource) {
    const geometry = activeView.geometry()
    if (geometry) activeView.zoomTo(geometry.scale * factor)
  } else if (zoomableDocument()) {
    documentZoom = Math.max(.25, Math.min(4, documentZoom * factor))
    scheduleDraw()
  }
}

function refreshStatus() {
  const error = current?.error || (decodeFailed ? '无法显示图片。' : '')
  const working = !current || current.loading || decoding
  stage.setAttribute('aria-busy', String(working && !error))
  image.hidden = !visibleSource
  rotate.hidden = !visibleSource
  compare.hidden = !visibleSource || !bridge.libraryPage && !bridge.galleryEntries
  viewOptions.hidden = !visibleSource
  byId('viewer-image-bookmark').hidden = !visibleSource
  ocrImage.hidden = ocrRegion.hidden = !visibleSource || !bridge.ocr
  copyImage.hidden = copyRegion.hidden = !visibleSource || !bridge.copyImage
  referenceImage.hidden = referenceRegion.hidden = !visibleSource || !bridge.sendReference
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

function imageKey(state) {
  return state?.viewKey || state?.originalSrc || state?.src
}

function storedFileViews() {
  try {
    const rows = JSON.parse(localStorage.getItem('pocket-viewer:image-positions') || '[]')
    return new Map(Array.isArray(rows) ? rows : [])
  } catch { return new Map() }
}

function saveCurrentPosition() {
  const key = imageKey(current)
  if (key && visibleSource) {
    fileViews.delete(key)
    fileViews.set(key, primary.snapshot())
    while (fileViews.size > 100) fileViews.delete(fileViews.keys().next().value)
    viewCarry = primary.snapshot()
    if (viewMemory.value === 'file' && /^[a-f0-9]{64}$/.test(key)) {
      const saved = storedFileViews()
      saved.delete(key)
      saved.set(key, viewCarry)
      writePreference('image-positions', JSON.stringify([...saved].slice(-100)))
    }
  }
}

function restorePosition() {
  const key = imageKey(current)
  const recall = current.retainView || viewMemory.value === 'file'
  const remembered = recall && (fileViews.get(key) || storedFileViews().get(key))
  const view = current.bookmark?.kind === 'image' ? current.bookmark.view
    : recall ? remembered
    : viewMemory.value === 'carry' && viewCarry ? { ...viewCarry, rotation: 0 } : undefined
  const valid = view && ['fit', 'fill', 'width', 'actual', 'exact'].includes(view.mode) &&
    [view.x, view.y, view.scale, view.rotation].every(Number.isFinite) && view.scale > 0
  primary.update(valid ? view : defaultImageView, false)
}

function setImageSource() {
  const source = preferOriginal && current?.originalSrc ? current.originalSrc : current?.src
  original.hidden = !current?.originalSrc || current.originalSrc === current.src
  original.setAttribute('aria-pressed', String(Boolean(current?.originalSrc && preferOriginal)))
  original.title = preferOriginal ? '切换到优化预览' : '查看原图'
  if (requestedSource === source) return
  requestedSource = source
  const revision = ++decodeRevision
  decoding = Boolean(source)
  decodeFailed = false
  if (!source) {
    image.removeAttribute('src')
    primary.setAsset(undefined)
    return
  }
  image.src = source
  void image.decode().then(() => {
    if (revision !== decodeRevision) return
    visibleSource = source
    image.alt = current?.title || '图片预览'
    decoding = false
    primary.setAsset({ width: current.width || image.naturalWidth, height: current.height || image.naturalHeight, thumbnail: current.src })
    if (displayedRevision !== current.revision) {
      displayedRevision = current.revision
      restorePosition()
      captionA.textContent = 'A · ' + (current.title || '当前图片')
      if (comparison.asset() && comparison.linked()) changedView(primary, primary.snapshot(), false)
      comparison.displayCandidateChanged()
    }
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
  const changed = current?.revision !== state.revision
  const galleryChanged = current?.galleryId !== state.galleryId
  const src = allowedImageUrl(state.src)
  if (changed) {
    saveCurrentPosition()
    visibleSource = undefined
    preferOriginal = false
    documentZoom = 1
    selectedRegion = undefined
    resetAlignment()
    ocrDialog.close()
    primary.clearSelection()
    feedback.hidden = true
  }
  current = {
    ...state, src, originalSrc: allowedImageUrl(state.originalSrc),
    error: state.error || (!src && !state.file && !state.loading && state.count ? '文件不可用。' : ''),
  }
  if (galleryChanged || state.kind && state.kind !== 'image') comparison.close()
  document.documentElement.dataset.theme = state.theme === 'light' ? 'light' : 'dark'
  document.title = state.title || '文件预览'
  gallery.hidden = state.count < 2
  previous.disabled = next.disabled = state.count < 2
  const imageGallery = state.kind === 'image'
  const previousLabel = imageGallery ? '上一张图片' : '上一个文件'
  const nextLabel = imageGallery ? '下一张图片' : '下一个文件'
  previous.setAttribute('aria-label', previousLabel)
  previous.title = previousLabel + ' ←'
  next.setAttribute('aria-label', nextLabel)
  next.title = nextLabel + ' →'
  index.setAttribute('aria-label', imageGallery ? '当前图片位置' : '当前文件位置')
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
  feedbackTimer = setTimeout(() => { feedback.hidden = true }, error ? 5000 : 2000)
}

function navigate(step) {
  if (comparison.locked()) return comparison.cycle(step)
  if (current?.count > 1) void bridge.navigate(step).catch(error => notify(error.message, true))
}

function startSelection(mode) {
  const view = mode === 'reference' ? primary : activeView
  if (!view.selectRegion(mode)) return
  const message = { zoom: '拖动鼠标框选要放大的区域', copy: '拖动鼠标框选要复制的区域',
    reference: '拖动鼠标框选要引用的区域', ocr: '拖动鼠标框选要识别的文字' }[mode]
  notify(message)
}

async function useImageSelection(mode, region, asset) {
  if (!asset) return
  const startRevision = current.revision
  try {
    if (mode === 'ocr') return await recognize(asset, region)
    if (mode === 'reference') {
      await sendImageReference(region)
      return
    }
    selectedRegion = { asset, region, revision: startRevision }
    await copyToClipboard(asset, region)
  } catch (error) { notify(error.message, true) }
}

async function imageData(asset, region, maxSize) {
  const revision = current.revision
  const picture = await decodePreviewImage(asset.originalSrc || asset.originalUrl || asset.src || asset.url)
  if (revision !== current?.revision) return
  const { x, y, width, height } = region || { x: 0, y: 0, width: picture.naturalWidth, height: picture.naturalHeight }
  const scale = Math.min(1, maxSize / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  canvas.getContext('2d').drawImage(picture, x, y, width, height, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL()
}

async function copyToClipboard(asset, region) {
  if (!region && asset === current) return bridge.copyImage()
  const dataUrl = await imageData(asset, region, 1600)
  if (dataUrl) await bridge.copyImage({ dataUrl })
}

async function recognize(asset, region) {
  const request = ++ocrRequest
  ocrText.hidden = ocrCopy.hidden = true
  ocrStatus.textContent = '正在本机识别…'
  if (!ocrDialog.open) ocrDialog.showModal()
  try {
    const data = !region && asset === current ? undefined : await imageData(asset, region, 2800)
    if (request !== ocrRequest || !ocrDialog.open) return
    const text = await bridge.ocr(data)
    if (request !== ocrRequest || !ocrDialog.open) return
    ocrText.value = text
    ocrText.hidden = ocrCopy.hidden = !text
    ocrStatus.textContent = text ? '选择要复制的文字。' : '未识别到文字。'
  } catch (error) {
    if (request === ocrRequest) ocrStatus.textContent = error.message
  }
}

function resetAlignment() {
  alignment = alignmentStep = undefined
  alignComparison.textContent = '对齐参照点'
  images.classList.remove('picking-alignment')
}

function applyAlignment() {
  if (!alignment?.b || !['wipe', 'ab'].includes(comparison.mode())) return
  const a = primary.geometry()
  const b = comparison.asset()
  if (!a || !b) return
  const view = primary.snapshot()
  const box = images.getBoundingClientRect()
  const scale = a.scale
  const turned = view.rotation % 180 !== 0
  const width = (turned ? b.height : b.width) * scale
  const height = (turned ? b.width : b.height) * scale
  const anchorX = a.left + alignment.a.x * a.displayWidth
  const anchorY = a.top + alignment.a.y * a.displayHeight
  secondary.update({ mode: 'exact', scale, rotation: view.rotation,
    x: alignment.b.x + (box.width / 2 - anchorX) / width,
    y: alignment.b.y + (box.height / 2 - anchorY) / height }, false)
}

function pickAlignment(event, view, pane) {
  if (alignmentStep !== view) return
  event.preventDefault()
  event.stopImmediatePropagation()
  const box = view.geometry()
  if (!box) return
  const rect = pane.getBoundingClientRect()
  const x = (event.clientX - rect.left - box.left) / box.displayWidth
  const y = (event.clientY - rect.top - box.top) / box.displayHeight
  if (x < 0 || x > 1 || y < 0 || y > 1) return
  if (view === primary) {
    alignment = { a: { x, y } }
    alignmentStep = secondary
    notify('在 B 图中单击同一参照点')
  } else {
    alignment.b = { x, y }
    alignmentStep = undefined
    images.classList.remove('picking-alignment')
    alignComparison.textContent = '清除参照点'
    const mode = byId('viewer-comparison-mode')
    mode.value = 'wipe'
    mode.dispatchEvent(new Event('change'))
    notify('已按参照点对齐')
  }
}


function copyCurrentImage(useSelection) {
  if (!visibleSource || !bridge.copyImage) return
  const asset = activeView === secondary && comparison.asset() || current
  const selectionSource = selectedRegion?.asset
  const sameSource = selectionSource && (selectionSource === asset ||
    (selectionSource.viewKey && selectionSource.viewKey === asset.viewKey))
  const region = useSelection && selectedRegion?.revision === current.revision && sameSource
    ? selectedRegion.region : undefined
  void copyToClipboard(asset, region).catch(error => notify(error.message, true))
}

function copyFromKeyboard(event) {
  event?.stopPropagation()
  const input = document.activeElement
  const selected = input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement
    ? input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0) : window.getSelection()?.toString()
  if (selected) void window.pocket?.copyText(selected).catch(error => notify(error.message, true))
  else if (!input?.closest('input, textarea, select, [contenteditable]')) copyCurrentImage(true)
}

async function sendImageReference(region) {
  if (referenceBusy) return
  referenceBusy = true
  try {
    await bridge.sendReference({ kind: 'image', ...(region ? { region } : {}) })
  } catch (error) { notify(error.message, true) }
  finally { referenceBusy = false }
}

if (bridge) {
  viewMemory.value = readPreference('view-memory', ['fit', 'carry', 'file'], 'fit')
  imageBackground.value = images.dataset.bg = readPreference('image-bg', ['system', 'checker', 'black', 'white'], 'system')
  size.addEventListener('click', toggleActual)
  zoomOut.addEventListener('click', () => adjustZoom(1 / 1.2))
  zoomIn.addEventListener('click', () => adjustZoom(1.2))
  zoomLabel.addEventListener('focus', () => zoomLabel.select())
  zoomLabel.addEventListener('blur', scheduleDraw)
  byId('viewer-zoom-form').addEventListener('submit', event => {
    event.preventDefault()
    const scale = Number(zoomLabel.value.trim().replace(/%$/, '')) / 100
    if (Number.isFinite(scale) && scale > 0) {
      if (visibleSource) activeView.zoomTo(scale)
      else if (zoomableDocument()) documentZoom = Math.max(.25, Math.min(4, scale))
    }
    zoomLabel.blur()
    scheduleDraw()
  })
  previous.addEventListener('click', () => navigate(-1))
  next.addEventListener('click', () => navigate(1))
  pin.addEventListener('click', () => void bridge.togglePin().catch(error => notify(error.message, true)))
  compare.addEventListener('click', comparison.pick)
  original.addEventListener('click', () => {
    preferOriginal = !preferOriginal
    if (!preferOriginal) applyPreset('fit')
    setImageSource()
  })
  rotate.addEventListener('click', () => {
    menu.hidePopover()
    rotateImage()
  })
  viewMenu.addEventListener('click', (event) => {
    const mode = event.target.closest('[data-view]')?.dataset.view
    if (!mode) return
    applyPreset(mode)
    viewMenu.hidePopover()
  })
  byId('viewer-select-zoom').addEventListener('click', () => {
    viewMenu.hidePopover()
    startSelection('zoom')
  })
  viewMemory.addEventListener('change', () => writePreference('view-memory', viewMemory.value))
  imageBackground.addEventListener('change', () => {
    images.dataset.bg = imageBackground.value
    writePreference('image-bg', imageBackground.value)
  })
  alignComparison.addEventListener('click', () => {
    if (alignment?.b || alignmentStep) { resetAlignment(); chooseLayout({ view: comparison.mode(), showB: false }); return }
    const mode = byId('viewer-comparison-mode')
    mode.value = 'side'
    mode.dispatchEvent(new Event('change'))
    // Start both images with a common orientation so the reference points share a scale.
    primary.update({ rotation: 0 })
    secondary.update({ rotation: 0 })
    alignmentStep = primary
    images.classList.add('picking-alignment')
    notify('在 A 图中单击参照点')
  })
  primaryPane.addEventListener('pointerdown', event => pickAlignment(event, primary, primaryPane), true)
  secondaryPane.addEventListener('pointerdown', event => pickAlignment(event, secondary, secondaryPane), true)
  byId('viewer-image-bookmark').addEventListener('click', () => {
    menu.hidePopover()
    void window.pocket.artifactBookmark({ bookmark: { kind: 'image', view: primary.snapshot() } })
      .then(() => notify('已保存阅读书签，可从最近文件恢复。'), error => notify(error.message, true))
  })
  ocrImage.addEventListener('click', () => {
    menu.hidePopover()
    void recognize(activeView === secondary && comparison.asset() || current)
  })
  ocrRegion.addEventListener('click', () => { menu.hidePopover(); startSelection('ocr') })
  ocrCopy.addEventListener('click', () => {
    const selected = ocrText.value.slice(ocrText.selectionStart, ocrText.selectionEnd)
    if (selected) void window.pocket.copyText(selected).then(() => { ocrStatus.textContent = '所选文字已复制。' })
    else ocrStatus.textContent = '请先选择要复制的文字。'
  })
  byId('viewer-ocr-close').addEventListener('click', () => ocrDialog.close())
  ocrDialog.addEventListener('close', () => { ocrRequest++ })
  copyImage.addEventListener('click', () => {
    menu.hidePopover()
    copyCurrentImage(false)
  })
  copyRegion.addEventListener('click', () => {
    menu.hidePopover()
    startSelection('copy')
  })
  referenceImage.addEventListener('click', () => {
    menu.hidePopover()
    void sendImageReference()
  })
  referenceRegion.addEventListener('click', () => {
    menu.hidePopover()
    if (comparison.mode() === 'ab') comparison.close()
    startSelection('reference')
  })
  menu.addEventListener('click', (event) => {
    const action = event.target.closest('[data-action]')?.dataset.action
    if (!action) return
    menu.hidePopover()
    void bridge.fileAction(action).catch(error => notify(error.message, true))
  })

  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey || ocrDialog.open ||
        event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable], video, audio')) return
    const key = event.key.toLowerCase()
    if (key === 'escape' && document.querySelector(':popover-open')) return
    if (event.metaKey && key === 'c' && visibleSource && bridge.copyImage && !window.getSelection()?.toString()) {
      event.preventDefault()
      copyFromKeyboard()
      return
    }
    const command = {
      escape: () => {
        if (alignmentStep) resetAlignment()
        else if (primary.hasSelection() || secondary.hasSelection()) {
          primary.clearSelection()
          secondary.clearSelection()
        } else if (comparison.asset()) comparison.close()
        else return bridge.close()
      },
      arrowleft: () => navigate(-1),
      arrowright: () => navigate(1),
      '+': () => adjustZoom(1.2),
      '=': () => adjustZoom(1.2),
      '-': () => adjustZoom(1 / 1.2),
      '0': () => applyPreset('fit'),
      '1': () => { if (visibleSource) applyPreset('actual') },
      r: rotateImage,
      ' ': comparison.toggleAB,
    }[key]
    const zoomKey = ['+', '=', '-', '0', '1'].includes(key)
    if (!command || (!zoomKey && (event.metaKey || event.ctrlKey || event.shiftKey)) ||
        (key === ' ' && (comparison.mode() !== 'ab' || event.target.closest?.('button'))) ||
        (key.startsWith('arrow') && !(comparison.locked() || current?.count > 1)) ||
        (key === 'r' && !visibleSource) ||
        (zoomKey && !visibleSource && !zoomableDocument())) return
    event.preventDefault()
    void Promise.resolve(command()).catch(error => notify(error.message, true))
  })
  document.addEventListener('viewer-copy-image', copyFromKeyboard)
  window.addEventListener('viewer-copy-image', copyFromKeyboard)
  let receivedState = false
  const unsubscribe = bridge.onState((state) => {
    receivedState = true
    render(state)
  })
  window.addEventListener('pagehide', () => { saveCurrentPosition(); unsubscribe() }, { once: true })
  void bridge.getState().then((state) => {
    if (!receivedState) render(state)
  }).catch(() => {
    if (!receivedState) render({ count: 0, error: '无法读取文件预览。', theme: 'dark' })
  })
}
