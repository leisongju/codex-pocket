'use strict'

const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')

const sectionBytes = 840 * 1024
const maxHistoryBytes = 16 * sectionBytes
const namePart = value => [...value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|[. ]+$/g, '')].slice(0, 52).join('') || 'Codex 会话'
const singleLine = value => String(value || '').replace(/[\r\n]/g, ' ').trim()
const chatLink = ({ hostId, id, directory, messageId, turnId }) => 'pocket-chat:' + new URLSearchParams({ host: hostId, id,
  directory: directory || '', ...(messageId && { message: messageId }), ...(turnId && { turn: turnId }) })

function messageMarkdown(message) {
  if (message.role !== 'user' && message.role !== 'assistant') return ''
  const text = String(message.text || '').trim()
  const images = message.images?.length
  if (!text && !images) return ''
  const title = message.role === 'user' ? '用户' : 'Codex'
  return '## ' + title + '\n\n' + text + (images ? '\n\n*图片附件可在原会话中查看。*' : '') + '\n\n'
}

function partition(history) {
  const sections = []
  let part = ''
  let used = 0
  for (const message of history) {
    if (used && used + Buffer.byteLength(message) > sectionBytes) {
      sections.push(part)
      part = ''
      used = 0
    }
    for (const line of message.match(/[^\n]*\n|[^\n]+$/g) || []) {
      const bytes = Buffer.byteLength(line)
      if (bytes > sectionBytes) throw new Error('会话中有一行内容过长，无法作为 Markdown 导入。')
      if (used && used + bytes > sectionBytes) {
        sections.push(part)
        part = ''
        used = 0
      }
      part += line
      used += bytes
    }
  }
  if (part) sections.push(part)
  return sections
}

const historyDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function readHistory(readThread, host, id) {
  const pages = []
  const cursors = new Set()
  const seen = new Set()
  let thread, cursor, size = 0
  do {
    const result = await readThread({ id, host: host.alias || undefined, cursor, limit: 250 })
    thread ||= result.thread
    const page = []
    for (const message of [...result.messages].reverse()) {
      if (message.id && seen.has(message.id)) continue
      if (message.id) seen.add(message.id)
      const markdown = messageMarkdown(message)
      if (!markdown) continue
      size += Buffer.byteLength(markdown)
      if (size > maxHistoryBytes) throw new Error('会话超过资料库单次读取大小。')
      page.push({ key: message.id || historyDigest(markdown), markdown })
    }
    pages.push(page.reverse())
    cursor = result.nextCursor
    if (cursor && (cursors.has(cursor) || cursors.size >= 240)) throw new Error('会话历史分页未能完整读取，请稍后重试。')
    cursors.add(cursor)
  } while (cursor)
  return { thread, messages: pages.reverse().flat() }
}

async function writeIndex(filename, value) {
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 })
  const temporary = filename + '.' + randomUUID()
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    await fs.rename(temporary, filename)
  } finally { await fs.rm(temporary, { force: true }) }
}

