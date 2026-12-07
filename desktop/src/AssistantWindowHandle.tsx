import { useEffect, useRef } from 'react'
import type { PointerEvent, ReactNode } from 'react'
import { pocket } from './desktop'

type Gesture = { pointer: number; x: number; y: number; dx: number; dy: number; frame: number }

export function AssistantWindowHandle({ kind, children }: { kind: 'move' | 'resize'; children?: ReactNode }) {
  const gesture = useRef<Gesture>(undefined)
  useEffect(() => () => {
    if (gesture.current) cancelAnimationFrame(gesture.current.frame)
  }, [])

  function offset(event: PointerEvent<HTMLElement>, current: Gesture) {
    current.dx = Math.round(event.screenX - current.x)
    current.dy = Math.round(event.screenY - current.y)
  }

  function start(event: PointerEvent<HTMLElement>) {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    gesture.current = { pointer: event.pointerId, x: event.screenX, y: event.screenY, dx: 0, dy: 0, frame: 0 }
    void pocket.adjustWorkspaceAssistantWindow({ kind, phase: 'start' }).catch(() => {})
  }

  function move(event: PointerEvent<HTMLElement>) {
    const current = gesture.current
    if (!current || current.pointer !== event.pointerId) return
    offset(event, current)
    if (current.frame) return
    current.frame = requestAnimationFrame(() => {
      current.frame = 0
      void pocket.adjustWorkspaceAssistantWindow({ kind, phase: 'update', dx: current.dx, dy: current.dy }).catch(() => {})
    })
  }

  function finish(event: PointerEvent<HTMLElement>) {
    const current = gesture.current
    if (!current || current.pointer !== event.pointerId) return
    if (event.type === 'pointerup') offset(event, current)
    cancelAnimationFrame(current.frame)
    gesture.current = undefined
    void pocket.adjustWorkspaceAssistantWindow({ kind, phase: 'end', dx: current.dx, dy: current.dy }).catch(() => {})
  }

  return <span className={'assistant-window-handle assistant-window-handle-' + kind}
    title={kind === 'resize' ? '拖动调整窗口大小' : '拖动移动工作台 Agent'}
    aria-hidden={kind === 'resize' || undefined}
    onPointerDown={start} onPointerMove={move} onPointerUp={finish}
    onPointerCancel={finish} onLostPointerCapture={finish}>{children}</span>
}
