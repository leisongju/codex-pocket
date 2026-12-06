import { useCallback, useEffect, useRef, useState } from 'react'
import { pocket } from './desktop'
import { errorText } from './components'

export type NativeAgent = { id: string; name?: string; status?: string; output?: string; model?: string }
type Snapshot = { sessionId?: string; host?: string; agents: NativeAgent[]; error: string; loading: boolean }

const statusLabels: Record<string, string> = {
  pendingInit: '正在准备', running: '运行中', completed: '已完成', errored: '失败', interrupted: '已中断',
  shutdown: '已关闭', notFound: '状态不可用',
}

export function nativeAgentStatus(status?: string) {
  return (status && statusLabels[status]) || '已发现'
}

function mergeAgents(previous: NativeAgent[], incoming: NativeAgent[]) {
  const next = new Map(previous.map((agent) => [agent.id, agent]))
  for (const agent of incoming) {
    if (!agent?.id) continue
    const existing = next.get(agent.id)
    next.set(agent.id, {
      id: agent.id, name: agent.name || existing?.name, status: agent.status || existing?.status,
      model: agent.model || existing?.model, output: agent.output || existing?.output,
    })
  }
  return [...next.values()]
}

export function useNativeAgents(sessionId?: string, host?: string, running = false, enabled = true) {
  const fallback: Snapshot = { sessionId, host, agents: [], error: '', loading: false }
  const [snapshot, setSnapshot] = useState<Snapshot>(fallback)
  const reload = useRef<() => void>(() => {})
  const refresh = useCallback(() => reload.current(), [])

  useEffect(() => {
    if (!sessionId || !enabled) return
    let disposed = false
    let pending: NativeAgent[] | undefined
    const update = (patch: (state: Snapshot) => Snapshot) => {
      if (disposed) return
      setSnapshot((state) => patch(state.sessionId === sessionId && state.host === host
        ? state : { sessionId, host, agents: [], error: '', loading: false }))
    }
    const unsubscribe = pocket.onCodexEvent((event) => {
      if (event.type !== 'activity' || event.sessionId !== sessionId || (event.host || undefined) !== host) return
      const live = event.item?.nativeAgents
      if (!Array.isArray(live) || !live.length) return
      pending?.push(...live)
      update((state) => ({ ...state, agents: mergeAgents(state.agents, live) }))
    })
    const load = (showLoading: boolean) => {
      if (pending || disposed) return
      const observed: NativeAgent[] = []
      pending = observed
      if (showLoading) update((state) => ({ ...state, loading: true, error: '' }))
      void pocket.readThread({ id: sessionId, host, limit: 140 }).then((result) => {
        const agents = result.messages.flatMap((message) => message.nativeAgents || [])
        update((state) => ({ ...state, agents: mergeAgents(state.agents, [...agents, ...observed]), error: '', loading: false }))
      }, (error) => update((state) => ({ ...state, error: errorText(error), loading: false })))
        .finally(() => { pending = undefined })
    }
    reload.current = () => load(true)
    load(true)
    const timer = running && window.setInterval(() => { if (!document.hidden) load(false) }, 12_000)
    return () => {
      disposed = true
      reload.current = () => {}
      unsubscribe()
      if (timer) window.clearInterval(timer)
    }
  }, [enabled, host, running, sessionId])

  return { ...(snapshot.sessionId === sessionId && snapshot.host === host ? snapshot : fallback), refresh }
}
