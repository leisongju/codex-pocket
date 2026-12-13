const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { artifactScheme } = require('./artifact-store.cjs')
const { sourceKey } = require('./viewer-library.cjs')

const inlineHost = 'viewer-inline'
const inlineImage = /^data:(image\/(?:png|jpeg|webp|gif|bmp|avif));base64,/i
const maxInlineLength = 16 * 1024 * 1024
const backgrounds = { dark: '#111114', light: '#fbfbfb' }
const fileKinds = new Set(['image', 'markdown', 'html', 'pdf', 'text', 'audio', 'video', 'binary'])
const validSource = (source) => fileKinds.has(source?.kind) && typeof source.path === 'string' &&
  source.path.length > 0 && source.path.length <= (inlineImage.test(source.path) ? maxInlineLength : 8192)
const clamped = (n, low, high) => Math.max(low, Math.min(n, high))

function createImageWindows({ BrowserWindow, ipcMain, screen, preview, documents, actions, library, viewerSettingsPath, getTheme, sendOwner, icon }) {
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
      openWith: !!actions?.openWith && !inlineImage.test(source.path),
      info: true,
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
    for (const token of viewer.extraInline.values()) inlineFiles.delete(token)
    viewer.extraInline.clear()
    for (const request of viewer.lookups.values()) request.finish(undefined)
    viewer.lookups.clear()
    if (viewer.ownerGallery) sendOwner(viewer.owner, 'image-window:released', viewer.galleryId)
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
      const viewKey = sourceKey(source)
      publish(viewer, { viewKey, controls: fileControls(source) })
      try { library?.recordRecent(source, viewer.context) } catch { /* History should never block viewing. */ }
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

  function select(viewer, sourceIndex, source = viewer.sources[sourceIndex], retainView = false, bookmark) {
    const kind = source?.kind || viewer.navigation?.kind || 'image'
    if (viewer.navigation?.sources !== viewer.sources || viewer.navigation.kind !== kind) {
      const indexes = []
      viewer.sources.forEach((entry, index) => {
        // A missing entry is an inline chat image supplied lazily by the owner.
        if ((entry?.kind || 'image') === kind && (!viewer.filtered || viewer.filtered.has(index))) indexes.push(index)
      })
      viewer.navigation = { sources: viewer.sources, kind, indexes, id: randomUUID() }
    }
    const { indexes, id: navigationId } = viewer.navigation
    const revision = ++viewer.revision
    clearTimeout(viewer.timeout)
    viewer.request = undefined
    viewer.dragFile = undefined
    viewer.source = undefined
    publish(viewer, { index: indexes.indexOf(sourceIndex), count: indexes.length, navigationId, sourceIndex,
      revision, retainView, bookmark, filteredCount: viewer.filtered?.size, viewKey: undefined, kind, file: undefined, controls: undefined,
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
    sendOwner(viewer.owner, 'image-window:request', { galleryId: viewer.galleryId, requestId, index: sourceIndex })
  }

  function open(options, owner, ownSources) {
    const { galleryId, index, count, source, independent, anchor, context, bookmark } = options || {}
    if (typeof galleryId !== 'string' || galleryId.length > 64 || !galleryId ||
        !Number.isSafeInteger(count) || count <= 0 || count > 100000 ||
        !Number.isSafeInteger(index) || index < 0 || index >= count || !validSource(source)) {
      throw new Error('文件列表无效。')
    }
    const supplied = ownSources || options.sources
    const sources = Array.from({ length: count }, (_, at) => at === index ? source
      : validSource(supplied?.[at]) ? supplied[at] : undefined)
    let viewer = !independent && source.kind === 'image' && [...viewers.values()]
      .filter((item) => item.owner === owner && item.reusable && !item.state.pinned)
      .sort((a, b) => b.order - a.order)[0]
    if (viewer) {
      releaseGallery(viewer)
      viewer.galleryId = galleryId
      viewer.sources = sources
      viewer.chatSources = sources
      viewer.ownerGallery = !ownSources
      viewer.mode = 'chat'
    viewer.filtered = undefined
      viewer.context = context
      viewer.chatContext = context
      viewer.libraryRows = new Map()
      viewer.recentContexts = undefined
      viewer.admitted.clear()
      viewer.directory = undefined
      viewer.order = ++useOrder
      publish(viewer, { galleryId, mode: 'chat' })
      select(viewer, index, source, false, bookmark)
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
      owner, window, galleryId, placement, sources, chatSources: sources, ownerGallery: !ownSources,
      mode: 'chat', context, chatContext: context, libraryRows: new Map(), lookups: new Map(), extraInline: new Map(), admitted: new Map(),
      reusable: placement === 'image', order: ++useOrder,
      revision: 0, ready: false, frames: new Set(),
      state: { galleryId, count, index, title: '文件预览', pinned: Boolean(independent), onTop: false, loading: true, theme, mode: 'chat' },
    }
    const id = window.id
    viewers.set(id, viewer)
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('before-input-event', (event, input) => {
      if (viewer.state.kind !== 'image' || input.type !== 'keyDown' || !(input.meta || input.control) ||
          input.key.toLowerCase() !== 'c' || input.shift || input.alt) return
      event.preventDefault()
      if (!input.isAutoRepeat) window.webContents.send('image-viewer:copy-command')
    })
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
    select(viewer, index, source, false, bookmark)
    return window.loadFile(path.join(__dirname, '../dist/image-viewer.html')).catch((error) => {
      if (!window.isDestroyed()) window.close()
      throw error
    })
  }

  function provideSource({ galleryId, requestId, source } = {}, owner) {
    const viewer = [...viewers.values()].find((item) =>
      item.owner === owner && item.galleryId === galleryId && (item.request?.id === requestId || item.lookups.has(requestId)))
    if (!viewer) return
    const image = validSource(source) && source.kind === 'image' ? source : undefined
    if (viewer.lookups.has(requestId)) {
      viewer.lookups.get(requestId).finish(image)
      return
    }
    const { revision } = viewer.request
    if (image && viewer.mode === 'chat') viewer.sources[viewer.state.sourceIndex] = image
    viewer.request = undefined
    clearTimeout(viewer.timeout)
    void load(viewer, image, revision)
  }

  function eventViewer(event) {
    const window = BrowserWindow.fromWebContents(event.sender)
    const viewer = viewers.get(window?.id)
    if (viewer && event.sender === viewer.window.webContents && event.senderFrame === event.sender.mainFrame) return viewer
  }

  function viewerHandler(channel, handler) {
    ipcMain.handle(channel, (event, value) => {
      const viewer = eventViewer(event)
      if (!viewer) throw new Error('Unknown preview window.')
      return handler(viewer, value)
    })
  }

  viewerHandler('image-viewer:state', (viewer) => viewer.state)
  viewerHandler('image-viewer:navigate', (viewer, step) => {
    if ((step !== 1 && step !== -1) || viewer.state.count < 2) return
    const { count, index } = viewer.state
    const next = viewer.navigation.indexes[(index + count + step) % count]
    if (viewer.mode === 'recent') viewer.context = viewer.recentContexts?.[next]
    select(viewer, next)
  })
  viewerHandler('image-viewer:pin', (viewer) => publish(viewer, { pinned: !viewer.state.pinned }))
  viewerHandler('image-viewer:on-top', (viewer) => {
    viewer.window.setAlwaysOnTop(!viewer.state.onTop, 'floating')
    publish(viewer, { onTop: viewer.window.isAlwaysOnTop() })
  })
  viewerHandler('image-viewer:close', (viewer) => viewer.window.close())

  function scopedSource(viewer, requested = viewer.source) {
    const current = viewer.source
    if (!current || !validSource(requested)) throw new Error('当前预览文件已切换，请重试。')
    return viewer.admitted.get(sourceKey(requested)) ||
      { kind: requested.kind, path: requested.path, cwd: requested.cwd, id: current.id, host: current.host, cacheHost: current.cacheHost }
  }

  viewerHandler('image-viewer:action', (viewer, { name, source } = {}) => {
    if (!['open', 'openWith', 'reveal', 'copyPath', 'saveAs'].includes(name) || typeof actions?.[name] !== 'function') return
    const target = scopedSource(viewer, source)
    if (name === 'open' && target.kind === 'html' && source?.browserReport) {
      return actions.open({ ...target, browserReport: source.browserReport }, viewer.window)
    }
    if (!inlineImage.test(target.path)) return actions[name](target, viewer.window)
  })
  viewerHandler('image-viewer:bookmark', (viewer, { source, bookmark } = {}) =>
    library?.bookmarkFor?.(scopedSource(viewer, source), bookmark))
  viewerHandler('image-viewer:prepare', (viewer, source) => documents.prepare({ ...scopedSource(viewer, source), refresh: source?.refresh === true }))
  viewerHandler('image-viewer:inline-image', (viewer, source) => documents.prepareInlineImage(scopedSource(viewer, source)))
  viewerHandler('image-viewer:refresh-markdown', (viewer, { source, knownRevision } = {}) =>
    documents.refreshMarkdown({ source: scopedSource(viewer, source), knownRevision }))
  viewerHandler('image-viewer:prefetch', (viewer, list) => {
    if (!Array.isArray(list)) throw new Error('文件列表无效。')
    return documents.prefetch(list.map(source => scopedSource(viewer, source)))
  })
  viewerHandler('image-viewer:stage-report', (viewer, options) => {
    const url = documents.stageReportFrame({ ...options, source: scopedSource(viewer, options.source) })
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
      source: target, independent: true, anchor: options?.anchor, context: viewer.context,
    }, viewer.owner, sources)
  })

  function gallerySource(viewer, index, mode) {
    if (mode !== 'chat' || viewer.chatSources[index] || !viewer.ownerGallery) return Promise.resolve(
      (mode === 'chat' ? viewer.chatSources : viewer.sources)[index])
    const requestId = randomUUID()
    return new Promise(resolve => {
      const finish = (source) => {
        clearTimeout(timeout)
        viewer.lookups.delete(requestId)
        resolve(source)
      }
      const timeout = setTimeout(() => finish(undefined), 5000)
      timeout.unref()
      viewer.lookups.set(requestId, { finish })
      sendOwner(viewer.owner, 'image-window:request', { galleryId: viewer.galleryId, requestId, index })
    })
  }

  function entryKey(source, index) {
    if (!source || inlineImage.test(source.path)) return 'inline:' + index
    try { return sourceKey(source) } catch { return 'file:' + index }
  }

  function galleryRow(source, index) {
    const name = !source || inlineImage.test(source.path) ? '会话图片 ' + (index + 1)
      : source.name || (source.host ? path.posix : path).basename(source.path)
    return { index, key: entryKey(source, index), name, kind: source?.kind || 'image', source,
      fileSize: source?.size, modifiedAt: source?.modifiedAt }
  }

  function galleryRows(sources) {
    return sources.map(galleryRow)
  }

  async function prepareComparison(viewer, source) {
    if (viewer.navigation.kind !== 'image' || !validSource(source) || source.kind !== 'image') throw new Error('请选择可比较的图片。')
    const inline = inlineImage.exec(source.path)
    if (!inline) return preview.prepare(source, displaySize(viewer.window))
    const key = sourceKey(source)
    if (!viewer.extraInline.has(key)) {
      while (viewer.extraInline.size >= 3) {
        const [old, token] = viewer.extraInline.entries().next().value
        inlineFiles.delete(token)
        viewer.extraInline.delete(old)
      }
      const token = randomUUID()
      viewer.extraInline.set(key, token)
      inlineFiles.set(token, { bytes: Buffer.from(source.path.slice(inline[0].length), 'base64'), mime: inline[1].toLowerCase() })
    }
    return { name: '会话图片', url: artifactScheme + '://' + inlineHost + '/' + viewer.extraInline.get(key) }
  }

  const publicRow = ({ source: _source, bookmark: _bookmark, ...rest }) => rest
  viewerHandler('image-viewer:gallery-entries', viewer => viewer.navigation.indexes.map((sourceIndex, index) =>
    publicRow({ ...galleryRow(viewer.sources[sourceIndex], sourceIndex), index })))
  viewerHandler('image-viewer:prepare-image', async (viewer, index) => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= viewer.navigation.indexes.length) throw new Error('请选择列表中的图片。')
    return prepareComparison(viewer, await gallerySource(viewer, viewer.navigation.indexes[index], viewer.mode))
  })
  viewerHandler('image-viewer:library-page', async (viewer, { mode = 'chat', offset = 0, limit = 60, sort, query, imagesOnly, refresh } = {}) => {
    const revision = viewer.revision
    const pageOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
    const pageLimit = Number.isSafeInteger(limit) ? clamped(limit, 1, 100) : 60
    let rows
    let title
    let truncated = false
    if (mode === 'navigation') {
      const { indexes } = viewer.navigation
      return {
        entries: indexes.slice(pageOffset, pageOffset + pageLimit).map(index => publicRow(galleryRow(viewer.sources[index], index))),
        total: indexes.length,
        currentIndex: viewer.state.sourceIndex,
      }
    } else if (mode === 'recent') {
      rows = library.listRecent().map(({ source, openedAt, context, bookmark }, index) => ({
        ...galleryRows([source])[0], index, key: entryKey(source, index), openedAt, context,
      ...(bookmark ? { bookmark, bookmarked: true } : {}),
      }))
      title = '最近打开'
    } else if (mode === 'directory') {
      if (!viewer.source) throw new Error('当前文件尚未打开。')
      const source = viewer.source
      const directoryKey = JSON.stringify([source.host, source.cacheHost, source.id, path.posix.dirname(source.path), source.cwd, sort])
      if (refresh || viewer.directory?.key !== directoryKey) {
        viewer.directory = { key: directoryKey, request: library.listDirectory(source, sort).catch(error => {
          if (viewer.directory?.key === directoryKey) viewer.directory = undefined
          throw error
        }) }
      }
      const directory = await viewer.directory.request
      if (viewer.revision !== revision) throw new Error('文件已切换，请重新打开目录。')
      rows = galleryRows(directory.entries)
      title = directory.directory
      truncated = directory.truncated
    } else if (mode === 'chat') {
      rows = galleryRows(viewer.chatSources)
      title = viewer.chatContext?.chatTitle || '当前文件列表'
    } else throw new Error('未知文件列表。')
    viewer.libraryRows.set(mode, rows)
    const needle = typeof query === 'string' ? query.slice(0, 500).trim().toLocaleLowerCase() : ''
    const filtered = rows.filter(row => (!imagesOnly || row.kind === 'image') && (!needle || row.name.toLocaleLowerCase().includes(needle)))
    const active = viewer.source && entryKey(viewer.source, viewer.state.sourceIndex)
    return { entries: filtered.slice(pageOffset, pageOffset + pageLimit).map(publicRow), total: filtered.length,
      title, truncated, currentIndex: rows.find(row => row.key === active)?.index }
  })

  function libraryRow(viewer, mode, index, key) {
    const row = mode === 'navigation'
      ? viewer.navigation.indexes.includes(index) && galleryRow(viewer.sources[index], index)
      : viewer.libraryRows.get(mode)?.[index]
    if (!row || row.key !== key) throw new Error('文件列表已更新，请重新选择。')
    return row
  }

  viewerHandler('image-viewer:library-open', async (viewer, { mode, index, key, compare, filter, restore } = {}) => {
    const revision = viewer.revision
    const rows = viewer.libraryRows.get(mode)
    const row = libraryRow(viewer, mode, index, key)
    const source = row.source || await gallerySource(viewer, index, mode === 'navigation' ? viewer.mode : 'chat')
    if (!source) throw new Error('无法从会话读取此文件。')
    if (viewer.revision !== revision) throw new Error('文件已切换，请重新选择。')
    if (compare) return prepareComparison(viewer, source)
    if (mode === 'navigation') {
      if (viewer.mode === 'recent') viewer.context = viewer.recentContexts?.[index]
      return select(viewer, index, source)
    }
    const query = typeof filter === 'string' ? filter.trim().slice(0, 500).toLocaleLowerCase() : ''
    viewer.filtered = query && row.kind === 'image' ? new Set(rows.filter(item =>
      item.kind === 'image' && item.name.toLocaleLowerCase().includes(query)).map(item => item.index)) : undefined
    if (viewer.filtered && !viewer.filtered.has(index)) throw new Error('图片不在当前筛选结果内。')
    viewer.navigation = undefined
    viewer.mode = mode
    viewer.sources = mode === 'chat' ? viewer.chatSources : rows.map(entry => entry.source)
    viewer.recentContexts = mode === 'recent' ? rows.map(entry => entry.context) : undefined
    if (mode === 'chat') viewer.context = viewer.chatContext
    if (mode === 'recent') viewer.context = row.context
    publish(viewer, { mode, galleryId: mode === 'chat' ? viewer.galleryId : viewer.galleryId + ':' + mode })
    select(viewer, index, source, false, restore === true ? row.bookmark : undefined)
  })
  viewerHandler('image-viewer:library-exit-filter', viewer => {
    if (!viewer.filtered) return
    viewer.filtered = undefined
    viewer.navigation = undefined
    select(viewer, viewer.state.sourceIndex, viewer.source || viewer.sources[viewer.state.sourceIndex], true)
  })
  viewerHandler('image-viewer:ocr', (viewer, dataUrl) => actions.recognizeText(scopedSource(viewer), dataUrl))
  viewerHandler('image-viewer:library-quick', async (viewer, { mode, index, key } = {}) => {
    const row = libraryRow(viewer, mode, index, key)
    const source = row.source || await gallerySource(viewer, index, 'chat')
    if (!source) throw new Error('无法从会话读取此文件。')
    open({ galleryId: randomUUID(), index: 0, count: 1, source, independent: true }, viewer.owner, [source])
  })

  viewerHandler('image-viewer:library-save-batch', async (viewer, { entries, retry } = {}) => {
    if (viewer.batchSaving) throw new Error('正在保存所选附件。')
    viewer.batchSaving = true
    try {
      let batch = viewer.batchSave
      if (!retry) {
        if (!Array.isArray(entries) || entries.length < 1 || entries.length > 500) throw new Error('请选择 1 至 500 个文件。')
        const selected = [...new Map(entries.map(entry => [
          entry.mode + ':' + entry.index, { entry, row: libraryRow(viewer, entry.mode, entry.index, entry.key) },
        ])).values()]
        const directory = await actions.chooseBatchFolder(viewer.window)
        if (!directory) return
        batch = viewer.batchSave = { directory, rows: selected }
      }
      if (!batch) return
      const publishBatch = (item, status, result) => viewer.window.webContents.send('image-viewer:batch-progress', {
        id: item.entry.mode + ':' + item.entry.index, name: item.row.name, status, result, directory: batch.directory,
      })
      for (const item of batch.rows) {
        if (item.saved || retry && retry !== item.entry.mode + ':' + item.entry.index) continue
        publishBatch(item, 'saving')
        try {
          item.source ||= item.row.source || await gallerySource(viewer, item.row.index, 'chat')
          if (!item.source) throw new Error('无法从会话读取此文件。')
          const destination = await actions.saveInFolder(item.source, batch.directory, item.row.name)
          item.saved = true
          publishBatch(item, 'saved', destination)
        } catch (error) { publishBatch(item, 'error', error.message) }
      }
    } finally { viewer.batchSaving = false }
  })

  viewerHandler('image-viewer:library-thumbnail', async (viewer, { mode, index, key } = {}) => {
    const { source } = libraryRow(viewer, mode, index, key)
    if (source?.kind !== 'image' || inlineImage.test(source.path)) return
    return preview.thumbnail(source)
  })
  viewerHandler('image-viewer:library-clear', () => library.clearRecent())

  async function openLocalFiles(paths, owner) {
    const sources = await library.localSources(paths)
    if (!sources.length) return
    return open({ galleryId: randomUUID(), index: 0, count: sources.length, source: sources[0], independent: true }, owner, sources)
  }
  async function chooseFiles(owner, window = owner.window) {
    const paths = await actions.choose(window)
    return openLocalFiles(paths, owner)
  }

  viewerHandler('image-viewer:library-choose', viewer => chooseFiles(viewer.owner, viewer.window))
  viewerHandler('image-viewer:library-drop', (viewer, paths) => openLocalFiles(paths, viewer.owner))
  viewerHandler('image-viewer:comparison-files', viewer =>
    viewer.sources.filter(file => file && ['markdown', 'text'].includes(file.kind)))
  viewerHandler('image-viewer:choose-comparison', async viewer => {
    const [file] = await library.localSources(await actions.choose(viewer.window, true))
    if (!file) return null
    if (!['markdown', 'text'].includes(file.kind)) throw new Error('请选择 Markdown 或文本文件。')
    viewer.admitted.set(sourceKey(file), file)
    return file
  })
  viewerHandler('image-viewer:info', async (viewer, source) => {
    const file = scopedSource(viewer, source)
    if (inlineImage.test(file.path)) return { name: '会话图片', mime: inlineImage.exec(file.path)[1], cacheState: 'local' }
    const info = await actions.info(file)
    const cachedView = viewer.source?.path === file.path
    return { ...info, ...(cachedView && { width: viewer.state.width, height: viewer.state.height }) }
  })
  viewerHandler('image-viewer:pdf-location', (viewer, url) => actions.pdfLocation(viewer.window.webContents, url))
  viewerHandler('image-viewer:refresh-file', (viewer, source) => actions.refresh(scopedSource(viewer, source)))
  viewerHandler('image-viewer:reload-image', async viewer => {
    const source = scopedSource(viewer)
    if (source.kind !== 'image' || inlineImage.test(source.path)) return
    const revision = viewer.revision
    await actions.refresh(source)
    if (viewer.revision === revision) select(viewer, viewer.state.sourceIndex, source, true)
  })
  viewerHandler('image-viewer:cite', (viewer, citation) => actions.cite(scopedSource(viewer), citation, viewer.owner))
  viewerHandler('image-viewer:copy-image', (viewer, { dataUrl } = {}) => actions.copyImage(scopedSource(viewer), dataUrl))
  viewerHandler('image-viewer:prepare-drag', async viewer => {
    const revision = viewer.revision
    const source = scopedSource(viewer)
    const file = await actions.dragFile(source)
    if (viewer.revision !== revision) return false
    viewer.dragFile = file
    return !!file
  })
  ipcMain.on('image-viewer:drag-out', (event) => {
    const viewer = eventViewer(event)
    if (viewer?.dragFile) viewer.window.webContents.startDrag(viewer.dragFile)
  })

  function serveInline(request) {
    const file = inlineFiles.get(new URL(request.url).pathname.slice(1))
    if (!file) return new Response(null, { status: 404 })
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
    return new Response(request.method === 'HEAD' ? null : file.bytes, {
      headers: { 'Content-Type': file.mime, 'Content-Length': String(file.bytes.length), 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': 'null' },
    })
  }

  return {
    open, provideSource, serveInline, chooseFiles, openLocalFiles,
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
