import { useEffect, useState } from 'react'
import { pocket, type KnowledgePath } from './desktop'
import { knowledgeHref } from './knowledgeReference'

interface Props {
  value: string
  change: (text: string) => void
  projectId?: string
  workspaceId?: string
  hostId?: string
  directory?: string
}

type Suggestion = KnowledgePath & { title?: string }
const normalize = (path: string) => path.replaceAll('\\', '/').replace(/\/$/, '')

export function KnowledgeMention({ value, change, projectId, workspaceId, hostId, directory }: Props) {
  const query = /(?:^|\s)@([^\s@]{0,80})$/u.exec(value)?.[1]
  const [items, setItems] = useState<Suggestion[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setItems([])
    setError('')
    if (query === undefined) return
    const timer = window.setTimeout(async () => {
      try {
        const team = await pocket.loadTeam()
        const cwd = normalize(directory || '')
        const environments = team.projects.flatMap(project => [
          { project, location: 'main', hostId: project.hostId, directory: project.directory },
          ...(project.environments || []).map((env, index) => ({ project, location: 'alt:' + index, ...env })),
        ])
        const matching = environments.filter(env => {
          if (projectId) return env.project.id === projectId
          const root = normalize(env.directory)
          return env.project.workspaceId === workspaceId && env.hostId === hostId && !!root && (cwd === root || cwd.startsWith(root + '/'))
        })
        const env = matching.sort((a,b) => Number(b.hostId === hostId) - Number(a.hostId === hostId) || b.directory.length - a.directory.length)[0]
        if (!env || !live) return
        const lists = await Promise.allSettled([env.location, 'library'].map(async location => {
          const scope = { projectId: env.project.id, location }
          const result = await pocket.listKnowledge({ ...scope, query })
          return result.files.map(file => ({ ...scope, relative: file.relative, title: file.snippet?.match(/^#{1,6}\s+(.+)$/)?.[1] }))
        }))
        if (!live) return
        const suggestions = lists.flatMap(list => list.status === 'fulfilled' ? list.value : [])
        setItems(suggestions.filter(doc => doc.relative.toLocaleLowerCase().includes(query.toLocaleLowerCase()) || doc.title).slice(0, 8))
        if (lists.every(list => list.status === 'rejected')) setError('暂时无法读取项目资料。')
      } catch (cause) {
        if (live) setError(String(cause))
      }
    }, 200)
    return () => { live = false; window.clearTimeout(timer) }
  }, [query, projectId, hostId, directory, workspaceId])

  async function insert(item: Suggestion) {
    if (query === undefined) return
    try {
      const doc = await pocket.readKnowledge(item)
      const title = (item.title || doc.text.match(/^#\s+(.+)$/m)?.[1] || doc.relative).replace(/[[\]]/g, '')
      const link = '[' + title + '](' + knowledgeHref(item) + ')'
      const reference = hostId && doc.hostId !== hostId
        ? link + '\n\n' + doc.text.slice(0, 8000)
        : link + ' (`' + doc.absolute + '`)'
      change(value.slice(0, -query.length - 1) + reference + ' ')
    } catch (cause) { setError(String(cause)) }
  }

  if (query === undefined || (!items.length && !error)) return null
  return <div className="knowledge-mention" aria-label="引用项目资料">
    {items.map(item => <button type="button" key={item.location + '/' + item.relative}
      className="button secondary compact" onMouseDown={event => event.preventDefault()} onClick={() => void insert(item)}>
      {item.location === 'library' ? '资料库' : '项目'} · {item.title && item.title + ' · '}{item.relative}
    </button>)}
    {error && <small role="alert">{error}</small>}
  </div>
}
