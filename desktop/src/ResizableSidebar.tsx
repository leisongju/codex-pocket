import { useState } from 'react'
import type { PointerEvent } from 'react'

interface SidebarOptions {
  initial?: number
  min?: number
  max?: number
  label?: string
  storageKey?: string
}

export function useResizableSidebar({ initial = 228, min = 150, max = 520, label = '调整侧栏宽度', storageKey }: SidebarOptions = {}) {
  const clamp = (value: number) => Math.min(max, Math.max(min, value))
  const [width, setWidth] = useState(() => {
    const stored = storageKey && window.localStorage.getItem(storageKey)
    return stored && Number.isFinite(Number(stored)) ? clamp(Number(stored)) : initial
  })

  function changeWidth(value: number) {
    const next = clamp(Math.round(value))
    setWidth(next)
    if (storageKey) window.localStorage.setItem(storageKey, String(next))
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.parentElement?.getBoundingClientRect()
    if (bounds) changeWidth(Math.min(event.clientX - bounds.left, bounds.width - 220))
  }

  const divider = <div className="sidebar-resizer" role="separator" aria-label={label} aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} tabIndex={0}
    onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); drag(event) }}
    onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) drag(event) }}
    onDoubleClick={() => changeWidth(initial)}
    onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      changeWidth(width + (event.key === 'ArrowLeft' ? -12 : 12))
    }} />

  return { width, divider }
}
