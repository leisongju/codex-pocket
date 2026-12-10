import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Archive, ArchiveRestore, ArrowUpRight, Clipboard, Copy, ListChecks, Pencil, Stethoscope, Trash2 } from 'lucide-react'
import type { WorkItem, WorkLifecycleAction } from './desktop'

export interface MenuAnchor {
  x: number
  y: number
  trigger: HTMLElement
}
export interface WorkMenuAnchor extends MenuAnchor { id: string }

export type WorkMenuAction = WorkLifecycleAction | 'detail' | 'edit' | 'duplicate' | 'identifier' | 'thread' | 'diagnose-thread'

export function WorkActionMenu({ anchor, item, canOpenChat, close, choose }: {
  anchor: WorkMenuAnchor
  item: WorkItem
  canOpenChat: boolean
  close: () => void
  choose: (action: WorkMenuAction) => void
}) {
  const stored = !!(item.archivedAt || item.trashedAt)
  const action = (id: WorkMenuAction, label: string, Icon: typeof Archive, danger = false) =>
    <button type="button" role="menuitem" className={danger ? 'work-danger' : undefined} onClick={() => choose(id)}><Icon size={15} />{label}</button>
  return <ActionMenu anchor={anchor} className="work-action-menu" label="任务操作" close={close}>
    {action('detail', '查看任务', ListChecks)}
    {canOpenChat && action('thread', '打开执行会话', ArrowUpRight)}
    {canOpenChat && action('diagnose-thread', '诊断执行会话', Stethoscope)}
    {!stored && action('edit', '编辑任务', Pencil)}
    {!stored && action('duplicate', '复制为新任务', Copy)}
    {action('identifier', '复制任务编号', Clipboard)}
    <hr />
    {stored ? action('restore', item.trashedAt && item.archivedAt ? '恢复到归档' : '恢复到看板', ArchiveRestore) : action('archive', '归档任务', Archive)}
    {action('purge', '永久删除…', Trash2, true)}
  </ActionMenu>
}

export function anchorMenu(trigger: HTMLElement, point?: { clientX: number; clientY: number }): MenuAnchor {
  const bounds = trigger.getBoundingClientRect()
  const pointer = point && (point.clientX || point.clientY)
  return { trigger, x: pointer ? point.clientX : bounds.left, y: pointer ? point.clientY : bounds.bottom }
}

export function ActionMenu({ anchor, className, label, close, children }: {
  anchor: MenuAnchor; className: string; label: string; close: () => void; children: ReactNode
}) {
  const menu = useRef<HTMLDivElement>(null)
  const closeRef = useRef(close)
  closeRef.current = close
  useLayoutEffect(() => {
    const node = menu.current
    if (!node) return
    const bounds = node.getBoundingClientRect()
    node.style.left = Math.max(4, Math.min(anchor.x, window.innerWidth - bounds.width - 4)) + 'px'
    node.style.top = Math.max(4, Math.min(anchor.y, window.innerHeight - bounds.height - 4)) + 'px'
    node.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true })
    const dismiss = () => closeRef.current()
    const outside = (event: Event) => { if (event.target instanceof Node && !node.contains(event.target)) dismiss() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    window.addEventListener('resize', dismiss)
    window.addEventListener('blur', dismiss)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
    }
  }, [anchor])

  return createPortal(<div ref={menu} className={className} role="menu" aria-label={label} onContextMenu={(event) => event.preventDefault()}
    onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
        anchor.trigger.focus({ preventScroll: true })
        return
      }
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])')]
      if (!buttons.length) return
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const target = ({ ArrowDown: (index + 1) % buttons.length, ArrowUp: (index + buttons.length - 1) % buttons.length,
        Home: 0, End: buttons.length - 1 })[event.key]
      if (target !== undefined) { event.preventDefault(); buttons[target].focus() }
    }}>
    {children}
  </div>, document.body)
}
