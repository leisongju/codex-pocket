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

function relativePath(value) {
  if (typeof value !== 'string' || value.length > 768 || /[\\:\u0000-\u001f<>|?*"]/.test(value) ||
      value.split('/').some((part) => !part || part.startsWith('.') || /[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) || ignored.has(part))) {
    throw new Error('请输入资料目录下的有效相对路径。')
  }
  return value
}

function safeRelative(value) {
  if (!markdown.test(relativePath(value))) throw new Error('请输入 Markdown 相对路径。')
  return value
}

function matchingRule(relative, rules) {
  return rules?.find(rule => relative === rule.path || rule.kind === 'directory' && relative.startsWith(rule.path + '/'))
}

function rangeAllows(relative, rules, only) {
  return matchingRule(relative, rules)?.include ?? !only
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

function contentMatch(text, query) {
  let heading
  let fence
  for (const [index, line] of text.split('\n').entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker && (!fence || marker[0] === fence[0] && marker.length >= fence.length)) {
      fence = fence ? undefined : marker
    } else if (!fence) {
      const title = /^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(line)?.[1]
      if (title) heading = title
    }
    const text = line.trim()
    const offset = fold(text).indexOf(query)
    if (offset !== -1) {
      const start = Math.max(0, offset - 50)
      const end = Math.min(text.length, start + 220)
      return { snippet: (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : ''), line: index + 1, heading }
    }
  }
}

async function localOperation(root, operation, { relative, query, text, revision, commit, target, rules = [], only = false, filename: onlyFile, browseAll } = {}) {
  if (operation === 'inspect') {
    const stat = await fs.lstat(relative ? await ensureParent(root, relative, false) : root).catch(missing)
    if (!stat || stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory())) throw new Error('找不到普通文件或目录。')
    return stat.isDirectory() ? 'directory' : 'file'
  }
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
        if (entry.isDirectory() && (rangeAllows(relative, rules, only) || rules.some(rule => rule.include && rule.path.startsWith(relative + '/')))) {
          await walk(filename, relative + '/')
        }
        if (!entry.isFile() || !rangeAllows(relative, rules, only)) continue
        try { relativePath(relative) } catch { continue }
        const isMarkdown = markdown.test(relative)
        if (!isMarkdown && !browseAll && !matchingRule(relative, rules)?.include) continue
        if (!query || fold(relative).includes(query)) { results.push({ relative }); continue }
        if (!isMarkdown || bodyBytes >= 64 * maxBytes) continue
        const doc = await readMarkdown(filename).catch(() => null)
        if (doc) bodyBytes += Buffer.byteLength(doc.text)
        const match = doc && contentMatch(doc.text, query)
        if (match) results.push({ relative, ...match })
      }
    }
    if (onlyFile) {
      const stat = await fs.lstat(path.join(root, onlyFile)).catch(missing)
      if (stat?.isFile() && rangeAllows(onlyFile, rules, only)) {
        if (!query || fold(onlyFile).includes(query)) results.push({ relative: onlyFile })
        else if (markdown.test(onlyFile)) {
          const doc = await readMarkdown(path.join(root, onlyFile)).catch(() => null)
          const match = doc && contentMatch(doc.text, query)
          if (match) results.push({ relative: onlyFile, ...match })
        }
      }
    } else await walk(root)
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
  const rangeFiles = new Map()
  function projectFor(id) {
    const project = getTeam().projects.find(candidate => candidate.id === id)
    if (!project || !/^[\w-]{1,128}$/.test(project.id)) throw new Error('请选择有效项目。')
    return project
  }
  function rangeFile(id) { return path.join(directory, 'ranges', id + '.json') }
  async function projectRange(id) {
    return await fs.readFile(rangeFile(id), 'utf8').then(JSON.parse).catch(error => {
      missing(error)
      return { sources: [], ranges: {} }
    })
  }
  function rangeKey(source) { return source.ref || digest(JSON.stringify([source.hostId, source.host, source.root])) }
  async function resolve(scope) {
    const project = projectFor(scope?.projectId)
    if (scope.location === 'library') {
      const root = path.join(directory, 'library', project.id)
      await fs.mkdir(root, { recursive: true, mode: 0o700 })
      return { root, hostId: 'local', projectId: project.id }
    }
    const saved = scope.location?.startsWith('ref:') ? (await projectRange(project.id)).sources.find(row => 'ref:' + row.id === scope.location) : undefined
    const env = scope.location === 'main' ? project
      : /^alt:\d+$/.test(scope.location) ? project.environments?.[Number(scope.location.slice(4))] : saved
    const host = getHosts().find((candidate) => candidate.id === env?.hostId)
    if (!host || !env?.directory || !(host.alias ? path.posix : path).isAbsolute(env.directory)) throw new Error('此项目未配置资料目录。')
    if (saved && saved.hostAlias !== (host.alias || '')) throw new Error('资料来源的执行环境已变更。')
    return { root: env.directory, host: host.alias, hostId: host.id, projectId: project.id,
      ref: saved?.id, filename: saved?.filename, browseAll: !!saved && !saved.filename }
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
    const source = await resolve(args)
    const relative = safeRelative(args.relative)
    const range = (await projectRange(source.projectId)).ranges[rangeKey(source)]
    if (source.filename && relative !== source.filename || !rangeAllows(relative, range?.rules, range?.only)) throw new Error('该资料不在当前项目的纳入范围内。')
    return action(source, relative, range)
  }

  async function ranges(args) {
    const project = projectFor(args.projectId)
    if (!args.change) {
      const config = await projectRange(project.id)
      const source = await resolve(args)
      return { sources: config.sources, ...(config.ranges[rangeKey(source)] || { rules: [], only: false }),
        directory: source.root, hostId: source.hostId, remote: !!source.host, filename: source.filename }
    }
    const previous = rangeFiles.get(project.id) || Promise.resolve()
    const job = previous.catch(() => {}).then(async () => {
      const config = await projectRange(project.id)
      const source = await resolve(args)
      const paths = source.host ? path.posix : path
      const key = rangeKey(source)
      const range = config.ranges[key] || { only: false, rules: [] }
      const changes = args.change.type === 'batch' ? args.change.rules : [args.change]
      if (!Array.isArray(changes) || !changes.length || changes.length > 128 ||
          args.change.type === 'batch' && changes.some(change => !['include', 'exclude'].includes(change?.type))) {
        throw new Error('请选择 1 至 128 条资料范围规则。')
      }
      let selected = args.location
      for (const change of changes) {
        if (change.type === 'remove-source') {
          if (!args.location?.startsWith('ref:')) throw new Error('只能移除手动加入的来源。')
          config.sources = config.sources.filter(record => 'ref:' + record.id !== args.location)
          delete config.ranges[key]
          selected = 'library'
        } else if (change.type === 'only') {
          range.only = change.value === true
        } else if (['include', 'exclude', 'remove'].includes(change.type)) {
          const input = typeof change.path === 'string' ? change.path.trim() : ''
          if (!input || input.length > 4096 || /[\u0000-\u001f]/.test(input)) throw new Error('请输入有效路径。')
          const relative = paths.isAbsolute(input) ? paths.relative(source.root, input).split(paths.sep).join('/') : input.replace(/\/$/, '')
          const isOutside = paths.isAbsolute(input) && (!relative || relative === '..' || relative.startsWith('../') || paths.isAbsolute(relative))
          if (change.type === 'include' && (isOutside || source.filename && relative !== source.filename)) {
            if (args.change.type === 'batch') throw new Error('批量操作只接受当前资料位置内的相对路径。')
            if (!paths.isAbsolute(input)) throw new Error('加入其他位置时请输入绝对路径。')
            const full = paths.resolve(input)
            const name = relativePath(paths.basename(full))
            const parent = paths.dirname(full)
            const kind = await operation({ ...source, root: parent }, 'inspect', { relative: name })
            const root = kind === 'file' ? parent : full
            const filename = kind === 'file' ? name : undefined
            const entry = { id: randomUUID(), name, directory: root, filename, hostId: source.hostId, hostAlias: source.host || '' }
            const existing = config.sources.find(row => row.hostId === entry.hostId && row.hostAlias === entry.hostAlias &&
              row.directory === entry.directory && row.filename === entry.filename)
            if (!existing) {
              if (config.sources.length >= 128) throw new Error('此项目最多可加入 128 个资料来源。')
              config.sources.push(entry)
            }
            selected = 'ref:' + (existing || entry).id
          } else {
            const value = relativePath(relative)
            const kind = change.kind === 'directory' ? 'directory' : 'file'
            if (args.change.type === 'batch' && await operation(source, 'inspect', { relative: value }) !== kind) {
              throw new Error('路径与所选类型不符：' + value)
            }
            range.rules = range.rules.filter(rule => !(rule.path === value && rule.kind === kind))
            if (change.type !== 'remove') {
              if (range.rules.length >= 128) throw new Error('此资料位置最多支持 128 条范围规则。')
              range.rules.push({ path: value, kind, include: change.type === 'include' })
              range.rules.sort((a, b) => b.path.length - a.path.length)
            }
          }
        } else throw new Error('未知的资料范围操作。')
      }
      if (args.change.type !== 'remove-source') config.ranges[key] = range
      if (args.change.preview === true && args.change.type === 'batch') return { location: selected, rules: range.rules, only: range.only }
      await fs.mkdir(path.dirname(rangeFile(project.id)), { recursive: true, mode: 0o700 })
      await atomicWrite(rangeFile(project.id), JSON.stringify(config))
      return { location: selected }
    })
    rangeFiles.set(project.id, job)
    try { return await job } finally { if (rangeFiles.get(project.id) === job) rangeFiles.delete(project.id) }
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
    ranges,
    file: async (args) => {
      const source = await resolve(args)
      const relative = relativePath(args.relative)
      const range = (await projectRange(source.projectId)).ranges[rangeKey(source)]
      if (source.filename && relative !== source.filename || !rangeAllows(relative, range?.rules, range?.only) ||
          await operation(source, 'inspect', { relative }) !== 'file') throw new Error('该资料不在当前项目的纳入范围内。')
      return describe(source, relative, {})
    },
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
    manage: (args) => documentOperation(args, async (source, relative, range) => {
      if (source.filename) throw new Error('请在原目录中移动或删除此文件。')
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
      if (!rangeAllows(target, range?.rules, range?.only)) throw new Error('目标路径不在当前纳入范围内。')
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
    list: async (args) => {
      const source = await resolve(args)
      const range = (await projectRange(source.projectId)).ranges[rangeKey(source)]
      return operation(source, 'list', { ...range, filename: source.filename, browseAll: source.browseAll,
        query: fold(String(args.query || '').slice(0, 160).trim()) })
    },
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
