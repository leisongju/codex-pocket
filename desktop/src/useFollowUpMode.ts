import { useSyncExternalStore } from 'react'

type FollowUpMode = 'queue' | 'steer'
const preference = 'codex-pocket.desktop.follow-up'
const changed = 'pocket-follow-up-changed'
let unsaved: FollowUpMode | undefined

function readMode(): FollowUpMode {
  if (unsaved) return unsaved
  try { return localStorage.getItem(preference) === 'steer' ? 'steer' : 'queue' }
  catch { return 'queue' }
}

function subscribe(refresh: () => void) {
  const sync = (event: StorageEvent) => {
    if (event.key === preference || event.key === null) {
      unsaved = undefined
      refresh()
    }
  }
  window.addEventListener(changed, refresh)
  window.addEventListener('storage', sync)
  return () => {
    window.removeEventListener(changed, refresh)
    window.removeEventListener('storage', sync)
  }
}

export function useFollowUpMode(queueOnly: boolean) {
  const preferred = useSyncExternalStore(subscribe, readMode)
  function toggle() {
    if (queueOnly) return
    const next = preferred === 'queue' ? 'steer' : 'queue'
    try {
      localStorage.setItem(preference, next)
      unsaved = undefined
    } catch { unsaved = next }
    window.dispatchEvent(new Event(changed))
  }
  return { mode: queueOnly ? 'queue' as const : preferred, toggle }
}
