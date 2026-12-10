const diffPixelLimit = 12_000_000

export function allowedImageUrl(url) {
  if (typeof url === 'string' && /^pocket-artifact:\/\/(?:cache|viewer-inline)\//.test(url)) return url
}

export async function decodePreviewImage(url) {
  const source = allowedImageUrl(url)
  if (!source) throw new Error('无法读取这张图片。')
  const image = new Image()
  image.crossOrigin = 'anonymous'
  image.src = source
  await image.decode()
  if (!image.naturalWidth || !image.naturalHeight) throw new Error('无法读取这张图片的尺寸。')
  return image
}

export function createImageComparison({ bridge, getCurrent, onMode, onCandidate, notify }) {
  const bar = document.getElementById('viewer-comparison')
  const modes = document.getElementById('viewer-comparison-mode')
  const sync = document.getElementById('viewer-sync-views')
  const syncControl = document.getElementById('viewer-comparison-sync')
  const switcher = document.getElementById('viewer-ab-switch')
  const wipe = document.getElementById('viewer-wipe')
  const wipeControl = document.getElementById('viewer-wipe-control')
  const threshold = document.getElementById('viewer-threshold')
  const thresholdValue = document.getElementById('viewer-threshold-value')
  const thresholdControl = document.getElementById('viewer-threshold-control')
  const status = document.getElementById('viewer-comparison-status')
  const images = document.getElementById('viewer-images')
  const diff = document.getElementById('viewer-difference')
  const differenceContext = diff.getContext('bitmaprenderer')
  const lock = document.getElementById('viewer-lock-baseline')
  const lockWrap = document.getElementById('viewer-lock-baseline-wrap')
  let asset
  let candidate
  let awaiting = 0
  let worker
  let ready = false
  let showB = false
  let thresholdTimer
  let thresholdRevision = 0

  const mode = () => asset ? modes.value : 'single'
  const linked = () => mode() !== 'side' || sync.checked

  function clearDifference() {
    clearTimeout(thresholdTimer)
    worker?.terminate()
    worker = undefined
    ready = false
    diff.hidden = true
    diff.width = diff.height = 1
  }

  function publish() {
    const view = mode()
    bar.hidden = !asset
    syncControl.hidden = view !== 'side'
    switcher.hidden = lockWrap.hidden = view !== 'ab'
    switcher.textContent = showB ? '显示 A' : '显示 B'
    wipeControl.hidden = view !== 'wipe'
    thresholdControl.hidden = view !== 'difference'
    onMode({ view, showB })
  }

  function toggleAB() {
    if (mode() !== 'ab') return false
    showB = !showB
    publish()
    return true
  }

  function close() {
    awaiting += 1
    asset = undefined
    candidate = undefined
    status.textContent = ''
    showB = false
    lock.checked = false
    clearDifference()
    onCandidate(undefined)
    publish()
  }

  async function load(detail, cycle = false) {
    const current = getCurrent()
    if (current?.kind !== 'image' || !Number.isSafeInteger(detail?.index) || detail.index < 0) return
    if (detail.mode ? detail.mode === current.mode && detail.index === (current.sourceIndex ?? current.index)
      : detail.index === current.index) return
    const opening = ++awaiting
    try {
      const result = bridge.libraryOpen && detail.mode
        ? await bridge.libraryOpen({ mode: detail.mode, index: detail.index, key: detail.key, compare: true })
        : await bridge.prepareImage(detail.index)
      if (opening !== awaiting) return
      const url = allowedImageUrl(result?.url)
      if (!url) throw new Error('无法载入选中的对比图片。')
      const image = await decodePreviewImage(url)
      if (opening !== awaiting) return
      if (asset?.url !== url) clearDifference()
      candidate = detail
      asset = { ...result, url,
        width: result.width || image.naturalWidth, height: result.height || image.naturalHeight }
      status.textContent = ''
      if (!cycle) showB = false
      onCandidate(asset, cycle)
      publish()
      if (mode() === 'difference') void startDifference()
    } catch (error) {
      if (opening === awaiting) notify(error.message || '无法读取对比图片。', true)
    }
  }

  function renderThreshold() {
    thresholdValue.value = threshold.value
    if (!worker || !ready || mode() !== 'difference') return
    clearTimeout(thresholdTimer)
    const revision = ++thresholdRevision
    thresholdTimer = setTimeout(() => worker?.postMessage({ type: 'threshold', threshold: Number(threshold.value), revision }), 70)
  }

  async function startDifference() {
    clearDifference()
    const first = getCurrent()
    const second = asset
    if (!first || !second) return
    if (first.width !== second.width || first.height !== second.height) {
      status.textContent = '像素差异要求两图已对齐，且宽高相同。'
      return
    }
    const { width, height } = second
    if (width * height > diffPixelLimit || width > 8192 || height > 8192) {
      status.textContent = '像素差异支持最多 1,200 万像素且各边不超过 8,192 像素的图片。'
      return
    }
    if (!differenceContext) {
      status.textContent = '当前浏览环境无法显示差异图。'
      return
    }
    const building = ++thresholdRevision
    status.textContent = '正在读取两张原图…'
    try {
      const urls = [first.originalSrc || first.src, second.originalUrl || second.url]
      const [a, b] = await Promise.all(urls.map(decodePreviewImage))
      if (building !== thresholdRevision || mode() !== 'difference' || asset !== second) return
      if (a.naturalWidth !== width || b.naturalWidth !== width || a.naturalHeight !== height || b.naturalHeight !== height) {
        status.textContent = '原图尺寸发生变化。请刷新图片后重试。'
        return
      }
      const firstBitmap = await createImageBitmap(a)
      let secondBitmap
      try {
        secondBitmap = await createImageBitmap(b)
        if (building !== thresholdRevision || mode() !== 'difference' || asset !== second) {
          firstBitmap.close()
          secondBitmap.close()
          return
        }
        status.textContent = '正在计算像素差异…'
        worker = new Worker(new URL('./image-difference-worker.js', import.meta.url), { type: 'module' })
        worker.onmessage = ({ data }) => {
          if (data.type === 'ready') {
            ready = true
            renderThreshold()
          } else if (data.type === 'error') {
            clearDifference()
            status.textContent = '无法比较这两张图片。'
          } else if (data.type === 'result') {
            if (data.revision !== thresholdRevision || mode() !== 'difference') {
              data.bitmap.close()
              return
            }
            diff.width = width
            diff.height = height
            differenceContext.transferFromImageBitmap(data.bitmap)
            diff.hidden = false
            const ratio = (100 * data.changed / (width * height)).toFixed(2)
            status.textContent = data.changed.toLocaleString('zh-CN') + ' 个像素超过阈值（' + ratio + '%）'
          }
        }
        worker.onerror = () => {
          clearDifference()
          status.textContent = '无法计算像素差异。'
        }
        worker.postMessage({ type: 'compare', first: firstBitmap, second: secondBitmap, width, height }, [firstBitmap, secondBitmap])
      } catch (error) {
        firstBitmap.close()
        secondBitmap?.close()
        throw error
      }
    } catch {
      if (building === thresholdRevision && mode() === 'difference') status.textContent = '无法读取两张原图的像素。'
    }
  }

  function setMode() {
    status.textContent = ''
    showB = false
    if (mode() === 'difference') void startDifference()
    else clearDifference()
    publish()
  }

  function pick() {
    if (getCurrent()?.kind !== 'image') return
    window.dispatchEvent(new CustomEvent('viewer-pick-comparison'))
  }

  const locked = () => mode() === 'ab' && lock.checked
  async function cycle(step) {
    const state = getCurrent()
    const entries = await bridge.galleryEntries()
    if (state?.revision !== getCurrent()?.revision || !locked()) return
    const candidates = entries.filter(entry => entry.index !== state.index)
    if (!candidates.length) return
    const active = candidate?.mode ? -1 : candidates.findIndex(entry => entry.index === candidate?.index)
    const next = active === -1 ? (step > 0 ? 0 : candidates.length - 1)
      : (active + candidates.length + step) % candidates.length
    await load({ index: candidates[next].index }, true)
  }

  function displayCandidateChanged() {
    if (mode() === 'difference') void startDifference()
  }

  window.addEventListener('viewer-compare-image', (event) => void load(event.detail))
  modes.addEventListener('change', setMode)
  sync.addEventListener('change', publish)
  switcher.addEventListener('click', toggleAB)
  wipe.addEventListener('input', () => images.style.setProperty('--viewer-wipe', wipe.value + '%'))
  threshold.addEventListener('input', renderThreshold)
  document.getElementById('viewer-change-comparison').addEventListener('click', pick)
  document.getElementById('viewer-close-comparison').addEventListener('click', close)

  return { mode, linked, close, pick, toggleAB, locked, cycle, displayCandidateChanged, asset: () => asset, candidate: () => candidate }
}
