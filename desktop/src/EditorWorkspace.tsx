import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent, KeyboardEvent, PointerEvent, ReactNode } from 'react'
import { PanelBottomOpen, PanelRightOpen, Plus, Pin, X } from 'lucide-react'
import { useDividerDrag } from './DividerDrag'
import { ChatActivitySpinner } from './ChatActivity'
import './EditorWorkspace.css'

export interface EditorTab { id: string; title: string; pinned?: boolean }
export type SplitDirection = 'left' | 'right' | 'top' | 'bottom'

interface Group<T> {
  kind: 'group'
  id: string
  tabs: T[]
  activeTabId?: string
}

interface Split<T> {
  kind: 'split'
  id: string
  axis: 'horizontal' | 'vertical'
  ratio: number
  first: EditorNode<T>
  second: EditorNode<T>
}

type EditorNode<T> = Group<T> | Split<T>

interface WorkspaceState<T> {
  root: EditorNode<T>
  activeGroupId: string
}

interface OpenOptions { groupId?: string; split?: SplitDirection }
type TabPatch<T> = T extends EditorTab ? Partial<Omit<T, 'id'>> : never

const tabDragType = 'application/x-pocket-editor-tab'
const threadDragType = 'application/x-pocket-thread'

function newGroup<T extends EditorTab>(id: string, tab?: T): Group<T> {
  return { kind: 'group', id, tabs: tab ? [tab] : [], activeTabId: tab?.id }
}

function collectGroups<T>(node: EditorNode<T>): Group<T>[] {
  return node.kind === 'group' ? [node] : [...collectGroups(node.first), ...collectGroups(node.second)]
}

function collectSplits<T>(node: EditorNode<T>): Split<T>[] {
  return node.kind === 'group' ? [] : [node, ...collectSplits(node.first), ...collectSplits(node.second)]
}

function editNode<T>(node: EditorNode<T>, id: string, edit: (node: EditorNode<T>) => EditorNode<T>): EditorNode<T> {
  if (node.id === id) return edit(node)
  if (node.kind === 'group') return node
  const first = editNode(node.first, id, edit)
  const second = editNode(node.second, id, edit)
  return first === node.first && second === node.second ? node : { ...node, first, second }
}

function removeGroup<T>(node: EditorNode<T>, id: string): EditorNode<T> | undefined {
  if (node.id === id) return undefined
  if (node.kind === 'group') return node
  const first = removeGroup(node.first, id)
  const second = removeGroup(node.second, id)
  if (!first || !second) return first ?? second
  return first === node.first && second === node.second ? node : { ...node, first, second }
}

function insertTab<T extends EditorTab>(group: Group<T>, tab: T, position = group.tabs.length): Group<T> {
  if (group.tabs.some(({ id }) => id === tab.id)) return { ...group, activeTabId: tab.id }
  const tabs = [...group.tabs]
  tabs.splice(position, 0, tab)
  return { ...group, tabs, activeTabId: tab.id }
}

function takeTab<T extends EditorTab>(group: Group<T>, tabId: string): Group<T> {
  const index = group.tabs.findIndex((tab) => tab.id === tabId)
  if (index < 0) return group
  const tabs = group.tabs.filter((tab) => tab.id !== tabId)
  const activeTabId = group.activeTabId === tabId ? tabs[Math.min(index, tabs.length - 1)]?.id : group.activeTabId
  return { ...group, tabs, activeTabId }
}

function splitGroup<T>(group: Group<T>, added: Group<T>, direction: SplitDirection, id: string): Split<T> {
  const before = direction === 'left' || direction === 'top'
  return {
    kind: 'split', id, ratio: .5,
    axis: direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical',
    first: before ? added : group,
    second: before ? group : added,
  }
}

