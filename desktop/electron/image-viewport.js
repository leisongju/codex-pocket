const clamp = (value, low, high) => Math.max(low, Math.min(value, high))
export const defaultImageView = Object.freeze({ mode: 'fit', scale: 1, x: .5, y: .5, rotation: 0 })

function panCenter(position, imageSize, viewportSize) {
  const edge = Math.abs(imageSize - viewportSize) / 2
  // Tightly fitted images still need room to move along both axes.
  const travel = Math.max(edge, Math.min(imageSize, viewportSize) / 4) / imageSize
  return clamp(position, .5 - travel, .5 + travel)
}

// View centres are fractions of the oriented image, independent of viewport size and image resolution.
export function imageGeometry(width, height, viewportWidth, viewportHeight, state) {
  if (!width || !height || !viewportWidth || !viewportHeight) return
  const turned = state.rotation % 180 !== 0
  const orientedWidth = turned ? height : width
  const orientedHeight = turned ? width : height
  const fitWidth = Math.max(1, viewportWidth - 20) / orientedWidth
  const fitHeight = Math.max(1, viewportHeight - 20) / orientedHeight
  let scale = state.scale
  if (state.mode === 'fit') scale = Math.min(1, fitWidth, fitHeight)
  if (state.mode === 'fill') scale = Math.max(fitWidth, fitHeight)
  if (state.mode === 'width') scale = fitWidth
  if (state.mode === 'actual') scale = 1

  const displayWidth = orientedWidth * scale
  const displayHeight = orientedHeight * scale
  const x = panCenter(state.x, displayWidth, viewportWidth)
  const y = panCenter(state.y, displayHeight, viewportHeight)
  return {
    width, height, displayWidth, displayHeight, scale, x, y,
    left: viewportWidth / 2 - x * displayWidth,
    top: viewportHeight / 2 - y * displayHeight,
  }
}

export function sourceRect(rect, geometry, rotation) {
  const { left, top, displayWidth, displayHeight, width, height } = geometry
  const inverse = (x, y) => {
    const a = clamp((x - left) / displayWidth, 0, 1)
    const b = clamp((y - top) / displayHeight, 0, 1)
    if (rotation === 90) return [b, 1 - a]
    if (rotation === 180) return [1 - a, 1 - b]
    if (rotation === 270) return [1 - b, a]
    return [a, b]
  }
  const [x1, y1] = inverse(rect.x, rect.y)
  const [x2, y2] = inverse(rect.x + rect.width, rect.y + rect.height)
  const x = Math.floor(Math.min(x1, x2) * width)
  const y = Math.floor(Math.min(y1, y2) * height)
  return {
    x, y, width: Math.ceil(Math.max(x1, x2) * width) - x, height: Math.ceil(Math.max(y1, y2) * height) - y,
  }
}

