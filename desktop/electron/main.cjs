const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, protocol, screen, shell, Tray } = require('electron')
const { execFile, spawn } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')
const { createDownloads } = require('./downloads.cjs')
const { createCache } = require('./cache.cjs')
const { createOpenChatHistory } = require('./open-chat-history.cjs')
const { artifactScheme, artifactType, createArtifactStore, resolveArtifactSource, resolveReference } = require('./artifact-store.cjs')
const { createVoiceController } = require('./voice.cjs')
const { createWindowSettings, normalizeWindowName, normalizeWindowPatch } = require('./window-settings.cjs')
const { assistantWindowBounds, minWidth: assistantMinWidth, minHeight: assistantMinHeight } = require('./assistant-window-bounds.cjs')
const { createWorkspace } = require('./workspace.cjs')
const { cronTimes, createAutomationScheduler, upcomingOccurrences } = require('./automation.cjs')
const { createRemoteBoard } = require('./remote-board.cjs')
const { createRemoteScheduler } = require('./remote-scheduler.cjs')
const { createAutomationWebhook } = require('./automation-webhook.cjs')
const { createLocalTeam, publicTeamSnapshot } = require('./local-team.cjs')
const { createKnowledge } = require('./knowledge.cjs')
const { createChatKnowledge } = require('./chat-knowledge.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createProjectMemory } = require('./work-collaboration.cjs')
const { createChatDelegation, projectAt } = require('./chat-delegation.cjs')
const { assistantId, assistantName, assistantChats, createWorkspaceAssistant, withWorkspaceTool } = require('./workspace-assistant.cjs')
const { createWorkItems, workStatusLabels, finishLinkedWorkflow } = require('./work-items.cjs')
const { taskCode } = require('./task-code.cjs')
const { createWorkMcp } = require('./work-mcp.cjs')
const { readAcceptanceReport } = require('./work-report-recovery.cjs')
const { createWorkDispatcher } = require('./work-dispatcher.cjs')
const { shareMobileBoard } = require('./mobile-board.cjs')
const { createTaskWorktree } = require('./task-worktree.cjs')
const { createImageWindows } = require('./image-windows.cjs')
const { createImagePreview } = require('./image-preview.cjs')
const { createViewerLibrary } = require('./viewer-library.cjs')
const { createViewerActions } = require('./viewer-actions.cjs')
const { readArtifactPdfLocation } = require('./artifact-pdf.cjs')
const { createDemoRuntime, demoHost } = require('../runtime/demo.cjs')
const { createCodexRuntime } = require('../runtime/codex.cjs')
const { createChatShutdown } = require('./chat-shutdown.cjs')
const { routedDelegation, boardWriteKey } = require('../runtime/codex-delegation.cjs')
const { listSshHosts } = require('../runtime/ssh-config.cjs')
const execFileAsync = promisify(execFile)

app.setName('Codex Pocket')
const onWindows = process.platform === 'win32'
const windowsIcon = path.join(__dirname, 'windows-icon.png')
if (onWindows) app.setAppUserModelId('ai.codexpocket.desktop')
protocol.registerSchemesAsPrivileged([{
  scheme: artifactScheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}])
if (process.env.CODEX_POCKET_DESKTOP_DATA) {
  app.setPath('userData', path.resolve(process.env.CODEX_POCKET_DESKTOP_DATA))
}

const windows = new Map()
const assistantWindows = new Map()
const reportFrames = new Map()

function stageReportFrame(markup) {
  if (typeof markup !== 'string' || Buffer.byteLength(markup) > 4 * 1024 * 1024) throw new Error('报告预览内容过大。')
  const key = randomUUID()
  reportFrames.set(key, { markup, size: Buffer.byteLength(markup) })
  let total = [...reportFrames.values()].reduce((sum, frame) => sum + frame.size, 0)
  for (const [id, frame] of reportFrames) {
    if (total <= 32 * 1024 * 1024 && reportFrames.size <= 128) break
    total -= frame.size
    reportFrames.delete(id)
  }
  return artifactScheme + '://reports/' + key
}

function serveArtifact(request) {
  const url = new URL(request.url)
  if (url.hostname !== 'reports') return imageWindows.isInlineRequest(request) ? imageWindows.serveInline(request) : artifacts.serve(request)
  const markup = reportFrames.get(url.pathname.slice(1))?.markup
  if (request.method !== 'GET' || markup == null) return new Response(null, { status: 404 })
  return new Response(markup, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'",
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  } })
}
let lastFocusedId
let voiceOwnerId
let windowSettings
let workspace
let cache
let openChatHistory
let downloads
let artifacts
let imagePreview
let imageWindows
let viewerActions
let viewerLibrary
let team
let knowledge
let importChatKnowledge
let work
let projectMemory
let workDispatcher
let workMcp
let remoteBoard
let workTrackingTimer
let execution
let automations
let remoteScheduler
let webhook
let assistant
let assistantSessions
let tray
const inboxNotifications = new Set()
let quitting = false
const chatShutdown = createChatShutdown({
  activeRuns: () => codex.activeRuns(), drainMcp: () => workMcp?.drain(), quit: () => app.quit(),
})
const publishCodex = (event) => {
  openChatHistory?.observe(event)
  const completion = (event.type === 'status' && event.status !== 'running') ||
    (event.type === 'sessionChanged' && event.method === 'turn/completed')
  const windowKey = completion ? activeWindow()?.key : undefined
  broadcast('codex:event', windowKey ? { ...event, unreadWindowKey: windowKey } : event)
}
const codex = createCodexRuntime({
  agentAccess: (host, call, scope) => workMcp.agentAccess(host, call, scope),
  agentEndpoint: (host, workspaceId) => workMcp.agentEndpoint(host, workspaceId),
  onEvent: publishCodex,
  onHistoryItem: ({ host, sessionId }) => openChatHistory?.observe({ type: 'sessionChanged', method: 'thread/history/changed', host, sessionId }),
  onUserTurn: event => execution?.chatWork.acceptedUser(event),
  onQueueDiscarded: event => execution?.chatWork.discardedSubmission(event),
  onExternalTurnCompleted: event => execution?.chatWork.completedTurn(event),
  getConfig: () => ({ queueRecoveryDirectory: path.join(app.getPath('userData'), 'queue-recovery') }),
})
const demo = createDemoRuntime({ onEvent: publishCodex })
const runtimeFor = (options) => options?.host === demoHost ? demo : codex
const voice = createVoiceController((event) => {
  const owner = windows.get(voiceOwnerId)
  if (event.type === 'state' && event.state === 'stopped') voiceOwnerId = undefined
  send(owner, 'voice:event', event)
})
const indexFile = path.join(__dirname, '../dist/index.html')

function send(record, channel, payload) {
  if (!record || record.window.isDestroyed() || record.window.webContents.isDestroyed()) return
  record.window.webContents.send(channel, payload)
}

function broadcast(channel, payload) {
  for (const record of windows.values()) send(record, channel, payload)
}

function secureHandle(channel, handler) {
  ipcMain.handle(channel, (event, value) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const record = windows.get(owner?.id)
    if (!record || event.sender !== record.window.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Unknown renderer.')
    }
    if (channel === 'codex:start-run' || channel === 'codex:enqueue-turn') {
      return chatShutdown.submit(() => handler(value, record))
    }
    return handler(value, record)
  })
}

function windowContext(record) {
  const { color, name, projectName, windows: _savedWindows, assistantBounds: _savedAssistantBounds, ...appearance } = windowSettings.read()
  return {
    id: record.window.id, key: record.key, primary: record.primary, ...appearance, platform: process.platform, appVersion: app.getVersion(),
    color: record.primary ? color : record.color,
    name: record.primary ? name : record.name,
    projectName: record.primary ? projectName : record.projectName,
    ...(record.launch ? { launch: record.launch } : {}),
    ...(record.assistant ? { assistant: { workspaceId: record.assistant.workspaceId,
      workspaceName: record.assistant.workspaceName, location: record.assistant.location } } : {}),
    ...(record.initialKnowledge ? { initialKnowledge: record.initialKnowledge } : {}),
  }
}

function appearanceBackground(theme) {
  return effectiveTheme(theme) === 'dark' ? '#0c0c0e' : '#f3f3f4'
}

function effectiveTheme(theme) {
  return theme === 'dark' || (theme === 'system' && nativeTheme.shouldUseDarkColors) ? 'dark' : 'light'
}

function windowsOverlay(theme, tint) {
  const isDark = effectiveTheme(theme) === 'dark'
  const chrome = appearanceBackground(theme)
  // Match the renderer's --titlebar-tint under the native caption buttons.
  const strength = isDark ? 0.18 : 0.13
  let color = chrome
  if (tint) {
    color = '#' + [1, 3, 5].map((index) => {
      const base = parseInt(chrome.slice(index, index + 2), 16)
      const accent = parseInt(tint.slice(index, index + 2), 16)
      return Math.round(base + (accent - base) * strength).toString(16).padStart(2, '0')
    }).join('')
  }
  return { color, symbolColor: isDark ? '#eeedf0' : '#25242b', height: 43 }
}

function refreshWindowTheme(record) {
  const { theme, color } = windowContext(record)
  record.window.setBackgroundColor(appearanceBackground(theme))
  if (onWindows && !record.assistant) record.window.setTitleBarOverlay(windowsOverlay(theme, color))
}

function updateWindowSettings(input, record) {
  const patch = normalizeWindowPatch(input)
  const before = windowContext(record)
  const { color, name, ...global } = patch
  windowSettings.update(record.primary ? patch : global)
  if (!record.primary && color !== undefined) record.color = color
  if (!record.primary && name !== undefined) record.name = name
  const after = windowContext(record)
  if (!record.primary && (color !== undefined || name !== undefined)) saveOpenWindows()
  if (before.theme !== after.theme) imageWindows?.updateTheme()
  if (Object.keys(global).some((key) => before[key] !== after[key])) {
    for (const recipient of windows.values()) {
      refreshWindowTheme(recipient)
      send(recipient, 'window:changed', windowContext(recipient))
    }
  } else if (after.color !== before.color || after.name !== before.name) {
    if (onWindows && after.color !== before.color) refreshWindowTheme(record)
    send(record, 'window:changed', after)
  }
  return after
}

