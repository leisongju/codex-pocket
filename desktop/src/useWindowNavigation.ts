import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

interface Destination<T> {
  key: string
  value: T
}

const historyLimit = 80

function navigationKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey) return
  const target = event.target
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]'))) return
  const command = event.metaKey || event.ctrlKey
  if (command && !event.altKey && event.key === '[') return -1
  if (command && !event.altKey && event.key === ']') return 1
  if (command === event.altKey) return
  if (event.key === 'ArrowLeft') return -1
  if (event.key === 'ArrowRight') return 1
}

export function useWindowNavigation<T>(destination: Destination<T> | undefined, restore: (value: T) => void, storageKey?: string) {
  const stack = useRef({ entries: [] as Destination<T>[], index: -1, restoring: false })
  const restoredKey = useRef<string | undefined>(undefined)
  const restoreDestination = useRef(restore)
  const [position, setPosition] = useState({ index: -1, length: 0 })

  const syncPosition = useCallback(() => {
    const { entries, index } = stack.current
    setPosition((current) => current.index === index && current.length === entries.length ? current : { index, length: entries.length })
  }, [])

  useLayoutEffect(() => {
    restoreDestination.current = restore
    if (!destination) return
    const history = stack.current
    if (storageKey && restoredKey.current !== storageKey) {
      restoredKey.current = storageKey
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) || 'null')
        if (Array.isArray(saved?.entries) && Number.isInteger(saved.index) && saved.entries[saved.index]) {
          history.entries = saved.entries.slice(-historyLimit)
          history.index = Math.min(saved.index, history.entries.length - 1)
          syncPosition()
        }
      } catch { /* Navigation starts with the current page. */ }
    }
    const saveHistory = () => {
      if (!storageKey) return
      try { localStorage.setItem(storageKey, JSON.stringify({ entries: history.entries, index: history.index })) }
      catch { /* Back and forward still work when local storage is full. */ }
    }
    if (history.restoring || history.entries[history.index]?.key === destination.key) {
      history.entries[history.index] = destination
      history.restoring = false
      saveHistory()
      return
    }
    history.entries = [...history.entries.slice(0, history.index + 1), destination].slice(-historyLimit)
    history.index = history.entries.length - 1
    syncPosition()
    saveHistory()
  })

  const step = useCallback((direction: -1 | 1) => {
    const history = stack.current
    const index = history.index + direction
    const next = history.entries[index]
    if (!next || document.querySelector('[role="dialog"][aria-modal="true"]')) return
    history.index = index
    history.restoring = true
    restoreDestination.current(next.value)
    syncPosition()
  }, [syncPosition])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const direction = navigationKey(event)
      if (!direction) return
      event.preventDefault()
      step(direction)
    }
    function onMouseUp(event: MouseEvent) {
      if (event.button !== 3 && event.button !== 4) return
      step(event.button === 3 ? -1 : 1)
    }
    function onAuxClick(event: MouseEvent) {
      if (event.button === 3 || event.button === 4) event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mouseup', onMouseUp)
    window.addEventListener('auxclick', onAuxClick)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('auxclick', onAuxClick)
    }
  }, [step])

  return { back: position.index > 0, forward: position.index >= 0 && position.index < position.length - 1, step }
}
