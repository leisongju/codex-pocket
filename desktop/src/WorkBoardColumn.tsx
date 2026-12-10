import { useState } from 'react'
import type { ComponentPropsWithoutRef, PointerEvent } from 'react'
import { useDividerDrag } from './DividerDrag'
import { loadLocalWork, saveLocalWork } from './workFeatures'

const defaultWidth = 280
const minimumWidth = 160
const maximumWidth = 720

export function restoreWorkColumnWidths(prefix: string) {
  try {
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const key = localStorage.key(index)
      if (key?.startsWith(prefix)) localStorage.removeItem(key)
    }
  } catch { /* The current board can still reset in memory. */ }
}

function clampWidth(value: number) {
  return Math.min(maximumWidth, Math.max(minimumWidth, Math.round(value)))
}

export function WorkBoardColumn({ storageKey, label, collapsed, children, className, style, ...section }: ComponentPropsWithoutRef<'section'> & {
  storageKey: string
  label: string
  collapsed?: boolean
}) {
  const dragDivider = useDividerDrag()
  const [width, setWidth] = useState(() => {
    const saved = loadLocalWork<unknown>(storageKey, defaultWidth)
    return typeof saved === 'number' && Number.isFinite(saved) ? clampWidth(saved) : defaultWidth
  })

  function changeWidth(value: number) {
    const next = clampWidth(value)
    setWidth(next)
    saveLocalWork(storageKey, next)
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    const divider = event.currentTarget
    const column = divider.parentElement
    if (!column || event.ctrlKey) return
    event.stopPropagation()
    const start = column.getBoundingClientRect().width
    dragDivider(event, {
      horizontal: true,
      minOffset: minimumWidth - start,
      maxOffset: maximumWidth - start,
      preview: (offset) => { column.style.width = `${clampWidth(start + offset)}px` },
      commit: (offset) => changeWidth(start + offset),
    })
  }

  return <section {...section} aria-label={label} data-collapsed={collapsed || undefined} className={'work-column' + (className ? ' ' + className : '')}
    style={{ ...style, width: collapsed ? 148 : width }}>
    {children}
    {!collapsed && <div className="work-column-resizer" role="separator" aria-orientation="vertical" aria-label={'调整' + label + '列宽'}
      aria-valuemin={minimumWidth} aria-valuemax={maximumWidth} aria-valuenow={width} tabIndex={0}
      title="拖动调整列宽，双击恢复默认" onPointerDown={resize} onDoubleClick={() => changeWidth(defaultWidth)}
      onKeyDown={(event) => {
        const next = event.key === 'ArrowLeft' ? width - 16 : event.key === 'ArrowRight' ? width + 16
          : event.key === 'Home' ? minimumWidth : event.key === 'End' ? maximumWidth : undefined
        if (next === undefined) return
        event.preventDefault()
        changeWidth(next)
      }} />}
  </section>
}
