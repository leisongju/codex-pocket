import { useLayoutEffect, useRef } from 'react'
import { loadLocalWork, saveLocalWork } from './workFeatures'

const scrollSaveDelay = 160

export function useWorkScrollMemory(storageKey: string, axis: 'scrollLeft' | 'scrollTop') {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const panel = ref.current
    if (!panel) return
    let saved = loadLocalWork(storageKey, 0)
    let pending: number | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let restoring = false
    let observer: ResizeObserver | undefined

    function flush() {
      clearTimeout(timer)
      timer = undefined
      if (pending !== undefined && pending !== saved) {
        saveLocalWork(storageKey, pending)
        saved = pending
      }
      pending = undefined
    }

    function onScroll() {
      if (restoring || !panel) return
      pending = panel[axis]
      clearTimeout(timer)
      timer = setTimeout(flush, scrollSaveDelay)
    }

    function finishRestore() {
      restoring = false
      observer?.disconnect()
      panel?.removeEventListener('wheel', finishRestore)
      panel?.removeEventListener('pointerdown', finishRestore)
      panel?.removeEventListener('keydown', finishRestore)
    }

    panel[axis] = saved
    const content = panel.firstElementChild
    if (axis === 'scrollTop' && panel[axis] < saved && content) {
      // A board can mount before its cards arrive. Keep the saved offset
      // until there is room for it or the user starts scrolling.
      restoring = true
      observer = new ResizeObserver(() => {
        if (!restoring) return
        panel[axis] = saved
        if (panel[axis] >= saved) finishRestore()
      })
      observer.observe(content)
      panel.addEventListener('wheel', finishRestore, { passive: true })
      panel.addEventListener('pointerdown', finishRestore)
      panel.addEventListener('keydown', finishRestore)
    }
    panel.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('pagehide', flush)
    return () => {
      panel.removeEventListener('scroll', onScroll)
      window.removeEventListener('pagehide', flush)
      finishRestore()
      flush()
    }
  }, [axis, storageKey])
  return ref
}
