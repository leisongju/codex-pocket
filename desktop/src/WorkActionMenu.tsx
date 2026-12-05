import { useLayoutEffect, useRef } from 'react'
import { Archive, ArchiveRestore, ArrowUpRight, Clipboard, Copy, ListChecks, Pencil, Trash2 } from 'lucide-react'
import type { WorkItem, WorkLifecycleAction } from './desktop'

export interface WorkMenuAnchor {
  id: string
  x: number
  y: number
  trigger: HTMLElement
}

export type WorkMenuAction = WorkLifecycleAction | 'detail' | 'edit' | 'duplicate' | 'identifier' | 'thread'

export function WorkActionMenu({ anchor, item, close, choose }: {
  anchor: WorkMenuAnchor
  item: WorkItem
  close: () => void
  choose: (action: WorkMenuAction) => void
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
    node.querySelector('button')?.focus({ preventScroll: true })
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

  const stored = !!(item.archivedAt || item.trashedAt)
  const action = (id: WorkMenuAction, label: string, Icon: typeof Archive, danger = false) =>
    <button type="button" role="menuitem" className={danger ? 'work-danger' : undefined} onClick={() => choose(id)}><Icon size={15} />{label}</button>
  return <div ref={menu} className="work-action-menu" role="menu" aria-label="任务操作" onContextMenu={(event) => event.preventDefault()}
    onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
        anchor.trigger.focus({ preventScroll: true })
        return
      }
      const buttons = [...event.currentTarget.querySelectorAll('button')]
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const target = ({ ArrowDown: (index + 1) % buttons.length, ArrowUp: (index + buttons.length - 1) % buttons.length,
        Home: 0, End: buttons.length - 1 })[event.key]
      if (target !== undefined) { event.preventDefault(); buttons[target].focus() }
    }}>
    {action('detail', '查看任务', ListChecks)}
    {item.sessionId && action('thread', '打开执行会话', ArrowUpRight)}
    {!stored && action('edit', '编辑任务', Pencil)}
    {!stored && action('duplicate', '复制为新任务', Copy)}
    {action('identifier', '复制任务编号', Clipboard)}
    <hr />
    {stored ? action('restore', item.trashedAt && item.archivedAt ? '恢复到归档' : '恢复到看板', ArchiveRestore) : action('archive', '归档任务', Archive)}
    {item.trashedAt ? action('purge', '永久删除…', Trash2, true) : action('trash', '删除任务', Trash2, true)}
  </div>
}
