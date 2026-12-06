import { useState } from 'react'
import type { CSSProperties, PointerEvent, PropsWithChildren } from 'react'
import { useDividerDrag } from './DividerDrag'
import { loadLocalWork, saveLocalWork } from './workFeatures'

const defaultWidth = 420
const minimumWidth = 290
const maximumWidth = 840

function widthBounds(panel: HTMLElement) {
  const page = panel.parentElement
  if (!page) return { minimum: minimumWidth, maximum: maximumWidth }
  const sidebar = page.querySelector<HTMLElement>(':scope > .work-sidebar')
  const overlay = getComputedStyle(panel).position === 'absolute'
  const maximum = Math.min(maximumWidth, overlay ? Math.max(0, page.clientWidth - 20)
    : Math.max(minimumWidth, page.clientWidth - (sidebar?.offsetWidth ?? 0) - 260))
  return { minimum: Math.min(minimumWidth, maximum), maximum }
}

export function WorkInspectorPanel({ children, full, storageKey }: PropsWithChildren<{ full?: boolean; storageKey: string }>) {
  const dragDivider = useDividerDrag()
  const [width, setWidth] = useState(() => {
    const stored = loadLocalWork<unknown>(storageKey, defaultWidth)
    return typeof stored === 'number' && Number.isFinite(stored) ? Math.min(maximumWidth, Math.max(minimumWidth, stored)) : defaultWidth
  })

  function changeWidth(next: number) {
    const value = Math.round(Math.max(minimumWidth, Math.min(maximumWidth, next)))
    setWidth(value)
    saveLocalWork(storageKey, value)
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    const panel = event.currentTarget.parentElement
    if (!panel || event.ctrlKey) return
    const { minimum, maximum } = widthBounds(panel)
    const start = panel.getBoundingClientRect().width
    const oldWidth = panel.style.getPropertyValue('--work-inspector-width')
    dragDivider(event, {
      horizontal: true,
      minOffset: start - maximum,
      maxOffset: start - minimum,
      preview: offset => panel.style.setProperty('--work-inspector-width', offset ? Math.round(start - offset) + 'px' : oldWidth),
      commit: offset => {
        changeWidth(start - offset)
        // A narrow window may clamp the rendered width below the saved preference.
        panel.style.setProperty('--work-inspector-width', Math.max(minimumWidth, Math.round(start - offset)) + 'px')
      },
    })
  }

  return <aside className={'work-inspector' + (full ? ' work-inspector-full' : '')} aria-label="任务详情"
    style={{ '--work-inspector-width': width + 'px' } as CSSProperties}>
    {!full && <div className="work-inspector-resizer" role="separator" aria-label="调整任务详情宽度" aria-orientation="vertical"
      aria-valuemin={minimumWidth} aria-valuemax={maximumWidth} aria-valuenow={width} tabIndex={0}
      title="拖动调整任务详情宽度，双击恢复默认" onPointerDown={resize} onDoubleClick={() => changeWidth(defaultWidth)}
      onKeyDown={event => {
        const panel = event.currentTarget.parentElement
        if (!panel || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        const { minimum, maximum } = widthBounds(panel)
        const start = panel.getBoundingClientRect().width
        const next = event.key === 'Home' ? minimum : event.key === 'End' ? maximum
          : start + (event.key === 'ArrowLeft' ? 16 : -16)
        event.preventDefault()
        changeWidth(Math.min(maximum, Math.max(minimum, next)))
      }} />}
    {children}
  </aside>
}
