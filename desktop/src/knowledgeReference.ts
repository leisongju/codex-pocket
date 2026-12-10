import type { KnowledgePath } from './desktop'

export const openKnowledgeEvent = 'pocket:open-knowledge'
export const openChatLinkEvent = 'pocket:open-chat-link'

export type ChatLinkTarget = { hostId: string; id: string; directory: string; messageId?: string; turnId?: string }

export function chatHref({ hostId, id, directory, messageId, turnId }: ChatLinkTarget) {
  return 'pocket-chat:' + new URLSearchParams({ host: hostId, id, directory,
    ...(messageId ? { message: messageId } : {}), ...(turnId ? { turn: turnId } : {}) }).toString()
}

export function resolveChatHref(href?: string): ChatLinkTarget | undefined {
  if (!href?.startsWith('pocket-chat:')) return
  const values = new URLSearchParams(href.slice('pocket-chat:'.length))
  const hostId = values.get('host') || ''
  const id = values.get('id') || ''
  const directory = values.get('directory') || ''
  if (/^[\w-]{1,128}$/.test(hostId) && /^[\w:-]{1,128}$/.test(id) && directory.length <= 4096) {
    const messageId = values.get('message') || ''
    const turnId = values.get('turn') || ''
    if ([messageId, turnId].some(value => value.length > 256 || /[\x00-\x1f]/.test(value))) return
    return { hostId, id, directory, ...(messageId ? { messageId } : {}), ...(turnId ? { turnId } : {}) }
  }
}

export function knowledgeHref(doc: KnowledgePath) {
  return 'pocket-doc:' + new URLSearchParams({ project: doc.projectId, location: doc.location, path: doc.relative, ...(doc.heading === undefined ? {} : { heading: String(doc.heading) }),
    ...(doc.line === undefined ? {} : { line: String(doc.line) }) }).toString()
}

export function resolveKnowledgeHref(href?: string): KnowledgePath | undefined {
  if (!href?.startsWith('pocket-doc:')) return
  const search = new URLSearchParams(href.slice('pocket-doc:'.length))
  const projectId = search.get('project')
  const location = search.get('location')
  const relative = search.get('path')
  if (!projectId || !location || !relative || !/^(library|main|alt:\d+|ref:[0-9a-f-]{36})$/.test(location)) return
  const heading = search.get('heading')
  const line = search.get('line')
  return { projectId, location, relative,
    ...(heading !== null && /^\d{1,6}$/.test(heading) ? { heading: Number(heading) } : {}),
    ...(line !== null && /^\d{1,7}$/.test(line) ? { line: Number(line) } : {}) }
}

type KnowledgeBacklink = { path: KnowledgePath; chat: ChatLinkTarget }
const backlinkStorage = 'pocket.knowledge.backlinks.'
export function knowledgeBacklinks(projectId: string): KnowledgeBacklink[] {
  try {
    const value = JSON.parse(localStorage.getItem(backlinkStorage + projectId) || '[]')
    return Array.isArray(value) ? value : []
  } catch { return [] }
}

export function rememberKnowledgeBacklinks(messages: { id: string; text: string; turnId?: string | null }[], source: ChatLinkTarget) {
  const updates = new Map<string, KnowledgeBacklink[]>()
  for (const message of messages) {
    if (!message.text.includes('pocket-doc:') || message.id.startsWith('draft-')) continue
    for (const link of message.text.matchAll(/pocket-doc:[a-z0-9%+&=_.~-]+/ig)) {
      const path = resolveKnowledgeHref(link[0])
      if (!path) continue
      const entries = updates.get(path.projectId) || []
      entries.push({ path, chat: { ...source, messageId: message.id, turnId: message.turnId || undefined } })
      updates.set(path.projectId, entries)
    }
  }
  for (const [id, entries] of updates) {
    const identity = (entry: KnowledgeBacklink) => JSON.stringify([entry.path.location, entry.path.relative,
      entry.chat.hostId, entry.chat.id, entry.chat.messageId])
    const previous = knowledgeBacklinks(id)
    const retained = [...new Map([...entries, ...previous].map(entry => [identity(entry), entry])).values()].slice(0, 1200)
    const json = JSON.stringify(retained)
    try {
      const key = backlinkStorage + id
      if (localStorage.getItem(key) !== json) localStorage.setItem(key, json)
    } catch { /* Links remain usable when local storage is full. */ }
  }
}
