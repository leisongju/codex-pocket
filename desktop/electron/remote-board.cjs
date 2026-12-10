'use strict'

const { randomBytes, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { gzipSync } = require('node:zlib')
const { runSshScript } = require('../runtime/codex-transport.cjs')
const { deliveryAttempt } = require('./work-items.cjs')

const source = fs.readFileSync(path.join(__dirname, 'remote-board.py'), 'utf8')
const support = fs.readFileSync(path.join(__dirname, 'remote-scheduler.py'), 'utf8')
const bundled = [source, support].map((script) => gzipSync(script).toString('base64'))
const loader = [
  'import base64,gzip,sys,types',
  'decode=lambda value: gzip.decompress(base64.b64decode(value)).decode()',
  'support=types.ModuleType("scheduler_support")',
  'exec(compile(decode(sys.argv[2]),"<pocket-scheduler>","exec"),support.__dict__)',
  'sys.modules["scheduler_support"]=support',
  'source=decode(sys.argv[1])',
  'sys.argv=[sys.argv[0],sys.argv[3],sys.argv[4],source,decode(sys.argv[2])]',
  'exec(compile(source,"<pocket-board>","exec"))',
].join('\n')
const sh = 'exec python3 -c "$1" "$2" "$3" "$4" "$5"'
const terminal = new Set(['done', 'review', 'blocked', 'failed', 'canceled'])
const validBatch = /^[a-f0-9]{32}$/
const reviewProtocol = 2

function createRemoteBoard({ root, work, plan, apply, prepareAgent, runSsh = runSshScript }) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const records = new Map(fs.readdirSync(root).filter((file) => validBatch.test(path.basename(file, '.json')) && file.endsWith('.json'))
    .flatMap((file) => {
      const data = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
      return data.key === path.basename(file, '.json') ? [[data.key, data]] : []
    }))
  const pending = new Set()
  let closed = false
  let scheduled = false

  function save(record) {
    const destination = path.join(root, record.key + '.json')
    const temporary = destination + '.' + randomUUID()
    try {
      fs.writeFileSync(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      fs.renameSync(temporary, destination)
      records.set(record.key, record)
    } finally { fs.rmSync(temporary, { force: true }) }
  }

  function list(workspaceId) {
    return [...records.values()].filter((record) => record.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 30).map(({ key, hostId, status, error, cards, createdAt }) => ({
        key, hostId, status, error, cards: cards.map(({ id, executionId, title, waitingFor, waitingReason }) => ({
          id, title, executionId, status: work.get(id)?.status, waitingFor, waitingReason,
        })), createdAt,
      }))
  }

  const owned = (id) => [...records.values()].find((entry) => ['sending', 'active', 'canceling'].includes(entry.status)
    && entry.cards.some((card) => card.id === id && !card.imported))

  const ownsHost = (hostId, alias) => [...records.values()].some((entry) => ['sending', 'active', 'canceling'].includes(entry.status) &&
    (entry.hostId === hostId || alias && entry.alias?.toLowerCase() === alias.toLowerCase()))

  async function call(record, operation, approvals) {
    try {
      const batch = { ...(record.version && { version: record.version }), cards: record.cards, workspaceId: record.workspaceId }
      const result = await runSsh(record.alias, sh, [loader, ...bundled, operation, record.key], {
        input: operation === 'put' ? JSON.stringify({ batch, source, support }) : approvals ? JSON.stringify(approvals) : '',
      })
      return JSON.parse(result.trim().split(/\r?\n/).at(-1))
    } catch (error) {
      throw new Error(error.stderr?.trim().split(/\r?\n/).at(-1) || error.message)
    }
  }

  function reviewedDependencies(record, status) {
    const needed = new Set(record.cards.flatMap(card => status.cards?.[card.id]?.waitingFor || []))
    return record.cards.flatMap(card => {
      const remote = status.cards?.[card.id]
      const item = work.get(card.id)
      if (!needed.has(card.id) || remote?.status !== 'review' || remote.executionId !== card.executionId ||
          status.approved?.[card.id] === card.executionId || item?.status !== 'done') return []
      const attempt = deliveryAttempt(item)
      if (attempt?.id !== card.executionId || attempt.hostId !== record.hostId ||
          (remote.sessionId || undefined) !== (attempt.sessionId || undefined) ||
          (remote.turnId || undefined) !== (attempt.turnId || undefined)) return []
      return [{ id: card.id, executionId: card.executionId, sessionId: remote.sessionId, turnId: remote.turnId }]
    })
  }

  async function sync(key, exposeError = false) {
    const record = records.get(key)
    if (!record || pending.has(key) || closed || !['sending', 'active', 'canceling'].includes(record.status)) return
    pending.add(key)
    try {
      // Recovery always reads the durable receipt first. Retrying installation
      // uploads the exact same payload and key if acknowledgement was lost.
      for (const card of record.cards) {
        if (card.imported) continue
        const current = work.get(card.id)
        if (current?.remoteBoard?.executionId === card.executionId || current?.attempts?.some((attempt) => attempt.id === card.executionId)) continue
        if (!current || current.status === 'running') throw new Error('部分任务无法完成桌面接管登记。')
        work.save({ id: card.id, status: 'queued', dispatchRequestedAt: undefined,
          remoteBoard: { key: record.key, executionId: card.executionId }, queueReason: '已交由 SSH 常驻队列' }, true)
      }
      let status = await call(record, 'status')
      if (record.status === 'canceling') status = await call(record, 'cancel')
      else if (!status.installed && record.status === 'sending') {
        await prepareAgent?.(record.workspaceId, record.hostId)
        status = await call(record, 'put')
      }
      else if (!status.installed) throw new Error('远端队列登记已消失。请检查主机后手动撤回。')
      if (closed) return
      if (status.installed) void prepareAgent?.(record.workspaceId, record.hostId)
      if (!status.installed && record.status !== 'canceling') throw new Error('远端看板服务尚未确认安装。')
      if (record.version === reviewProtocol && record.status !== 'canceling') {
        const approvals = reviewedDependencies(record, status)
        if (approvals.length) status = await call(record, 'approve', approvals)
        if (closed) return
      }
      let finished = true
      for (const card of record.cards) {
        if (status.approved?.[card.id] === card.executionId) card.approved = true
        if (card.imported) continue
        const remote = status.cards?.[card.id] ||
          (!status.installed && record.status === 'canceling' ? { status: 'canceled', executionId: card.executionId, finishedAt: Date.now() } : undefined)
        if (!remote || remote.executionId !== card.executionId) throw new Error('远端返回的执行标识与任务不匹配。')
        card.waitingFor = remote.waitingFor?.length ? remote.waitingFor : undefined
        const cleared = card.waitingFor?.every(id => status.approved?.[id] && status.approved[id] === status.cards?.[id]?.executionId)
        card.waitingReason = card.waitingFor && (cleared ? 'approved' : remote.waitingReason)
        apply(card, record, card.waitingFor ? { ...remote, waitingReason: card.waitingReason } : remote)
        if (terminal.has(remote.status)) card.imported = true
        else finished = false
      }
      if (finished) save({ ...record, error: undefined, status: record.status === 'canceling' ? 'canceled' : 'complete',
        cards: record.cards.map(({ id, title, executionId }) => ({ id, title, executionId, imported: true })) })
      else save({ ...record, error: undefined, status: record.status === 'canceling' ? 'canceling' : 'active' })
    } catch (error) {
      if (!closed) save({ ...record, error: error.message })
      if (exposeError) throw error
    } finally { pending.delete(key) }
  }

  async function send({ workspaceId, ids } = {}) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 30 || new Set(ids).size !== ids.length) throw new Error('请选择 1 至 30 张待派发任务。')
    const { host, cards } = plan({ workspaceId, ids })
    if (ownsHost(host.id, host.alias) || cards.some((card) => owned(card.id))) throw new Error('该主机已有看板队列交由 SSH 常驻服务处理。')
    const key = randomBytes(16).toString('hex')
    const record = { key, version: reviewProtocol, workspaceId, hostId: host.id, alias: host.alias, cards, status: 'sending', createdAt: Date.now() }
    // Reserve locally first. From this point the desktop dispatcher excludes
    // these cards and host, including during disconnects or app restarts.
    save(record)
    try { await sync(key, true) }
    catch (error) { throw new Error('SSH 队列已在桌面保留，连接恢复后将自动核对。' + error.message) }
    return list(workspaceId)
  }

  async function cancel({ workspaceId, key } = {}) {
    const record = records.get(key)
    if (!record || record.workspaceId !== workspaceId || !ownsHost(record.hostId) || !['sending', 'active', 'canceling'].includes(record.status)) {
      throw new Error('SSH 队列不存在或已结束。')
    }
    if (pending.has(key)) throw new Error('正在核对远端队列，请稍后重试。')
    save({ ...record, status: 'canceling' })
    await sync(key, true)
    return list(workspaceId)
  }

  async function cancelCard({ id, runId }) {
    const record = owned(id)
    if (record?.status !== 'active' || !record.cards.some((card) => card.id === id && !card.imported && card.executionId === runId)) {
      throw new Error('SSH 常驻任务的执行状态已变化，请刷新后重试。')
    }
    await call(record, 'status') // Refresh the resident runner for queued cards before requesting cancellation.
    await call(record, 'cancel-card', { id, executionId: runId })
    await sync(record.key, true)
    return true
  }

  async function refreshCard(id) {
    const record = owned(id)
    if (record) await sync(record.key, true)
  }

  function schedule() {
    if (closed || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      for (const [key, record] of records) {
        if (record.version !== reviewProtocol || record.status !== 'active') continue
        const waiting = new Set(record.cards.flatMap(card => card.waitingFor || []))
        if (record.cards.some(card => waiting.has(card.id) && !card.approved && work.get(card.id)?.status === 'done')) void sync(key)
      }
    })
  }

  const timer = setInterval(() => { for (const [key] of records) void sync(key) }, 12_000)
  timer.unref()
  return { send, cancel, cancelCard, refreshCard, list, owned, ownsHost, schedule, shutdown() { closed = true; clearInterval(timer) } }
}

module.exports = { createRemoteBoard }