export function useEditorWorkspace<T extends EditorTab>(defaultTab?: T) {
  const workspaceId = useId()
  const initialTab = useRef(defaultTab)
  const [state, setState] = useState<WorkspaceState<T>>(() => {
    const root = newGroup(crypto.randomUUID(), defaultTab)
    return { root, activeGroupId: root.id }
  })
  const restore = useCallback((snapshot: WorkspaceState<T>) => {
    if (snapshot?.root && collectGroups(snapshot.root).some((group) => group.id === snapshot.activeGroupId)) setState(snapshot)
  }, [])
  const groups = useMemo(() => collectGroups(state.root), [state.root])
  const activeGroup = groups.find((group) => group.id === state.activeGroupId)
  const activeTab = activeGroup?.tabs.find((tab) => tab.id === activeGroup.activeTabId)

  const openTab = useCallback((tab: T, { groupId, split }: OpenOptions = {}) => {
    const groupKey = crypto.randomUUID()
    const splitKey = crypto.randomUUID()
    setState((current) => {
      const target = collectGroups(current.root).find((group) => group.id === (groupId ?? current.activeGroupId))
      if (!target) return current
      if (!split) {
        return { root: editNode(current.root, target.id, () => insertTab(target, tab)), activeGroupId: target.id }
      }
      const added = newGroup(groupKey, tab)
      return { root: editNode(current.root, target.id, () => splitGroup(target, added, split, splitKey)), activeGroupId: added.id }
    })
  }, [])

  const activateTab = useCallback((groupId: string, tabId?: string) => {
    setState((current) => {
      const target = collectGroups(current.root).find((group) => group.id === groupId)
      if (!target || (tabId && !target.tabs.some((tab) => tab.id === tabId))) return current
      if (current.activeGroupId === groupId && (!tabId || target.activeTabId === tabId)) return current
      const root = tabId ? editNode(current.root, groupId, () => ({ ...target, activeTabId: tabId })) : current.root
      return { root, activeGroupId: groupId }
    })
  }, [])

  const closeTab = useCallback((tabId: string, groupId?: string) => {
    setState((current) => {
      const target = collectGroups(current.root).find((group) => group.id === (groupId ?? current.activeGroupId))
      if (!target) return current
      const next = takeTab(target, tabId)
      if (next === target) return current
      const root = (!next.tabs.length && removeGroup(current.root, target.id))
        || editNode(current.root, target.id, () => next)
      const remaining = collectGroups(root)
      const activeGroupId = remaining.some((group) => group.id === current.activeGroupId)
        ? current.activeGroupId : remaining[0].id
      return { root, activeGroupId }
    })
  }, [])

  const closeGroup = useCallback((groupId: string) => {
    setState((current) => {
      const root = removeGroup(current.root, groupId)
      if (!root || root === current.root) return current
      const activeGroupId = current.activeGroupId === groupId ? collectGroups(root)[0].id : current.activeGroupId
      return { root, activeGroupId }
    })
  }, [])

  const updateTab = useCallback((tabId: string, patch: TabPatch<T>, groupId?: string) => {
    setState((current) => {
      const root = editNode(current.root, groupId ?? current.activeGroupId, (node) => {
        if (node.kind !== 'group') return node
        const tab = node.tabs.find((item) => item.id === tabId)
        if (!tab || Object.entries(patch).every(([key, value]) => Object.is(tab[key as keyof T], value))) return node
        return { ...node, tabs: node.tabs.map((item) => item.id === tabId ? { ...item, ...patch, id: tabId } : item) }
      })
      return root === current.root ? current : { ...current, root }
    })
  }, [])

  const splitActive = useCallback((direction: SplitDirection, tab?: T, groupId?: string) => {
    const groupKey = crypto.randomUUID()
    const splitKey = crypto.randomUUID()
    setState((current) => {
      const target = collectGroups(current.root).find((group) => group.id === (groupId ?? current.activeGroupId))
      if (!target) return current
      const added = newGroup(groupKey, tab ?? target.tabs.find((item) => item.id === target.activeTabId))
      return { root: editNode(current.root, target.id, () => splitGroup(target, added, direction, splitKey)), activeGroupId: added.id }
    })
  }, [])

  const moveTab = useCallback((tabId: string, fromId: string, toId: string, position?: number, split?: SplitDirection) => {
    const groupKey = crypto.randomUUID()
    const splitKey = crypto.randomUUID()
    setState((current) => {
      const all = collectGroups(current.root)
      const from = all.find((group) => group.id === fromId)
      const to = all.find((group) => group.id === toId)
      const tab = from?.tabs.find((item) => item.id === tabId)
      if (!from || !to || !tab || (fromId === toId && split && from.tabs.length === 1)) return current
      const reduced = takeTab(from, tabId)
      if (fromId === toId && !split) {
        const at = from.tabs.indexOf(tab)
        const adjusted = position === undefined ? at : position - Number(at < position)
        return { root: editNode(current.root, fromId, () => insertTab(reduced, tab, adjusted)), activeGroupId: toId }
      }
      let root = editNode(current.root, fromId, () => reduced)
      if (split) {
        const group = newGroup(groupKey, tab)
        const target = fromId === toId ? reduced : to
        root = editNode(root, toId, () => splitGroup(target, group, split, splitKey))
      } else {
        root = editNode(root, toId, () => insertTab(to, tab, position))
      }
      if (!reduced.tabs.length && fromId !== toId) root = removeGroup(root, fromId) ?? root
      return { root, activeGroupId: split ? groupKey : toId }
    })
  }, [])

  const resize = useCallback((id: string, ratio: number) => {
    setState((current) => {
      const root = editNode(current.root, id, (node) => node.kind === 'split' && node.ratio !== ratio ? { ...node, ratio } : node)
      return root === current.root ? current : { ...current, root }
    })
  }, [])

  const reset = useCallback((tab = initialTab.current) => {
    const root = newGroup(crypto.randomUUID(), tab)
    setState({ root, activeGroupId: root.id })
  }, [])

  return {
    state, groups, workspaceId, activeGroup, activeGroupId: state.activeGroupId, activeTab,
    openTab, closeTab, closeGroup, activateTab, updateTab, splitActive, moveTab, resize, reset, restore,
  }
}

