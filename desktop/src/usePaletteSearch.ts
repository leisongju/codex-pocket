import { useEffect, useRef, useState } from 'react'
import { pocket, type CodexThread, type HostProfile, type LocalProject } from './desktop'

type SessionHit = { thread: CodexThread; host: HostProfile }
type DocumentHit = { relative: string; projectId: string; location: string; label: string }

export function usePaletteSearch(open: boolean, query: string, hosts: HostProfile[], projects: LocalProject[], activeHostId?: string) {
  const [sessions, setSessions] = useState<SessionHit[]>([])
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
    setDocuments([])
    setUnavailable(0)
    const term = query.trim().toLowerCase()
    if (!open || term.length < 2 || term.startsWith('>')) { setLoading(false); return }
    let canceled = false
    const online = new Set<string>()
    const buckets = new Map<string, SessionHit[]>()
    const orderedHosts = [...hosts].sort((a, b) => Number(b.id === activeHostId) - Number(a.id === activeHostId))
    const rank = (title: string) => title.toLowerCase() === term ? 0 : title.toLowerCase().startsWith(term) ? 1 : 2
    const compareThreads = (a: CodexThread, b: CodexThread) =>
      rank(a.title) - rank(b.title) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
    function publish(host: HostProfile, threads: CodexThread[]) {
      if (canceled) return
      const unique = [...new Map(threads.filter((t) => !t.archived).map((t) => [t.id, t])).values()]
      buckets.set(host.id, unique.sort(compareThreads).slice(0, 6).map((thread) => ({ host, thread })))
      setSessions([...buckets.values()].flat().sort((a, b) =>
        Number(b.host.id === activeHostId) - Number(a.host.id === activeHostId) ||
        compareThreads(a.thread, b.thread) || a.host.id.localeCompare(b.host.id)))
    }
    const hostName = (id: string) => hosts.find((h) => h.id === id)?.name || id
    const jobs = [
      ...orderedHosts.map((host) => async () => {
        const result = await pocket.listThreads({ host: host.alias || undefined, query: term, limit: 6 })
        online.add(host.id)
        publish(host, result.threads)
      }),
      ...projects.flatMap((project) => [
        { location: 'library', label: project.name + ' · 资料库' },
        ...(project.directory ? [{ location: 'main', label: project.name + ' · ' + hostName(project.hostId) + ' · ' + project.directory }] : []),
        ...(project.environments || []).map((env, index) => ({ location: 'alt:' + index, label: project.name + ' · ' + hostName(env.hostId) + ' · ' + env.directory })),
      ].map(({ location, label }) => async () => {
        const result = await pocket.listKnowledge({ projectId: project.id, location, query: term })
        const hits = result.files.slice(0, 4).map(({ relative }) => ({ projectId: project.id, location, label, relative }))
        if (!canceled) setDocuments((items) => [...items, ...hits].sort((a, b) => a.label.localeCompare(b.label) || a.relative.localeCompare(b.relative)))
      })),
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
  }, [open, query, hosts, projects, activeHostId])
  return { sessions, documents, loading, unavailable }
}
