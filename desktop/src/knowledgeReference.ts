import type { KnowledgePath } from './desktop'

export const openKnowledgeEvent = 'pocket:open-knowledge'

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