function createChatKnowledge({ directory, getTeam, getHosts, readThread, knowledge, changed }) {
  const imports = new Map()
  async function saveExcerpt(scope, source, excerpt) {
    const { title, text, messageId, turnId, directory: cwd } = excerpt
    if (typeof title !== 'string' || !title.trim() || title.length > 100 || /[\x00-\x1f]/.test(title) ||
        typeof text !== 'string' || !text.trim() || typeof messageId !== 'string' || !messageId || messageId.length > 256 ||
        (turnId !== undefined && (typeof turnId !== 'string' || turnId.length > 256 || /[\x00-\x1f]/.test(turnId))) ||
        /[\x00-\x1f]/.test(messageId) || typeof cwd !== 'string' || cwd.length > 4096 || cwd.includes('\0')) {
      throw new Error('请提供摘录名称和可定位的原消息。')
    }
    const body = '# ' + title.trim() + '\n\n[打开原消息](' + chatLink({ ...source, directory: cwd, messageId, turnId }) + ')\n\n' + text.trim() + '\n'
    if (Buffer.byteLength(body) > 1024 * 1024) throw new Error('摘录超过单份 Markdown 的 1 MiB 上限。')
    const relative = '会话摘录/' + namePart(title) + ' · ' + historyDigest(body).slice(0, 12) + '.md'
    const args = { ...scope, relative }
    const key = JSON.stringify(args)
    if (imports.has(key)) return imports.get(key)
    const job = (async () => {
      const range = await knowledge.ranges(scope)
      const rule = range.rules.find(item => relative === item.path || item.kind === 'directory' && relative.startsWith(item.path + '/'))
      if (!(rule?.include ?? !range.only)) await knowledge.ranges({ ...scope, change: { type: 'include', path: relative, kind: 'file' } })
      const current = await knowledge.read(args).catch(error => {
        if (!/资料文件不存在/.test(error.message)) throw error
      })
      if (!current) {
        await knowledge.save({ ...args, text: body, revision: null })
        changed(args)
      }
      return args
    })().finally(() => imports.delete(key))
    imports.set(key, job)
    return job
  }
  function importChat({ workspaceId, projectId, hostId, id, refresh, token, excerpt } = {}) {
    if (!getTeam().projects.some(project => project.id === projectId && project.workspaceId === workspaceId) ||
        !/^[\w-]{1,128}$/.test(projectId || '')) throw new Error('请选择当前工作区的项目。')
    const host = getHosts().find(entry => entry.id === hostId)
    if (!host || typeof id !== 'string' || !/^[\w:-]{1,128}$/.test(id)) throw new Error('这段会话的执行环境或标识不可用。')
    if (excerpt) return saveExcerpt({ projectId, location: 'library' }, { hostId, id }, excerpt)
    const key = createHash('sha256').update(JSON.stringify([host.id, host.alias || '', id])).digest('hex')
    const folder = path.join(directory, projectId)
    const indexPath = path.join(folder, key + '.json')
    if (imports.has(indexPath)) {
      if (refresh) throw new Error('这段会话正在导入或刷新，请稍后重试。')
      return imports.get(indexPath)
    }
    const job = (async () => {
      const scope = { projectId, location: 'library' }
      const index = await fs.readFile(indexPath, 'utf8').then(JSON.parse).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      let relative = typeof index === 'string' ? index : index?.relative
      let existing, found
      if (relative) {
        existing = await knowledge.locate({ ...scope, relative })
        found = await knowledge.read(existing).catch(error => {
          if (!/资料文件不存在/.test(error.message)) throw error
        })
        if (found && !refresh) return existing
      }
      if (refresh && !found) throw new Error('找不到此会话的资料导入记录。')
      const { thread, messages } = await readHistory(readThread, host, id)
      if (refresh) {
        let anchor = index?.last ? messages.map(message => message.key).lastIndexOf(index.last) : -1
        if (anchor < 0 && typeof index === 'string') {
          // Older imports have no checkpoint. Include their separately saved continuation files.
          const partsPrefix = index.slice(0, -3) + '/'
          const catalog = await knowledge.list(scope)
          const parts = await Promise.all(catalog.files.filter(file => file.relative.startsWith(partsPrefix))
            .map(file => knowledge.read({ ...scope, relative: file.relative }).catch(() => undefined)))
          const imported = [found, ...parts.filter(Boolean)]
          for (let at = messages.length - 1; at >= 0; at--) {
            if (imported.some(part => part.text.includes(messages[at].markdown.trim()))) { anchor = at; break }
          }
        }
        if (anchor < 0) throw new Error('找不到原导入进度，请先核对源会话。')
        const incoming = messages.slice(anchor + 1)
        const nextToken = historyDigest([found.revision, incoming.map(({ key, markdown }) => [key, markdown])])
        const text = incoming.map(message => message.markdown).join('')
        const last = incoming.at(-1)?.key
        const marker = last ? '<!-- pocket-chat-import:' + historyDigest(last) + ' -->' : ''
        if (refresh === 'append') {
          if (token !== nextToken) throw new Error('资料或源会话刚刚更新，请重新预览新增内容。')
          if (last) {
            if (!found.text.includes(marker)) {
              const augmented = found.text.trimEnd() + '\n\n---\n\n' + marker + '\n\n' + text
              if (Buffer.byteLength(augmented) > 1024 * 1024) throw new Error('追加后将超过单份 Markdown 的 1 MiB 上限。')
              await knowledge.save({ ...existing, text: augmented, revision: found.revision })
              changed(existing)
            }
            await writeIndex(indexPath, { relative: existing.relative, last })
          }
        }
        return { text: text.slice(0, 32_000), count: incoming.length, truncated: text.length > 32_000, token: nextToken }
      }
      const sections = partition(messages.map(message => message.markdown))
      if (!sections.length) throw new Error('这段会话还没有可保存的消息。')
      const title = singleLine(thread?.title) || 'Codex 会话'
      relative ||= '会话/' + namePart(title) + ' · ' + key.slice(0, 10) + '.md'
      const sectionPath = number => relative.slice(0, -3) + '/第 ' + number + ' 部分.md'
      const link = target => 'pocket-doc:' + new URLSearchParams({ project: projectId, location: 'library', path: target })
      const header = '# ' + title + '\n\n[打开原会话](' + chatLink({ hostId, id, directory: thread?.cwd }) + ')\n\n'
      const range = await knowledge.ranges(scope)
      async function save(target, text) {
        const rule = range.rules.find(item => target === item.path || item.kind === 'directory' && target.startsWith(item.path + '/'))
        if (!(rule?.include ?? !range.only)) await knowledge.ranges({ ...scope, change: { type: 'include', path: target, kind: 'file' } })
        const args = { ...scope, relative: target }
        const previous = await knowledge.read(args).catch(error => {
          if (!/资料文件不存在/.test(error.message)) throw error
        })
        if (!previous) await knowledge.save({ ...args, text, revision: null })
        changed(args)
      }
      await writeIndex(indexPath, { relative })
      for (let index = 1; index < sections.length; index++) {
        await save(sectionPath(index + 1), header + '[返回第 1 部分](' + link(relative) + ') · 第 ' + (index + 1) + ' 部分\n\n' + sections[index])
      }
      const links = sections.slice(1).map((_, index) => '- [第 ' + (index + 2) + ' 部分](' + link(sectionPath(index + 2)) + ')').join('\n')
      await save(relative, header + (links ? '## 其余会话内容\n\n' + links + '\n\n' : '') + sections[0])
      await writeIndex(indexPath, { relative, last: messages.at(-1)?.key })
      return { ...scope, relative }
    })().finally(() => imports.delete(indexPath))
    imports.set(indexPath, job)
    return job
  }
  importChat.refresh = args => importChat({ ...args, refresh: args.token ? 'append' : 'preview' })
  return importChat
}

module.exports = { createChatKnowledge }
