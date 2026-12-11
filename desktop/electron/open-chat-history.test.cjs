const assert = require('node:assert/strict')
const test = require('node:test')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { createCache } = require('./cache.cjs')
const { createOpenChatHistory } = require('./open-chat-history.cjs')

const chat = (id, foreground = false) => ({ id, hostId: 'remote', host: 'ssh', cacheHost: 'remote:ssh', foreground })
const page = (id, text, status = 'idle') => ({
  thread: { id, status }, messages: [{ id: 'reply', role: 'assistant', text }], nextCursor: 'older',
})

function fixture() {
  let time = 1_000_000
  let timer
  const reads = []
  const writes = []
  const updates = []
  const sync = createOpenChatHistory({
    now: () => time,
    setTimer(fn, delay) { timer = { fn, at: time + delay }; return timer },
    clearTimer(handle) { if (handle === timer) timer = undefined },
    read: (args) => new Promise((resolve, reject) => { reads.push({ ...args, resolve, reject }) }),
    write: (entry) => writes.push(entry),
    updated: (windowId, update) => updates.push({ windowId, ...update, recordedAt: writes.at(-1)?.value.readStartedAt }),
  })
  function advance(ms) {
    const end = time + ms
    while (timer && timer.at <= end) {
      const next = timer
      timer = undefined
      time = next.at
      next.fn()
    }
    time = end
  }
  return { sync, advance, reads, writes, updates }
}

test('already open background chats download in a bounded queue across windows', async () => {
  const { sync, advance, reads, writes, updates } = fixture()
  sync.watch(1, [chat('visible', true), chat('first'), chat('second'), chat('third')])
  sync.watch(2, [chat('visible', true), chat('first')])
  advance(1_000)
  assert.deepEqual(reads.map(({ id }) => id), ['first', 'second'])
  assert.deepEqual({ host: reads[0].host, limit: reads[0].limit, deferProfile: reads[0].deferProfile },
    { host: 'ssh', limit: 70, deferProfile: true })

  reads[0].resolve(page('first', 'downloaded before selection'))
  await Promise.resolve()
  advance(200)
  assert.deepEqual(reads.map(({ id }) => id), ['first', 'second', 'third'])
  assert.equal(writes[0].value.messages[0].text, 'downloaded before selection')
  assert.equal(writes[0].host, 'remote:ssh')
  assert.ok(writes[0].value.readStartedAt <= writes[0].value.cachedAt)
  const readStartedAt = writes[0].value.readStartedAt
  assert.deepEqual(updates, [1, 2].map(windowId => ({ windowId, id: 'first', host: 'ssh', hostId: 'remote', readStartedAt, recordedAt: readStartedAt })))

  sync.watch(1, [chat('visible', true), chat('second', true)])
  reads[1].resolve(page('second', 'now foreground'))
  reads[2].resolve(page('third', 'closed'))
  await Promise.resolve()
  assert.deepEqual(writes.map(({ id }) => id), ['first'])
  assert.equal(updates.length, 2, 'closed and foreground requests should not publish a stale snapshot')
  sync.shutdown()
})

test('a hidden chat syncs after turn events and reconnects without overwriting available history', async () => {
  const { sync, advance, reads, writes, updates } = fixture()
  sync.watch(1, [chat('thread')])
  advance(600)
  reads[0].resolve(page('thread', 'old', 'active'))
  await Promise.resolve()
  advance(3_000)
  assert.equal(reads.length, 2)
  reads[1].reject(new Error('SSH disconnected'))
  await Promise.resolve()
  assert.equal(writes.length, 1)

  sync.observe({ type: 'sessionChanged', method: 'turn/completed', sessionId: 'thread', host: 'different-host' })
  advance(600)
  assert.equal(reads.length, 2)
  const completed = { type: 'sessionChanged', method: 'turn/completed', sessionId: 'thread', host: 'ssh' }
  sync.observe(completed)
  sync.observe(completed)
  advance(600)
  assert.equal(reads.length, 3)
  reads[2].resolve(page('thread', 'new final reply'))
  await Promise.resolve()
  assert.deepEqual(writes.map(({ value }) => value.messages[0].text), ['old', 'new final reply'])

  advance(15_000)
  reads[3].resolve(page('thread', 'new final reply'))
  await Promise.resolve()
  assert.equal(writes.length, 2, 'unchanged pages should not be rewritten')
  assert.equal(updates.length, 2, 'unchanged pages should not wake the renderer')
  sync.resume()
  advance(600)
  sync.invalidate({ host: 'remote:ssh', id: 'thread' })
  reads[4].resolve(page('thread', 'captured before clearing'))
  await Promise.resolve()
  assert.equal(writes.length, 2, 'a request already in progress should not undo a cache clear')
  sync.shutdown()
})

test('a background tab publishes new turns even without a subscription event or a tab switch', async () => {
  const { sync, advance, reads, writes, updates } = fixture()
  sync.watch(1, [chat('active-tab', true), chat('background-tab')])
  advance(400)
  reads[0].resolve(page('background-tab', 'last reply'))
  await Promise.resolve()

  advance(15_000)
  reads[1].resolve(page('background-tab', 'working on a new turn', 'active'))
  await Promise.resolve()
  advance(3_000)
  reads[2].resolve(page('background-tab', 'another reply', 'active'))
  await Promise.resolve()

  assert.deepEqual(reads.map(read => read.id), Array(3).fill('background-tab'))
  assert.deepEqual(updates.map(update => update.id), Array(3).fill('background-tab'))
  assert.equal(writes.at(-1).value.messages[0].text, 'another reply')
  sync.shutdown()
})

test('an open chat is shared by background and visible views without duplicating its background read', async () => {
  const { sync, advance, reads, updates } = fixture()
  sync.watch(1, [chat('thread', true)])
  sync.watch(2, [chat('thread')])
  sync.watch(3, [chat('thread')])
  advance(400)
  assert.deepEqual(reads.map(read => read.id), ['thread'])
  reads[0].resolve(page('thread', 'one shared snapshot'))
  await Promise.resolve()
  assert.deepEqual(updates.map(update => update.windowId), [1, 2, 3])
  sync.shutdown()
})

test('an earlier foreground request cannot overwrite a fresher background snapshot', (context) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pocket-fresh-history-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const cache = createCache(root)
  const identity = { host: 'remote:ssh', id: 'thread', kind: 'history' }
  const store = (text, readStartedAt) => cache.write({ ...identity,
    value: { ...page('thread', text), readStartedAt } })
  assert.equal(store('newest', 200), true)
  assert.equal(store('slow response', 100), false)
  assert.equal(cache.read(identity).messages[0].text, 'newest')
  cache.clear(identity)
  assert.equal(store('after clearing', 100), true)
})
