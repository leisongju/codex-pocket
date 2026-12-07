import { useLayoutEffect, useRef } from 'react'
import { trackResizeReadingPosition } from './resizeReadingPosition'
import { loadLocalWork, saveLocalWork } from './workFeatures'

const inset = 10
const minimumWidth = 340
const minimumHeight = 300
const defaultWidth = 540
export const assistantResizeEdges = ['n', 'e', 's', 'w', 'nw', 'ne', 'sw', 'se'] as const

type Bounds = { x: number; y: number; width: number; height: number }
type Size = Pick<Bounds, 'width' | 'height'>
type Handle = typeof assistantResizeEdges[number] | 'move'
type Gesture = { pointer: number; handle: Handle; x: number; y: number; original: Bounds; dx: number; dy: number }

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)
const sameBounds = (a: Bounds, b: Bounds) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

function fit(bounds: Bounds, area: Size): Bounds {
  const width = clamp(bounds.width, Math.min(minimumWidth, area.width), area.width)
  const height = clamp(bounds.height, Math.min(minimumHeight, area.height), area.height)
  return { width, height, x: clamp(bounds.x, inset, inset + area.width - width),
    y: clamp(bounds.y, inset, inset + area.height - height) }
}

function nextBounds(gesture: Gesture, area: Size): Bounds {
  const { handle, dx, dy } = gesture
  const { x, y, width, height } = fit(gesture.original, area)
  if (handle === 'move') return fit({ x: x + dx, y: y + dy, width, height }, area)
  const right = x + width
  const bottom = y + height
  const minWidth = Math.min(minimumWidth, area.width)
  const minHeight = Math.min(minimumHeight, area.height)
  const left = handle.includes('w') ? clamp(x + dx, inset, right - minWidth) : x
  const top = handle.includes('n') ? clamp(y + dy, inset, bottom - minHeight) : y
  return { x: left, y: top,
    width: (handle.includes('e') ? clamp(right + dx, x + minWidth, inset + area.width) : right) - left,
    height: (handle.includes('s') ? clamp(bottom + dy, y + minHeight, inset + area.height) : bottom) - top }
}

export function useWorkspaceAssistantLayout(windowKey: string) {
  const ref = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const panel = ref.current
    const frame = panel?.parentElement
    if (!panel || !frame) return
    const storageKey = 'pocket.workspace-assistant.layout:' + windowKey
    const saved = loadLocalWork<Bounds | null>(storageKey, null)
    let preferred = saved && [saved.x, saved.y, saved.width, saved.height].every(Number.isFinite) ? saved : null
    const measure = () => ({ width: Math.max(0, frame.clientWidth - 2 * inset), height: Math.max(0, frame.clientHeight - 2 * inset) })
    let area = measure()
    const dockedBounds = () => ({ x: inset + Math.max(0, area.width - defaultWidth), y: inset, width: defaultWidth, height: area.height })
    let shown: Bounds | undefined
    let gesture: Gesture | undefined
    let animation = 0
    let restoreReading: (() => void) | undefined
    panel.dataset.positioned = ''

    function paint(next: Bounds) {
      if (!panel) return
      if (shown?.width !== next.width) panel.style.width = next.width + 'px'
      if (shown?.height !== next.height) panel.style.height = next.height + 'px'
      if (shown?.x !== next.x || shown?.y !== next.y) panel.style.transform = `translate(${next.x}px, ${next.y}px)`
      shown = next
    }

    function preview() {
      const next = gesture ? nextBounds(gesture, area) : fit(preferred || dockedBounds(), area)
      if (panel && gesture?.handle !== 'move' && gesture && shown &&
          (shown.width !== next.width || shown.height !== next.height)) restoreReading ??= trackResizeReadingPosition(panel)
      paint(next)
    }

    function start(event: PointerEvent) {
      if (event.button !== 0 || !event.isPrimary || gesture || !shown || !panel || !(event.target instanceof Element)) return
      const target = event.target.closest<HTMLElement>('[data-assistant-handle]')
      const handle = target?.dataset.assistantHandle as Handle | undefined
      if (!handle || handle === 'move' && event.target.closest('button')) return
      panel.setPointerCapture(event.pointerId)
      event.preventDefault()
      panel.dataset.assistantGesture = handle
      gesture = { pointer: event.pointerId, handle, x: event.clientX, y: event.clientY, original: shown, dx: 0, dy: 0 }
    }

    function offset(event: PointerEvent) {
      if (!gesture || gesture.pointer !== event.pointerId) return false
      gesture.dx = Math.round(event.clientX - gesture.x)
      gesture.dy = Math.round(event.clientY - gesture.y)
      return true
    }

    function move(event: PointerEvent) {
      if (offset(event) && !animation) animation = requestAnimationFrame(() => { animation = 0; preview() })
    }

    function finish() {
      if (!gesture || !panel) return
      cancelAnimationFrame(animation)
      animation = 0
      preview()
      const { pointer, original } = gesture
      if (shown && !sameBounds(shown, fit(original, area))) {
        preferred = shown
        saveLocalWork(storageKey, preferred)
      }
      gesture = undefined
      delete panel.dataset.assistantGesture
      if (panel.hasPointerCapture(pointer)) panel.releasePointerCapture(pointer)
      restoreReading?.()
      restoreReading = undefined
    }

    function end(event: PointerEvent) {
      if (gesture?.pointer !== event.pointerId) return
      if (event.type === 'pointerup') offset(event)
      finish()
    }

    preview()
    const observer = new ResizeObserver(() => { area = measure(); preview() })
    observer.observe(frame)
    panel.addEventListener('pointerdown', start)
    panel.addEventListener('pointermove', move)
    panel.addEventListener('pointerup', end)
    panel.addEventListener('pointercancel', end)
    panel.addEventListener('lostpointercapture', end)
    return () => {
      finish()
      if (!preferred && shown?.width && shown.height) saveLocalWork(storageKey, shown)
      observer.disconnect()
      panel.removeEventListener('pointerdown', start)
      panel.removeEventListener('pointermove', move)
      panel.removeEventListener('pointerup', end)
      panel.removeEventListener('pointercancel', end)
      panel.removeEventListener('lostpointercapture', end)
    }
  }, [windowKey])
  return ref
}
