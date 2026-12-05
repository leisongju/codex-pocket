const { execFile } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')
const { runSshScript } = require('../runtime/codex-transport.cjs')
const execFileAsync = promisify(execFile)

const { movedLinks } = require('./knowledge-links.cjs')
const maxBytes = 1024 * 1024
const maxFiles = 600
const markdown = /\.(?:md|markdown)$/iu
const ignored = new Set(['node_modules', 'vendor', 'dist', 'build', '__pycache__'])
const digest = (value) => createHash('sha256').update(value).digest('hex')
const fold = (value) => value.normalize('NFKC').toLowerCase()
const missing = (error) => { if (error.code !== 'ENOENT') throw error }

function safeRelative(value) {
  if (typeof value !== 'string' || value.length > 768 || !markdown.test(value) || /[\\:\u0000-\u001f<>|?*"]/.test(value) ||
      value.split('/').some((part) => !part || part.startsWith('.') || /[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) || ignored.has(part))) {
    throw new Error('请输入资料目录下的 Markdown 相对路径。')
  }
  return value
}

async function atomicWrite(filename, body, mode = 0o600) {
  const temp = filename + '.' + randomUUID() + '.tmp'
  try {
    await fs.writeFile(temp, body, { flag: 'wx', mode: 0o600 })
    if (mode !== 0o600) await fs.chmod(temp, mode)
    await fs.rename(temp, filename)
  } finally { await fs.rm(temp, { force: true }) }
}

async function ensureParent(root, relative, create) {
  const parts = relative.split('/')
  const name = parts.pop()
  let current = await fs.realpath(root)
  for (const part of parts) {
    current = path.join(current, part)
    let stat = await fs.lstat(current).catch(missing)
    if (!stat && create) {
      await fs.mkdir(current, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error })
      stat = await fs.lstat(current)
    }
    if (!stat && !create) return path.join(root, relative)
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('资料路径必须使用普通目录。')
  }
  return path.join(current, name)
}

async function readMarkdown(filename) {
  const stat = await fs.lstat(filename).catch(missing)
  if (!stat) return null
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('资料路径必须是普通文件。')
  if (stat.size > maxBytes) throw new Error('Markdown 文件超过 1 MiB。')
  const bytes = await fs.readFile(filename)
  if (bytes.length > maxBytes) throw new Error('Markdown 文件超过 1 MiB。')
  return { text: bytes.toString('utf8'), revision: digest(bytes) }
}

