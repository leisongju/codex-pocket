import { useEffect, useRef } from 'react'
import type { PointerEvent } from 'react'
import { trackResizeReadingPosition } from './resizeReadingPosition'

interface DividerDragOptions {
  horizontal: boolean
  minOffset: number
  maxOffset: number
  preview: (offset: number) => void
  commit: (offset: number) => void
}

// Apply at most one layout preview per display frame.
export function useDividerDrag() {
  const cancel = useRef<() => void>(undefined)
  useEffect(() => () => cancel.current?.(), [])

  return function drag(event: PointerEvent<HTMLDivElement>, { horizontal, minOffset, maxOffset, preview, commit }: DividerDragOptions) {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    cancel.current?.()

    const element = event.currentTarget
    const pointerId = event.pointerId
    const start = horizontal ? event.clientX : event.clientY
    let offset = 0
    let shown = 0
    let frame = 0
    let stopTracking: (() => void) | undefined

    const previewOffset = (next: number) => {
      if (!stopTracking && next && element.parentElement) {
        stopTracking = trackResizeReadingPosition(element.parentElement)
      }
      preview(next)
    }

    const getOffset = (pointer: globalThis.PointerEvent) => {
      const delta = (horizontal ? pointer.clientX : pointer.clientY) - start
      return delta ? Math.max(minOffset, Math.min(maxOffset, delta)) : 0
    }
    const move = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId !== pointerId) return
      if (!element.isConnected) { cleanup(); return }
      offset = getOffset(pointer)
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0
        if (shown === offset) return
        previewOffset(offset)
        shown = offset
      })
    }
    const finish = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId !== pointerId) return
      const finalOffset = getOffset(pointer)
      if (finalOffset && element.isConnected) {
        if (shown !== finalOffset) previewOffset(finalOffset)
        cleanup(false)
        commit(finalOffset)
      } else {
        cleanup()
      }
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
    const cancelDrag = () => cleanup()
    const cleanup = (restore = true) => {
      if (frame) cancelAnimationFrame(frame)
      if (restore && shown) preview(0)
      stopTracking?.()
      delete element.dataset.resizing
      element.removeEventListener('lostpointercapture', cancelPointer)
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', finish, true)
      window.removeEventListener('pointercancel', cancelPointer, true)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', cancelDrag)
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
    window.addEventListener('blur', cancelDrag)
    cancel.current = cancelDrag
  }
}
