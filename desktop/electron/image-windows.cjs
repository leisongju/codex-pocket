const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { artifactScheme } = require('./artifact-store.cjs')

const inlineHost = 'viewer-inline'
const inlineImage = /^data:(image\/(?:png|jpeg|webp|gif|bmp|avif));base64,/i
const maxInlineLength = 16 * 1024 * 1024
const backgrounds = { dark: '#111114', light: '#fbfbfb' }
const fileKinds = new Set(['image', 'markdown', 'html', 'pdf', 'text', 'audio', 'video', 'binary'])
const validSource = (source) => fileKinds.has(source?.kind) && typeof source.path === 'string' &&
  source.path.length > 0 && source.path.length <= (inlineImage.test(source.path) ? maxInlineLength : 8192)
const clamped = (n, low, high) => Math.max(low, Math.min(n, high))

function createImageWindows({ BrowserWindow, ipcMain, screen, preview, documents, actions, viewerSettingsPath, getTheme, sendOwner, icon }) {
  const viewers = new Map()
  const inlineFiles = new Map()
  let useOrder = 0
  let savedBounds = {}
  if (viewerSettingsPath) {
    try { savedBounds = JSON.parse(fs.readFileSync(viewerSettingsPath, 'utf8')) || {} }
    catch { /* Use default placement when no usable positions have been saved. */ }
  }

  function initialBounds(owner, kind, anchor) {
    const parent = owner.window.getBounds()
    const last = savedBounds[kind]
    const hasPosition = last && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(last[key]))
    const hasAnchor = Number.isFinite(anchor?.x) && Number.isFinite(anchor?.y)
    const area = (hasPosition ? screen.getDisplayMatching(last) :
      hasAnchor ? screen.getDisplayNearestPoint({ x: Math.round(anchor.x), y: Math.round(anchor.y) }) :
        screen.getDisplayMatching(parent)).workArea
    const defaultWidth = Math.max(380, Math.min(1040, parent.width * (kind === 'image' ? .58 : .74)))
    const defaultHeight = Math.max(300, Math.min(780, parent.height * .76))
    const width = clamped(Math.round(hasPosition ? last.width : defaultWidth), Math.min(280, area.width), area.width)
    const height = clamped(Math.round(hasPosition ? last.height : defaultHeight), Math.min(200, area.height), area.height)
    const neighbors = [...viewers.values()].filter(item => !item.window.isDestroyed()).map(item => item.window.getBounds())
    const x = clamped(Math.round(hasPosition ? last.x : hasAnchor ? anchor.x + 18 : parent.x + parent.width - width - 24), area.x, area.x + area.width - width)
    const y = clamped(Math.round(hasPosition ? last.y : hasAnchor ? anchor.y - 24 : parent.y + 60), area.y, area.y + area.height - height)
    for (let i = 0; i < 12; i += 1) {
      const dx = x + i * 26 <= area.x + area.width - width ? i * 26 : -i * 26
      const dy = y + i * 26 <= area.y + area.height - height ? i * 26 : -i * 26
      const candidate = { width, height, x: clamped(x + dx, area.x, area.x + area.width - width), y: clamped(y + dy, area.y, area.y + area.height - height) }
      if (!neighbors.some(other => Math.abs(other.x - candidate.x) < 20 && Math.abs(other.y - candidate.y) < 20)) return candidate
    }
    return { width, height, x, y }
  }

  function rememberBounds(viewer) {
    if (!viewerSettingsPath || !viewer.ready || viewer.window.isDestroyed() ||
        viewer.window.isFullScreen() || viewer.window.isMaximized() || viewer.window.isMinimized()) return
    savedBounds = { ...savedBounds, [viewer.placement]: viewer.window.getBounds() }
    const temporary = viewerSettingsPath + '.tmp'
    try {
      fs.writeFileSync(temporary, JSON.stringify(savedBounds), { mode: 0o600 })
      fs.renameSync(temporary, viewerSettingsPath)
    } catch (error) { console.warn('Could not save preview window placement:', error.message) }
  }

  function fileControls(source) {
    return {
      open: !!actions?.open && !inlineImage.test(source.path),
      reveal: !!actions?.reveal && !inlineImage.test(source.path),
      copyPath: !!actions?.copyPath && !inlineImage.test(source.path),
      saveAs: !!actions?.saveAs && !inlineImage.test(source.path),
    }
  }

  function publish(viewer, patch) {
    if (viewer.window.isDestroyed() || viewer.window.webContents.isDestroyed()) return
    const changedTitle = patch.title && patch.title !== viewer.state.title
    viewer.state = { ...viewer.state, ...patch }
    if (changedTitle) viewer.window.setTitle(viewer.state.title)
    if (viewer.ready) viewer.window.webContents.send('image-viewer:changed', viewer.state)
  }

  function dropInline(viewer) {
    if (!viewer.inline) return
    inlineFiles.delete(viewer.inline)
    viewer.inline = undefined
  }

  function releaseGallery(viewer) {
    clearTimeout(viewer.timeout)
    viewer.request = undefined
    dropInline(viewer)
    if (!viewer.sources) sendOwner(viewer.owner, 'image-window:released', viewer.galleryId)
  }

  function fail(viewer, error) {
    publish(viewer, { loading: false, error: error instanceof Error ? error.message : '无法读取文件。' })
  }

  function displaySize(window) {
    const display = screen.getDisplayMatching(window.getBounds())
    // Size the preview for its display once per image. Native resizing needs no new image.
    return { width: display.workArea.width * display.scaleFactor, height: display.workArea.height * display.scaleFactor }
  }

  async function load(viewer, source, revision) {
    try {
      if (!validSource(source)) throw new Error('文件来源无效。')
      viewer.source = source
      if (source.kind !== 'image') {
        const { path: reference } = source
        const title = (source.host ? path.posix : path).basename(reference) || '文件预览'
        publish(viewer, { title, file: source, kind: source.kind, controls: fileControls(source), loading: false })
        return
      }
      const inline = inlineImage.exec(source.path)
      if (inline) {
        if (source.path.length > maxInlineLength) throw new Error('这张会话图片太大，无法预览。')
        const bytes = Buffer.from(source.path.slice(inline[0].length), 'base64')
        if (!bytes.length) throw new Error('图片内容为空。')
        const token = randomUUID()
        dropInline(viewer)
        viewer.inline = token
        inlineFiles.set(token, { bytes, mime: inline[1].toLowerCase() })
        publish(viewer, { title: '会话图片', kind: 'image', src: artifactScheme + '://' + inlineHost + '/' + token, controls: fileControls(source), loading: false })
        return
      }
      const result = await preview.prepare(source, displaySize(viewer.window))
      if (viewer.revision !== revision || viewer.window.isDestroyed()) return
      if (!result.url) throw new Error('图片内容为空。')
      dropInline(viewer)
      publish(viewer, { title: result.name, kind: 'image', src: result.url, originalSrc: result.originalUrl,
        width: result.width, height: result.height, controls: fileControls(source), loading: false })
    } catch (error) {
      if (viewer.revision === revision) fail(viewer, error)
    }
  }

  function select(viewer, index, source = viewer.sources?.[index], count = viewer.state.count) {
    const revision = ++viewer.revision
    clearTimeout(viewer.timeout)
    viewer.request = undefined
    viewer.source = undefined
    publish(viewer, { index, count, revision, kind: source?.kind, file: undefined, controls: undefined,
      src: undefined, originalSrc: undefined, width: undefined, height: undefined, error: undefined, loading: true })
    if (source) {
      void load(viewer, source, revision)
      return
    }
    const requestId = randomUUID()
    viewer.request = { id: requestId, revision }
    viewer.timeout = setTimeout(() => {
      if (viewer.request?.id !== requestId) return
      viewer.request = undefined
      fail(viewer, new Error('无法从会话读取此文件。'))
    }, 5000)
    viewer.timeout.unref()
    sendOwner(viewer.owner, 'image-window:request', { galleryId: viewer.galleryId, requestId, index })
  }

  function open(options, owner, sources) {
    const { galleryId, index, count, source, independent, anchor } = options || {}
    if (typeof galleryId !== 'string' || galleryId.length > 64 || !galleryId ||
        !Number.isSafeInteger(count) || count <= 0 || count > 100000 ||
        !Number.isSafeInteger(index) || index < 0 || index >= count || !validSource(source)) {
      throw new Error('文件列表无效。')
    }
    let viewer = !independent && source.kind === 'image' && [...viewers.values()]
      .filter((item) => item.owner === owner && item.reusable && !item.state.pinned)
      .sort((a, b) => b.order - a.order)[0]
    if (viewer) {
      releaseGallery(viewer)
      viewer.galleryId = galleryId
      viewer.sources = sources
      viewer.order = ++useOrder
      select(viewer, index, source, count)
      if (viewer.window.isMinimized()) viewer.window.restore()
      if (viewer.ready) {
        viewer.window.show()
        viewer.window.focus()
      }
      return
    }

    const theme = getTheme()
    const placement = source.kind === 'image' ? 'image' : 'document'
    const window = new BrowserWindow({
      ...initialBounds(owner, placement, anchor),
      minWidth: 280,
      minHeight: 200,
      show: false,
      autoHideMenuBar: true,
      title: '文件预览',
      backgroundColor: backgrounds[theme],
      ...(icon ? { icon } : {}),
      webPreferences: {
        preload: path.join(__dirname, 'image-viewer-preload.cjs'),
        contextIsolation: true, sandbox: true, plugins: true, nodeIntegration: false, spellcheck: false,
      },
    })
    viewer = {
      owner, window, galleryId, placement, sources, reusable: placement === 'image', order: ++useOrder,
      revision: 0, ready: false, frames: new Set(),
      state: { count, index, title: '文件预览', pinned: Boolean(independent), loading: true, theme },
    }
    const id = window.id
    viewers.set(id, viewer)
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    window.webContents.on('will-frame-navigate', (event) => {
      const allowedView = /^pocket-artifact:\/\/(?:reports|cache)\//.test(event.url)
      const pdfExtension = viewer.state.kind === 'pdf' &&
        /^chrome-extension:\/\/mhjfbmdgcfjbbpaeojofohoefgiehjai\//.test(event.url)
      if (event.isMainFrame || (!allowedView && !pdfExtension)) event.preventDefault()
    })
    window.once('ready-to-show', () => {
      viewer.ready = true
      publish(viewer, {})
      window.show()
    })
    window.on('focus', () => { viewer.order = ++useOrder })
    let savePlacement
    const scheduleSave = () => {
      clearTimeout(savePlacement)
      savePlacement = setTimeout(() => rememberBounds(viewer), 180)
      savePlacement.unref()
    }
    window.on('move', scheduleSave)
    window.on('resize', scheduleSave)
    window.on('close', () => {
      clearTimeout(savePlacement)
      rememberBounds(viewer)
    })
    window.on('closed', () => {
      viewers.delete(id)
      releaseGallery(viewer)
      for (const url of viewer.frames) documents?.releaseReportFrame(url)
    })
    select(viewer, index, source)
    return window.loadFile(path.join(__dirname, '../dist/image-viewer.html')).catch((error) => {
      if (!window.isDestroyed()) window.close()
      throw error
    })
  }

  function provideSource({ galleryId, requestId, source } = {}, owner) {
    const viewer = [...viewers.values()].find((item) =>
      item.owner === owner && item.galleryId === galleryId && item.request?.id === requestId)
    if (!viewer) return
    const { revision } = viewer.request
    viewer.request = undefined
    clearTimeout(viewer.timeout)
    void load(viewer, source, revision)
  }

  function viewerHandler(channel, handler) {
    ipcMain.handle(channel, (event, value) => {
      const window = BrowserWindow.fromWebContents(event.sender)
      const viewer = viewers.get(window?.id)
      if (!viewer || event.sender !== viewer.window.webContents || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('Unknown preview window.')
      }
      return handler(viewer, value)
    })
  }

  viewerHandler('image-viewer:state', (viewer) => viewer.state)
  viewerHandler('image-viewer:navigate', (viewer, step) => {
    if ((step !== 1 && step !== -1) || viewer.state.count < 2) return
    const { count, index } = viewer.state
    select(viewer, (index + count + step) % count)
  })
  viewerHandler('image-viewer:pin', (viewer) => publish(viewer, { pinned: !viewer.state.pinned }))
  viewerHandler('image-viewer:close', (viewer) => viewer.window.close())

  function scopedSource(viewer, requested = viewer.source) {
    const current = viewer.source
    if (!current || !validSource(requested)) throw new Error('当前预览文件已切换，请重试。')
    return { kind: requested.kind, path: requested.path, cwd: requested.cwd, id: current.id, host: current.host, cacheHost: current.cacheHost }
  }

  viewerHandler('image-viewer:action', (viewer, { name, source } = {}) => {
    if (!['open', 'reveal', 'copyPath', 'saveAs'].includes(name) || typeof actions?.[name] !== 'function') return
    const target = scopedSource(viewer, source)
    if (!inlineImage.test(target.path)) return actions[name](target, viewer.window)
  })
  viewerHandler('image-viewer:prepare', (viewer, source) => documents.prepare(scopedSource(viewer, source)))
  viewerHandler('image-viewer:prefetch', (viewer, list) => {
    if (!Array.isArray(list)) throw new Error('文件列表无效。')
    return documents.prefetch(list.map(source => scopedSource(viewer, source)))
  })
  viewerHandler('image-viewer:stage-report', (viewer, markup) => {
    const url = documents.stageReportFrame(markup)
    viewer.frames.add(url)
    return url
  })
  viewerHandler('image-viewer:release-report', (viewer, url) => {
    if (viewer.frames.delete(url)) documents.releaseReportFrame(url)
  })
  viewerHandler('image-viewer:copy-text', (_viewer, value) => {
    if (typeof value === 'string' && value.length <= 4 * 1024 * 1024) return actions?.copyText?.(value)
  })
  viewerHandler('image-viewer:external-link', (_viewer, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) return actions?.openLink?.(url)
  })
  viewerHandler('image-viewer:related', (viewer, { source, gallery, options } = {}) => {
    const target = scopedSource(viewer, source)
    const matches = (item) => item.path === target.path && item.cwd === target.cwd
    const entries = Array.isArray(gallery) ? gallery.filter(validSource).map(item => scopedSource(viewer, item)) : []
    const prior = entries.findIndex(matches)
    const sources = prior < 0 ? [...entries, target] : entries
    return open({
      galleryId: randomUUID(), count: sources.length, index: prior < 0 ? sources.length - 1 : prior,
      source: target, independent: true, anchor: options?.anchor,
    }, viewer.owner, sources)
  })

  function serveInline(request) {
    const file = inlineFiles.get(new URL(request.url).pathname.slice(1))
    if (!file) return new Response(null, { status: 404 })
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
    return new Response(request.method === 'HEAD' ? null : file.bytes, {
      headers: { 'Content-Type': file.mime, 'Content-Length': String(file.bytes.length), 'X-Content-Type-Options': 'nosniff' },
    })
  }

  return {
    open, provideSource, serveInline,
    isInlineRequest: (request) => new URL(request.url).hostname === inlineHost,
    closeFocused(window) {
      const viewer = viewers.get(window?.id)
      if (!viewer) return false
      viewer.window.close()
      return true
    },
    closeOwner(owner) {
      for (const viewer of viewers.values()) {
        if (viewer.owner === owner) viewer.window.close()
      }
    },
    updateTheme() {
      const theme = getTheme()
      for (const viewer of viewers.values()) {
        viewer.window.setBackgroundColor(backgrounds[theme])
        publish(viewer, { theme })
      }
    },
  }
}

module.exports = { createImageWindows }