async function localOperation(root, operation, { relative, query, text, revision, commit, target } = {}) {
  if (operation === 'list') {
    const results = []
    let visited = 0
    let bodyBytes = 0
    async function walk(current, prefix = '') {
      const entries = await fs.readdir(current, { withFileTypes: true }).catch(missing) || []
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (results.length >= maxFiles || ++visited > 20_000) return
        if (entry.name.startsWith('.') || ignored.has(entry.name)) continue
        const filename = path.join(current, entry.name)
        const relative = prefix + entry.name
        if (entry.isDirectory()) await walk(filename, relative + '/')
        if (!entry.isFile() || !markdown.test(relative)) continue
        try { safeRelative(relative) } catch { continue }
        if (!query || fold(relative).includes(query)) { results.push({ relative }); continue }
        if (bodyBytes >= 64 * maxBytes) continue
        const doc = await readMarkdown(filename).catch(() => null)
        if (doc) bodyBytes += Buffer.byteLength(doc.text)
        const line = doc?.text.split('\n').find((line) => fold(line).includes(query))
        if (line) results.push({ relative, snippet: line.trim().slice(0, 220) })
      }
    }
    await walk(root)
    return { files: results, truncated: results.length >= maxFiles || visited > 20_000 || bodyBytes >= 64 * maxBytes }
  }
  if (operation === 'git-list' || operation === 'git-read') {
    const git = async (args) => (await execFileAsync('git', args, { cwd: root, timeout: 8000, maxBuffer: maxBytes + 64 * 1024, windowsHide: true })).stdout
    try {
      if (operation === 'git-list') {
        const output = await git(['log', '-n', '30', '--format=%H%x09%ct%x09%s', '--', relative])
        return output.trim().split('\n').filter(Boolean).map((line) => {
          const [id, at, ...subject] = line.split('\t')
          return { id, at: Number(at) * 1000, label: subject.join('\t'), kind: 'git' }
        })
      }
      const prefix = (await git(['rev-parse', '--show-prefix'])).trimEnd()
      return await git(['show', commit + ':' + prefix + relative])
    } catch (error) {
      if (operation === 'git-list') return []
      throw new Error('无法读取此 Git 版本。', { cause: error })
    }
  }
  const filename = await ensureParent(root, relative, operation === 'save')
  const previous = await readMarkdown(filename)
  if (operation === 'read') return previous
  if ((previous?.revision || null) !== revision) throw new Error('资料已在其他位置修改。请对照最新版本后再保存。')
  if (operation === 'move' || operation === 'delete') {
    if (!previous) throw new Error('资料已被移除。')
    if (operation === 'move') {
      const destination = await ensureParent(root, safeRelative(target), true)
      await fs.copyFile(filename, destination, require('node:fs').constants.COPYFILE_EXCL)
      if ((await readMarkdown(filename))?.revision !== previous.revision) {
        await fs.unlink(destination)
        throw new Error('移动期间源资料有修改，请重试。')
      }
    }
    await fs.unlink(filename)
    return true
  }
  if (operation !== 'save') throw new Error('资料操作无效。')
  const mode = previous ? (await fs.lstat(filename)).mode & 0o777 : 0o600
  await atomicWrite(filename, text, mode)
  return { previous, document: { text, revision: digest(text) } }
}