export function makeImageViewport(element, picture, { onChange, onFocus, onSelection, onDoubleClick } = {}) {
  const minimap = element.querySelector('.viewer-minimap')
  const mapImage = minimap.querySelector('img')
  const mapArea = minimap.querySelector('span')
  const selector = element.querySelector('.viewer-selection')
  let asset
  let state = { ...defaultImageView }
  let raf
  let selection
  let interaction

  function geometry() {
    return imageGeometry(asset?.width || picture.naturalWidth, asset?.height || picture.naturalHeight,
      element.clientWidth, element.clientHeight, state)
  }

  function draw() {
    raf = undefined
    const box = asset && geometry()
    if (!box) {
      minimap.hidden = true
      element.classList.remove('can-pan')
      return
    }
    const scale = box.scale
    picture.style.width = box.width * scale + 'px'
    picture.style.height = box.height * scale + 'px'
    picture.style.left = box.left + box.displayWidth / 2 + 'px'
    picture.style.top = box.top + box.displayHeight / 2 + 'px'
    picture.style.transform = 'translate(-50%, -50%) rotate(' + state.rotation + 'deg)'
    element.classList.add('can-pan')
    const left = Math.max(0, -box.left / box.displayWidth)
    const top = Math.max(0, -box.top / box.displayHeight)
    const right = Math.min(1, (element.clientWidth - box.left) / box.displayWidth)
    const bottom = Math.min(1, (element.clientHeight - box.top) / box.displayHeight)
    const cropped = box.displayWidth * (1 - right + left) > .5 ||
      box.displayHeight * (1 - bottom + top) > .5
    minimap.hidden = !!selection || !cropped
    if (!minimap.hidden) {
      const mapScale = Math.min(136 / box.displayWidth, 98 / box.displayHeight)
      const w = Math.max(1, Math.round(box.displayWidth * mapScale))
      const h = Math.max(1, Math.round(box.displayHeight * mapScale))
      minimap.style.width = w + 'px'
      minimap.style.height = h + 'px'
      mapImage.style.width = box.width * scale * mapScale + 'px'
      mapImage.style.height = box.height * scale * mapScale + 'px'
      mapImage.style.transform = picture.style.transform
      mapArea.style.left = left * 100 + '%'
      mapArea.style.top = top * 100 + '%'
      mapArea.style.width = (right - left) * 100 + '%'
      mapArea.style.height = (bottom - top) * 100 + '%'
    }
  }

  function schedule() {
    if (raf === undefined) raf = requestAnimationFrame(draw)
  }

  function snapshot() {
    const box = geometry()
    return box ? { ...state, x: box.x, y: box.y } : { ...state }
  }

  function update(patch, emit = true) {
    state = { ...state, ...patch }
    schedule()
    if (emit) onChange?.(snapshot())
  }

  function setAsset(value) {
    asset = value
    if (value?.thumbnail && mapImage.getAttribute('src') !== value.thumbnail) mapImage.src = value.thumbnail
    if (!value) mapImage.removeAttribute('src')
    schedule()
  }

  function point(event) {
    const rect = element.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  function zoomTo(scale, target) {
    const box = geometry()
    if (!asset || !box || !Number.isFinite(scale) || scale <= 0) return
    scale = clamp(scale, .0025, 16)
    const x = target ? target.x - element.clientWidth / 2 : 0
    const y = target ? target.y - element.clientHeight / 2 : 0
    const ratio = box.scale / scale
    update({ mode: 'exact', scale,
      x: box.x + x * (1 - ratio) / box.displayWidth,
      y: box.y + y * (1 - ratio) / box.displayHeight })
  }

  function clearSelection() {
    selection = undefined
    selector.hidden = true
    element.classList.remove('selecting')
    schedule()
  }

  function selectRegion(mode) {
    if (!asset) return false
    selection = mode
    element.classList.add('selecting')
    schedule()
    return true
  }

  function fitRegion(rect) {
    const box = geometry()
    if (!box) return
    const left = Math.max(0, box.left, rect.x)
    const top = Math.max(0, box.top, rect.y)
    const right = Math.min(element.clientWidth, box.left + box.displayWidth, rect.x + rect.width)
    const bottom = Math.min(element.clientHeight, box.top + box.displayHeight, rect.y + rect.height)
    const width = right - left
    const height = bottom - top
    if (width < 5 || height < 5) return
    const factor = Math.min((element.clientWidth - 20) / width, (element.clientHeight - 20) / height)
    update({ mode: 'exact', scale: clamp(box.scale * factor, .0025, 16),
      x: ((left + right) / 2 - box.left) / box.displayWidth,
      y: ((top + bottom) / 2 - box.top) / box.displayHeight })
  }

  function updateSelection(active, target) {
    const x = Math.min(active.start.x, target.x)
    const y = Math.min(active.start.y, target.y)
    const width = Math.abs(active.start.x - target.x)
    const height = Math.abs(active.start.y - target.y)
    Object.assign(selector.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px' })
    return { x, y, width, height }
  }

  function moveMinimap(event) {
    const rect = minimap.getBoundingClientRect()
    update({ x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((event.clientY - rect.top) / rect.height, 0, 1) })
  }

  new ResizeObserver(() => { schedule(); onChange?.(snapshot(), true) }).observe(element)
  minimap.addEventListener('pointerdown', event => {
    if (event.button !== 0) return
    event.stopPropagation()
    onFocus?.()
    minimap.setPointerCapture(event.pointerId)
    moveMinimap(event)
  })
  minimap.addEventListener('pointermove', event => {
    if (minimap.hasPointerCapture(event.pointerId)) moveMinimap(event)
  })
  minimap.addEventListener('keydown', event => {
    const delta = { ArrowUp: [0, -.1], ArrowDown: [0, .1], ArrowLeft: [-.1, 0], ArrowRight: [.1, 0] }[event.key]
    if (!delta) return
    event.preventDefault()
    event.stopPropagation()
    onFocus?.()
    const now = snapshot()
    update({ x: clamp(now.x + delta[0], 0, 1), y: clamp(now.y + delta[1], 0, 1) })
  })

  element.addEventListener('wheel', event => {
    const box = geometry()
    if (!asset || !box || !event.deltaY) return
    event.preventDefault()
    onFocus?.()
    // Chromium delivers trackpad pinch as a Ctrl+wheel gesture.
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
    zoomTo(box.scale * Math.exp(clamp(-delta * (event.ctrlKey ? .014 : .004), -.25, .25)), point(event))
  }, { passive: false })
  element.addEventListener('dblclick', event => {
    if (asset && event.button === 0 && !event.target.closest('.viewer-minimap') && !selection) onDoubleClick?.()
  })
  element.addEventListener('pointerdown', event => {
    const box = geometry()
    if (!asset || !box || event.button !== 0) return
    onFocus?.()
    interaction = { id: event.pointerId, start: point(event), selection }
    element.setPointerCapture(event.pointerId)
    if (selection) {
      selector.hidden = false
      updateSelection(interaction, interaction.start)
    } else element.classList.add('panning')
  })
  element.addEventListener('pointermove', event => {
    const box = geometry()
    if (!box || interaction?.id !== event.pointerId) return
    const target = point(event)
    if (interaction.selection) updateSelection(interaction, target)
    else {
      const { start } = interaction
      interaction.start = target
      update({ x: box.x - (target.x - start.x) / box.displayWidth,
        y: box.y - (target.y - start.y) / box.displayHeight })
    }
  })
  element.addEventListener('pointerup', event => {
    const box = geometry()
    if (!box || interaction?.id !== event.pointerId || !interaction.selection) return
    const rect = updateSelection(interaction, point(event))
    const mode = interaction.selection
    clearSelection()
    if (rect.width < 5 || rect.height < 5) return
    if (mode === 'zoom') fitRegion(rect)
    else {
      const pixels = sourceRect(rect, box, state.rotation)
      if (pixels.width > 0 && pixels.height > 0) onSelection?.(mode, pixels)
    }
  })
  element.addEventListener('lostpointercapture', () => {
    interaction = undefined
    element.classList.remove('panning')
    selector.hidden = true
  })

  return { setAsset, update, snapshot, geometry, selectRegion, clearSelection, schedule, zoomTo,
    hasSelection: () => !!selection,
    applyPreset: (mode) => update({ mode, scale: 1, x: .5, y: .5 }),
    rotate: () => update({ rotation: (state.rotation + 90) % 360, x: .5, y: .5 }),
  }
}