function rememberWindowProject(candidate, record) {
  const current = windowContext(record)
  if (current.projectName) return current
  const projectName = normalizeWindowName(candidate, true)
  if (!projectName) return current
  if (record.primary) windowSettings.update({ projectName })
  else {
    record.projectName = projectName
    saveOpenWindows()
  }
  const next = windowContext(record)
  send(record, 'window:changed', next)
  return next
}

function normalizeLaunch(value) {
  if (value == null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('窗口打开方式无效。')
  const launch = {}
  for (const key of ['hostId', 'threadId', 'directory']) {
    const entry = value[key]
    if (entry == null || entry === '') continue
    if (typeof entry !== 'string' || entry.includes('\0') || entry.length > (key === 'directory' ? 4096 : 128)) {
      throw new Error('窗口打开方式无效。')
    }
    launch[key] = entry
  }
  if (typeof value.transferKey === 'string' && /^[a-f0-9-]{36}$/.test(value.transferKey)) launch.transferKey = value.transferKey
  return Object.keys(launch).length ? launch : undefined
}

function activeWindow() {
  const focused = windows.get(BrowserWindow.getFocusedWindow()?.id)
  return (focused?.assistant ? windows.get(focused.assistant.sourceId) : focused) ?? windows.get(lastFocusedId) ??
    [...windows.values()].findLast(record => !record.assistant)
}

function hasWorkbenchWindows() {
  return [...windows.values()].some(record => !record.assistant)
}

function saveOpenWindows(include) {
  const records = include || [...windows.values()]
  windowSettings.update({ windows: records.filter(({ window, assistant }) => !assistant && !window.isDestroyed()).map((record) => ({
    key: record.key, primary: record.primary, color: record.color, name: record.name, projectName: record.projectName,
    launch: record.launch, bounds: record.window.getNormalBounds(),
    maximized: record.window.isMaximized(), fullScreen: record.window.isFullScreen(),
  })) })
}

function restoreBounds(saved) {
  const bounds = saved?.bounds
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return {}
  const area = screen.getDisplayMatching(bounds).workArea
  const width = Math.max(880, Math.min(bounds.width, area.width))
  const height = Math.max(600, Math.min(bounds.height, area.height))
  return {
    width, height,
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
  }
}

function secureWindow(window) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !/^(?:about:srcdoc$|data:|pocket-artifact:|chrome-extension:\/\/mhjfbmdgcfjbbpaeojofohoefgiehjai\/)/.test(event.url)) event.preventDefault()
  })
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
}

function createWindow(launch, saved, initialKnowledge) {
  const primary = saved?.primary ?? !hasWorkbenchWindows()
  const preferences = windowSettings.read()
  const titlebar = onWindows ? {
    titleBarStyle: 'hidden',
    titleBarOverlay: windowsOverlay(preferences.theme, primary ? preferences.color : saved?.color || null),
    autoHideMenuBar: true,
    icon: windowsIcon,
  } : { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 15 } }
  const window = new BrowserWindow({
    width: 1320,
    height: 940,
    ...restoreBounds(saved),
    minWidth: 880,
    minHeight: 600,
    show: false,
    title: 'Codex Pocket',
    backgroundColor: appearanceBackground(preferences.theme),
    ...titlebar,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      plugins: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  const id = window.id
  const record = { window, primary, key: saved?.key || (primary ? 'primary' : randomUUID()),
    color: saved?.color || null, name: saved?.name || null, projectName: saved?.projectName || null, launch: launch || saved?.launch,
    initialKnowledge }
  let layoutTimer
  const scheduleSave = () => {
    if (quitting) return
    clearTimeout(layoutTimer)
    layoutTimer = setTimeout(() => saveOpenWindows(), 200)
  }
  for (const event of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    window.on(event, scheduleSave)
  }
  windows.set(id, record)
  if (onWindows) window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key?.toLowerCase() !== 'w' ||
        !input.control || input.meta || input.shift || input.alt) return
    event.preventDefault()
    if (!input.isAutoRepeat) send(record, 'window:action', 'close-tab')
  })
  secureWindow(window)
  window.once('ready-to-show', () => {
    if (saved?.fullScreen) window.setFullScreen(true)
    else if (saved?.maximized) window.maximize()
    window.show()
    scheduleSave()
  })
  window.on('focus', () => { lastFocusedId = id })
  window.on('closed', () => {
    if (voiceOwnerId === id) voice.cancel()
    imageWindows?.closeOwner(record)
    openChatHistory?.watch(id, [])
    windows.delete(id)
    clearTimeout(layoutTimer)
    if (!quitting && hasWorkbenchWindows()) saveOpenWindows()
    if (lastFocusedId === id) lastFocusedId = undefined
  })
  void window.loadFile(indexFile)
  return record
}

function showWindow(window) {
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

function focusOrCreateWindow() {
  if (!workspace || quitting) return
  const record = activeWindow()
  if (!record) {
    createWindow()
    return
  }
  showWindow(record.window)
}

function openAssistantWindow({ workspaceId, location, previousPanel } = {}, source) {
  if (quitting || source.assistant) return
  const scope = team.load().workspaces.find(row => row.id === workspaceId)
  if (!scope) throw new Error('请选择工作区。')
  const current = assistantWindows.get(workspaceId)
  if (current) {
    current.assistant.sourceId = source.window.id
    current.assistant.workspaceName = scope.name
    updateAssistantLocation({ workspaceId, location }, source)
    if (current.ready) showWindow(current.window)
    return
  }

  const parent = source.window.getContentBounds()
  const window = new BrowserWindow({
    ...assistantWindowBounds({ saved: windowSettings.read().assistantBounds[workspaceId], previousPanel, parent, screen }),
    minWidth: assistantMinWidth, minHeight: assistantMinHeight,
    show: false, title: assistantName, autoHideMenuBar: true,
    backgroundColor: appearanceBackground(windowSettings.read().theme),
    ...(onWindows ? { icon: windowsIcon } : {}),
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 13 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
    },
  })
  const record = { window, key: 'assistant:' + workspaceId, primary: false, color: null, name: null, projectName: null,
    assistant: { workspaceId, workspaceName: scope.name, location: location || {}, sourceId: source.window.id } }
  const id = window.id
  windows.set(id, record)
  assistantWindows.set(workspaceId, record)
  secureWindow(window)
  window.once('ready-to-show', () => {
    record.ready = true
    showWindow(window)
  })
  if (onWindows) window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key?.toLowerCase() !== 'w' || !input.control || input.meta || input.shift || input.alt) return
    event.preventDefault()
    if (!input.isAutoRepeat) window.close()
  })
  window.on('close', () => {
    if (!record.ready) return
    const bounds = window.isFullScreen() || window.isMinimized() ? window.getNormalBounds() : window.getBounds()
    try { windowSettings.update({ assistantBounds: { ...windowSettings.read().assistantBounds, [workspaceId]: bounds } }) }
    catch (error) { console.warn('Could not save the assistant window placement:', error.message) }
  })
  window.on('closed', () => {
    if (voiceOwnerId === id) voice.cancel()
    imageWindows?.closeOwner(record)
    assistantWindows.delete(workspaceId)
    windows.delete(id)
  })
  void window.loadFile(indexFile, { query: { 'workspace-assistant': '1' } }).catch(error => {
    console.error('Could not load the assistant window:', error.message)
    if (!window.isDestroyed()) window.close()
  })
}

function updateAssistantLocation({ workspaceId, location } = {}, source) {
  const record = assistantWindows.get(workspaceId)
  if (!record || record.assistant.sourceId !== source.window.id) return
  record.assistant.location = location || {}
  send(record, 'window:changed', windowContext(record))
}

function adjustAssistantWindow({ kind, phase, dx, dy } = {}, record) {
  if (process.platform !== 'darwin' || !record.assistant || record.window.isFullScreen()) return
  const window = record.window
  if (phase === 'start' && (kind === 'move' || kind === 'resize')) {
    record.adjustment = { kind, bounds: window.getBounds() }
    return
  }
  const adjustment = record.adjustment
  if (!adjustment || adjustment.kind !== kind) return
  if (phase === 'end') record.adjustment = undefined
  if (![dx, dy].every(value => Number.isInteger(value) && Math.abs(value) <= 24000)) return
  const { x, y, width, height } = adjustment.bounds
  if (kind === 'move') window.setPosition(x + dx, y + dy)
  else window.setBounds({ x, y, width: Math.max(assistantMinWidth, width + dx), height: Math.max(assistantMinHeight, height + dy) })
}

function installTray() {
  if (!onWindows) return
  tray = new Tray(nativeImage.createFromPath(windowsIcon))
  tray.setToolTip('Codex Pocket')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 Codex Pocket', click: focusOrCreateWindow },
    { type: 'separator' },
    { label: '退出 Codex Pocket', click: () => app.quit() },
  ]))
  tray.on('click', focusOrCreateWindow)
}

function performWindowAction(action, target) {
  if (quitting) return
  const focused = target || BrowserWindow.getFocusedWindow()
  const auxiliary = windows.get(focused?.id)?.assistant
  if (action === 'close-tab') {
    if (imageWindows?.closeFocused(focused)) return
    if (auxiliary) { focused.close(); return }
  }
  const record = (auxiliary ? windows.get(auxiliary.sourceId) : windows.get(focused?.id)) || activeWindow()
  if (record && auxiliary) showWindow(record.window)
  if (record) send(record, 'window:action', action)
  else if (action === 'new-window' && workspace) createWindow()
}

async function workspacePath({ path: input, cwd }) {
  if (typeof input !== 'string' || !input.trim() || typeof cwd !== 'string' || !cwd) {
    throw new Error('文件来源不可用。')
  }
  const base = await fs.realpath(cwd)
  const target = await fs.realpath(path.resolve(base, input))
  const relative = path.relative(base, target)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('文件位于当前项目目录之外。')
  }
  const meta = await fs.stat(target)
  if (!meta.isFile()) throw new Error('所选路径不是普通文件。')
  return { target, size: meta.size }
}

