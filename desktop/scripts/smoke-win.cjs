const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const WebSocket = require('ws')

const fakeCodex = String.raw`
const { createInterface } = require('node:readline')

if (process.argv.includes('--version')) {
  console.log('codex-cli 0.172.0-pocket-smoke')
  process.exit(0)
}
if (process.argv.includes('proxy')) process.exit(1)

const thread = {
  id: 'a1111111-1111-4111-8111-111111111111',
  cwd: process.env.POCKET_TEST_PROJECT,
  name: 'Windows smoke fixture',
  createdAt: 1750000000, updatedAt: 1750000000,
  status: { type: 'idle' },
  canAcceptDirectInput: true,
  model: 'test-model', reasoningEffort: 'low',
}
const turn = { id: 'fixture-turn', status: 'inProgress', items: [] }
const write = (value) => console.log(JSON.stringify(value))
const input = createInterface({ input: process.stdin })
input.on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const respond = (result) => write({ id, result })
  switch (method) {
    case 'initialize': respond({ userAgent: 'fixture/1', codexHome: process.env.POCKET_TEST_PROJECT }); break
    case 'thread/list':
    case 'thread/items/list':
    case 'thread/turns/list':
    case 'model/list': respond({ data: [], nextCursor: null }); break
    case 'thread/start':
      if (params.cwd !== thread.cwd) {
        write({ id, error: { code: -32602, message: 'Fixture received the wrong Windows working directory.' } })
        return
      }
      respond({ thread, model: thread.model, reasoningEffort: 'low', serviceTier: 'default' })
      break
    case 'thread/read': respond({ thread }); break
    case 'turn/start':
      respond({ turn })
      write({ method: 'turn/started', params: { threadId: thread.id, turn: { ...turn, startedAt: 1750000000 } } })
      write({ method: 'thread/tokenUsage/updated', params: {
        threadId: thread.id, turnId: turn.id,
        tokenUsage: { last: { totalTokens: 1200 }, modelContextWindow: 4000 }
      } })
      setTimeout(() => write({ method: 'turn/completed', params: {
        threadId: thread.id, turn: { ...turn, status: 'completed', completedAt: 1750000001 }
      } }), 60)
      break
    default: write({ id, error: { code: -32601, message: 'Method not found' } })
  }
})
`

async function until(operation, label, timeout = 25_000) {
  const expires = Date.now() + timeout
  let failure
  while (Date.now() < expires) {
    try {
      const result = await operation()
      if (result) return result
    } catch (error) { failure = error }
    await delay(130)
  }
  throw new Error(label + (failure ? '\n' + failure.message : ''))
}

