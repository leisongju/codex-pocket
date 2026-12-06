import { useState } from 'react'
import type { PointerEvent } from 'react'
import { useDividerDrag } from './DividerDrag'

interface SidebarOptions {
  initial?: number
  min?: number
  max?: number
  label?: string
  storageKey?: string
}

export function useResizableSidebar({ initial = 228, min = 150, max = 520, label = '调整侧栏宽度', storageKey }: SidebarOptions = {}) {
  const dragDivider = useDividerDrag()
  const clamp = (value: number) => Math.min(max, Math.max(min, value))
  const [width, setWidth] = useState(() => {
    const stored = storageKey && window.localStorage.getItem(storageKey)
    return stored && Number.isFinite(Number(stored)) ? clamp(Number(stored)) : initial
  })

  function changeWidth(value: number) {
    const next = clamp(Math.round(value))
    if (next === width) return
    setWidth(next)
    if (storageKey) window.localStorage.setItem(storageKey, String(next))
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    const divider = event.currentTarget
    const bounds = divider.parentElement?.getBoundingClientRect()
    if (!bounds) return
    const start = divider.getBoundingClientRect().left - bounds.left
    dragDivider(event, {
      horizontal: true,
      minOffset: min - start,
      maxOffset: clamp(bounds.width - 220) - start,
      commit: (offset) => changeWidth(start + offset),
    })
  }

  const divider = <div className="sidebar-resizer" role="separator" aria-label={label} aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} tabIndex={0}
    onPointerDown={drag}
    onDoubleClick={() => changeWidth(initial)}
    onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      changeWidth(width + (event.key === 'ArrowLeft' ? -12 : 12))
    }} />

  return { width, divider }
}
