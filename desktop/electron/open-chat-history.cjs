const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')

const activeInterval = 3_000
const idleInterval = 15_000
const verifyInterval = 60_000
const retryInterval = 8_000
const eventDelay = 400
const requestSpacing = 200
const readLimit = 2

const chatKey = (host, id) => JSON.stringify([host || '', id])
const isActive = (status) => status === 'active' || status?.type === 'active'

function createOpenChatHistory({ read, readHeader, write, updated = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const windows = new Map()
  const loading = new Set()
  let entries = new Map()
  let timer
  let nextRequestAt = 0
  let stopped = false

  function watch(windowId, chats) {
    if (stopped) return
    if (chats.length) windows.set(windowId, chats)
    else windows.delete(windowId)
    const wanted = new Map()
    for (const chats of windows.values()) {
      for (const chat of chats) {
        const key = chatKey(chat.cacheHost, chat.id)
        const existing = wanted.get(key)
        wanted.set(key, { ...chat, foreground: chat.foreground && (existing?.foreground ?? true) })
      }
    }
    const next = new Map()
    for (const [key, chat] of wanted) {
      const entry = entries.get(key) || { ...chat, nextAt: now() + eventDelay, failures: 0, cacheVersion: 0 }
      if (entry.foreground !== chat.foreground) {
        // A foreground read may have replaced this cache entry while the tab was visible.
        entry.cacheVersion += 1
        entry.digest = entry.header = undefined
        if (!chat.foreground) entry.nextAt = now() + eventDelay
      }
      entry.foreground = chat.foreground
      next.set(key, entry)
    }
    entries = next
    schedule()
  }

  function schedule() {
    clearTimer(timer)
    if (stopped || loading.size >= readLimit) return
    let best
    for (const [key, entry] of entries) {
      if (!entry.foreground && !loading.has(key) && (!best || entry.nextAt < best.nextAt)) best = entry
    }
    if (best) timer = setTimer(() => void refresh(best), Math.max(0, Math.max(best.nextAt, nextRequestAt) - now()))
  }

  async function refresh(entry) {
    const key = chatKey(entry.cacheHost, entry.id)
    const readStartedAt = now()
    const cacheVersion = entry.cacheVersion
    const canStore = () => entries.get(key) === entry && !entry.foreground && cacheVersion === entry.cacheVersion
    loading.add(key)
    entry.nextAt = Infinity
    nextRequestAt = readStartedAt + requestSpacing
    schedule()
    try {
      // Even idle conversations can be updated by another client. Check the native
      // header at the usual cadence and periodically verify the page independently.
      if (readHeader && entry.header && readStartedAt - entry.verifiedAt < verifyInterval) {
        const header = await readHeader({ id: entry.id, host: entry.host })
        if (!canStore() || isDeepStrictEqual(header, entry.header)) return
      }
      entry.header = undefined
      const page = await read({ id: entry.id, host: entry.host, limit: 70, deferProfile: true, conversation: true })
      if (!canStore()) return
      entry.active = isActive(page.thread?.status)
      entry.failures = 0
      if (page.thread?.id !== entry.id || !page.messages?.length) return
      const digest = createHash('sha256').update(JSON.stringify(page)).digest('hex')
      if (digest !== entry.digest) {
        if (write({ host: entry.cacheHost, id: entry.id, kind: 'history', value: { ...page, readStartedAt, cachedAt: now() } }) === false) {
          entry.digest = undefined
          return
        }
        entry.digest = digest
        const subscribers = [...windows].filter(([, chats]) => chats.some(chat => chatKey(chat.cacheHost, chat.id) === key))
        for (const [windowId] of subscribers) updated(windowId, { id: entry.id, hostId: entry.hostId, host: entry.host, readStartedAt })
      }
      if (entry.nextAt === Infinity && ['idle', 'notLoaded'].includes(page.thread.status) && page.thread.updatedAt > 0) {
        entry.header = page.thread
        entry.verifiedAt = readStartedAt
      }
    } catch {
      entry.header = undefined
      entry.failures += 1
    } finally {
      loading.delete(key)
      const interval = entry.failures ? Math.min(60_000, retryInterval * 2 ** entry.failures)
        : entry.active ? activeInterval : idleInterval
      entry.nextAt = Math.min(entry.nextAt, now() + interval)
      schedule()
    }
  }

  function observe(event) {
    if (!event.sessionId) return
    let active
    if (event.type === 'status' && !event.connectionLost && event.turnId) active = event.status === 'running'
    else if (event.type === 'userMessage' || event.type === 'message' && event.final) active = true
    else if (event.type === 'sessionChanged') {
      if (event.method === 'turn/started') active = true
      if (event.method === 'turn/completed') active = false
      if (event.method === 'thread/status/changed') active = isActive(event.params?.status)
      if (active === undefined && !['thread/name/updated', 'thread/compacted', 'thread/history/changed'].includes(event.method)) return
    } else return
    for (const entry of entries.values()) {
      if (entry.id !== event.sessionId || (entry.host || '') !== (event.host || '')) continue
      entry.header = undefined
      if (active !== undefined) entry.active = active
      entry.nextAt = Math.min(entry.nextAt, now() + eventDelay)
    }
    schedule()
  }

  function invalidate({ host, id }) {
    for (const entry of entries.values()) {
      if (host && entry.cacheHost !== host || id && entry.id !== id) continue
      entry.cacheVersion += 1
      entry.digest = entry.header = undefined
    }
  }

  function resume() {
    for (const entry of entries.values()) {
      entry.header = undefined
      entry.nextAt = Math.min(entry.nextAt, now() + eventDelay)
    }
    schedule()
  }

  function shutdown() {
    stopped = true
    entries.clear()
    windows.clear()
    clearTimer(timer)
  }

  return { watch, observe, invalidate, resume, shutdown }
}

module.exports = { createOpenChatHistory }
