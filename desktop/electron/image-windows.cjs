const { randomUUID } = require('node:crypto')
const path = require('node:path')
const { artifactScheme } = require('./artifact-store.cjs')

const inlineHost = 'viewer-inline'
const inlineImage = /^data:(image\/(?:png|jpeg|webp|gif|bmp));base64,/i
const maxInlineLength = 16 * 1024 * 1024
const backgrounds = { dark: '#101012', light: '#f6f6f8' }

function createImageWindows({ BrowserWindow, ipcMain, screen, preview, getTheme, sendOwner, icon }) {
  const viewers = new Map()
  const inlineFiles = new Map()
  let useOrder = 0

  function initialBounds(owner) {
    const parent = owner.window.getBounds()
    const area = screen.getDisplayMatching(parent).workArea
    const siblings = [...viewers.values()].filter((item) => item.owner === owner).length
    const offset = siblings % 6 * 26
    const width = Math.min(720, Math.max(360, Math.round(parent.width * .55)), area.width)
    const height = Math.min(580, Math.max(300, Math.round(parent.height * .64)), area.height)
    return {
      width, height,
      x: Math.max(area.x, Math.min(area.x + area.width - width, parent.x + parent.width - width - 25 - offset)),
      y: Math.max(area.y, Math.min(area.y + area.height - height, parent.y + 60 + offset)),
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
    sendOwner(viewer.owner, 'image-window:released', viewer.galleryId)
  }

  function fail(viewer, error) {
    publish(viewer, { loading: false, error: error instanceof Error ? error.message : '无法读取图片。' })
  }

  function displaySize(window) {
    const display = screen.getDisplayMatching(window.getBounds())
    // Size the preview for its display once per image. Native resizing needs no new image.
    return { width: display.workArea.width * display.scaleFactor, height: display.workArea.height * display.scaleFactor }
  }

  async function load(viewer, source, revision) {
    try {
      if (source?.kind !== 'image' || typeof source.path !== 'string') throw new Error('图片来源无效。')
      const inline = inlineImage.exec(source.path)
      if (inline) {
        if (source.path.length > maxInlineLength) throw new Error('这张会话图片太大，无法预览。')
        const bytes = Buffer.from(source.path.slice(inline[0].length), 'base64')
        if (!bytes.length) throw new Error('图片内容为空。')
        const token = randomUUID()
        dropInline(viewer)
        viewer.inline = token
        inlineFiles.set(token, { bytes, mime: inline[1].toLowerCase() })
        publish(viewer, { title: '会话图片', src: artifactScheme + '://' + inlineHost + '/' + token, loading: false })
        return
      }
      const result = await preview.prepare(source, displaySize(viewer.window))
      if (viewer.revision !== revision || viewer.window.isDestroyed()) return
      if (!result.url) throw new Error('图片内容为空。')
      dropInline(viewer)
      publish(viewer, { title: result.name, src: result.url, loading: false })
    } catch (error) {
      if (viewer.revision === revision) fail(viewer, error)
    }
  }

  function select(viewer, index, source, count = viewer.state.count) {
    const revision = ++viewer.revision
    clearTimeout(viewer.timeout)
    viewer.request = undefined
    publish(viewer, { index, count, src: undefined, error: undefined, loading: true })
    if (source) {
      void load(viewer, source, revision)
      return
    }
    const requestId = randomUUID()
    viewer.request = { id: requestId, revision }
    viewer.timeout = setTimeout(() => {
      if (viewer.request?.id !== requestId) return
      viewer.request = undefined
      fail(viewer, new Error('无法从会话读取此图片。'))
    }, 5000)
    viewer.timeout.unref()
    sendOwner(viewer.owner, 'image-window:request', { galleryId: viewer.galleryId, requestId, index })
  }

  function open(options, owner) {
    const { galleryId, index, count, source } = options || {}
    if (typeof galleryId !== 'string' || galleryId.length > 64 || !galleryId ||
        !Number.isSafeInteger(count) || count <= 0 || count > 100000 ||
        !Number.isSafeInteger(index) || index < 0 || index >= count || source?.kind !== 'image') {
      throw new Error('图片列表无效。')
    }
    let viewer = [...viewers.values()].filter((item) => item.owner === owner && !item.state.pinned)
      .sort((a, b) => b.order - a.order)[0]
    if (viewer) {
      releaseGallery(viewer)
      viewer.galleryId = galleryId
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
    const window = new BrowserWindow({
      ...initialBounds(owner),
      minWidth: 280,
      minHeight: 200,
      show: false,
      autoHideMenuBar: true,
      title: '图片预览',
      backgroundColor: backgrounds[theme],
      ...(icon ? { icon } : {}),
      webPreferences: {
        preload: path.join(__dirname, 'image-viewer-preload.cjs'),
        contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
      },
    })
    viewer = {
      owner, window, galleryId, order: ++useOrder, revision: 0, ready: false,
      state: { count, index, title: '图片预览', pinned: false, loading: true, theme },
    }
    const id = window.id
    viewers.set(id, viewer)
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    window.once('ready-to-show', () => {
      viewer.ready = true
      publish(viewer, {})
      window.show()
    })
    window.on('focus', () => { viewer.order = ++useOrder })
    window.on('closed', () => {
      viewers.delete(id)
      releaseGallery(viewer)
    })
    select(viewer, index, source)
    return window.loadFile(path.join(__dirname, 'image-viewer.html')).catch((error) => {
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
        throw new Error('Unknown image window.')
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
