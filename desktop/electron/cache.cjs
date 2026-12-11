const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const kinds = ['history', 'file', 'image', 'catalog']
const historyPages = 640
const historyBytes = 48 * 1024 * 1024
const historyMatches = 15

function hash(value) {
  if (typeof value !== 'string' || !value || value.length > 8192) throw new Error('缓存标识无效。')
  return createHash('sha256').update(value).digest('hex')
}

function createCache(root) {
  const latestHistoryWrites = new Map()

  function scoped(kind, host, id) {
    if (!kinds.includes(kind)) throw new Error('缓存类型无效。')
    if (id && !host) throw new Error('请选择缓存所属环境。')
    return path.join(root, kind, ...(host ? [hash(host)] : []), ...(id ? [hash(id)] : []))
  }

  function entry({ host, id, kind = 'history', key = 'latest' }) {
    if (!host || !id) throw new Error('会话缓存缺少环境或会话标识。')
    return path.join(scoped(kind, host, id), hash(key || 'latest') + '.json')
  }

  function read(args) {
    const filename = entry(args)
    try { return JSON.parse(fs.readFileSync(filename, 'utf8')) }
    catch { return null }
  }

  function write(args) {
    const filename = entry(args)
    const latest = (args.kind || 'history') === 'history' && (!args.key || args.key === 'latest')
    const startedAt = latest ? args.value?.readStartedAt : undefined
    if (Number.isFinite(startedAt) && startedAt < (latestHistoryWrites.get(filename) ?? -Infinity)) return false
    const contents = JSON.stringify(args.value)
    if (contents === undefined) throw new Error('缓存缺少内容。')
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
    const temporary = filename + '.' + randomUUID() + '.tmp'
    try {
      fs.writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx' })
      fs.renameSync(temporary, filename)
      if (Number.isFinite(startedAt)) {
        latestHistoryWrites.delete(filename)
        latestHistoryWrites.set(filename, startedAt)
        if (latestHistoryWrites.size > historyPages) latestHistoryWrites.delete(latestHistoryWrites.keys().next().value)
      }
    } finally {
      fs.rmSync(temporary, { force: true })
    }
    return true
  }

  function size(directory) {
    const count = { count: 0, bytes: 0 }
    let entries
    try { entries = fs.readdirSync(directory, { withFileTypes: true }) }
    catch (error) { if (error.code === 'ENOENT') return count; throw error }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const next = size(path.join(directory, entry.name))
        count.count += next.count
        count.bytes += next.bytes
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const info = fs.statSync(path.join(directory, entry.name), { throwIfNoEntry: false })
        if (info) { count.count += 1; count.bytes += info.size }
      }
    }
    return count
  }

  function stats({ host, id } = {}) {
    return {
      history: size(scoped('history', host, id)),
      files: size(scoped('file', host, id)),
      images: size(scoped('image', host, id)),
    }
  }

  function clear({ host, id } = {}) {
    for (const kind of kinds) fs.rmSync(scoped(kind, host, id), { recursive: true, force: true })
    const historyPrefix = scoped('history', host, id) + path.sep
    for (const filename of latestHistoryWrites.keys()) {
      if (filename.startsWith(historyPrefix)) latestHistoryWrites.delete(filename)
    }
    return stats({ host, id })
  }

  function setHistoryArchived({ host, id, archived }) {
    const directory = scoped('history', host, id)
    if (!fs.existsSync(directory)) return
    const marker = path.join(directory, 'archived')
    if (archived) fs.writeFileSync(marker, '', { mode: 0o600 })
    else fs.rmSync(marker, { force: true })
  }

  async function searchHistory({ host, directories, query }) {
    if (!host || directories && (!Array.isArray(directories) || directories.some(item => typeof item !== 'string'))) {
      throw new Error('请选择有效的会话搜索范围。')
    }
    const fold = value => value.normalize('NFKC').toLowerCase()
    const term = typeof query === 'string' ? fold(query.trim().replace(/\s+/g, ' ')).slice(0, 240) : ''
    if (term.length < 2) return []
    const allowed = (directory) => !directories || directories.some(prefix => {
      const root = prefix.replace(/\\/g, '/').replace(/\/$/, '')
      const cwd = directory.replace(/\\/g, '/')
      return cwd === root || cwd.startsWith(root + '/')
    })
    const files = fs.promises
    const root = scoped('history', host)
    const collections = await files.readdir(root, { withFileTypes: true }).catch(() => [])
    const folders = await Promise.all(collections.filter(entry => entry.isDirectory()).slice(0, historyPages).map(async entry => {
      const directory = path.join(root, entry.name)
      return { directory, time: (await files.stat(directory).catch(() => null))?.mtimeMs || 0 }
    }))
    const hits = []
    let bytes = 0
    let pages = 0
    for (const { directory } of folders.sort((a, b) => b.time - a.time)) {
      if (await files.stat(path.join(directory, 'archived')).catch(() => null)) continue
      const entries = await files.readdir(directory).catch(() => [])
      const latest = hash('latest') + '.json'
      const ordered = [latest, ...entries.filter(name => name !== latest && /^[a-f0-9]{64}\.json$/.test(name))]
      const found = new Set()
      for (const entry of ordered) {
        if (hits.length >= historyMatches || pages >= historyPages || bytes >= historyBytes) return hits
        if (found.size >= 3) break
        const filename = path.join(directory, entry)
        const info = await files.stat(filename).catch(() => null)
        if (!info?.isFile() || info.size > 4 * 1024 * 1024 || bytes + info.size > historyBytes) continue
        pages++
        bytes += info.size
        let cached
        try { cached = JSON.parse(await files.readFile(filename, 'utf8')) } catch { continue }
        const thread = cached?.thread
        if (!thread?.id || typeof thread.title !== 'string' || typeof thread.cwd !== 'string' || thread.archived) continue
        if (!allowed(thread.cwd)) break
        if (!Array.isArray(cached.messages)) continue
        for (const message of [...cached.messages].reverse()) {
          if (hits.length >= historyMatches || found.size >= 3) break
          if (!['user', 'assistant'].includes(message?.role) || typeof message.id !== 'string' || typeof message.text !== 'string' || found.has(message.id)) continue
          const text = message.text.normalize('NFKC').replace(/\s+/g, ' ').trim()
          const index = fold(text).indexOf(term)
          if (index === -1) continue
          const start = Math.max(0, index - 48)
          const end = Math.min(text.length, index + term.length + 84)
          found.add(message.id)
          hits.push({ thread, messageId: message.id, turnId: message.turnId || undefined, role: message.role,
            snippet: (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '') })
        }
      }
    }
    return hits
  }

  return { read, write, stats, clear, searchHistory, setHistoryArchived }
}

module.exports = { createCache }
