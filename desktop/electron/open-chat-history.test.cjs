const assert = require('node:assert/strict')
const test = require('node:test')
const { createOpenChatHistory } = require('./open-chat-history.cjs')

const chat = (id, foreground = false) => ({ id, host: 'ssh', cacheHost: 'remote:ssh', foreground })
const page = (id, text, status = 'idle') => ({
  thread: { id, status }, messages: [{ id: 'reply', role: 'assistant', text }], nextCursor: 'older',
})

function fixture() {
  let time = 1_000_000
  let timer
  const reads = []
  const writes = []
  const sync = createOpenChatHistory({
    now: () => time,
    setTimer(fn, delay) { timer = { fn, at: time + delay }; return timer },
    clearTimer(handle) { if (handle === timer) timer = undefined },
    read: (args) => new Promise((resolve, reject) => { reads.push({ ...args, resolve, reject }) }),
    write: (entry) => writes.push(entry),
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
  return { sync, advance, reads, writes }
}

test('already open background chats download in a bounded queue across windows', async () => {
  const { sync, advance, reads, writes } = fixture()
  sync.watch(1, [chat('visible', true), chat('first'), chat('second'), chat('third')])
  sync.watch(2, [chat('visible'), chat('first')])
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

  sync.watch(1, [chat('visible', true), chat('second', true)])
  reads[1].resolve(page('second', 'now foreground'))
  reads[2].resolve(page('third', 'closed'))
  await Promise.resolve()
  assert.deepEqual(writes.map(({ id }) => id), ['first'])
  sync.shutdown()
})

test('a hidden chat syncs after turn events and reconnects without overwriting available history', async () => {
  const { sync, advance, reads, writes } = fixture()
  sync.watch(1, [chat('thread')])
  advance(600)
  reads[0].resolve(page('thread', 'old', 'active'))
  await Promise.resolve()
  advance(8_000)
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

  advance(30_000)
  reads[3].resolve(page('thread', 'new final reply'))
  await Promise.resolve()
  assert.equal(writes.length, 2, 'unchanged pages should not be rewritten')
  sync.resume()
  advance(600)
  sync.invalidate({ host: 'remote:ssh', id: 'thread' })
  reads[4].resolve(page('thread', 'captured before clearing'))
  await Promise.resolve()
  assert.equal(writes.length, 2, 'a request already in progress should not undo a cache clear')
  sync.shutdown()
})
