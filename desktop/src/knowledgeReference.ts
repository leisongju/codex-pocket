import type { KnowledgePath } from './desktop'

export const openKnowledgeEvent = 'pocket:open-knowledge'
export const openChatLinkEvent = 'pocket:open-chat-link'

export type ChatLinkTarget = { hostId: string; id: string; directory: string }

export function chatHref({ hostId, id, directory }: ChatLinkTarget) {
  return 'pocket-chat:' + new URLSearchParams({ host: hostId, id, directory }).toString()
}

export function resolveChatHref(href?: string): ChatLinkTarget | undefined {
  if (!href?.startsWith('pocket-chat:')) return
  const values = new URLSearchParams(href.slice('pocket-chat:'.length))
  const hostId = values.get('host') || ''
  const id = values.get('id') || ''
  const directory = values.get('directory') || ''
  if (/^[\w-]{1,128}$/.test(hostId) && /^[\w:-]{1,128}$/.test(id) && directory.length <= 4096) {
    return { hostId, id, directory }
  }
}

export function knowledgeHref(doc: KnowledgePath) {
  return 'pocket-doc:' + new URLSearchParams({ project: doc.projectId, location: doc.location, path: doc.relative }).toString()
}

export function resolveKnowledgeHref(href?: string): KnowledgePath | undefined {
  if (!href?.startsWith('pocket-doc:')) return
  const search = new URLSearchParams(href.slice('pocket-doc:'.length))
  const projectId = search.get('project')
  const location = search.get('location')
  const relative = search.get('path')
  if (!projectId || !location || !relative || !/^(library|main|alt:\d+|ref:[0-9a-f-]{36})$/.test(location)) return
  return {projectId, location, relative}
}
