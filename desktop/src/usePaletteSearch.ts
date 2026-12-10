import { useEffect, useRef, useState } from 'react'
import { pocket, type CachedMessageHit, type CodexThread, type HostProfile, type LocalProject } from './desktop'

type SessionHit = { thread: CodexThread; host: HostProfile }
type DocumentHit = { relative: string; projectId: string; location: string; label: string; snippet?: string; heading?: string | null; line?: number }

export function usePaletteSearch(open: boolean, query: string, hosts: HostProfile[], projects: LocalProject[], activeHostId?: string,
  scopeProject?: LocalProject, scopeHostId?: string, workspaceProjects = projects, searchChats = true, searchDocuments = true) {
  const [sessions, setSessions] = useState<SessionHit[]>([])
  const [messages, setMessages] = useState<(CachedMessageHit & { host: HostProfile })[]>([])
  const [documents, setDocuments] = useState<DocumentHit[]>([])
  const [loading, setLoading] = useState(false)
  const [unavailable, setUnavailable] = useState(0)
  // Old in-flight SSH calls count toward the limit even after the query changes.
  const scheduler = useRef({ running: 0, queue: [] as (() => Promise<void>)[] })
  useEffect(() => {
    const pool = scheduler.current
    function pump() {
      while (pool.running < 3 && pool.queue.length) {
        const next = pool.queue.shift()!
        pool.running++
        void next().finally(() => { pool.running--; pump() })
      }
    }
    setSessions([])
    setMessages([])
    setDocuments([])
    setUnavailable(0)
    const term = query.trim().toLowerCase()
    if (!open || term.length < 2 || term.startsWith('>')) { setLoading(false); return }
    let canceled = false
    const online = new Set<string>()
    const buckets = new Map<string, SessionHit[]>()
    const orderedHosts = searchChats ? [...hosts].sort((a, b) => Number(b.id === activeHostId) - Number(a.id === activeHostId)) : []
    const locationsFor = (host: HostProfile) => scopeProject ? [scopeProject, ...(scopeProject.environments || [])]
      .filter(item => item.hostId === host.id && item.directory).map(item => item.directory) : []
    const belongsToProject = (host: HostProfile, thread: CodexThread) => !scopeProject || locationsFor(host).some(dir => {
      if (!dir || !thread.cwd) return false
      const normalized = dir.replace(/\\/g, '/').replace(/\/$/, '')
      const cwd = thread.cwd.replace(/\\/g, '/')
      return cwd === normalized || cwd.startsWith(normalized + '/')
    })
    const rank = (title: string) => title.toLowerCase() === term ? 0 : title.toLowerCase().startsWith(term) ? 1 : 2
    const compareThreads = (a: CodexThread, b: CodexThread) =>
      rank(a.title) - rank(b.title) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
    function publish(host: HostProfile, threads: CodexThread[]) {
      if (canceled) return
      const unique = [...new Map(threads.filter((t) => !t.archived && belongsToProject(host, t)).map((t) => [t.id, t])).values()]
      buckets.set(host.id, unique.sort(compareThreads).slice(0, 6).map((thread) => ({ host, thread })))
      setSessions([...buckets.values()].flat().sort((a, b) =>
        Number(b.host.id === activeHostId) - Number(a.host.id === activeHostId) ||
        compareThreads(a.thread, b.thread) || a.host.id.localeCompare(b.host.id)))
    }
    const hostName = (id: string) => hosts.find((h) => h.id === id)?.name || id
    async function findDocuments(projectId: string, location: string, label: string) {
      const result = await pocket.listKnowledge({ projectId, location, query: term })
      const hits = result.files.sort((a, b) => Number(Boolean(b.snippet)) - Number(Boolean(a.snippet))).slice(0, 4)
        .map(file => ({ projectId, location, label, ...file }))
      if (!canceled) setDocuments(items => [...items, ...hits].sort((a, b) =>
        Number(Boolean(b.snippet)) - Number(Boolean(a.snippet)) || a.label.localeCompare(b.label) || a.relative.localeCompare(b.relative)))
    }
    const jobs = [
      ...orderedHosts.map((host) => async () => {
        const rows = await pocket.searchCachedMessages({ host: host.id, query: term, directories: scopeProject ? locationsFor(host) : undefined })
        if (!canceled) setMessages(items => [...items, ...rows.map(row => ({ ...row, host }))].sort((a, b) =>
          Number(b.host.id === activeHostId) - Number(a.host.id === activeHostId) || b.thread.updatedAt - a.thread.updatedAt))
      }),
      ...orderedHosts.map((host) => async () => {
        const directories = scopeProject ? locationsFor(host) : [undefined]
        const threads = []
        for (const cwd of directories) {
          if (canceled) return
          const result = await pocket.listThreads({ host: host.alias || undefined, cwd, query: term, limit: 6 })
          threads.push(...result.threads)
        }
        online.add(host.id)
        publish(host, threads)
      }),
      ...(searchDocuments ? projects : []).flatMap((project) => [
        { location: 'library', label: project.name + ' · 资料库', hostId: 'local' },
        ...(project.directory ? [{ location: 'main', label: project.name + ' · ' + hostName(project.hostId) + ' · ' + project.directory, hostId: project.hostId }] : []),
        ...(project.environments || []).map((env, index) => ({ location: 'alt:' + index, label: project.name + ' · ' + hostName(env.hostId) + ' · ' + env.directory, hostId: env.hostId })),
      ].filter(source => !scopeHostId || source.hostId === scopeHostId).map(({ location, label }) => () => findDocuments(project.id, location, label))),
      ...(searchDocuments ? scopeProject ? [scopeProject] : workspaceProjects : []).map(project => async () => {
        const { sources } = await pocket.getKnowledgeRange({ projectId: project.id, location: 'library' })
        for (const source of sources) {
          if (canceled) return
          if (scopeHostId && source.hostId !== scopeHostId) continue
          try { await findDocuments(project.id, 'ref:' + source.id, [project.name, hostName(source.hostId), source.name].join(' · ')) }
          catch { if (!canceled) setUnavailable(n => n + 1) }
        }
      }),
    ]
    setLoading(true)
    const delay = setTimeout(() => {
      for (const host of orderedHosts) {
        void pocket.cacheRead({ host: host.id, id: 'catalog', kind: 'catalog' }).then((value) => {
          if (canceled || online.has(host.id)) return
          const catalog = value as { threads?: CodexThread[] } | null
          if (!Array.isArray(catalog?.threads)) return
          publish(host, catalog.threads.filter((t) => [t.title, t.cwd].some((v) => v?.toLowerCase().includes(term))))
        }).catch(() => {})
      }
      let pending = jobs.length
      if (!pending) setLoading(false)
      pool.queue.push(...jobs.map((job) => async () => {
        try { await job() } catch { if (!canceled) setUnavailable((n) => n + 1) }
        finally { if (!--pending && !canceled) setLoading(false) }
      }))
      pump()
    }, 220)
    return () => { canceled = true; clearTimeout(delay); pool.queue.length = 0 }
  }, [open, query, hosts, projects, activeHostId, scopeProject, scopeHostId, workspaceProjects, searchChats, searchDocuments])
  return { sessions, messages, documents, loading, unavailable }
}