async function connect(url) {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  let nextId = 0
  const waiting = new Map()
  socket.addEventListener('message', ({ data }) => {
    const response = JSON.parse(data)
    const handler = waiting.get(response.id)
    if (handler) handler(response)
  })
  socket.addEventListener('close', () => {
    for (const handle of waiting.values()) handle({ error: { message: 'DevTools connection closed.' } })
  })
  function request(method, params = {}) {
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        waiting.delete(id)
        reject(new Error('DevTools timed out at ' + method))
      }, 9000)
      waiting.set(id, (response) => {
        clearTimeout(timeout)
        waiting.delete(id)
        if (response.error) reject(new Error(response.error.message))
        else resolve(response.result)
      })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async function evaluate(expression) {
    const result = await request('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }
  return { request, evaluate, close: () => socket.close() }
}

function inspectTitlebarPalette() {
  const style = (selector) => getComputedStyle(document.querySelector(selector))
  const probe = document.createElement('span')
  probe.hidden = true
  document.body.append(probe)
  function parseColor(value) {
    probe.style.color = `color(from ${value} srgb r g b / alpha)`
    const normalized = getComputedStyle(probe).color.match(/^color\(srgb\s+(.+)\)$/)
    if (!normalized) throw new Error('Cannot convert computed color to sRGB: ' + value)
    const [r, g, b, opacity = 1] = normalized[1].trim().split(/[\s,/]+/).map(Number)
    return { rgb: [r, g, b], opacity }
  }
  function composite(layer, under) {
    return layer.rgb.map((component, index) => component * layer.opacity + under[index] * (1 - layer.opacity))
  }
  function luminance(rgb) {
    return [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
      const component = rgb[index]
      return sum + weight * (component <= 0.04045 ? component / 12.92 : ((component + 0.055) / 1.055) ** 2.4)
    }, 0)
  }
  try {
    const titlebar = parseColor(style('.titlebar').backgroundColor)
    const search = style('.titlebar-search')
    const searchFill = composite(parseColor(search.backgroundColor), titlebar.rgb)
    const ink = luminance(composite(parseColor(search.color), searchFill))
    const fill = luminance(searchFill)
    return {
      contrast: (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05),
      sidebar: style('.session-list').backgroundColor,
      canvas: style('.main-pane').backgroundColor,
    }
  } finally { probe.remove() }
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This smoke test requires native Windows.')
  const executable = path.resolve(process.argv[2])
  const directory = await mkdtemp(path.join(tmpdir(), 'Codex Pocket smoke '))
  const userData = path.join(directory, 'app-data')
  const npmDirectory = path.join(directory, 'npm')
  const codexBin = path.join(npmDirectory, 'node_modules', '@openai', 'codex', 'bin')
  const project = path.join(directory, 'project')
  const home = path.join(directory, 'home')
  const ssh = path.join(home, '.ssh')
  const attachment = path.join(directory, 'outside report.md')
  const dataFile = path.join(directory, 'outside report.json')
  let app
  let browser
  let picture
  let assistant
  try {
    await Promise.all([mkdir(codexBin, { recursive: true }), mkdir(project), mkdir(path.join(ssh, 'config.d'), { recursive: true })])
    await Promise.all([
      writeFile(path.join(npmDirectory, 'codex.cmd'), '@echo This shim must not be executed\r\n@exit /b 1\r\n'),
      writeFile(path.join(codexBin, 'codex.js'), fakeCodex),
      writeFile(attachment, '# Windows cached Markdown\n'),
      writeFile(dataFile, '{"platform":"win32"}\n'),
      writeFile(path.join(ssh, 'config'), 'Include config.d/*.conf\n'),
      writeFile(path.join(ssh, 'config.d', 'host.conf'), 'Host wgc\n  HostName windows-smoke.invalid\n  User fixture\n'),
    ])
    app = spawn(executable, ['--remote-debugging-port=0', '--disable-gpu'], {
      env: { ...process.env, USERPROFILE: home, CODEX_POCKET_DESKTOP_DATA: userData, POCKET_TEST_PROJECT: project,
        PATH: npmDirectory + path.delimiter + process.env.PATH },
      stdio: 'ignore',
      windowsHide: true,
    })
    const port = await until(async () => {
      if (app.exitCode !== null) throw new Error('Pocket exited with ' + app.exitCode)
      return Number((await readFile(path.join(userData, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/, 1)[0])
    }, 'Packaged app did not expose its Windows smoke session.')
    const pages = async () => (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
    const tab = await until(async () => (await pages()).find((page) => page.type === 'page'), 'Packaged app has no desktop window.')
    browser = await connect(tab.webSocketDebuggerUrl)
    await until(() => browser.evaluate('document.querySelector(".app-shell")?.dataset.platform === "win32"'),
      'Windows shell and renderer did not start.')
    assert.equal(await browser.evaluate('window.pocket.getWindowContext().then(value => value.platform)'), 'win32')
    assert.equal(await browser.evaluate('window.pocket.getWindowContext().then(value => value.appVersion)'), require('../package.json').version)
    await browser.evaluate("window.pocket.copyText('Pocket clipboard fixture')")
    const clipboardText = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8' })
    assert.equal(clipboardText.trimEnd(), 'Pocket clipboard fixture', 'The packaged app must copy chat text to the native clipboard.')
    assert.equal(await browser.evaluate(`window.pocket.updateAppearance({ theme: 'light', color: '#46345e' }).then(value => value.color)`), '#46345e')
    await until(() => browser.evaluate('document.documentElement.dataset.theme === "light"'), 'Windows renderer did not follow the selected theme.')
    assert.equal(await browser.evaluate(`(async () => {
      const faces = await document.fonts.load('13px "Geist Mono Variable"', 'Codex')
      return faces.some(face => face.status === 'loaded')
    })()`), true, 'Bundled code font did not load in the packaged renderer.')
    assert.equal(await browser.evaluate(`(() => {
      const search = document.querySelector('.titlebar-search').getBoundingClientRect()
      const tools = document.querySelector('.titlebar-tools').getBoundingClientRect()
      return search.right <= tools.left && tools.right <= innerWidth - 140
    })()`), true, 'Title bar controls overlap one another or the Windows caption buttons.')
    for (const [theme, color, expectedSidebar, expectedCanvas] of [['light', '#000000', 'rgb(244, 243, 246)', 'rgb(251, 251, 251)'], ['dark', '#ffffff', 'rgb(21, 21, 25)', 'rgb(17, 17, 20)']]) {
      await browser.evaluate(`window.pocket.updateAppearance(${JSON.stringify({ theme, color })})`)
      await until(() => browser.evaluate(`document.documentElement.dataset.theme === ${JSON.stringify(theme)} &&
        document.querySelector('.app-shell').style.getPropertyValue('--window-color') === ${JSON.stringify(color)}`),
        'Renderer did not apply the custom window tint.')
      await until(async () => {
        const { contrast, sidebar, canvas } = await browser.evaluate(`(${inspectTitlebarPalette})()`)
        assert.ok(contrast >= 4.5, `Title bar text contrast under the ${theme} custom tint was ${contrast}.`)
        assert.equal(sidebar, expectedSidebar, 'The conversation list should use the theme sidebar fill.')
        assert.equal(canvas, expectedCanvas, 'The page should use the theme canvas fill.')
        assert.notEqual(sidebar, canvas, 'The sidebar and canvas should have distinct surface colors.')
        return true
      }, 'The conversation surfaces and title bar did not finish applying the ' + theme + ' palette.')
    }
    assert.equal(await browser.evaluate('window.pocket.status({}).then(value => value.version)'), 'codex-cli 0.172.0-pocket-smoke')
    assert.equal(await browser.evaluate("window.pocket.listSshHosts().then(hosts => hosts.find(host => host.alias === 'wgc')?.hostname)"), 'windows-smoke.invalid')

    const id = await browser.evaluate(`(async () => {
      window.smokeEvents = []
      window.pocket.onCodexEvent(event => window.smokeEvents.push(event))
      const item = await window.pocket.enqueueWorkItem({
        title: 'Windows execution fixture', workspaceId: 'personal',
        hostId: 'local', directory: ${JSON.stringify(project)}
      })
      return item.id
    })()`)
    const task = await until(() => browser.evaluate(`window.pocket.loadWork().then(({ items }) =>
      items.find(item => item.id === ${JSON.stringify(id)} && item.status === 'done'))`), 'Windows Task did not reach completion.')
    assert.equal(task.sessionId, 'a1111111-1111-4111-8111-111111111111')
    assert.deepEqual(await browser.evaluate('window.smokeEvents.find(event => event.contextUsage)?.contextUsage'),
      { used: 1200, capacity: 4000 })
    assert.ok(task.events.some((event) => event.kind === 'dispatch'))
    assert.ok(task.events.some((event) => event.toStatus === 'done'))

    await browser.evaluate(`document.querySelector('.rail-button[aria-label="工作"]').click()`)
    await until(() => browser.evaluate('Boolean(document.querySelector(".work-card"))'), 'The task board did not render the completed task.')
    assert.equal(await browser.evaluate("document.querySelector('.work-filter-toggle')?.getAttribute('aria-expanded')"), 'false')
    await browser.evaluate("document.querySelector('.work-filter-toggle').click()")
    await until(() => browser.evaluate("Boolean(document.querySelector('.work-filters select'))"), 'Board filters did not open.')
    for (const [theme, lane, card] of [['dark', 'rgb(23, 23, 27)', 'rgb(30, 30, 34)'], ['light', 'rgb(242, 241, 244)', 'rgb(255, 255, 255)']]) {
      await browser.evaluate(`window.pocket.updateAppearance({ theme: ${JSON.stringify(theme)} })`)
      await until(() => browser.evaluate(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`), 'Board theme was not applied.')
      await until(async () => {
        const colors = await browser.evaluate(`(() => ({
          lane: getComputedStyle(document.querySelector('.work-column')).backgroundColor,
          card: getComputedStyle(document.querySelector('.work-card')).backgroundColor,
        }))()`)
        assert.deepEqual(colors, { lane, card }, 'Board columns and task cards should use their own theme fills.')
        return true
      }, 'The board did not finish switching to the ' + theme + ' palette.')
    }
    await browser.evaluate(`document.querySelector('.rail-button[aria-label="会话"]').click()`)
    await until(() => browser.evaluate('Boolean(document.querySelector(".editor-tab-strip"))'), 'The conversation workspace did not reopen.')
    const composer = `Array.from(document.querySelectorAll('.session-composer textarea')).find(input => input.getClientRects().length)`
    await until(() => browser.evaluate(`Boolean(${composer})`), 'The active chat did not show its composer.')
    await browser.evaluate(`document.fonts.ready.then(() => (${composer}).focus())`)
    async function replaceDraft(text) {
      await browser.evaluate(`(() => { const input = ${composer}; input.focus(); input.select() })()`)
      await browser.request('Input.insertText', { text })
      await until(() => browser.evaluate(`(${composer}).value === ${JSON.stringify(text)}`), 'Keyboard input did not replace the draft.')
    }
    await replaceDraft('Short draft')
    const minimumHeight = await browser.evaluate(`(${composer}).clientHeight`)
    await replaceDraft(Array(60).fill('Multiline Windows draft').join('\n'))
    await until(() => browser.evaluate(`(() => {
      const input = ${composer}
      return input.clientHeight > ${minimumHeight} && input.scrollHeight > input.clientHeight &&
        input.closest('form').offsetHeight <= input.closest('.session-main').clientHeight / 2 + 1
    })()`), 'A long draft should grow the composer and then scroll inside it.')
    await replaceDraft('Short draft')
    await until(async () => {
      const restored = await browser.evaluate(`(() => {
        const input = ${composer}
        const style = getComputedStyle(input)
        const threeLines = 3 * parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
        return { height: input.clientHeight, content: input.scrollHeight, threeLines }
      })()`)
      assert.ok(Math.abs(restored.height - restored.threeLines) <= 1 && restored.content <= restored.height + 1,
        `Short drafts should fit without scrolling at the three-line minimum. ${JSON.stringify(restored)}`)
      return true
    }, 'Removing lines did not return the composer to its three-line minimum.')

    const projectId = 'windows-smoke-project'
    await browser.evaluate(`window.pocket.saveTeamRecord({
      kind: 'project', record: { id: ${JSON.stringify(projectId)}, name: 'Windows fixture', workspaceId: 'personal',
        hostId: 'local', directory: ${JSON.stringify(project)}, serializeDirectory: true }
    })`)
    const scope = { projectId, location: 'main', relative: 'Notes/交接.md' }
    const savedKnowledge = await browser.evaluate(`window.pocket.saveKnowledge({
      ...${JSON.stringify(scope)}, revision: null, text: '# 知识库 Windows fixture'
    })`)
    assert.equal(await readFile(path.join(project, 'Notes', '交接.md'), 'utf8'), '# 知识库 Windows fixture')
    await browser.evaluate(`window.pocket.saveKnowledge({
      ...${JSON.stringify(scope)}, revision: ${JSON.stringify(savedKnowledge.revision)}, text: '# 已更新'
    })`)
    assert.equal(await browser.evaluate(`window.pocket.readKnowledgeVersion({
      ...${JSON.stringify(scope)}, id: ${JSON.stringify(savedKnowledge.revision)}, kind: 'app'
    })`), '# 知识库 Windows fixture')

    assert.match(await browser.evaluate(`window.pocket.prepareArtifact({
      path: ${JSON.stringify(attachment)}, cwd: ${JSON.stringify(project)}, cacheHost: 'local', id: ${JSON.stringify(task.sessionId)}
    }).then(value => value.text)`), /Windows cached Markdown/)
    assert.deepEqual(await browser.evaluate(`window.pocket.prepareArtifact({
      path: ${JSON.stringify(dataFile)}, cwd: ${JSON.stringify(project)}, cacheHost: 'local', id: ${JSON.stringify(task.sessionId)}
    }).then(({ mime, text }) => ({ mime, text }))`), { mime: 'text/plain', text: '{"platform":"win32"}\n' })

    const png = await readFile(path.join(__dirname, '../electron/windows-icon.png'))
    const image = { path: 'data:image/png;base64,' + png.toString('base64'), cwd: project, cacheHost: 'local', kind: 'image' }
    await browser.evaluate(`(() => {
      const source = ${JSON.stringify(image)}
      window.pocket.onImageWindowRequest(({ galleryId, requestId }) =>
        window.pocket.provideImageWindowSource({ galleryId, requestId, source }))
      return window.pocket.openImageWindow({ galleryId: 'windows-smoke', index: 0, count: 2, source })
    })()`)
    const picturePage = await until(async () => (await pages()).find((page) => page.url?.endsWith('/image-viewer.html')),
      'A separate native image window did not open.')
    picture = await connect(picturePage.webSocketDebuggerUrl)
    await until(() => picture.evaluate('document.querySelector("img")?.naturalWidth === 256'), 'The image window did not decode the PNG.')
    await picture.evaluate('window.imageViewer.togglePin()')
    await picture.evaluate('window.imageViewer.navigate(1)')
    await until(() => picture.evaluate('window.imageViewer.getState().then(state => state.pinned && state.index === 1 && !state.loading)'),
      'Pinning or image navigation failed.')
    await picture.evaluate('window.imageViewer.close()').catch(() => {})
    await until(async () => !(await pages()).some((page) => page.url?.endsWith('/image-viewer.html')), 'The image window did not close.')
    await browser.request('Page.bringToFront')

    const typeW = async () => {
      const key = { key: 'w', code: 'KeyW', modifiers: 2, windowsVirtualKeyCode: 87, nativeVirtualKeyCode: 87 }
      await browser.request('Input.dispatchKeyEvent', { ...key, type: 'rawKeyDown' })
      await browser.request('Input.dispatchKeyEvent', { ...key, type: 'keyUp' }).catch(() => {})
    }
    await browser.evaluate(`document.querySelector('.editor-group-actions button[aria-label="新建标签页"]').click()`)
    await until(() => browser.evaluate('document.querySelectorAll(".editor-tab-strip [role=tab]").length === 2'),
      'The new Windows chat tab did not open.')
    await browser.evaluate(`document.querySelector('.editor-tab-strip [aria-selected="true"]').focus()`)
    for (const [key, code, index] of [['Home', 36, 0], ['End', 35, 1]]) {
      const input = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code }
      await browser.request('Input.dispatchKeyEvent', { ...input, type: 'rawKeyDown' })
      await browser.request('Input.dispatchKeyEvent', { ...input, type: 'keyUp' })
      await until(() => browser.evaluate(`(() => {
        const tabs = [...document.querySelectorAll('.editor-tab-strip [role="tab"]')]
        return tabs[${index}] === document.activeElement && tabs[${index}].getAttribute('aria-selected') === 'true'
          && tabs.filter(tab => tab.tabIndex === 0).length === 1
      })()`), key + ' did not move selection and focus together within the tab group.')
    }
    await typeW()
    await until(() => browser.evaluate('document.querySelectorAll(".editor-tab-strip [role=tab]").length === 1'),
      'Closing a tab should reveal its neighbour.')
    assert.equal(await browser.evaluate('document.querySelectorAll(".editor-tab-strip [role=tab]").length'), 1)
    await typeW()
    await until(() => browser.evaluate('document.querySelectorAll(".editor-tab-strip [role=tab]").length === 0'),
      'Ctrl+W did not first close the active editor tab.')
    await browser.evaluate(`document.querySelector('.workspace-assistant-button').click()`)
    const assistantPages = async () => (await pages()).filter(page => page.url?.includes('?workspace-assistant=1'))
    const assistantPage = await until(async () => (await assistantPages())[0], 'The native assistant window did not open.')
    assistant = await connect(assistantPage.webSocketDebuggerUrl)
    await until(() => assistant.evaluate('Boolean(document.querySelector(".workspace-assistant-window .session-composer"))'),
      'The assistant window did not load its own chat.')
    const getAssistant = 'window.pocket.getWindowContext().then(value => ({ id: value.id, assistant: value.assistant }))'
    const first = await assistant.evaluate(getAssistant)
    assert.equal(first.assistant.workspaceId, 'personal')
    assert.notEqual(first.id, await browser.evaluate('window.pocket.getWindowContext().then(value => value.id)'))
    await browser.evaluate(`window.pocket.openWorkspaceAssistant({ workspaceId: 'personal', location: { hostId: 'local', taskId: 'fixture' } })`)
    assert.equal((await assistantPages()).length, 1, 'Reopening the same workspace should reuse its native window.')
    await until(async () => (await assistant.evaluate(getAssistant)).assistant.location.taskId === 'fixture', 'The assistant did not receive the source window context.')
    await assistant.evaluate('window.pocket.closeWindow()').catch(() => {})
    await until(async () => !(await assistantPages()).length, 'The assistant window did not close.')
    assert.ok(JSON.parse(await readFile(path.join(userData, 'window-settings.json'), 'utf8')).assistantBounds.personal.width >= 360)
    assistant.close()
    await browser.evaluate(`document.querySelector('.workspace-assistant-button').click()`)
    const reopened = await until(async () => (await assistantPages())[0], 'The assistant window did not reopen.')
    assistant = await connect(reopened.webSocketDebuggerUrl)
    await browser.request('Page.bringToFront')
    await typeW().catch(() => {})
    await until(async () => !(await pages()).some(page => page.type === 'page' && !page.url?.includes('?workspace-assistant=1')),
      'Ctrl+W did not close the empty Windows workbench.')
    await until(() => assistant.evaluate('Boolean(document.querySelector(".workspace-assistant-window .session-composer"))'),
      'Closing the source window closed or disconnected the assistant.')
    assert.ok(JSON.parse(await readFile(path.join(userData, 'window-settings.json'), 'utf8')).windows.length,
      'Closing the last workbench while the assistant is open should retain its saved bounds.')
    await assistant.evaluate('window.pocket.closeWindow()').catch(() => {})
    await until(async () => !(await pages()).some((page) => page.type === 'page'),
      'Ctrl+W did not close the empty Windows window.')
    assert.equal(app.exitCode, null, 'Window close should leave scheduling available in the Windows tray.')
    console.log('Windows package, Codex discovery, native task and context IPC, Markdown project history, local file cache, detached image and assistant windows, and Ctrl+W passed.')
  } finally {
    assistant?.close()
    picture?.close()
    browser?.close()
    if (app?.pid && app.exitCode === null) {
      try { execFileSync('taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