function createKnowledge({ directory, getTeam, getHosts, assignNote, renameReferences = () => {}, ssh = runSshScript }) {
  let script
  const queued = new Map()
  async function resolve(scope) {
    const project = getTeam().projects.find((candidate) => candidate.id === scope?.projectId)
    if (!project || !/^[\w-]{1,128}$/.test(project.id)) throw new Error('请选择有效项目。')
    if (scope.location === 'library') {
      const root = path.join(directory, 'library', project.id)
      await fs.mkdir(root, { recursive: true, mode: 0o700 })
      return { root, hostId: 'local', projectId: project.id }
    }
    const env = scope.location === 'main' ? project
      : /^alt:\d+$/.test(scope.location) ? project.environments?.[Number(scope.location.slice(4))] : undefined
    const host = getHosts().find((candidate) => candidate.id === env?.hostId)
    if (!host || !env?.directory || !(host.alias ? path.posix : path).isAbsolute(env.directory)) throw new Error('此项目未配置资料目录。')
    return { root: env.directory, host: host.alias, hostId: host.id, projectId: project.id }
  }
  async function operation(source, action, args) {
    if (!source.host) return localOperation(source.root, action, args)
    script ||= await fs.readFile(path.join(__dirname, 'knowledge-remote.py'), 'utf8')
    const response = JSON.parse(await ssh(source.host, 'exec python3 -c "$1"', [script], {
      input: JSON.stringify({ root: source.root, operation: action, ...args }), maxBuffer: 8 * maxBytes,
    }))
    if (response.error) throw new Error(response.error)
    return response.result
  }
  function historyDirectory({ root, hostId, projectId }, relative) {
    return path.join(directory, 'history', projectId, digest([hostId, root, relative].join('\0')))
  }
  function describe(source, relative, document) {
    return { ...document, relative, absolute: (source.host ? path.posix : path).join(source.root, relative),
      directory: source.root, hostId: source.hostId, host: source.host }
  }
  async function snapshot(folder, document) {
    if (!document) return
    await fs.mkdir(folder, { recursive: true, mode: 0o700 })
    await fs.writeFile(path.join(folder, document.revision + '.md'), document.text, { flag: 'wx', mode: 0o600 })
      .catch((error) => { if (error.code !== 'EEXIST') throw error })
  }
  async function documentOperation(args, action) {
    return action(await resolve(args), safeRelative(args.relative))
  }
  async function notes(folder) {
    const files = await fs.readdir(folder).catch(missing) || []
    return Promise.all(files.filter((file) => /^note-[\w-]+\.md$/.test(file)).map(async (file) => {
      const source = await fs.readFile(path.join(folder, file), 'utf8')
      const last = source.indexOf('\n---\n', 4)
      return { ...JSON.parse(source.slice(4, last)), text: source.slice(last + 5) }
    }))
  }
  return {
    locate: (args) => documentOperation(args, async (source, original) => {
      let relative = original
      const visited = new Set()
      while (!visited.has(relative)) {
        visited.add(relative)
        const target = await fs.readFile(path.join(historyDirectory(source, relative), 'moved-to'), 'utf8').catch(missing)
        if (!target || await operation(source, 'read', { relative })) break
        relative = safeRelative(target)
      }
      return { ...args, relative }
    }),
    manage: (args) => documentOperation(args, async (source, relative) => {
      const current = await operation(source, 'read', { relative })
      if (!current || args.revision !== current.revision) throw new Error('资料已在其他位置修改，请刷新后重试。')
      const folder = historyDirectory(source, relative)
      await snapshot(folder, current)
      if (args.action === 'delete') {
        await operation(source, 'delete', { relative, revision: current.revision })
        return { warnings: [] }
      }
      if (args.action !== 'move') throw new Error('资料操作无效。')
      const target = safeRelative(args.target)
      if (target === relative) return { warnings: [] }
      const base = path.posix.basename(relative)
      const queries = [...new Set([fold(base),fold(encodeURIComponent(base))])]
      const indexes = await Promise.all(queries.map(query => operation(source, 'list', { query })))
      const candidates = new Set(indexes.flatMap(index => index.files.map(file => file.relative)))
      candidates.add(relative)
      await operation(source, 'move', {relative, target, revision: current.revision})
      const warnings = []
      if (indexes.some(i => i.truncated)) warnings.push('当前资料索引有数量限制，索引外的链接请手动检查。')
      try { await fs.cp(folder, historyDirectory(source, target), { recursive:true, force:false }) }
      catch (error) { warnings.push('版本历史：' + error.message) }
      try {
        await fs.rm(path.join(historyDirectory(source, target), 'moved-to'), { force: true })
        await atomicWrite(path.join(folder, 'moved-to'), target)
      } catch (error) { warnings.push('旧资料链接：' + error.message) }
      for (const original of candidates) {
        const file = original === relative ? target : original
        try {
          const doc = await operation(source,'read',{relative:file})
          if (!doc) continue
          const text = movedLinks(doc.text, original, relative, target)
          if (text === doc.text) continue
          await snapshot(historyDirectory(source,file), doc)
          await operation(source,'save',{relative:file, text, revision:doc.revision})
        } catch (error) { warnings.push(file + ' · ' + error.message) }
      }
      try { renameReferences(describe(source, relative, current), describe(source, target, current)) }
      catch (error) { warnings.push('任务引用：' + error.message) }
      return { warnings }
    }),
    updateNote: (args) => documentOperation(args, async (source, relative) => {
      if (!/^[a-f0-9-]{36}$/.test(args.id)) throw new Error('批注编号无效。')
      const folder = historyDirectory(source, relative)
      const file = path.join(folder, 'note-' + args.id + '.md')
      const prior = queued.get(file) || Promise.resolve()
      const job = prior.catch(() => {}).then(async () => {
        const current = (await notes(folder)).find(note => note.id === args.id)
        if (!current) throw new Error('批注已被移除。')
        const {text, ...meta} = current
        if (typeof args.resolved === 'boolean') meta.resolved = args.resolved
        if (args.agentId && !meta.assignment) {
          const doc = await operation(source, 'read', { relative })
          if (!doc) throw new Error('找不到批注资料。')
          meta.assignment = await assignNote({ projectId: source.projectId, agentId: args.agentId, note: current, doc: describe(source, relative, doc) })
        }
        if (args.reply) {
          const reply = String(args.reply).trim()
          if (!reply || reply.length > 4000) throw new Error('回复长度应在 1 至 4000 字以内。')
          meta.replies = [...(meta.replies || []), { id: randomUUID(), at: Date.now(), text: reply }]
        }
        await atomicWrite(file, '---\n' + JSON.stringify(meta) + '\n---\n' + text)
        return { ...meta, text }
      })
      queued.set(file,job)
      try { return await job } finally { if (queued.get(file) === job) queued.delete(file) }
    }),
    list: async (args) => operation(await resolve(args), 'list', { query: fold(String(args.query || '').slice(0, 160).trim()) }),
    read: (args) => documentOperation(args, async (source, relative) => {
      const result = await operation(source, 'read', { relative })
      if (!result) throw new Error('资料文件不存在。')
      return describe(source, relative, result)
    }),
    save: (args) => documentOperation(args, async (source, relative) => {
      if (typeof args.text !== 'string' || Buffer.byteLength(args.text) > maxBytes ||
          (args.revision !== null && !/^[a-f0-9]{64}$/.test(args.revision))) throw new Error('Markdown 内容或版本无效。')
      const folder = historyDirectory(source, relative)
      const earlier = queued.get(folder) || Promise.resolve()
      const save = earlier.catch(() => {}).then(async () => {
        try {
          const previous = await operation(source, 'read', { relative })
          if ((previous?.revision || null) !== args.revision) throw new Error('资料已在其他位置修改。请对照最新版本后再保存。')
          await snapshot(folder, previous)
          const { document } = await operation(source, 'save', { relative, text: args.text, revision: args.revision })
          await snapshot(folder, document)
          return describe(source, relative, document)
        } finally { if (queued.get(folder) === save) queued.delete(folder) }
      })
      queued.set(folder, save)
      return save
    }),
    history: (args) => documentOperation(args, async (source, relative) => {
      const folder = historyDirectory(source, relative)
      const [files, git] = await Promise.all([fs.readdir(folder).catch(missing), operation(source, 'git-list', { relative })])
      const revisions = await Promise.all((files || []).filter((file) => /^[a-f0-9]{64}\.md$/.test(file)).map(async (file) => {
        const stat = await fs.stat(path.join(folder, file))
        return { id: file.slice(0, -3), at: stat.mtimeMs, kind: 'app' }
      }))
      return [...revisions, ...git].sort((a, b) => b.at - a.at)
    }),
    version: (args) => documentOperation(args, async (source, relative) => {
      if (args.kind === 'git' && /^[a-f0-9]{40,64}$/.test(args.id)) return operation(source, 'git-read', { relative, commit: args.id })
      if (args.kind === 'app' && /^[a-f0-9]{64}$/.test(args.id)) {
        return fs.readFile(path.join(historyDirectory(source, relative), args.id + '.md'), 'utf8')
      }
      throw new Error('资料版本无效。')
    }),
    notes: (args) => documentOperation(args, (source, relative) => notes(historyDirectory(source, relative))),
    addNote: (args) => documentOperation(args, async (source, relative) => {
      const body = typeof args.text === 'string' ? args.text.slice(0, 4000).trim() : ''
      const quote = typeof args.quote === 'string' ? args.quote.slice(0, 1000) : ''
      const current = await operation(source, 'read', { relative })
      if (!body || !current || current.revision !== args.revision || (quote && !current.text.includes(quote))) {
        throw new Error('请输入批注，并确认选段仍在当前版本。')
      }
      const folder = historyDirectory(source, relative)
      const note = { id: randomUUID(), at: Date.now(), revision: current.revision, quote }
      await fs.mkdir(folder, { recursive: true, mode: 0o700 })
      await atomicWrite(path.join(folder, 'note-' + note.id + '.md'), '---\n' + JSON.stringify(note) + '\n---\n' + body)
      return { ...note, text: body }
    }),
  }
}

module.exports = { createKnowledge }