async function previewFile(args) {
  if (typeof args?.path !== 'string') throw new Error('文件来源不可用。')
  let target
  let contents
  if (artifactType(args?.path)) return artifacts.prepare(artifactArgs(args))
  if (args?.host === demoHost) throw new Error('这是离线演示文件。')
  if (args.host) {
    const file = await codex.readFile({ host: args.host, path: args.path, cwd: args.cwd })
    target = file.path
    contents = file.contents
  } else {
    const file = await workspacePath(args)
    if (file.size > 8 * 1024 * 1024) throw new Error('文件超过 8 MB，可在系统文件管理器中打开。')
    target = file.target
    contents = await fs.readFile(target)
  }
  const name = path.basename(target)
  const ext = path.extname(target).toLowerCase()
  if (!ext) {
    return {
      name,
      path: target,
      mime: 'text/plain',
      text: contents.toString('utf8', 0, Math.min(contents.length, 512 * 1024)),
    }
  }
  return { name, path: target, mime: 'application/octet-stream' }
}

async function chooseImages(window) {
  const result = await dialog.showOpenDialog(window, {
    title: '添加图片',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
  })
  return result.canceled ? [] : result.filePaths.slice(0, 6)
}

async function chooseImageAttachments(window) {
  const files = await chooseImages(window)
  return Promise.all(files.map(async (filename) => {
    const stat = await fs.stat(filename)
    if (stat.size > 32 * 1024 * 1024) throw new Error('图片过大，请选择小于 32 MB 的原图。')
    return imageAttachment(nativeImage.createFromPath(filename), path.basename(filename))
  }))
}

function imageAttachment(image, name) {
  if (image.isEmpty()) throw new Error('无法读取图片 ' + name)
  const { width, height } = image.getSize()
  if (Math.max(width, height) > 2048) {
    image = image.resize(width >= height ? { width: 2048 } : { height: 2048 })
  }
  const thumb = Math.max(width, height) > 256 ? image.resize(width >= height ? { width: 256 } : { height: 256 }) : image
  return { name, source: 'data:image/jpeg;base64,' + image.toJPEG(86).toString('base64'),
    thumbnail: 'data:image/jpeg;base64,' + thumb.toJPEG(83).toString('base64') }
}

function importImageAttachment({ bytes, name }) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 32 * 1024 * 1024)
    throw new Error('请选择不超过 32 MB 的图片。')
  return imageAttachment(nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
    typeof name === 'string' && name.trim() ? path.basename(name).slice(0, 255) : '粘贴的图片')
}

async function downloadFile(args, window) {
  if (args?.host === demoHost) throw new Error('这是离线演示文件。')
  if (!args?.path || typeof args.path !== 'string') throw new Error('文件来源不可用。')
  const source = args.host ? args.path : await resolveArtifactSource(resolveReference(args.path, args.cwd))
  const result = await dialog.showSaveDialog(window, {
    title: '保存文件',
    defaultPath: path.join(app.getPath('downloads'), path.basename(source) || '下载文件'),
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  })
  if (result.canceled || !result.filePath) return false
  return downloads.start({ ...args, path: source, destination: result.filePath, transferId: args.transferId || randomUUID() })
}

function scopedCacheArgs(options = {}) {
  if (!options.host) return options
  const profile = workspace.load().hosts.find(({ id }) => id === options.host)
  return { ...options, host: [options.host, profile?.alias || ''].join(':') }
}

function artifactArgs({ path: source, cwd, host, cacheHost, id } = {}) {
  if (host === demoHost) throw new Error('这是离线演示文件。')
  const profile = workspace.load().hosts.find((item) => host ? item.alias === host : item.id === 'local')
  const scope = scopedCacheArgs({ host: cacheHost || profile?.id || host || 'local' })
  return { path: source, cwd, host: host || undefined, cacheHost: scope.host, id }
}

function launchExternalApp(executable, filename) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [filename], { stdio: 'ignore', detached: true })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

async function localArtifact(options) {
  const args = artifactArgs(options)
  if (!args.host) {
    const source = resolveReference(args.path, args.cwd)
    const filename = await resolveArtifactSource(source).catch(() => undefined)
    if (filename) return { filename, mime: artifactType(source), name: path.basename(source) }
  }
  return artifacts.acquire(args)
}