interface Rectangle { left: number; top: number; width: number; height: number }
interface SplitPreview { id: string; ratio: number }
interface GroupPlacement<T> { group: Group<T>; rectangle: Rectangle }
interface DividerPlacement {
  id: string
  axis: 'horizontal' | 'vertical'
  rectangle: Rectangle
  available: number
  ratio: number
  min: number
  max: number
}

const dividerWidth = 5

function minimum<T>(node: EditorNode<T>, axis: Split<T>['axis']): number {
  if (node.kind === 'group') return axis === 'horizontal' ? 184 : 132
  const first = minimum(node.first, axis)
  const second = minimum(node.second, axis)
  return node.axis === axis ? first + second + dividerWidth : Math.max(first, second)
}

function layout<T>(root: EditorNode<T>, container: Rectangle, preview?: SplitPreview) {
  const groups: GroupPlacement<T>[] = []
  const dividers: DividerPlacement[] = []
  function walk(node: EditorNode<T>, rectangle: Rectangle) {
    if (node.kind === 'group') {
      groups.push({ group: node, rectangle })
      return
    }
    const horizontal = node.axis === 'horizontal'
    const breadth = horizontal ? rectangle.width : rectangle.height
    const divider = Math.min(dividerWidth, breadth)
    const available = Math.max(0, breadth - divider)
    const firstMin = minimum(node.first, node.axis)
    const secondMin = minimum(node.second, node.axis)
    const span = Math.max(firstMin + secondMin, available)
    const min = firstMin / span
    const max = 1 - secondMin / span
    const ratio = Math.max(min, Math.min(max, preview?.id === node.id ? preview.ratio : node.ratio))
    const offset = Math.round(available * ratio)
    const second = available - offset
    const dividerRect = horizontal
      ? { ...rectangle, left: rectangle.left + offset, width: divider }
      : { ...rectangle, top: rectangle.top + offset, height: divider }
    dividers.push({ id: node.id, axis: node.axis, available, rectangle: dividerRect, ratio, min, max })
    walk(node.first, horizontal ? { ...rectangle, width: offset } : { ...rectangle, height: offset })
    walk(node.second, horizontal
      ? { ...rectangle, left: dividerRect.left + divider, width: second }
      : { ...rectangle, top: dividerRect.top + divider, height: second })
  }
  walk(root, container)
  return { groups, dividers }
}

function place(element: HTMLElement, rectangle: Rectangle) {
  const { style } = element
  const left = rectangle.left + 'px'
  const top = rectangle.top + 'px'
  const width = rectangle.width + 'px'
  const height = rectangle.height + 'px'
  if (style.left !== left) style.left = left
  if (style.top !== top) style.top = top
  if (style.width !== width) style.width = width
  if (style.height !== height) style.height = height
}

