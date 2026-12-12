const { createHash, randomUUID } = require('node:crypto')
const { constants, createReadStream, createWriteStream } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { setTimeout: delay } = require('node:timers/promises')

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function statIfPresent(filename) {
  try {
    return await fs.lstat(filename)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

function identity(stats) {
  return stats && [stats.dev, stats.ino, stats.size, stats.mtimeMs].join('/')
}

function withAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason)
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
    Promise.resolve(promise).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', aborted))
  })
}

async function openPartial(directory, key, signature, total) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const filename = path.join(directory, key + '.part')
  const manifest = path.join(directory, key + '.signature')
  const existing = await statIfPresent(filename)
  const manifestStats = await statIfPresent(manifest)
  if (existing?.isFile() && existing.size <= total && manifestStats?.isFile() &&
      manifestStats.size === signature.length && await fs.readFile(manifest, 'utf8') === signature) {
    return { filename, manifest, size: existing.size }
  }
  await Promise.all([fs.rm(filename, { force: true }), fs.rm(manifest, { force: true })])
  await fs.writeFile(filename, '', { mode: 0o600, flag: 'wx' })
  await fs.writeFile(manifest, signature, { mode: 0o600, flag: 'wx' })
  return { filename, manifest, size: 0 }
}

async function removePartial(partial) {
  await Promise.allSettled([
    fs.rm(partial.filename, { force: true }),
    fs.rm(partial.manifest, { force: true }),
  ])
}

async function transferSource(codex, options, info, partial, state, onProgress) {
  const signal = state.abort.signal
  let source
  if (options.host) {
    source = await codex.streamFile({ ...options, offset: partial.size, size: info.size, signal })
  } else {
    const stream = createReadStream(info.path, {
      start: partial.size,
      flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    })
    source = { stream, completion: Promise.resolve(), cancel: () => stream.destroy() }
  }
  const completion = Promise.resolve(source.completion)
  void completion.catch(() => {})
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      if (state.received + chunk.length > info.size) {
        callback(new Error('源文件在下载过程中发生变化。'))
        return
      }
      state.received += chunk.length
      onProgress()
      callback(null, chunk)
    },
  })
  const writer = createWriteStream(partial.filename, { flags: 'a', mode: 0o600 })
  const copying = pipeline(source.stream, counter, writer, { signal })
  const cancel = () => source.cancel()
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    await Promise.all([copying, completion])
  } catch (error) {
    cancel()
    await copying.catch(() => {})
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

async function commit(partial, destination, originalDestination, state) {
  const signal = state.abort.signal
  const temporary = path.join(path.dirname(destination), '.codex-pocket-' + randomUUID() + '.part')
  try {
    try {
      await fs.link(partial.filename, temporary)
    } catch (error) {
      if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error
      await pipeline(
        createReadStream(partial.filename),
        createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
        { signal },
      )
    }
    const current = await statIfPresent(destination)
    signal.throwIfAborted()
    if (identity(current) !== identity(originalDestination)) {
      throw new Error('保存位置中的文件已发生变化，请重新选择保存位置。')
    }
    state.committing = true
    await fs.rename(temporary, destination)
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {})
  }
}

