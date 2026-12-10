const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const path = require('node:path')
const test = require('node:test')
const { createImageWindows } = require('./image-windows.cjs')

function source(kind, name) {
  return { kind, path: path.resolve('fixture', name), cacheHost: 'local' }
}

function setup(sources, recent = []) {
  const handlers = new Map()
  const requests = []
  const recordings = []
  const workArea = { x: 0, y: 0, width: 1280, height: 800 }
  const owner = { window: { getBounds: () => workArea } }
  let window
  class BrowserWindow extends EventEmitter {
    constructor() {
      super()
      this.id = 1
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, isDestroyed: () => false, setWindowOpenHandler() {}, send() {},
      })
      window = this
    }
    static fromWebContents() { return window }
    getBounds() { return workArea }
    isDestroyed() { return false }
    setTitle() {}
    async loadFile() {}
  }
  const windows = createImageWindows({
    BrowserWindow,
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on() {} },
    screen: { getDisplayMatching: () => ({ workArea, scaleFactor: 1 }) },
    getTheme: () => 'dark',
    preview: { prepare: async (file) => ({ name: path.basename(file.path), url: 'pocket-artifact://cache/' + path.basename(file.path) }) },
    library: {
      listDirectory: async () => ({ entries: sources, directory: 'fixture' }),
      listRecent: () => recent,
      recordRecent: (file, context) => recordings.push({ file, context }),
    },
    sendOwner: (_owner, event, request) => {
      if (event === 'image-window:request') requests.push(request)
    },
  })
  const invoke = (name, arg) => {
    const sender = window.webContents
    return handlers.get('image-viewer:' + name)({ sender, senderFrame: sender.mainFrame }, arg)
  }
  const open = (index) => windows.open({ galleryId: 'fixture', index, count: sources.length, source: sources[index], sources }, owner)
  return { open, invoke, recordings, requests, provide: (args) => windows.provideSource(args, owner) }
}

const settles = () => new Promise(resolve => setImmediate(resolve))

test('standalone preview steps through same-kind entries and lazily retrieves inline images by their original index', async () => {
  const files = [
    source('markdown', 'guide.md'), source('image', 'first.png'), source('pdf', 'report.pdf'),
    null, source('image', 'last.png'), source('markdown', 'notes.md'),
  ]
  const { open, invoke, requests, provide } = setup(files)
  await open(1)
  assert.deepEqual([invoke('state').count, invoke('state').index, invoke('state').sourceIndex], [3, 0, 1])
  const nav = await invoke('library-page', { mode: 'navigation' })
  assert.deepEqual(nav.entries.map(row => row.index), [1, 3, 4])
  assert.equal(nav.currentIndex, 1)
  await invoke('navigate', 1)
  assert.equal(requests.at(-1).index, 3)
  provide({ ...requests.at(-1), source: { ...files[1], path: 'data:image/png;base64,eA==' } })
  assert.equal(invoke('state').title, '会话图片')
  await invoke('navigate', 1)
  await settles()
  assert.equal(invoke('state').title, 'last.png')

  const chat = await invoke('library-page', { mode: 'chat' })
  assert.deepEqual(chat.entries.map(row => row.kind), ['markdown', 'image', 'pdf', 'image', 'image', 'markdown'])
  assert.equal(chat.currentIndex, 4)
  const md = chat.entries[5]
  await invoke('library-open', { mode: 'chat', index: md.index, key: md.key })
  assert.deepEqual([invoke('state').count, invoke('state').index], [2, 1])
  await invoke('navigate', 1)
  assert.equal(invoke('state').title, 'guide.md')
})

test('directory and recent views keep a typed navigation snapshot alongside their mixed file lists', async () => {
  const files = [source('image', 'a.png'), source('pdf', 'report.pdf'), source('image', 'b.png')]
  const recent = files.map((file, index) => ({ source: file, context: { chatTitle: String(index) } }))
  const { open, invoke, recordings } = setup(files, recent)
  await open(0)
  const folder = await invoke('library-page', { mode: 'directory' })
  assert.equal(folder.total, 3)
  await assert.rejects(invoke('library-open', { mode: 'directory', index: 1, key: folder.entries[1].key, compare: true }), /图片/)
  await invoke('library-open', { mode: 'directory', index: 2, key: folder.entries[2].key })
  await invoke('navigate', 1)
  await settles()
  assert.equal(invoke('state').title, 'a.png')
  const history = await invoke('library-page', { mode: 'recent' })
  await invoke('library-open', { mode: 'recent', index: 0, key: history.entries[0].key })
  recent.reverse()
  await invoke('library-page', { mode: 'recent' })
  await invoke('navigate', 1)
  await settles()
  assert.equal(invoke('state').title, 'b.png')
  assert.equal(recordings.at(-1).context.chatTitle, '2')
})

test('filtered image navigation skips unselected images and restores the complete group', async () => {
  const files = [source('image', 'train-1.png'), source('image', 'test-1.png'), source('image', 'train-2.png')]
  const { open, invoke } = setup(files)
  await open(0)
  const page = await invoke('library-page', { mode: 'chat', query: 'train' })
  const first = page.entries[0]
  await invoke('library-open', { mode: 'chat', index: first.index, key: first.key, filter: 'train' })
  assert.equal(invoke('state').filteredCount, 2)
  await invoke('navigate', 1)
  await settles()
  assert.equal(invoke('state').title, 'train-2.png')
  await invoke('library-exit-filter')
  await settles()
  assert.equal(invoke('state').filteredCount, undefined)
  assert.equal(invoke('state').count, 3)
  assert.equal(invoke('state').title, 'train-2.png')
})