function dividerAria(element: HTMLElement, name: string, ratio: number) {
  const value = String(Math.round(ratio * 100))
  if (element.getAttribute(name) !== value) element.setAttribute(name, value)
}

export interface EditorTabContext {
  groupId: string
  active: boolean
  groupActive: boolean
}

interface EditorWorkspaceProps<T extends EditorTab> {
  workspace: ReturnType<typeof useEditorWorkspace<T>>
  renderTab: (tab: T, context: EditorTabContext) => ReactNode
  describeTab?: (tab: T) => string
  isTabRunning?: (tab: T) => boolean
  createTab?: (groupId: string) => T | undefined
  resolveDroppedTab?: (serialized: string) => T | undefined
  extraTabActions?: (tab: T, close: () => void) => ReactNode
}

interface DraggedTab { workspaceId: string; groupId: string; tabId: string }
interface DropTarget { groupId: string; zone: SplitDirection | 'center' | 'tabs'; index?: number }

function dropZone(event: DragEvent): SplitDirection | 'center' {
  const rectangle = event.currentTarget.getBoundingClientRect()
  const x = (event.clientX - rectangle.left) / Math.max(1, rectangle.width)
  const y = (event.clientY - rectangle.top) / Math.max(1, rectangle.height)
  const edge = Math.min(x, y, 1 - x, 1 - y)
  if (edge > .22) return 'center'
  if (edge === x) return 'left'
  if (edge === 1 - x) return 'right'
  return edge === y ? 'top' : 'bottom'
}

function insertionIndex(event: DragEvent, count: number) {
  if (!(event.target instanceof Element)) return count
  const tab = event.target.closest<HTMLElement>('[data-editor-tab-index]')
  if (!tab) return count
  const { left, width } = tab.getBoundingClientRect()
  return Number(tab.dataset.editorTabIndex) + Number(event.clientX >= left + width / 2)
}

