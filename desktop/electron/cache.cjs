const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const kinds = ['history', 'file', 'image', 'catalog']

function hash(value) {
  if (typeof value !== 'string' || !value || value.length > 8192) throw new Error('缓存标识无效。')
  return createHash('sha256').update(value).digest('hex')
}

function createCache(root) {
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
    const contents = JSON.stringify(args.value)
    if (contents === undefined) throw new Error('缓存缺少内容。')
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
    const temporary = filename + '.' + randomUUID() + '.tmp'
    try {
      fs.writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx' })
      fs.renameSync(temporary, filename)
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
    return stats({ host, id })
  }

  return { read, write, stats, clear }
}

module.exports = { createCache }
