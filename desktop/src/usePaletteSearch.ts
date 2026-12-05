import { useEffect, useState } from 'react'
import { pocket, type CodexThread, type HostProfile, type LocalProject } from './desktop'

export function usePaletteSearch(open: boolean, query: string, hosts: HostProfile[], projects: LocalProject[]) {
  const [sessions, setSessions] = useState<{ thread: CodexThread; host: HostProfile }[]>([])
  const [documents, setDocuments] = useState<{ relative: string; projectId: string; location: string }[]>([])
  const [loading, setLoading] = useState(false)
  const [unavailable, setUnavailable] = useState(0)
  useEffect(() => {
    setSessions([])
    setDocuments([])
    setUnavailable(0)
    const term = query.trim()
    if (!open || term.length < 2 || term.startsWith('>')) { setLoading(false); return }
    let canceled = false
    setLoading(true)
    const delay = setTimeout(() => {
      const searches = [
        ...hosts.map(async (host) => {
          try {
            const result = await pocket.listThreads({ host: host.alias || undefined, query: term, limit: 6 })
            if (!canceled) setSessions((items) => [...items, ...result.threads.map((thread) => ({ thread, host }))])
          } catch (error) {
            const cached = await pocket.cacheRead({ host: host.id, id: 'catalog', kind: 'catalog' }).catch(() => undefined) as { threads?: CodexThread[] } | undefined
            const matches = cached?.threads?.filter(({ title, cwd }) => [title, cwd].some((value) => value?.toLowerCase().includes(term.toLowerCase()))) || []
            if (!canceled && matches.length) setSessions((items) => [...items, ...matches.slice(0, 6).map((thread) => ({ thread, host }))])
            throw error
          }
        }),
        ...projects.flatMap((project) => [
          { projectId: project.id, location: 'library' },
          ...(project.directory ? [{ projectId: project.id, location: 'main' }] : []),
        ]).map(async (scope) => {
          const result = await pocket.listKnowledge({ ...scope, query: term })
          if (!canceled) setDocuments((items) => [...items, ...result.files.slice(0, 4).map(({ relative }) => ({ ...scope, relative }))])
        }),
      ]
      void Promise.allSettled(searches).then((results) => {
        if (canceled) return
        setUnavailable(results.filter(({ status }) => status === 'rejected').length)
        setLoading(false)
      })
    }, 300)
    return () => { canceled = true; clearTimeout(delay) }
  }, [open, query, hosts, projects])
  return { sessions, documents, loading, unavailable }
}