export function EditorWorkspace<T extends EditorTab>({ workspace, renderTab, createTab, describeTab, resolveDroppedTab, isTabRunning, extraTabActions }: EditorWorkspaceProps<T>) {
  const surface = useRef<HTMLDivElement>(null)
  const dragDivider = useDividerDrag()
  const bounds = useRef<Rectangle>({ left: 0, top: 0, width: 0, height: 0 })
  const layoutRoot = useRef(workspace.state.root)
  const elements = useRef(new Map<string, HTMLElement>())
  const dividers = useRef(new Map<string, DividerPlacement>())
  const preview = useRef<SplitPreview>(undefined)
  const splits = useMemo(() => collectSplits(workspace.state.root), [workspace.state.root])
  const [tabMenu, setTabMenu] = useState<{ tab: T; group: Group<T>; trigger: HTMLElement; left: number }>()
  const [dropTarget, setDropTarget] = useState<DropTarget>()

  // The same geometry pass handles a window resize and a dragged divider.
  // Only committed split ratios reach React state.
  const applyLayout = useCallback(() => {
    if (!surface.current) return
    const positions = layout(layoutRoot.current, bounds.current, preview.current)
    for (const { group, rectangle } of positions.groups) {
      const element = elements.current.get(group.id)
      if (element) place(element, rectangle)
    }
    dividers.current.clear()
    for (const divider of positions.dividers) {
      dividers.current.set(divider.id, divider)
      const element = elements.current.get(divider.id)
      if (!element) continue
      place(element, divider.rectangle)
      dividerAria(element, 'aria-valuemin', divider.min)
      dividerAria(element, 'aria-valuemax', divider.max)
      dividerAria(element, 'aria-valuenow', divider.ratio)
    }
  }, [])

  const revealActiveTabs = useCallback(() => {
    const shifts: { strip: HTMLElement; by: number }[] = []
    for (const group of elements.current.values()) {
      const strip = group.querySelector<HTMLElement>(':scope > .editor-group-header > .editor-tab-strip')
      const active = strip?.querySelector('.editor-tab-active')?.getBoundingClientRect()
      if (!strip || !active || !strip.clientWidth) continue
      const bounds = strip.getBoundingClientRect()
      if (active.left < bounds.left) shifts.push({ strip, by: active.left - bounds.left })
      else if (active.right > bounds.right) shifts.push({ strip, by: active.right - bounds.right })
    }
    for (const { strip, by } of shifts) strip.scrollLeft += by
  }, [])

  useLayoutEffect(() => {
    const element = surface.current
    if (!element) return
    bounds.current.width = element.clientWidth
    bounds.current.height = element.clientHeight
    let settled = 0
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width)
      const height = Math.round(entry.contentRect.height)
      if (width === bounds.current.width && height === bounds.current.height) return
      bounds.current.width = width
      bounds.current.height = height
      applyLayout()
      window.clearTimeout(settled)
      settled = window.setTimeout(revealActiveTabs, 120)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      window.clearTimeout(settled)
    }
  }, [applyLayout, revealActiveTabs])
  useLayoutEffect(() => {
    const editor = surface.current
    if (!editor) return
    layoutRoot.current = workspace.state.root
    elements.current.clear()
    for (const child of editor.children) {
      if (child instanceof HTMLElement && child.dataset.editorNode) elements.current.set(child.dataset.editorNode, child)
    }
    applyLayout()
    if (!preview.current) revealActiveTabs()
  }, [workspace.state.root, applyLayout, revealActiveTabs])

  function showTabMenu(tab: T, group: Group<T>, element: HTMLElement) {
    const trigger = element.closest('.editor-tab')?.querySelector<HTMLElement>('[role="tab"]')
    const pane = trigger?.closest('.editor-group')?.getBoundingClientRect()
    if (!trigger || !pane) return
    const left = Math.max(4, Math.min(trigger.getBoundingClientRect().left - pane.left, pane.width - 156))
    setTabMenu({ tab, group, trigger, left })
  }
  useEffect(() => {
    if (!tabMenu) return
    surface.current?.querySelector<HTMLElement>('.editor-tab-menu button')?.focus({ preventScroll: true })
    const close = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.editor-tab-menu')) setTabMenu(undefined)
    }
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') {
      event.preventDefault()
      tabMenu.trigger.focus({ preventScroll: true })
      setTabMenu(undefined)
    } }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', escape)
    }
  }, [tabMenu])

  function contentDropTarget(event: DragEvent, groupId: string): DropTarget {
    const zone = dropZone(event)
    const fromSidebar = event.dataTransfer.types.includes(threadDragType) &&
      !event.dataTransfer.types.includes(tabDragType)
    return { groupId, zone: fromSidebar && zone === 'center' ? 'right' : zone }
  }

  function hoverDrop(event: DragEvent, target: DropTarget) {
    const localTab = event.dataTransfer.types.includes(tabDragType)
    if (!localTab && (!resolveDroppedTab || !event.dataTransfer.types.includes(threadDragType))) return
    event.preventDefault()
    event.dataTransfer.dropEffect = localTab ? 'move' : 'copy'
    setDropTarget((current) => current?.groupId === target.groupId && current.zone === target.zone &&
      current.index === target.index ? current : target)
  }

  function drop(event: DragEvent, target: DropTarget) {
    const payload = event.dataTransfer.getData(tabDragType)
    const thread = event.dataTransfer.getData(threadDragType)
    if (!payload && !thread) return
    event.preventDefault()
    event.stopPropagation()
    setDropTarget(undefined)
    const split = target.zone === 'tabs' || target.zone === 'center' ? undefined : target.zone
    try {
      if (payload) {
        const source = JSON.parse(payload) as DraggedTab
        if (source?.workspaceId === workspace.workspaceId) {
          workspace.moveTab(source.tabId, source.groupId, target.groupId, target.index, split)
        }
      } else {
        const tab = resolveDroppedTab?.(thread)
        if (tab) workspace.openTab(tab, { groupId: target.groupId, split })
      }
    } catch { /* Ignore malformed drag payloads. */ }
  }

  function clearDrop(event: DragEvent) {
    const next = event.relatedTarget
    if (!(next instanceof Node) || !event.currentTarget.contains(next)) setDropTarget(undefined)
  }

  function sizeDivider(event: PointerEvent<HTMLDivElement>, id: string) {
    const divider = dividers.current.get(id)
    if (!divider?.available) return
    const ratioAt = (offset: number) => divider.ratio + offset / divider.available
    dragDivider(event, {
      horizontal: divider.axis === 'horizontal',
      minOffset: (divider.min - divider.ratio) * divider.available,
      maxOffset: (divider.max - divider.ratio) * divider.available,
      preview: (offset) => {
        preview.current = offset ? { id, ratio: ratioAt(offset) } : undefined
        applyLayout()
      },
      commit: (offset) => {
        preview.current = undefined
        workspace.resize(id, ratioAt(offset))
      },
    })
  }

  function resetDivider(id: string) {
    const divider = dividers.current.get(id)
    if (divider) workspace.resize(id, Math.max(divider.min, Math.min(divider.max, .5)))
  }

  function resizeByKey(event: KeyboardEvent<HTMLDivElement>, id: string) {
    const divider = dividers.current.get(id)
    if (!divider) return
    const horizontal = divider.axis === 'horizontal'
    const keys = horizontal ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
    const at = keys.indexOf(event.key)
    if (at < 0 && event.key !== 'Enter') return
    event.preventDefault()
    const ratio = event.key === 'Enter' ? .5 : divider.ratio + (at ? .025 : -.025)
    workspace.resize(divider.id, Math.max(divider.min, Math.min(divider.max, ratio)))
  }

  return (
    <div className="editor-workspace" ref={surface} onDragLeave={clearDrop}>
      {workspace.groups.map((group) => {
        const groupActive = group.id === workspace.activeGroupId
        const currentDrop = dropTarget?.groupId === group.id ? dropTarget : undefined
        const addTab = () => {
          const created = createTab?.(group.id)
          if (created) workspace.openTab(created, { groupId: group.id })
        }
        return (
          <section
            key={group.id}
            data-editor-node={group.id}
            className={'editor-group' + (groupActive ? ' editor-group-active' : '')}
            aria-label="编辑器组"
            onFocusCapture={() => workspace.activateTab(group.id)}
            onPointerDownCapture={() => workspace.activateTab(group.id)}
          >
            <header className="editor-group-header">
              <div
                role="tablist"
                aria-label="打开的标签页"
                className={'editor-tab-strip' + (currentDrop?.zone === 'tabs' ? ' editor-tab-strip-dropping' : '')}
                onDragOver={(event) => hoverDrop(event, { groupId: group.id, zone: 'tabs', index: insertionIndex(event, group.tabs.length) })}
                onDrop={(event) => drop(event, { groupId: group.id, zone: 'tabs', index: insertionIndex(event, group.tabs.length) })}
              >
                {group.tabs.map((tab, index) => (
                  <div
                    key={tab.id}
                    data-editor-tab-index={index}
                    className={'editor-tab' + (tab.id === group.activeTabId ? ' editor-tab-active' : '')
                      + (currentDrop?.zone === 'tabs' && currentDrop.index === index ? ' editor-tab-drop-before' : '')}
                    draggable
                    onAuxClick={(event) => {
                      if (event.button !== 1 || tab.pinned) return
                      event.preventDefault()
                      workspace.closeTab(tab.id, group.id)
                    }}
                    onContextMenu={(event) => { event.preventDefault(); showTabMenu(tab, group, event.currentTarget) }}
                    onDragStart={(event) => {
                      const source: DraggedTab = { workspaceId: workspace.workspaceId, groupId: group.id, tabId: tab.id }
                      event.dataTransfer.setData(tabDragType, JSON.stringify(source))
                      event.dataTransfer.effectAllowed = 'move'
                    }}
                    onDragEnd={() => setDropTarget(undefined)}
                  >
                    <button type="button" className="editor-tab-select" role="tab" aria-selected={tab.id === group.activeTabId}
                      title={describeTab?.(tab) || tab.title} tabIndex={tab.id === group.activeTabId ? 0 : -1} onClick={() => workspace.activateTab(group.id, tab.id)}
                      onKeyDown={(event) => { if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') {
                        event.preventDefault()
                        showTabMenu(tab, group, event.currentTarget)
                      } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) && !event.altKey && !event.metaKey && !event.ctrlKey) {
                        event.preventDefault()
                        const count = group.tabs.length
                        const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 :
                          (index + (event.key === 'ArrowRight' ? 1 : count - 1)) % count
                        workspace.activateTab(group.id, group.tabs[next].id)
                        event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus({ preventScroll: true })
                      } }}>{isTabRunning?.(tab) && <ChatActivitySpinner />}{tab.pinned && <Pin size={11} />}{tab.title}</button>
                    {!tab.pinned && <button type="button" className="editor-tab-close" tabIndex={tab.id === group.activeTabId ? 0 : -1} aria-label={'关闭 ' + tab.title}
                      onClick={() => workspace.closeTab(tab.id, group.id)}><X size={13} /></button>}
                  </div>
                ))}
              </div>
              <div className="editor-group-actions">
                {createTab && <button type="button" aria-label="新建标签页" title="新建标签页" onClick={addTab}><Plus size={15} /></button>}
                <button type="button" aria-label="向右拆分" title="向右拆分"
                  onClick={() => workspace.splitActive('right', undefined, group.id)}><PanelRightOpen size={15} /></button>
                <button type="button" aria-label="向下拆分" title="向下拆分"
                  onClick={() => workspace.splitActive('bottom', undefined, group.id)}><PanelBottomOpen size={15} /></button>
                {!group.tabs.length && workspace.groups.length > 1 && <button type="button" aria-label="关闭编辑器组"
                  onClick={() => workspace.closeGroup(group.id)}><X size={15} /></button>}
              </div>
            </header>
            {tabMenu?.group.id === group.id && <div className="editor-tab-menu" role="menu" style={{ left: tabMenu.left }} onKeyDown={(event) => {
              if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const buttons = [...event.currentTarget.querySelectorAll('button')]
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
                (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length
              buttons[next]?.focus()
            }}>
              <button type="button" role="menuitem" onClick={() => {
                workspace.updateTab(tabMenu.tab.id, { pinned: !tabMenu.tab.pinned } as TabPatch<T>, group.id)
                tabMenu.trigger.focus({ preventScroll: true })
                setTabMenu(undefined)
              }}>{tabMenu.tab.pinned ? '取消固定' : '固定标签页'}</button>
              {extraTabActions?.(tabMenu.tab, () => {
                tabMenu.trigger.focus({ preventScroll: true })
                setTabMenu(undefined)
              })}
              <button type="button" role="menuitem" onClick={() => {
                const index = group.tabs.findIndex(({ id }) => id === tabMenu.tab.id)
                for (const tab of group.tabs.slice(index + 1)) if (!tab.pinned) workspace.closeTab(tab.id, group.id)
                tabMenu.trigger.focus({ preventScroll: true })
                setTabMenu(undefined)
              }}>关闭右侧标签页</button>
              <button type="button" role="menuitem" onClick={() => {
                for (const tab of group.tabs) if (tab.id !== tabMenu.tab.id && !tab.pinned) workspace.closeTab(tab.id, group.id)
                workspace.activateTab(group.id, tabMenu.tab.id)
                tabMenu.trigger.focus({ preventScroll: true })
                setTabMenu(undefined)
              }}>关闭其他标签页</button>
            </div>}
            <div
              className="editor-group-content"
              onDragOver={(event) => hoverDrop(event, contentDropTarget(event, group.id))}
              onDrop={(event) => drop(event, contentDropTarget(event, group.id))}
            >
              {group.tabs.map((tab) => {
                const active = tab.id === group.activeTabId
                return <div key={tab.id} className="editor-tab-content" hidden={!active} role="tabpanel">
                  {renderTab(tab, { groupId: group.id, active, groupActive })}
                </div>
              })}
              {!group.tabs.length && createTab && <button type="button" className="editor-group-empty" onClick={addTab}><Plus size={15} /> 新建标签页</button>}
              {currentDrop && currentDrop.zone !== 'tabs' && (
                <div className={'editor-drop-preview editor-drop-' + currentDrop.zone} aria-hidden="true" />
              )}
            </div>
          </section>
        )
      })}
      {splits.map(({ id, axis }) => (
        <div key={id} data-editor-node={id} className={'editor-divider editor-divider-' + axis}
          role="separator" aria-orientation={axis === 'horizontal' ? 'vertical' : 'horizontal'}
          title="拖动调整，双击或按 Enter 均分" onDoubleClick={() => resetDivider(id)}
          aria-label="调整编辑器组大小" tabIndex={0}
          onPointerDown={(event) => sizeDivider(event, id)} onKeyDown={(event) => resizeByKey(event, id)} />
      ))}
    </div>
  )
}
