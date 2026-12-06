import { useCallback, useRef, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { CodexEvent } from './desktop'

export type ChatActivity = ReadonlyMap<string, boolean>
export type ActivitySnapshot = { id: string; status?: unknown; activeTurnId?: string | null }
type ActivityChange = { id: string; active: boolean; turnId?: string | null }
type ActivityEntry = { active: boolean; turnId?: string | null; observedAt: number }

export function chatActivityKey(host: string | null | undefined, id: string) {
  return JSON.stringify([host || '', id])
}

function threadState(status: unknown) {
  return typeof status === 'object' && status !== null && 'type' in status ? status.type : status
}

export function useChatActivity() {
  const entries = useRef(new Map<string, ActivityEntry>())
  const [activity, setActivity] = useState<ChatActivity>(() => new Map())

  const record = useCallback((host: string | null | undefined, changes: ActivityChange[], observedAt: number, native = false) => {
    let changed = false
    for (const change of changes) {
      const key = chatActivityKey(host, change.id)
      const previous = entries.current.get(key)
      if (previous && observedAt < previous.observedAt) continue
      if (native && change.turnId && previous?.turnId) {
        if (!change.active && previous.active && previous.turnId !== change.turnId) continue
        if (change.active && !previous.active && previous.turnId === change.turnId) continue
      }
      const turnId = change.turnId ?? (change.active === previous?.active ? previous?.turnId : undefined)
      entries.current.delete(key)
      entries.current.set(key, { active: change.active, turnId, observedAt })
      changed ||= change.active !== previous?.active
    }
    if (!changed) return
    if (entries.current.size > 800) {
      for (const [key, entry] of entries.current) {
        if (!entry.active) entries.current.delete(key)
        if (entries.current.size <= 800) break
      }
    }
    setActivity(new Map(Array.from(entries.current, ([key, entry]) => [key, entry.active])))
  }, [])

  const observe = useCallback((host: string | undefined, threads: readonly ActivitySnapshot[], startedAt: number) => {
    const changes = threads.flatMap(thread => {
      const state = threadState(thread.status)
      return !state || state === 'notLoaded' ? [] : [{ id: thread.id, active: state === 'active', turnId: state === 'active' ? thread.activeTurnId : undefined }]
    })
    record(host, changes, startedAt)
  }, [record])

  const onEvent = useCallback((event: CodexEvent) => {
    if (!event.sessionId) return
    if (event.type === 'status' && event.status && !event.connectionLost && (event.turnId || event.host === 'pocket-demo')) {
      record(event.host, [{ id: event.sessionId, active: event.status === 'running', turnId: event.turnId }], performance.now(), true)
    } else if (event.type === 'sessionChanged') {
      if (event.method === 'turn/started' || event.method === 'turn/completed') {
        record(event.host, [{ id: event.sessionId, active: event.method === 'turn/started', turnId: event.turnId }], performance.now(), true)
      } else if (event.method === 'thread/status/changed') {
        observe(event.host || undefined, [{ id: event.sessionId, status: event.params?.status }], performance.now())
      }
    }
  }, [observe, record])

  return { activity, observe, onEvent }
}

export function ChatActivitySpinner({ size = 13 }: { size?: number }) {
  return <span className="chat-activity-spinner" role="img" aria-label="执行中" title="执行中">
    <LoaderCircle size={size} className="session-spin" aria-hidden="true" />
  </span>
}
