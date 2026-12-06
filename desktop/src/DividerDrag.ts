import { useEffect, useRef } from 'react'
import type { PointerEvent } from 'react'

interface DividerDragOptions {
  horizontal: boolean
  minOffset: number
  maxOffset: number
  commit: (offset: number) => void
}

// A transformed guide can follow the pointer without reflowing either pane.
export function useDividerDrag() {
  const cancel = useRef<() => void>(undefined)
  useEffect(() => () => cancel.current?.(), [])

  return function drag(event: PointerEvent<HTMLDivElement>, { horizontal, minOffset, maxOffset, commit }: DividerDragOptions) {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    cancel.current?.()

    const element = event.currentTarget
    const pointerId = event.pointerId
    const start = horizontal ? event.clientX : event.clientY
    let offset = 0
    let frame = 0

    const getOffset = (pointer: globalThis.PointerEvent) => {
      const delta = (horizontal ? pointer.clientX : pointer.clientY) - start
      return delta ? Math.max(minOffset, Math.min(maxOffset, delta)) : 0
    }
    const move = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId !== pointerId) return
      offset = getOffset(pointer)
      if (!frame) frame = requestAnimationFrame(() => {
        const pixels = Math.round(offset) + 'px'
        element.style.transform = horizontal ? `translate3d(${pixels}, 0, 0)` : `translate3d(0, ${pixels}, 0)`
        frame = 0
      })
    }
    const finish = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId !== pointerId) return
      const finalOffset = getOffset(pointer)
      cleanup()
      if (finalOffset && element.isConnected) commit(finalOffset)
    }
    const cancelPointer = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId === pointerId) cleanup()
    }
    const escape = (key: globalThis.KeyboardEvent) => {
      if (key.key !== 'Escape') return
      key.preventDefault()
      key.stopPropagation()
      cleanup()
    }
    const cleanup = () => {
      if (frame) cancelAnimationFrame(frame)
      element.style.removeProperty('transform')
      delete element.dataset.resizing
      element.removeEventListener('lostpointercapture', cancelPointer)
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', finish, true)
      window.removeEventListener('pointercancel', cancelPointer, true)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', cleanup)
      if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId)
      cancel.current = undefined
    }

    element.setPointerCapture(pointerId)
    element.dataset.resizing = ''
    element.addEventListener('lostpointercapture', cancelPointer)
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', finish, true)
    window.addEventListener('pointercancel', cancelPointer, true)
    window.addEventListener('keydown', escape, true)
    window.addEventListener('blur', cleanup)
    cancel.current = cleanup
  }
}
