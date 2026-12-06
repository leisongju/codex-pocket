import { useState } from 'react'
import type { PointerEvent } from 'react'
import { useDividerDrag } from './DividerDrag'

interface SidebarOptions {
  initial?: number
  min?: number
  max?: number
  label?: string
  storageKey?: string
  minContentWidth?: (container: HTMLElement) => number
}

export function useResizableSidebar({
  initial = 228, min = 150, max = 520, label = '调整侧栏宽度', storageKey, minContentWidth,
}: SidebarOptions = {}) {
  const dragDivider = useDividerDrag()
  const clamp = (value: number) => Math.min(max, Math.max(min, value))
  const [preferredWidth, setPreferredWidth] = useState(() => {
    const stored = storageKey && window.localStorage.getItem(storageKey)
    return stored && Number.isFinite(Number(stored)) ? clamp(Number(stored)) : undefined
  })
  const width = preferredWidth ?? initial
  const availableWidth = (container: HTMLElement) => clamp(container.clientWidth - (minContentWidth?.(container) ?? 220))

  function changeWidth(value: number) {
    const next = clamp(Math.round(value))
    if (next === preferredWidth) return
    setPreferredWidth(next)
    if (storageKey) window.localStorage.setItem(storageKey, String(next))
  }

  function resetWidth() {
    setPreferredWidth(undefined)
    if (storageKey) window.localStorage.removeItem(storageKey)
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    const divider = event.currentTarget
    const owner = divider.parentElement
    if (!owner || event.ctrlKey) return
    const start = divider.offsetLeft
    const savedWidth = owner.style.getPropertyValue('--sidebar-width')
    dragDivider(event, {
      horizontal: true,
      minOffset: min - start,
      maxOffset: availableWidth(owner) - start,
      preview: (offset) => {
        const next = offset ? Math.round(start + offset) + 'px' : savedWidth
        owner.style.setProperty('--sidebar-width', next)
      },
      commit: (offset) => changeWidth(start + offset),
    })
  }

  const divider = <div className="sidebar-resizer" role="separator" aria-label={label} aria-orientation="vertical" title={label + '，双击恢复默认'}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} tabIndex={0}
    onPointerDown={drag}
    onDoubleClick={resetWidth}
    onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      const owner = event.currentTarget.parentElement
      if (!owner) return
      event.preventDefault()
      const start = event.currentTarget.offsetLeft
      const next = Math.min(availableWidth(owner), clamp(start + (event.key === 'ArrowLeft' ? -12 : 12)))
      if (next !== start) changeWidth(next)
    }} />

  return { width, preferredWidth, divider }
}