async function openArtifactExternally(options) {
  const record = await localArtifact(options)
  if (await viewerActions.openRemembered(record)) return true
  if (record.mime === 'text/plain') {
    if (onWindows) {
      await launchExternalApp(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'), record.filename)
    } else if (process.platform === 'darwin') {
      await execFileAsync('/usr/bin/open', ['-b', 'com.apple.TextEdit', record.filename], { timeout: 10_000 })
    } else {
      throw new Error('当前系统没有配置文本编辑器。可在附件菜单保存副本。')
    }
    return true
  }
  if (record.mime === 'text/html' && (onWindows || process.platform === 'darwin')) {
    try {
      const browser = await app.getApplicationInfoForProtocol('https://example.invalid/')
      if (!path.isAbsolute(browser.path)) throw new Error('未配置默认浏览器。')
      if (onWindows) {
        await launchExternalApp(browser.path, record.filename)
      } else {
        await execFileAsync('/usr/bin/open', ['-a', browser.path, record.filename], { timeout: 10_000 })
      }
      return true
    } catch (error) {
      throw new Error('无法在默认浏览器打开附件。请检查系统默认浏览器，或下载后手动打开。' +
        (error?.code ? '（' + error.code + '）' : ''))
    }
  }
  const error = await shell.openPath(record.filename)
  if (error) throw new Error('系统无法打开附件。请检查文件格式的默认应用，或下载后手动打开。')
  return true
}

async function revealArtifact(options) {
  shell.showItemInFolder((await localArtifact(options)).filename)
  return true
}

async function prepareArtifact(options) {
  const args = { ...artifactArgs(options), refresh: options?.refresh === true }
  const result = await artifacts.prepare(args)
  const quickLookTypes = /\.(?:tiff?|hei[cf]|docx?|xlsx?|pptx?|pages|numbers|key|psd|rtf)$/i
  if (process.platform !== 'darwin' || result.mime !== 'application/octet-stream' ||
      !quickLookTypes.test(result.name) || result.size > 32 * 1024 * 1024) return result
  try {
    const cached = await artifacts.acquire({ ...args, refresh: false })
    const thumbnail = await artifacts.imageUrl(cached, 'quick-look-1600', async () => {
      const image = await nativeImage.createThumbnailFromPath(cached.filename, { width: 1600, height: 1600 })
      return { data: image.toJPEG(85), mime: 'image/jpeg' }
    })
    if (new URL(thumbnail).searchParams.has('preview')) return { ...result, thumbnail }
  } catch { /* Keep file details available when Quick Look cannot render the format. */ }
  return result
}

async function prepareInlineImage(source) {
  const result = await imagePreview.prepare(artifactArgs(source), { width: 1100, height: 700 })
  return { url: result.url, width: result.width, height: result.height }
}

function refreshMarkdown({ source, knownRevision } = {}) {
  return artifacts.refreshMarkdown(artifactArgs(source), knownRevision)
}

async function refreshArtifact(source) {
  await artifacts.acquire({ ...artifactArgs(source), refresh: true })
}

async function chooseViewerFiles(window, single = false) {
  const selection = await dialog.showOpenDialog(window, {
    title: single ? '选择要比较的文件' : '打开文件预览',
    properties: single ? ['openFile'] : ['openFile', 'multiSelections'],
  })
  return selection.canceled ? [] : selection.filePaths
}

async function viewerThumbnail(source) {
  const args = artifactArgs(source)
  const cached = await artifacts.cachedRecord(args)
  if (cached) {
    const thumb = await artifacts.imageUrl(cached, 'gallery-150', async () => {
      const image = await nativeImage.createThumbnailFromPath(cached.filename, { width: 150, height: 100 })
      return { mime: 'image/jpeg', data: image.toJPEG(80) }
    })
    return new URL(thumb).searchParams.has('preview') ? thumb : undefined
  }
  if (args.host || process.platform !== 'darwin') return
  const filename = await resolveArtifactSource(resolveReference(args.path, args.cwd))
  const image = await nativeImage.createThumbnailFromPath(filename, { width: 150, height: 100 })
  if (!image.isEmpty()) return 'data:image/jpeg;base64,' + image.toJPEG(75).toString('base64')
}

function copyArtifactPath(options) {
  const { path: source, cwd, host } = artifactArgs(options)
  clipboard.writeText(resolveReference(source, cwd, host))
}

async function saveArtifactAs(options, window) {
  const { filename, name } = await localArtifact(options)
  const result = await dialog.showSaveDialog(window, {
    title: '保存副本',
    defaultPath: path.join(app.getPath('downloads'), name),
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  })
  if (result.canceled || !result.filePath) return false
  if (result.filePath === filename) return true
  return downloads.start({ path: filename, destination: result.filePath, transferId: randomUUID() })
}

function releaseReportFrame(address) {
  const prefix = artifactScheme + '://reports/'
  if (typeof address === 'string' && address.startsWith(prefix)) reportFrames.delete(address.slice(prefix.length))
}

function openWebLink(input) {
  const url = new URL(input)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('只支持 HTTP 网页链接。')
  return shell.openExternal(url.href)
}

async function cacheStats(options) {
  const scope = scopedCacheArgs(options)
  const metadata = cache.stats(scope)
  const documents = await artifacts.stats(scope)
  return {
    ...metadata,
    ...Object.fromEntries(['files', 'images'].map((kind) => [kind, {
      count: metadata[kind].count + documents[kind].count,
      bytes: metadata[kind].bytes + documents[kind].bytes,
    }])),
  }
}

async function connectSshHost(alias) {
  if (typeof alias !== 'string') throw new Error('请选择 SSH 主机。')
  const configured = (await listSshHosts()).find((item) => item.alias === alias)
  if (!configured) throw new Error('SSH 配置已更新，请刷新后重新选择主机。')
  const availability = await codex.status({ host: configured.alias })
  if (!availability.available) throw new Error(availability.error || '未能连接到远端 Codex。')

  const saved = workspace.load().hosts.find((item) => item.alias.toLowerCase() === configured.alias.toLowerCase())
  if (saved) return { host: saved, workspace: workspace.load() }
  const host = { id: randomUUID(), name: configured.alias, alias: configured.alias, cwd: '' }
  return { host, workspace: workspace.saveHost(host) }
}

function startLinkedWorkflow(options) {
  if (!options?.workId) return workspace.start(options)
  const item = work.get(options.workId)
  const flow = workspace.load().workflows.find(({ id }) => id === options.id)
  if (!item || !flow || item.workspaceId !== (flow.workspaceId || 'personal') ||
      (item.projectId && flow.projectId && item.projectId !== flow.projectId)) throw new Error('任务与工作流需要属于同一工作区和项目。')
  if (item.remoteBoard || remoteBoard?.owned(item.id)) throw new Error('此任务由 SSH 看板队列执行，请先撤回批次。')
  if (item.status === 'running' || item.dispatchRequestedAt || execution.chatWork.reservations().some(({ workId }) => workId === item.id)) {
    throw new Error('请先撤回或停止当前任务执行。')
  }
  if ((item.dependencies || []).some((id) => {
    const status = work.getDependency(id)?.status
    return status !== 'done' && !(item.allowCanceledDependencies && status === 'canceled')
  })) throw new Error('等待前置任务完成。')
  const run = workspace.start({ ...options, repeat: !options.taskId && !options.resumeDownstream })
  try {
    work.save({ id: item.id, status: 'running', tracking: undefined, runId: run.id, workflowId: flow.id, workflowRunId: run.id,
      attempts: [...(item.attempts || []), { id: run.id, startedAt: Date.now(), hostId: flow.hostId, directory: flow.directory, status: 'running' }],
    }, true)
  } catch (error) { workspace.stop(flow.id); throw error }
  void workspace.waitRun(run.id).then((result) => {
    finishLinkedWorkflow(work, item.id, run.id, flow.hostId, result)
  }).catch((error) => console.warn('Could not record linked workflow:', error.message))
  return run
}

async function suggestWorkflow({ hostId, directory, description, workspaceId } = {}) {
  const host = workspace.load().hosts.find((profile) => profile.id === hostId)
  if (!host || typeof description !== 'string' || !description.trim()) throw new Error('请选择执行环境并描述工作流。')
  const { readSuggestedWorkflow, workflowDraftSchema } = require('../dist/workflow-engine.cjs')
  const state = team.load()
  const scope = state.workspaces.find(item => item.id === workspaceId) || state.workspaces[0]
  const project = projectAt(state.projects, scope.id, host, directory || host.cwd)
  const run = codex.startRun({
    host: host.alias || undefined, cwd: directory || host.cwd, prompt: description.trim().slice(0, 24000),
    instructions: '仅设计工作流。只保留必要节点和真实依赖。按用户要求设置人工验收。',
    outputSchema: workflowDraftSchema, planning: true, ephemeral: true,
    workDelegation: assistant.forChat({ workspaceId: scope.id, home: host, internal: true, location: { projectId: project?.id } }),
  })
  const result = await run.completion
  if (result.status !== 'succeeded' || !result.output?.trim()) throw new Error(result.error || 'Codex 没有返回工作流草稿。')
  return readSuggestedWorkflow(result.output)
}

async function exportProject(id, window) {
  const project = team.load().projects.find((entry) => entry.id === id)
  if (!project) throw new Error('找不到此项目。')
  const items = work.load().items.filter((item) => item.projectId === id)
  const prefix = team.load().workspaces.find((scope) => scope.id === project.workspaceId)?.taskPrefix || 'CP'
  const text = [team.projectMarkdown(project), '## 项目任务', ...items.map((item) =>
    [`### ${taskCode(item, prefix)} ${item.title}`, `状态 ${workStatusLabels[item.status]} · 任务 ID ${item.id}`,
      item.description, item.acceptance && '#### 验收要求\n\n' + item.acceptance, item.summary && '#### 结论与交付\n\n' + item.summary,
      ...(item.handoffs || []).map((handoff) => `- 交给 ${handoff.agentName || handoff.agentId}${handoff.note ? ' · ' + handoff.note : ''}`),
    ].filter(Boolean).join('\n\n'))].join('\n\n')
  const name = project.name.replace(/[\\/:*?"<>|]/g, '-') + ' · 进展.md'
  const result = await dialog.showSaveDialog(window, { title: '导出项目进展', defaultPath: path.join(app.getPath('documents'), name),
    filters: [{ name: 'Markdown', extensions: ['md'] }] })
  if (result.canceled || !result.filePath) return false
  await fs.writeFile(result.filePath, text, { mode: 0o600 })
  return true
}

function registerHandlers() {
  const templates = require('./stage-templates.cjs').stageTemplates(path.join(app.getPath('userData'), 'stage-templates'), team.load)
  const stageCatalog = require('./work-stage-catalog.cjs').createWorkStageCatalog(path.join(app.getPath('userData'), 'stage-catalog'), team.load)
  async function opened(run) {
    const result = await run.opened
    if (result.error) throw new Error(result.error)
    return result
  }
  function chatDelivery(runtime, run, input, accepted) {
    return Promise.race([accepted, run.completion.then(async result => {
      if (!result.turnAccepted && result.connectionLost &&
          await runtime.retainUnconfirmedTurn({ ...input, id: run.id })) return 'uncertain'
      if (!result.turnAccepted && ['POCKET_MCP_TUNNEL', 'POCKET_OFFLINE_BEFORE_SUBMISSION'].includes(result.code)) {
        throw new Error('消息未发送，草稿已保留。' + result.error)
      }
      if (!result.turnAccepted) throw new Error(result.error || '消息尚未发出。')
    })]).then(status => ({ id: run.id, ...(status && { status }) }))
  }
  const assistantStarting = new Set()
  function assistantTarget({ workspaceId, hostId } = {}) {
    if (!team.load().workspaces.some(row => row.id === workspaceId)) throw new Error('请选择工作区。')
    const saved = assistantSessions.get(workspaceId)
    const hosts = workspace.load().hosts
    const remembered = saved && hosts.find(row => row.id === saved.hostId)
    if (remembered) return saved
    const host = hosts.find(row => row.id === hostId && row.alias !== demoHost) || hosts.find(row => row.id === 'local')
    return { hostId: host.id, directory: host.cwd }
  }
  function assistantContext(options) {
    const host = workspace.load().hosts.find(row => (row.alias || null) === (options?.host || null))
    const thread = options?.sessionId || options?.id
    const workspaceId = thread && host && assistantSessions.find(host.id, thread)
    if (options?.agentId !== assistantId && !workspaceId) return
    const scope = options.workContext || {}
    if (workspaceId && scope.workspaceId && scope.workspaceId !== workspaceId) throw new Error('请切换到此工作台 Agent 所属的工作区。')
    const selected = workspaceId || scope.workspaceId
    const target = assistantTarget({ workspaceId: selected, hostId: scope.hostId })
    if (host?.id !== target.hostId || thread && thread !== target.sessionId || !thread && target.sessionId) {
      throw new Error('工作台 Agent 的会话已更新，请重新打开工作台 Agent。')
    }
    const workDelegation = assistant.forChat({ workspaceId: selected, home: host, location: scope.assistantLocation, internal: true, dedicated: true })
    const { prompt, cwd, model, effort, tier, images, skills, mode, expectedTurnId } = options
    return { workspaceId: selected, host, input: { id: thread, sessionId: thread, host: host.alias || undefined,
      cwd: target.directory || cwd, prompt, model, effort, tier, images, skills, mode, expectedTurnId, workDelegation, planning: true,
      replaceMissingWorkThread: true,
      titleText: assistantName } }
  }
  function withChatDelegation(options, record, linkedChat) {
    const { workContext, id, mode, expectedTurnId, prompt, cwd, sessionId, host, agentId, model, effort, tier, images, skills } = options || {}
    const input = { id, mode, expectedTurnId, prompt, cwd, sessionId, host, agentId: linkedChat ? undefined : agentId, model, effort, tier, images, skills }
    const threadId = sessionId || id
    const state = team.load()
    const profile = workspace.load().hosts.find(entry => (!workContext?.hostId || entry.id === workContext.hostId) && (entry.alias || null) === (host || null))
    const saved = !linkedChat && workContext && state.agents.find(entry => !entry.archivedAt &&
      entry.workspaceId === workContext.workspaceId && entry.hostId === profile?.id &&
      (agentId ? entry.id === agentId : threadId && (entry.chat?.sessionId === threadId || Object.values(entry.planningSessions || {}).includes(threadId))))
    const scopeId = linkedChat?.scope.workspaceId || saved?.workspaceId || workContext?.workspaceId ||
      state.agents.find(entry => entry.id === agentId && entry.hostId === profile?.id && !entry.archivedAt)?.workspaceId ||
      state.workspaces[0]?.id
    let workDelegation = runtimeFor(input) === codex && profile
      ? createChatDelegation({ options: { ...options, workContext: { ...workContext, workspaceId: scopeId }, ...(saved && { agentId: saved.id }) }, team, workspace, execution, bindingScope: linkedChat?.scope, submitReport: linkedChat?.submitReport,
        publish: (event) => send(record, 'codex:event', event) })
      : undefined
    if (workDelegation && threadId) {
      const context = require('../dist/chat-work-context.cjs').followUpContext(
        work.load(), state, scopeId, profile.id, threadId, linkedChat?.scope.parentId, !!linkedChat?.reportInstructions)
      if (context) workDelegation.instructions += '\n\n' + context
      if (linkedChat?.reportInstructions) workDelegation.instructions += '\n\n' + linkedChat.reportInstructions
    }
    if (workDelegation && profile) {
      workDelegation = withWorkspaceTool(workDelegation, assistant.forChat({
        workspaceId: scopeId, home: profile, internal: true,
        location: { projectId: linkedChat?.scope.projectId || saved?.projectId || projectAt(state.projects, scopeId, profile, cwd)?.id,
          taskId: linkedChat?.scope.parentId, hostId: profile.id },
      }))
    }
    return { ...input, workDelegation }
  }
  const handlers = {
    'codex:start-goal': (options, record) => runtimeFor(options).startGoal({
      ...options, workDelegation: withChatDelegation(options, record).workDelegation,
    }),
    'workspace-assistant:chat': assistantTarget,
    'workspace-assistant:open-window': openAssistantWindow,
    'workspace-assistant:location': updateAssistantLocation,
    'workspace-assistant:adjust-window': adjustAssistantWindow,
    'workspace-assistant:requests': (_options, record) => {
      if (!record.assistant) return []
      const chat = assistantTarget({ workspaceId: record.assistant.workspaceId, hostId: record.assistant.location.hostId })
      const host = workspace.load().hosts.find(row => row.id === chat.hostId)
      return chat.sessionId ? codex.pendingApprovals(host?.alias, chat.sessionId) : []
    },
    'workspace-assistant:open-knowledge': (document, record) => {
      if (!record.assistant || !team.load().projects.some(row => row.id === document?.projectId && row.workspaceId === record.assistant.workspaceId)) return
      const source = windows.get(record.assistant.sourceId) || activeWindow()
      if (!source) {
        createWindow(undefined, undefined, document)
        return
      }
      showWindow(source.window)
      send(source, 'window:open-knowledge', document)
    },
    'window:context': (_options, record) => windowContext(record),
    'window:settings': updateWindowSettings,
    'window:remember-project': rememberWindowProject,
    'window:new': (options) => windowContext(createWindow(normalizeLaunch(options))),
    'window:close': (_options, record) => { record.window.close() },
    'image-window:open': imageWindows.open,
    'image-window:source': imageWindows.provideSource,
    'image-window:drop': (paths, record) => imageWindows.openLocalFiles(paths, record),
    'workspace:load': workspace.load,
    'team:load': () => publicTeamSnapshot(team.load()),
    'team:save': (options) => {
      if (options?.kind === 'member') throw new Error('人员管理未开放。')
      return publicTeamSnapshot(team.save(options))
    },
    'team:remove': (options) => {
      if (options?.kind === 'member') throw new Error('人员管理未开放。')
      return publicTeamSnapshot(team.remove(options))
    },
    'team:archive-agent': (options) => publicTeamSnapshot(team.archiveAgent(options)),
    'team:reorder-agents': (options) => publicTeamSnapshot(team.reorderAgents(options)),
    'team:agent-environment': team.readAgentEnvironment,
    'team:launch': (options) => opened(execution.launchAgent(options)),
    'work:ssh-list': ({ workspaceId }) => remoteBoard.list(workspaceId),
    'work:ssh-send': (args) => remoteBoard.send(args),
    'work:ssh-cancel': (args) => remoteBoard.cancel(args),
    'work:preview': execution.previewWork,
    'work:consult': execution.consultWork,
    'work:steer': execution.steerWork,
    'work:relay': execution.handoffDirect,
    'work:replan-squad': execution.replanSquad,
    'work:worktree': execution.manageWorktree,
    'work:project-memory': ({ workspaceId, projectId, workId, body }) => {
      const project = team.load().projects.find((entry) => entry.workspaceId === workspaceId && entry.id === projectId)
      if (!project) throw new Error('找不到项目。')
      if (body === undefined) return projectMemory.read(project)
      const item = work.get(workId)
      if (!item || item.projectId !== projectId || item.workspaceId !== workspaceId) throw new Error('请选择此项目的来源任务。')
      return projectMemory.append(project, { body, source: '任务 #' + item.number + ' · ' + item.title + ' (' + item.id + ')' })
    },
    'work:plan': execution.planWork,
    'work:preview-plan': execution.previewWorkPlan,
    'work:execute-plan': execution.executeWorkPlan,
    'work:pause-plan': execution.setWorkPlanPaused,
    'work:planning-chat': execution.getPlanningChat,
    'work-mcp:status': workMcp.status,
    'work-mcp:configure': workMcp.configure,
    'work-mcp:commands': workMcp.commands,
    'work:load': work.load,
    'work:save': execution.saveWorkEdit,
    'work:enqueue': execution.enqueueWork,
    'work:reorder': work.reorder,
    'work:update-many': work.updateMany,
    'work:preview-moves': execution.previewWorkMoves,
    'work:organize': work.organize,
    'work:prompt-actions': work.promptActions,
    'work:delivery': work.updateDelivery,
    'work:manage': work.manage,
    'work:retry-attempt': ({ id, attemptId }) => execution.retryAttempt({ id, attemptId }),
    'work:withdraw': work.withdraw,
    'work:handoff': execution.handoffWork,
    'work:discuss': work.discuss,
    'work:acceptance-checks': work.reviewChecks,
    'work:acceptance-check': work.setWorkAcceptanceCheck,
    'work:stop': execution.stopWork,
    'window:inbox-notification': (value, record) => {
      if (process.platform !== 'darwin' || !Notification.isSupported() || !record ||
          !value || !['work', 'chat'].includes(value.kind) || typeof value.id !== 'string' || !/^[\w:-]{1,128}$/.test(value.id) ||
          value.kind === 'chat' && (typeof value.hostId !== 'string' || !/^[\w-]{1,128}$/.test(value.hostId))) return false
      const target = { kind: value.kind, id: value.id, hostId: value.hostId, directory: typeof value.directory === 'string' ? value.directory.slice(0, 4096) : '' }
      const note = new Notification({ title: value.kind === 'work' ? '任务等待验收' : 'Codex 有新的回复',
        body: typeof value.title === 'string' ? value.title.slice(0, 140) : '' })
      if (inboxNotifications.size >= 40) {
        const oldest = inboxNotifications.values().next().value
        oldest.close()
        inboxNotifications.delete(oldest)
      }
      inboxNotifications.add(note)
      note.on('close', () => inboxNotifications.delete(note))
      note.on('failed', () => inboxNotifications.delete(note))
      note.on('click', () => {
        inboxNotifications.delete(note)
        const owner = !record.window.isDestroyed() ? record : activeWindow()
        if (!owner) return
        if (owner.window.isMinimized()) owner.window.restore()
        owner.window.show()
        owner.window.focus()
        send(owner, 'window:inbox-open', target)
      })
      note.show()
      return true
    },
    'work:reconcile-execution': execution.reconcileWork,
    'work:bind-execution': execution.bindWorkChat,
    'work:binding-options': execution.workBindingOptions,
    'work:run': (id) => opened(execution.launchWork(id)),
    'work:reveal': (id) => shell.showItemInFolder(work.filename(id)),
    'project:reveal': (id) => shell.showItemInFolder(team.projectPath(id)),
    'project:share-mobile-board': (options) => shareMobileBoard(options, {
      team: team.load(), items: work.load().items, hosts: workspace.load().hosts,
      knowledge, statusLabels: workStatusLabels,
    }),
    'project:export': (id, record) => exportProject(id, record.window),
    'knowledge:update-note': knowledge.updateNote,
    'knowledge:manage': async (args) => {
      const result = await knowledge.manage(args)
      broadcast('knowledge:changed', { projectId: args.projectId, location: args.location, relative: args.relative,
        target: args.action === 'move' ? args.target : undefined })
      return result
    },
    'knowledge:locate': knowledge.locate,
    'knowledge:ranges': ({ projectId, location }) => knowledge.ranges({ projectId, location }),
    'knowledge:change-range': async (args) => {
      const result = await knowledge.ranges(args)
      if (!args.change?.preview) broadcast('knowledge:changed', { projectId: args.projectId, location: args.location })
      return result
    },
    'knowledge:file': knowledge.file,
    'knowledge:pick-range-path': async ({ kind }, record) => {
      const folder = kind === 'directory'
      const result = await dialog.showOpenDialog(record.window, {
        title: folder ? '选择资料文件夹' : '选择资料文件',
        properties: [folder ? 'openDirectory' : 'openFile'],
      })
      return result.filePaths[0]
    },
    'knowledge:pick-range-paths': async ({ folder, directory }, record) => {
      const selection = await dialog.showOpenDialog(record.window, {
        title: folder ? '选择资料文件夹' : '选择资料文件', defaultPath: typeof directory === 'string' ? directory : undefined,
        properties: [folder ? 'openDirectory' : 'openFile', 'multiSelections'],
      })
      return selection.canceled ? [] : selection.filePaths
    },
    'knowledge:list': knowledge.list,
    'knowledge:read': knowledge.read,
    'knowledge:save': knowledge.save,
    'knowledge:import-chat': importChatKnowledge,
    'knowledge:import-refresh': importChatKnowledge.refresh,
    'knowledge:history': knowledge.history,
    'knowledge:version': knowledge.version,
    'knowledge:notes': knowledge.notes,
    'knowledge:add-note': knowledge.addNote,
    'stage-template:list': templates.list,
    'stage-template:save': templates.save,
    'stage-catalog:load': stageCatalog.load,
    'stage-catalog:save': stageCatalog.save,
    'automation:cron-preview': ({ expression, timezone }) => cronTimes(expression, timezone, Date.now()),
    'automation:schedule-preview': async ({ schedule, hostId }) => {
      const times = upcomingOccurrences(schedule, Date.now())
      if (!hostId) return { times, serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      try {
        const { zone } = await remoteScheduler.timezone(hostId)
        if (zone) new Intl.DateTimeFormat('zh-CN', { timeZone: zone })
        return { times, serverTimeZone: zone }
      } catch { return { times, serverTimeZone: null } }
    },
    'automation:webhook-preview': ({ id, payload, event, action }) => automations.previewWebhook(id, payload, { event, action }),
    'automation:pause-until': async (options) => {
      const result = await automations.pauseUntil(options)
      return { ...result, state: webhook.snapshot(result.state) }
    },
    'automation:list': () => webhook.snapshot(automations.load()),
    'automation:sync-scripts': async ({ workspaceId, hostId } = {}) => {
      if (!team.load().workspaces.some(scope => scope.id === workspaceId)) throw new Error('工作区已移除。')
      const hosts = workspace.load().hosts.filter(host => host.alias && (!hostId || host.id === hostId))
      if (hostId && !hosts.length) throw new Error('找不到这个 SSH 环境。')
      return webhook.snapshot(await automations.syncScripts({ workspaceId, hosts, refresh: !!hostId }))
    },
    'automation:install-script-cli': ({ hostId } = {}) => remoteScheduler.installScriptCLI(hostId),
    'automation:observe-service': async ({ workspaceId, hostId, service } = {}) => {
      if (!team.load().workspaces.some(scope => scope.id === workspaceId)) throw new Error('工作区已移除。')
      const host = workspace.load().hosts.find(host => host.alias && host.id === hostId)
      if (!host) throw new Error('找不到这个 SSH 环境。')
      return webhook.snapshot(await automations.observeService({ workspaceId, host, service }))
    },
    'automation:save': async (draft) => webhook.snapshot(await automations.save(draft)),
    'automation:remove': async (id) => webhook.snapshot(await automations.remove(id)),
    'automation:run': automations.runNow,
    'automation:webhook-replay': (id) => automations.replayWebhook(id),
    'cache:read': (args) => cache.read(scopedCacheArgs(args)),
    'cache:search-history': (args) => cache.searchHistory(scopedCacheArgs(args)),
    'cache:write': (args) => cache.write(scopedCacheArgs(args)),
    'cache:stats': cacheStats,
    'cache:clear': async (args) => {
      const scope = scopedCacheArgs(args)
      if (scope.id && !scope.host) throw new Error('请选择缓存所属环境。')
      await artifacts.clear(scope)
      openChatHistory.invalidate(scope)
      return cache.clear(scope)
    },
    'artifact:report-frame': stageReportFrame,
    'artifact:release-frame': releaseReportFrame,
    'artifact:prepare': prepareArtifact,
    'artifact:bookmark': ({ source, bookmark }) => viewerLibrary.bookmarkFor({ ...artifactArgs(source), kind: source.kind }, bookmark),
    'artifact:inline-image': prepareInlineImage,
    'artifact:refresh-markdown': refreshMarkdown,
    'artifact:open-external': openArtifactExternally,
    'artifact:open-with': (source, record) => viewerActions.openWith(source, record.window),
    'artifact:refresh': refreshArtifact,
    'artifact:info': (source) => artifacts.info(artifactArgs(source)),
    'artifact:pdf-location': (url, record) => readArtifactPdfLocation(record.window.webContents, url),
    'artifact:citation': ({ source, citation }, record) => viewerActions.cite(source, citation, record),
    'artifact:choose-comparison': async (_source, record) => (await viewerLibrary.localSources(await chooseViewerFiles(record.window, true)))[0] || null,
    'artifact:reveal': revealArtifact,
    'artifact:copy-path': copyArtifactPath,
    'artifact:save-as': (options, record) => saveArtifactAs(options, record.window),
    'artifact:prefetch': (args) => {
      if (!Array.isArray(args)) throw new Error('附件列表无效。')
      return artifacts.prefetch(args.map(artifactArgs))
    },
    'workflow:show-markdown': (id) => shell.showItemInFolder(workspace.markdownPath(id)),
    'workflow:export-markdown': async (id, record) => {
      const { name, text } = workspace.markdownExport(id)
      const safeName = name.replace(/[\\/:*?"<>|]/g, '-')
      const result = await dialog.showSaveDialog(record.window, {
        title: '导出工作流进度',
        defaultPath: path.join(app.getPath('documents'), safeName + ' · 进度.md'),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      })
      if (result.canceled || !result.filePath) return false
      await fs.writeFile(result.filePath, text, { mode: 0o600 })
      return true
    },
    'voice:start': (locale, record) => {
      if (voiceOwnerId !== undefined) return false
      voiceOwnerId = record.window.id
      const started = voice.start(locale)
      if (!started) voiceOwnerId = undefined
      return started
    },
    'voice:stop': (_options, record) => voiceOwnerId === record.window.id && voice.stop(),
    'voice:cancel': (_options, record) => voiceOwnerId === record.window.id && voice.cancel(),
    'workflow:save': workspace.saveWorkflow,
    'workflow:remove': workspace.removeWorkflow,
    'workflow:run': startLinkedWorkflow,
    'workflow:retry-preview': workspace.previewRetryBranch,
    'workflow:suggest': suggestWorkflow,
    'workflow:stop': workspace.stop,
    'workflow:approve': (options) => workspace.approve(options),
    'host:save': workspace.saveHost,
    'ssh:list-hosts': () => listSshHosts(),
    'ssh:connect': connectSshHost,
    'host:remove': workspace.removeHost,
    'system:copy-text': (text) => {
      if (typeof text !== 'string') throw new TypeError('复制内容必须为文本。')
      clipboard.writeText(text)
    },
    'system:directory': async (_options, record) => {
      const result = await dialog.showOpenDialog(record.window, { title: '选择项目目录', properties: ['openDirectory'] })
      return result.canceled ? null : result.filePaths[0]
    },
    'system:images': (_options, record) => chooseImages(record.window),
    'system:image-attachments': (_options, record) => chooseImageAttachments(record.window),
    'system:import-image': importImageAttachment,
    'system:preview': previewFile,
    'system:save-file': (options, record) => downloadFile(options, record.window),
    'system:cancel-download': downloads.cancel,
    'system:show-file': async (args) => {
      if (args.host) return false
      const { target } = await workspacePath(args)
      shell.showItemInFolder(target)
      return true
    },
    'system:open-link': openWebLink,
    'codex:start-run': async (options, record) => {
      const builtIn = assistantContext(options)
      if (builtIn) {
        const { workspaceId, host, input } = builtIn
        if (!input.sessionId && assistantStarting.has(workspaceId)) throw new Error('工作台 Agent 正在打开会话，请稍后再发送。')
        if (!input.sessionId) assistantStarting.add(workspaceId)
        try {
          const accepted = Promise.withResolvers()
          const run = codex.startRun(input, (event) => {
            if (event.type === 'status' && event.turnAccepted) accepted.resolve()
            if (event.type !== 'thread' || event.sessionId === input.sessionId) return
            const chat = assistantSessions.save(workspaceId, { hostId: host.id, sessionId: event.sessionId,
              directory: event.thread?.cwd || input.cwd })
            broadcast('workspace-assistant:changed', { workspaceId, chat })
          })
          void run.completion.finally(() => assistantStarting.delete(workspaceId))
          return await chatDelivery(codex, run, input, accepted.promise)
        } catch (error) { assistantStarting.delete(workspaceId); throw error }
      }
      const runtime = runtimeFor(options)
      const linkedChat = runtime === codex ? execution.chatWork.prepare(options, options?.workContext, { direct: true }) : undefined
      try {
        const input = withChatDelegation(options, record, linkedChat)
        const followUp = !input.sessionId && !input.agentId && options.workContext?.continueWorkId
          ? work.prepareFollowUp(options.workContext, input.host) : undefined
        if (followUp) {
          if (!input.workDelegation) throw new Error('无法加载任务上下文，请重新打开任务。')
          input.workDelegation.instructions += '\n\n' + followUp.instructions
        }
        if (linkedChat) {
          if (!input.workDelegation) throw new Error('无法加载任务工作台，请从任务卡重新打开会话。')
          const accepted = Promise.withResolvers()
          const run = runtime.startRun({ ...input, trackWorkTurn: true }, event => {
            linkedChat.onRun(event)
            if (event.type === 'status' && event.turnAccepted) accepted.resolve()
          })
          return await chatDelivery(runtime, run, input, accepted.promise).finally(linkedChat.release)
        }
        const run = input.agentId ? execution.launchAgentChat(input)
          : runtime.startRun(input, followUp?.onEvent)
        return { id: run.id }
      } catch (error) {
        linkedChat?.release()
        throw error
      }
    },
    'codex:enqueue-turn': async (options, record) => {
      const builtIn = assistantContext(options)
      if (builtIn) return codex.enqueueTurn(builtIn.input)
      const runtime = runtimeFor(options)
      const linkedChat = runtime === codex ? execution.chatWork.prepare(options, options?.workContext) : undefined
      try {
        const input = withChatDelegation(options, record, linkedChat)
        return await runtime.enqueueTurn({ ...input, linkedChat })
      } finally {
        linkedChat?.release()
      }
    },
    'codex:cancel-run': async (id) => await codex.cancelRun(id) || demo.cancelRun(id),
    'codex:active-runs': () => [...codex.activeRuns(), ...demo.activeRuns()],
    'codex:prepare-chat': (options, record) => {
      if (runtimeFor(options) !== codex) return false
      const builtIn = assistantContext(options)
      const input = builtIn?.input || withChatDelegation(options, record)
      return codex.prepareAgentChat(input)
    },
    'codex:fork-thread-at-turn': (options, record) => {
      if (runtimeFor(options) !== codex) throw new Error('当前执行环境不支持此操作。')
      return codex.forkThreadAtTurn({ ...options, workDelegation: withChatDelegation(options, record).workDelegation })
    },
    'codex:restart-backend': ({ hostId } = {}) => {
      const host = workspace.load().hosts.find(item => item.id === hostId)
      if (!host || host.alias === demoHost) throw new Error('请选择要重启的执行环境。')
      const busy = work.load().items.some(item => {
        if (item.status !== 'running') return false
        const attempt = item.attempts?.find(entry => entry.id === item.runId)
        return (attempt?.hostId || item.sessionHostId || item.hostId) === host.id
      })
      if (busy) throw new Error('该执行环境有看板任务正在运行，暂不能重启 Codex 后端。')
      return codex.restartBackend({ host: host.alias || undefined })
    },
    'codex:watch-open-chats': (chats, record) => {
      if (!Array.isArray(chats)) throw new Error('会话列表无效。')
      const hosts = new Map(workspace.load().hosts.map(host => [host.id, host]))
      openChatHistory.watch(record.window.id, chats.flatMap(chat => {
        const profile = hosts.get(chat?.hostId)
        if (!profile || profile.alias === demoHost || typeof chat.id !== 'string' || !chat.id) return []
        return [{ id: chat.id, hostId: profile.id, host: profile.alias || undefined, cacheHost: profile.id + ':' + (profile.alias || ''),
          foreground: chat.foreground === true }]
      }))
    },
  }
  const methods = {
    'codex:status': 'status',
    'codex:diagnose': 'diagnose',
    'codex:list-threads': 'listThreads',
    'codex:read-thread': 'readThread',
    'codex:list-models': 'listModels',
    'codex:get-defaults': 'getCodexDefaults',
    'codex:list-skills': 'listSkills',
    'codex:update-thread-settings': 'updateThreadSettings',
    'codex:respond': 'respondToRequest',
    'codex:set-goal': 'setGoal',
    'codex:get-goal': 'getGoal',
    'codex:clear-goal': 'clearGoal',
    'codex:compact': 'compact',
    'codex:rename-thread': 'renameThread',
    'codex:archive-thread': 'archiveThread',
    'codex:unarchive-thread': 'unarchiveThread',
    'codex:delete-thread': 'deleteThread',
    'codex:list-queue': 'listQueue',
    'codex:reorder-queued': 'reorderQueued',
    'codex:edit-queued': 'editQueued',
    'codex:ack-queued-edit': 'ackQueuedEdit',
    'codex:read-run-details': 'readRunDetails',
    'codex:read-rate-limits': 'readRateLimits',
    'codex:promote-queued': 'promoteQueued',
    'codex:interrupt-queue-head': 'interruptAndStartQueued',
    'codex:cancel-thread': 'cancelThread',
    'codex:delete-queued': 'deleteQueued',
  }
  for (const [channel, method] of Object.entries(methods)) {
    handlers[channel] = (options, record) => {
      const runtime = runtimeFor(options)
      if (runtime === codex && method === 'setGoal' && !['paused', 'complete'].includes(options?.status)) {
        const builtIn = assistantContext(options)
        const workDelegation = builtIn?.input.workDelegation || withChatDelegation(options, record).workDelegation
        return runtime.setGoal({ ...options, workDelegation })
      }
      if (!runtime[method]) {
        if (method === 'listQueue') return { items: [] }
        if (method === 'listSkills') return []
        throw new Error('当前执行环境不支持此操作。')
      }
      if (['archiveThread', 'unarchiveThread', 'deleteThread'].includes(method)) {
        return Promise.resolve(runtime[method](options)).then(async (result) => {
          const profile = workspace.load().hosts.find(({ id, alias }) => options?.host ? alias === options.host : id === 'local')
          const cacheHost = profile?.id || (options?.host === demoHost ? 'demo' : undefined)
          if (!cacheHost) return result
          const scope = scopedCacheArgs({ host: cacheHost })
          try {
            await cache.clear({ ...scope, id: 'catalog' })
            if (method !== 'deleteThread') cache.setHistoryArchived({ ...scope, id: options.id, archived: method === 'archiveThread' })
            if (method === 'deleteThread') {
              await cache.clear({ ...scope, id: options.id })
              await artifacts.clear({ ...scope, id: options.id })
            }
          } catch (error) { console.error('Failed to clear Codex session cache:', error.message) }
          return result
        })
      }
      return runtime[method](options)
    }
  }
  for (const [channel, handler] of Object.entries(handlers)) secureHandle(channel, handler)
}

function installMenu() {
  const menuAction = (label, accelerator, action) => ({
    label,
    accelerator,
    click: (_item, window) => performWindowAction(action, window),
  })
  const template = [
    { label: app.name, submenu: [
      { role: 'about' }, { type: 'separator' },
      menuAction('偏好设置…', 'CommandOrControl+,', 'settings'),
      ...(!onWindows ? [{ type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }] : []),
      { type: 'separator' }, { role: 'quit' },
    ] },
    { label: '文件', submenu: [
      menuAction('新建窗口', 'CommandOrControl+N', 'new-window'),
      { label: '打开文件预览…', accelerator: 'CommandOrControl+O', click: (_item, window) => {
        const record = windows.get(window?.id) || activeWindow()
        if (record) void imageWindows.chooseFiles(record, window || record.window).catch(error => dialog.showErrorBox('无法打开文件', error.message))
      } },
      { label: '最近打开的文件…', click: (_item, window) => {
        const record = windows.get(window?.id) || activeWindow()
        if (!record) return
        const recent = viewerLibrary.listRecent().slice(0, 12)
        const items = recent.map(({ source, context, bookmark }) => ({
          label: path.basename(source.path) + (bookmark ? ' · 阅读书签' : ''),
          sublabel: [source.host || '本机', context?.chatTitle || source.cwd].filter(Boolean).join(' · '),
          click: () => {
            const sources = recent.map(entry => entry.source)
            void imageWindows.open({ galleryId: randomUUID(), count: sources.length, index: sources.indexOf(source), source,
              independent: true, context, bookmark }, record, sources).catch(error => dialog.showErrorBox('无法打开文件', error.message))
          },
        }))
        Menu.buildFromTemplate(items.length ? items : [{ label: '暂无最近打开的文件', enabled: false }]).popup({ window: window || record.window })
      } },
      menuAction('关闭标签页', 'CommandOrControl+W', 'close-tab'),
      { label: '关闭窗口', accelerator: process.platform === 'darwin' ? 'Command+Shift+W' : 'Alt+F4',
        click: (_item, window) => {
          const focused = window || BrowserWindow.getFocusedWindow()
          if (imageWindows?.closeFocused(focused)) return
          (windows.get(focused?.id) || activeWindow())?.window.close()
        } },
    ] },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '显示', submenu: [
      menuAction('切换侧边栏', 'CommandOrControl+\\', 'toggle-sidebar'),
      menuAction('切换分屏', 'CommandOrControl+Alt+\\', 'toggle-split'),
      { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      { type: 'separator' }, { role: 'togglefullscreen' },
      { label: '恢复默认配色', click: (_item, window) => {
        const record = windows.get(window?.id) || activeWindow()
        if (record) updateWindowSettings({ theme: 'system', palette: null }, record)
      } },
    ] },
    ...(onWindows ? [] : [{ role: 'windowMenu' }]),
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', focusOrCreateWindow)
  app.whenReady().then(async () => {
    const userData = app.getPath('userData')
    windowSettings = createWindowSettings(path.join(userData, 'window-settings.json'))
    workspace = createWorkspace({
      directory: app.isPackaged ? app.getPath('home') : path.resolve(app.getAppPath(), '..'),
      codex,
      remoteOwnsHost: (id) => remoteBoard?.ownsHost(id, workspace?.load().hosts.find((host) => host.id === id)?.alias),
      filename: path.join(userData, 'workspace.json'),
      events: (value) => {
        broadcast('workspace:changed', value)
        workDispatcher?.schedule()
        automations?.observeWorkspace(value)
      },
      contextFor: (id) => team?.load().workspaces.find((item) => item.id === id)?.context || '',
      resolveAgent: (id) => team?.load().agents.find((agent) => agent.id === id),
      resolveProject: (id) => team?.load().projects.find((project) => project.id === id),
      workspaceAccess: (context) => assistant?.forChat({ ...context, internal: true }),
    })
    team = createLocalTeam({
      filename: path.join(userData, 'team.json'),
      hosts: () => workspace.load().hosts,
      emit: (state) => broadcast('team:changed', publicTeamSnapshot(state)),
      references: (kind, id) => work?.allItems().some((item) => kind === 'project' ? item.projectId === id : item.assignee?.kind === kind && item.assignee.id === id)
        || automations?.load().automations.some((rule) => kind === 'project' ? rule.projectId === id : kind === 'agent' ? rule.agentId === id : kind === 'squad' && rule.squadId === id)
        || workspace.load().workflows.some((flow) => kind === 'project' ? flow.projectId === id : kind === 'agent' && flow.tasks.some((task) => task.agentId === id)),
    })
    knowledge = createKnowledge({ directory: path.join(userData, 'knowledge'), getTeam: team.load,
      getHosts: () => workspace.load().hosts,
      assignNote: ({ projectId, note, agentId, doc }) => {
        const { projects, agents } = team.load()
        const project = projects.find(entry => entry.id === projectId)
        const agent = agents.find(entry => entry.id === agentId && !entry.archivedAt && entry.workspaceId === project?.workspaceId)
        if (!agent || agent.projectId && agent.projectId !== project.id) throw new Error('请选择此项目可用的 Agent。')
        const id = 'note-' + note.id
        const existing = work.get(id)
        if (existing) return { workId: existing.id, number: existing.number }
        const directory = (agent.hostId === project.hostId ? project.directory : project.environments?.find(env => env.hostId === agent.hostId)?.directory) || agent.directory
        const item = work.enqueue({id, workspaceId: project.workspaceId, projectId, hostId: agent.hostId, directory,
          assignee: { kind: 'agent', id: agent.id }, title: '处理批注 · ' + doc.relative,
          description: [note.text, note.quote && '引用原文\n' + note.quote, doc.relative + ' · ' + note.revision,
            ...((note.replies || []).map(reply => reply.text))].filter(Boolean).join('\n\n'),
          deliverables: [{ path: doc.absolute, label: doc.relative, hostId: doc.hostId, directory: doc.directory }] })
        return { workId: item.id, number: item.number }
      },
      renameReferences: (oldDoc, newDoc) => {
        for (const item of work.load().items) {
          const matches = ref => (ref.hostId || item.hostId) === oldDoc.hostId && ref.path === oldDoc.absolute
          if (item.deliverables?.some(matches)) work.save({id:item.id, deliverables:item.deliverables.map(ref => matches(ref)
            ? {...ref,path:newDoc.absolute,label:ref.label === oldDoc.relative ? newDoc.relative : ref.label} : ref)}, true)
        }
      } })
    work = createWorkItems({
      directory: path.join(userData, 'work'),
      getTeam: team.load,
      getHosts: () => workspace.load().hosts,
      projectForDirectory: team.projectForDirectory,
      automationReference: (ids) => automations?.load().automations.find((rule) => ids.has(rule.action?.workId) || (rule.triggers?.some(trigger => ids.has(trigger.schedule?.workId)) || ids.has(rule.schedule?.workId)))?.name,
      events: (value) => {
        broadcast('work:changed', value)
        workDispatcher?.schedule()
        remoteBoard?.schedule()
        automations?.observeWork(value)
      },
    })
    projectMemory = createProjectMemory(path.join(userData, 'project-memory'))
    importChatKnowledge = createChatKnowledge({
      directory: path.join(userData, 'knowledge', 'chat-imports'), getTeam: team.load, getHosts: () => workspace.load().hosts,
      readThread: codex.readThread, knowledge, changed: (change) => broadcast('knowledge:changed', change),
    })
    execution = createTeamExecution({ codex, team, work, workspace, projectMemory, prepareWorktree: createTaskWorktree(path.join(userData, 'worktrees')),
      workspaceAccess: (context) => assistant.forChat({ ...context, internal: true }),
      readWorkReport: readAcceptanceReport,
      remoteOwnsHost: (id) => remoteBoard?.ownsHost(id, workspace.load().hosts.find((host) => host.id === id)?.alias),
      remoteOwnsCard: (id) => remoteBoard?.owned(id),
      stopRemoteCard: (target) => remoteBoard?.cancelCard(target),
      refreshRemoteCard: (id) => remoteBoard?.refreshCard(id),
      onAvailable: () => workDispatcher?.schedule() })
    async function prepareBackgroundAgent(workspaceId, hostId) {
      const host = workspace.load().hosts.find(entry => entry.id === hostId)
      if (!workMcp || !host?.alias) return
      await workMcp.syncBackgroundAgent(workspaceId, host).catch(error => console.warn('Pocket MCP:', error.message))
    }
    remoteBoard = createRemoteBoard({ root: path.join(userData, 'remote-board'), work, plan: execution.planRemoteBoard,
      apply: execution.applyRemoteBoard, prepareAgent: prepareBackgroundAgent })
    workDispatcher = createWorkDispatcher({ work, launchWork: execution.launchWork, dispatchBlock: execution.dispatchBlock })
    workDispatcher.schedule()
    const restoreMcpLinks = () => { void workMcp?.restoreAgentLinks().catch(error => console.warn('Pocket MCP reconnect:', error.message)) }
    workTrackingTimer = setInterval(() => { void execution.refreshTracking(); restoreMcpLinks() }, 12_000)
    workTrackingTimer.unref()
    void execution.refreshTracking()
    webhook = createAutomationWebhook({
      filename: path.join(userData, 'webhook-port'),
      trigger: (id, token, delivery) => automations.triggerWebhook(id, token, delivery),
      changed: () => broadcast('automation:changed', webhook.snapshot(automations.load())),
    })
    remoteScheduler = createRemoteScheduler({
      resolveHost: (id) => workspace.load().hosts.find((host) => host.id === id),
      resolveWorkflow: (rule) => workspace.remotePlan(rule.action.workflowId, rule.action.taskId, rule.workspaceId),
      prepareAgent: prepareBackgroundAgent,
    })
    automations = createAutomationScheduler({
      filename: path.join(userData, 'automations.json'),
      launch: execution.launchAutomation,
      remoteScheduler,
      importRemoteWorkflow: (record) => workspace.importRemoteRun(record),
      currentWorkspace: workspace.load,
      emit: (state) => broadcast('automation:changed', webhook.snapshot(state)),
    })
    assistantSessions = assistantChats(path.join(userData, 'workspace-assistant.json'))
    assistant = createWorkspaceAssistant({ team, workspace, work, execution, knowledge, automations, codex, startWorkflow: startLinkedWorkflow,
      onKnowledgeChanged: (change) => broadcast('knowledge:changed', change) })
    async function recoverAgentCall({ workspaceId, host: alias, threadId, background }, args) {
      const host = workspace.load().hosts.find(entry => entry.alias === alias)
      if (!host) throw new Error('执行环境已移除。')
      const access = location => assistant.forChat({ workspaceId, home: host, internal: true, location })
      if (background) return access({ hostId: host.id }).handle(args)
      const turnId = await codex.liveTurn({ id: threadId, host: alias })
      if (!turnId) throw new Error('原会话的执行轮次已结束。')
      const bound = execution.recoveredBoardTool({ workspaceId, host, threadId, turnId })
      const cwd = bound?.item.attempts?.find(entry => entry.id === bound.item.runId)?.directory ||
        (await codex.readThread({ id: threadId, host: alias, limit: 1 })).thread.cwd
      const projectId = bound?.item.projectId ?? projectAt(team.load().projects, workspaceId, host, cwd)?.id
      const workAccess = access({ hostId: host.id, projectId, taskId: bound?.item.id })
      const event = { host: alias, sessionId: threadId, turnId, rootTurnId: turnId, cwd }
      if (args.area !== 'board' && args.area) return workAccess.handle(args, event)
      const board = bound?.board || createChatDelegation({
        options: { host: alias, cwd, workContext: { workspaceId, hostId: host.id } },
        team, workspace, execution, publish: event => broadcast('codex:event', event),
      })
      const route = routedDelegation(withWorkspaceTool(board, workAccess), 'pocket_workspace', args)
      if (!route.delegation) throw new Error('没有找到当前会话的工作台权限。')
      const write = boardWriteKey(route.args)
      const receiptId = write && 'mcp-' + createHash('sha256').update(JSON.stringify([threadId, turnId, write])).digest('hex')
      return route.delegation.handle(route.args, { ...event, receiptId })
    }
    workMcp = createWorkMcp({ filename: path.join(userData, 'work-mcp.json'), work, getTeam: team.load,
      getHosts: () => workspace.load().hosts, appVersion: app.getVersion(), recoverAgentCall,
      workspaceAccess: (workspaceId, host, internal) => assistant.forChat({
        workspaceId, home: host || workspace.load().hosts.find(entry => entry.id === 'local'), internal,
      }) })
    await workMcp.start()
    restoreMcpLinks()
    automations.observeWork(work.load())
    automations.observeWorkspace(workspace.load())
    automations.refresh()
    // Let the workbench establish its SSH tunnel before polling monitors.
    setTimeout(() => void automations.refreshRemote(), 3_000).unref()
    webhook.snapshot(automations.load())
    powerMonitor.on('resume', () => {
      automations.refresh()
      void automations.refreshRemote()
      void execution.refreshTracking()
      restoreMcpLinks()
      openChatHistory?.resume()
      broadcast('window:resume', null)
    })
    cache = createCache(path.join(app.getPath('userData'), 'cache'))
    openChatHistory = createOpenChatHistory({ read: codex.readThread, readHeader: codex.readThreadHeader, write: cache.write,
      updated: (id, update) => send(windows.get(id), 'chat-history:updated', update) })
    downloads = createDownloads({
      codex: {
        fileInfo: (options) => codex.fileInfo({ ...options, referencedFile: true }),
        streamFile: (options) => codex.streamFile({ ...options, referencedFile: true }),
      },
      directory: path.join(app.getPath('userData'), 'downloads'),
      emit: (event) => broadcast('download:event', event),
    })
    artifacts = createArtifactStore({
      codex,
      root: path.join(app.getPath('userData'), 'artifact-cache'),
      staging: path.join(app.getPath('userData'), 'artifact-staging'),
    })
    imagePreview = createImagePreview({ artifacts, nativeImage })
    viewerLibrary = createViewerLibrary({ recentPath: path.join(app.getPath('userData'), 'recent-artifacts.json') })
    viewerActions = createViewerActions({
      dialog, nativeImage, clipboard, openFile: openArtifactExternally, localArtifact,
      settingsFile: path.join(app.getPath('userData'), 'artifact-open-apps.json'),
      hosts: () => workspace.load().hosts,
      sendCitation: (owner, payload) => {
        if (!owner || owner.window.isDestroyed()) return
        if (owner.window.isMinimized()) owner.window.restore()
        owner.window.show()
        owner.window.focus()
        send(owner, 'artifact:citation', payload)
      },
    })
    imageWindows = createImageWindows({
      BrowserWindow, ipcMain, screen,
      getTheme: () => effectiveTheme(windowSettings.read().theme),
      sendOwner: send,
      preview: { prepare: (source, size) => imagePreview.prepare(artifactArgs(source), size), thumbnail: viewerThumbnail },
      library: viewerLibrary,
      documents: {
        prepare: prepareArtifact,
        prepareInlineImage,
        refreshMarkdown,
        prefetch: (sources) => artifacts.prefetch(sources.map(artifactArgs)),
        stageReportFrame, releaseReportFrame,
      },
      actions: { ...viewerActions, open: openArtifactExternally, reveal: revealArtifact, copyPath: copyArtifactPath, saveAs: saveArtifactAs,
        choose: chooseViewerFiles, refresh: refreshArtifact, info: (source) => artifacts.info(artifactArgs(source)),
        pdfLocation: readArtifactPdfLocation,
        dragFile: async (source) => {
          if (source.path.startsWith('data:')) return
          const { filename } = await localArtifact(source)
          return { file: filename, icon: await app.getFileIcon(filename, { size: 'normal' }) }
        },
        copyText: (value) => { if (typeof value === 'string' && value.length < 8 * 1024 * 1024) clipboard.writeText(value) },
        openLink: openWebLink },
      viewerSettingsPath: path.join(app.getPath('userData'), 'viewer-settings.json'),
      icon: onWindows ? windowsIcon : undefined,
    })
    protocol.handle(artifactScheme, serveArtifact)
    registerHandlers()
    installMenu()
    installTray()
    const savedWindows = windowSettings.read().windows
    if (savedWindows.length) for (const saved of savedWindows) createWindow(undefined, saved)
    else createWindow()
    nativeTheme.on('updated', () => {
      if (windowSettings.read().theme !== 'system') return
      for (const record of windows.values()) refreshWindowTheme(record)
      imageWindows.updateTheme()
    })
  }).catch((error) => {
    dialog.showErrorBox('Codex Pocket 无法启动', error.message)
    app.quit()
  })

  app.on('activate', focusOrCreateWindow)
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !tray) app.quit()
  })
  app.on('before-quit', event => {
    if (quitting) return
    if (!chatShutdown.beforeQuit(event)) return
    quitting = true
    if (hasWorkbenchWindows()) saveOpenWindows()
    tray?.destroy()
    voice.cancel()
    downloads?.shutdown()
    openChatHistory?.shutdown()
    artifacts?.shutdown()
    webhook?.shutdown()
    automations?.shutdown()
    workDispatcher?.shutdown()
    workMcp?.shutdown()
    remoteBoard?.shutdown()
    clearInterval(workTrackingTimer)
    work?.shutdown()
    team?.shutdown()
    workspace?.shutdown()
    demo.shutdown?.()
    codex.shutdown()
  })
}