function createDownloads({ codex, emit, directory }) {
  const active = new Map()
  const destinations = new Set()

  async function sourceInfo(options, signal) {
    if (options.host) {
      return withAbort(codex.fileInfo({ ...options, signal }), signal)
    }
    const stats = await fs.lstat(options.path)
    if (!stats.isFile()) throw new Error('下载来源不是普通文件。')
    return { path: options.path, size: stats.size, modifiedAt: stats.mtimeMs, changedAt: stats.ctimeMs, fileIdentity: identity(stats) }
  }

  async function start({ transferId: id, host, path: source, cwd, destination, onSaved, shouldTransfer } = {}) {
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('下载 ID 无效。')
    if (typeof source !== 'string' || !source || (!host && !path.isAbsolute(source)) ||
        typeof destination !== 'string' || !path.isAbsolute(destination)) {
      throw new Error('请选择有效的下载来源和保存位置。')
    }
    destination = path.normalize(destination)
    if (active.has(id) || destinations.has(destination)) throw new Error('此下载已在进行中。')

    const state = { abort: new AbortController(), committing: false, received: 0, total: 0 }
    const signal = state.abort.signal
    active.set(id, state)
    destinations.add(destination)
    const options = { host, path: source, cwd }
    let partial
    let lastProgress = 0
    function report(status, extra = {}) {
      try {
        emit({ id, status, received: state.received, total: state.total, ...extra })
      } catch (error) {
        console.error('Download event delivery failed:', error.message)
      }
    }
    function progress() {
      const now = Date.now()
      if (now - lastProgress < 140) return
      lastProgress = now
      report('downloading')
    }

    try {
      report('preparing')
      const [info, originalDestination] = await Promise.all([
        sourceInfo(options, signal),
        statIfPresent(destination),
      ])
      signal.throwIfAborted()
      if (originalDestination && !originalDestination.isFile()) {
        throw new Error('保存位置不是普通文件。')
      }
      if (!host && (source === destination || info.fileIdentity === identity(originalDestination))) {
        throw new Error('请选择与源文件不同的保存位置。')
      }
      if (!Number.isSafeInteger(info.size) || info.size < 0 || !Number.isFinite(info.modifiedAt)) {
        throw new Error('无法读取源文件的大小或修改时间。')
      }
      if (typeof shouldTransfer === 'function' && !shouldTransfer(info)) {
        report('skipped')
        return null
      }
      const key = digest([host || '', info.path, destination])
      const signatureFor = (metadata) => digest([
        metadata.path, metadata.size, metadata.modifiedAt, metadata.fileIdentity,
        ...(metadata.changedAt == null ? [] : [metadata.changedAt]),
      ])
      const signature = signatureFor(info)
      async function verifySource() {
        const current = await sourceInfo(options, signal)
        if (signatureFor(current) !== signature) {
          await removePartial(partial)
          partial = undefined
          throw new Error('源文件在下载过程中发生变化，请重新下载。')
        }
        return current
      }
      partial = await openPartial(directory, key, signature, info.size)
      state.received = partial.size
      state.total = info.size
      progress()

      signal.throwIfAborted()
      if (partial.size < state.total || (host && state.total > 0)) {
        const waits = [400, 1000, 2400]
        for (let attempt = 0; ; attempt++) {
          try {
            await transferSource(codex, options, info, partial, state, progress)
            break
          } catch (error) {
            if (!host || error.code !== 'POCKET_REMOTE_FILE_INTERRUPTED' || attempt === waits.length) throw error
            await delay(waits[attempt], undefined, { signal })
            await verifySource()
            partial.size = (await fs.stat(partial.filename)).size
            state.received = partial.size
            if (partial.size === state.total) break
          }
        }
      }
      const staged = await fs.stat(partial.filename)
      state.received = staged.size
      if (staged.size !== state.total) throw new Error('下载尚未完成，可再次下载以继续。')
      const current = await verifySource()
      signal.throwIfAborted()
      await commit(partial, destination, originalDestination, state)
      await removePartial(partial)
      if (typeof onSaved === 'function') onSaved(current)
      report('completed', { destination })
      return true
    } catch (error) {
      if (partial) {
        const saved = await statIfPresent(partial.filename).catch(() => undefined)
        state.received = saved?.size ?? 0
      }
      if (signal.aborted) {
        report('cancelled')
        return false
      }
      report('failed', { error: error.message })
      throw error
    } finally {
      active.delete(id)
      destinations.delete(destination)
    }
  }

  function cancel(id) {
    const state = active.get(id)
    if (!state || state.committing || state.abort.signal.aborted) return false
    state.abort.abort()
    return true
  }

  return {
    start,
    cancel,
    shutdown() {
      for (const id of active.keys()) cancel(id)
    },
  }
}

module.exports = { createDownloads, identity }
