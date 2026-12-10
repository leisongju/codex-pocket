'use strict'

const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')

const sectionBytes = 840 * 1024
const maxHistoryBytes = 16 * sectionBytes
const namePart = value => [...value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|[. ]+$/g, '')].slice(0, 52).join('') || 'Codex 会话'
const singleLine = value => String(value || '').replace(/[\r\n]/g, ' ').trim()
const chatLink = ({ hostId, id, directory }) => 'pocket-chat:' + new URLSearchParams({ host: hostId, id, directory: directory || '' })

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

function createChatKnowledge({ directory, getTeam, getHosts, readThread, knowledge, changed }) {
  const imports = new Map()
  return function importChat({ workspaceId, projectId, hostId, id } = {}) {
    if (!getTeam().projects.some(project => project.id === projectId && project.workspaceId === workspaceId) ||
        !/^[\w-]{1,128}$/.test(projectId || '')) throw new Error('请选择当前工作区的项目。')
    const host = getHosts().find(entry => entry.id === hostId)
    if (!host || typeof id !== 'string' || !/^[\w:-]{1,128}$/.test(id)) throw new Error('这段会话的执行环境或标识不可用。')
    const key = createHash('sha256').update(JSON.stringify([host.id, host.alias || '', id])).digest('hex')
    const folder = path.join(directory, projectId)
    const indexPath = path.join(folder, key + '.json')
    if (imports.has(indexPath)) return imports.get(indexPath)
    const job = (async () => {
      const scope = { projectId, location: 'library' }
      let relative = await fs.readFile(indexPath, 'utf8').then(JSON.parse).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (relative) {
        const existing = await knowledge.locate({ ...scope, relative })
        const found = await knowledge.read(existing).catch(error => {
          if (!/资料文件不存在/.test(error.message)) throw error
        })
        if (found) return existing
      }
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
          if (size > maxHistoryBytes) throw new Error('这段会话超过资料库单次导入大小，请拆分后再添加。')
          page.push(markdown)
        }
        pages.push(page.reverse())
        cursor = result.nextCursor
        if (cursor && (cursors.has(cursor) || cursors.size >= 240)) throw new Error('会话历史分页未能完整读取，请稍后重试。')
        cursors.add(cursor)
      } while (cursor)
      const sections = partition(pages.reverse().flat())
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
      await fs.mkdir(folder, { recursive: true, mode: 0o700 })
      const temporary = indexPath + '.' + randomUUID()
      try {
        await fs.writeFile(temporary, JSON.stringify(relative), { mode: 0o600, flag: 'wx' })
        await fs.rename(temporary, indexPath)
      } finally { await fs.rm(temporary, { force: true }) }
      for (let index = 1; index < sections.length; index++) {
        await save(sectionPath(index + 1), header + '[返回第 1 部分](' + link(relative) + ') · 第 ' + (index + 1) + ' 部分\n\n' + sections[index])
      }
      const links = sections.slice(1).map((_, index) => '- [第 ' + (index + 2) + ' 部分](' + link(sectionPath(index + 2)) + ')').join('\n')
      await save(relative, header + (links ? '## 其余会话内容\n\n' + links + '\n\n' : '') + sections[0])
      return { ...scope, relative }
    })().finally(() => imports.delete(indexPath))
    imports.set(indexPath, job)
    return job
  }
}

module.exports = { createChatKnowledge }
