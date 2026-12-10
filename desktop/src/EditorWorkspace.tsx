import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent, KeyboardEvent, PointerEvent, ReactNode } from 'react'
import { ChevronDown, Maximize2, Minimize2, PanelBottomOpen, PanelRightOpen, Plus, Pin, X } from 'lucide-react'
import { useDividerDrag } from './DividerDrag'
import { ChatActivitySpinner } from './ChatActivity'
import './EditorWorkspace.css'

export interface EditorTab { id: string; title: string; pinned?: boolean; preview?: boolean }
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
  closedTabs?: ClosedTab<T>[]
}

interface ClosedTab<T> {
  tab: T
  groupId: string
  position: number
  split?: { anchorId: string; id: string; direction: SplitDirection; ratio: number }
}

interface OpenOptions { groupId?: string; split?: SplitDirection; position?: number }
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
  const existing = group.tabs.find(item => item.id === tab.id)
  if (existing) return { ...group, activeTabId: tab.id,
    tabs: existing.preview && !tab.preview ? group.tabs.map(item => item === existing ? { ...item, preview: false } : item) : group.tabs }
  const replace = tab.preview ? group.tabs.findIndex(item => item.preview && !item.pinned) : -1
  if (replace >= 0) return { ...group, activeTabId: tab.id, tabs: group.tabs.map((item, index) => index === replace ? tab : item) }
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
  const [workspaceId] = useState(() => crypto.randomUUID())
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

  const openTab = useCallback((tab: T, { groupId, split, position }: OpenOptions = {}) => {
    const groupKey = crypto.randomUUID()
    const splitKey = crypto.randomUUID()
    setState((current) => {
      const target = collectGroups(current.root).find((group) => group.id === (groupId ?? current.activeGroupId))
      if (!target) return current
      if (!split) {
        return { ...current, root: editNode(current.root, target.id, () => insertTab(target, tab, position)), activeGroupId: target.id }
      }
      const added = newGroup(groupKey, tab)
      return { ...current, root: editNode(current.root, target.id, () => splitGroup(target, added, split, splitKey)), activeGroupId: added.id }
    })
  }, [])

  const activateTab = useCallback((groupId: string, tabId?: string) => {
    setState((current) => {
      const target = collectGroups(current.root).find((group) => group.id === groupId)
      if (!target || (tabId && !target.tabs.some((tab) => tab.id === tabId))) return current
      if (current.activeGroupId === groupId && (!tabId || target.activeTabId === tabId)) return current
      const root = tabId ? editNode(current.root, groupId, () => ({ ...target, activeTabId: tabId })) : current.root
      return { ...current, root, activeGroupId: groupId }
    })
  }, [])

  const closeTab = useCallback((tabId: string, groupId?: string, remember = true) => {
    setState((current) => {
      const target = collectGroups(current.root).find((group) => group.id === (groupId ?? current.activeGroupId))
      if (!target) return current
      const position = target.tabs.findIndex(tab => tab.id === tabId)
      if (position < 0) return current
      const next = takeTab(target, tabId)
      const root = (!next.tabs.length && removeGroup(current.root, target.id))
        || editNode(current.root, target.id, () => next)
      const remaining = collectGroups(root)
      const activeGroupId = remaining.some((group) => group.id === current.activeGroupId)
        ? current.activeGroupId : remaining[0].id
      const closedTabs = current.closedTabs?.filter(({ tab }) => tab.id !== tabId) || []
      if (!remember) return { root, activeGroupId, closedTabs }
      const parent = collectSplits(current.root).find(({ first, second }) => first.id === target.id || second.id === target.id)
      const before = parent?.first.id === target.id
      const split = parent && !next.tabs.length ? { anchorId: (before ? parent.second : parent.first).id, id: parent.id, ratio: parent.ratio,
        direction: parent.axis === 'horizontal' ? (before ? 'left' : 'right') as SplitDirection : (before ? 'top' : 'bottom') as SplitDirection } : undefined
      return { root, activeGroupId, closedTabs: [...closedTabs.slice(-19), { tab: target.tabs[position], groupId: target.id, position, split }] }
    })
  }, [])

  const reopenTab = useCallback(() => {
    setState(current => {
      const closed = current.closedTabs?.at(-1)
      if (!closed) return current
      const closedTabs = current.closedTabs?.slice(0, -1)
      const all = collectGroups(current.root)
      const existing = all.find(group => group.tabs.some(tab => tab.id === closed.tab.id))
      const original = all.find(group => group.id === closed.groupId)
      const split = closed.split
      if (!existing && !original && split) {
        const group = newGroup(closed.groupId, closed.tab)
        const root = editNode(current.root, split.anchorId, (anchor) => {
          const before = split.direction === 'left' || split.direction === 'top'
          return { kind: 'split', id: split.id, ratio: split.ratio, axis: split.direction === 'left' || split.direction === 'right' ? 'horizontal' : 'vertical',
            first: before ? group : anchor, second: before ? anchor : group }
        })
        if (root !== current.root) return { root, activeGroupId: group.id, closedTabs }
      }
      const destination = existing || original || all.find(group => group.id === current.activeGroupId) || all[0]
      return { root: editNode(current.root, destination.id, () => insertTab(destination, closed.tab, closed.position)),
        activeGroupId: destination.id, closedTabs }
    })
  }, [])

  const closeGroup = useCallback((groupId: string) => {
    setState((current) => {
      const root = removeGroup(current.root, groupId)
      if (!root || root === current.root) return current
      const activeGroupId = current.activeGroupId === groupId ? collectGroups(root)[0].id : current.activeGroupId
      return { ...current, root, activeGroupId }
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
      return { ...current, root: editNode(current.root, target.id, () => splitGroup(target, added, direction, splitKey)), activeGroupId: added.id }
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
        return { ...current, root: editNode(current.root, fromId, () => insertTab(reduced, tab, adjusted)), activeGroupId: toId }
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
      return { ...current, root, activeGroupId: split ? groupKey : toId }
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
    openTab, closeTab, reopenTab, closeGroup, activateTab, updateTab, splitActive, moveTab, resize, reset, restore,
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
  tabTitle?: (tab: T) => string
  describeTab?: (tab: T) => string
  isTabRunning?: (tab: T) => boolean
  createTab?: (groupId: string) => T | undefined
  resolveDroppedTab?: (serialized: string) => T | undefined
  prepareTransfer?: (tab: T, groupId: string, key: string) => void
  receiveTransfer?: (key: string) => T | undefined
  detachTab?: (tab: T, groupId: string, key: string) => Promise<boolean>
  onPin?: (tab: T, groupId: string, pinned: boolean) => void
  extraTabActions?: (tab: T, close: () => void) => ReactNode
}

function EditorTabContent({ active, render }: { active: boolean; render: () => ReactNode }) {
  const visited = useRef(active)
  useLayoutEffect(() => {
    if (active) visited.current = true
  }, [active])
  return <div className="editor-tab-content" hidden={!active} role="tabpanel">
    {(active || visited.current) && render()}
  </div>
}

interface DraggedTab { workspaceId: string; groupId: string; tabId: string; transferKey?: string }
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

export function EditorWorkspace<T extends EditorTab>({ workspace, renderTab, createTab, tabTitle = tab => tab.title, describeTab, resolveDroppedTab, isTabRunning, extraTabActions, prepareTransfer, receiveTransfer, detachTab, onPin }: EditorWorkspaceProps<T>) {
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
  const [focusedGroup, setFocusedGroup] = useState<string>()
  const focusedGroupRef = useRef<string>(undefined)
  const [tabPicker, setTabPicker] = useState<{ groupId?: string; query: string; index: number; held?: boolean }>()
  const pickerSearch = useRef<HTMLInputElement>(null)
  const editorOrder = useRef<{ groupId: string; tabId: string }[]>([])
  const focusByGroup = useRef(new Map<string, HTMLElement>())
  const dragTransfer = useRef<DraggedTab>(undefined)
  const transferChannel = useRef<BroadcastChannel>(undefined)
  const availableTabs = workspace.groups.flatMap(group => group.tabs.map(tab => ({ group, tab })))
  const matchingTabs = (tabPicker?.held ? [...availableTabs].sort((left, right) => {
    const order = ({ group, tab }: typeof left) => {
      const index = editorOrder.current.findIndex(item => item.groupId === group.id && item.tabId === tab.id)
      return index < 0 ? Infinity : index
    }
    return order(left) - order(right)
  }) : availableTabs).filter(({ group, tab }) => (!tabPicker?.groupId || group.id === tabPicker.groupId) &&
    (!tabPicker?.query.trim() || (describeTab?.(tab) || tabTitle(tab)).toLowerCase().includes(tabPicker.query.trim().toLowerCase())))
  const collisionNames = new Set(availableTabs.map(({ tab }) => tabTitle(tab)).filter((title, index, titles) => titles.indexOf(title) !== index))

  useEffect(() => {
    if (!receiveTransfer) return
    const channel = new BroadcastChannel('pocket.editor.tab-transfers')
    transferChannel.current = channel
    channel.onmessage = (event: MessageEvent<DraggedTab>) => {
      const drag = dragTransfer.current
      if (!drag || event.data?.workspaceId !== workspace.workspaceId || event.data.transferKey !== drag.transferKey) return
      dragTransfer.current = undefined
      if (drag.transferKey) localStorage.removeItem('pocket.editor.transfer.' + drag.transferKey)
      workspace.closeTab(drag.tabId, drag.groupId, false)
    }
    return () => { transferChannel.current = undefined; channel.close() }
  }, [!!receiveTransfer, workspace.closeTab, workspace.workspaceId])

  // The same geometry pass handles a window resize and a dragged divider.
  // Only committed split ratios reach React state.
  const applyLayout = useCallback(() => {
    if (!surface.current) return
    const positions = layout(layoutRoot.current, bounds.current, preview.current)
    const focus = focusedGroupRef.current
    const focused = focus && positions.groups.some(({ group }) => group.id === focus) ? focus : undefined
    for (const { group, rectangle } of positions.groups) {
      const element = elements.current.get(group.id)
      if (!element) continue
      element.toggleAttribute('inert', !!focused && focused !== group.id)
      element.toggleAttribute('data-editor-hidden', !!focused && focused !== group.id)
      place(element, focused === group.id ? bounds.current : rectangle)
    }
    dividers.current.clear()
    for (const divider of positions.dividers) {
      dividers.current.set(divider.id, divider)
      const element = elements.current.get(divider.id)
      if (!element) continue
      element.toggleAttribute('data-editor-hidden', !!focused)
      place(element, divider.rectangle)
      dividerAria(element, 'aria-valuemin', divider.min)
      dividerAria(element, 'aria-valuemax', divider.max)
      dividerAria(element, 'aria-valuenow', divider.ratio)
    }
  }, [])

  useLayoutEffect(() => {
    focusedGroupRef.current = focusedGroup
    applyLayout()
  }, [applyLayout, focusedGroup])

  useLayoutEffect(() => {
    const tabId = workspace.activeTab?.id
    const groupId = workspace.activeGroupId
    if (!tabId) return
    editorOrder.current = [{ groupId, tabId }, ...editorOrder.current.filter(item => item.groupId !== groupId || item.tabId !== tabId)].slice(0, 60)
  }, [workspace.activeGroupId, workspace.activeTab?.id])

  function pickTab(index: number) {
    const match = matchingTabs[index]
    setTabPicker(undefined)
    if (!match) return
    if (focusedGroup && focusedGroup !== match.group.id) setFocusedGroup(undefined)
    workspace.activateTab(match.group.id, match.tab.id)
    requestAnimationFrame(() => elements.current.get(match.group.id)?.querySelector<HTMLElement>('.editor-tab-active [role=tab]')?.focus({ preventScroll: true }))
  }

  useEffect(() => {
    if (tabPicker && !tabPicker.held) pickerSearch.current?.focus()
  }, [tabPicker?.held, tabPicker?.groupId])

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !surface.current?.getClientRects().length ||
          document.querySelector('[role="dialog"][aria-modal="true"]')) return
      if (event.key === 'Tab' && event.ctrlKey && !event.metaKey && !event.altKey && availableTabs.length > 1) {
        event.preventDefault()
        const count = availableTabs.length
        const index = tabPicker?.held ? tabPicker.index : 0
        setTabPicker({ held: true, query: '', index: (index + (event.shiftKey ? -1 : 1) + count) % count })
      } else if ((event.metaKey || event.ctrlKey) && event.altKey && (event.key === '[' || event.key === ']') && workspace.groups.length > 1) {
        event.preventDefault()
        setFocusedGroup(undefined)
        const index = workspace.groups.findIndex(group => group.id === workspace.activeGroupId)
        const count = workspace.groups.length
        const next = workspace.groups[(index + (event.key === '[' ? -1 : 1) + count) % count]
        workspace.activateTab(next.id)
        const preferred = focusByGroup.current.get(next.id)
        requestAnimationFrame(() => (preferred?.isConnected && preferred.getClientRects().length ? preferred :
          elements.current.get(next.id)?.querySelector<HTMLElement>('.editor-tab-active [role=tab]'))?.focus({ preventScroll: true }))
      } else if (event.key === 'Escape' && (tabPicker || focusedGroup) &&
          !(event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]'))) {
        if (tabPicker) setTabPicker(undefined)
        else if (event.target instanceof HTMLElement && surface.current?.contains(event.target)) setFocusedGroup(undefined)
      }
    }
    const onKeyUp = (event: globalThis.KeyboardEvent) => { if (event.key === 'Control' && tabPicker?.held) pickTab(tabPicker.index) }
    const onBlur = () => { if (tabPicker?.held) setTabPicker(undefined) }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onKeyUp); window.removeEventListener('blur', onBlur) }
  })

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
        } else if (source?.transferKey && receiveTransfer) {
          const key = source.transferKey
          const merge = (retries: number) => {
            const channel = transferChannel.current
            if (!channel) return
            const tab = receiveTransfer(key)
            if (tab?.id !== source.tabId) {
              if (retries) window.setTimeout(() => merge(retries - 1), 90)
              return
            }
            workspace.openTab(tab, { groupId: target.groupId, split, position: target.index })
            channel.postMessage(source)
          }
          merge(5)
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
      {tabPicker && <div className="editor-tab-picker" aria-label="已打开的标签页" role="region" onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter') { event.preventDefault(); pickTab(tabPicker.index) }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setTabPicker(undefined) }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          if (matchingTabs.length) setTabPicker({ ...tabPicker, index: (tabPicker.index + (event.key === 'ArrowDown' ? 1 : -1) + matchingTabs.length) % matchingTabs.length })
        }
      }}>
        {!tabPicker.held && <label><input ref={pickerSearch} aria-label="搜索已打开的标签页" placeholder="输入名称或路径…" value={tabPicker.query}
          onChange={event => setTabPicker({ ...tabPicker, query: event.target.value, index: 0 })} /></label>}
        <div role="listbox" aria-label="打开的标签">{matchingTabs.map(({ group, tab }, index) => <button type="button" role="option"
          key={group.id + ':' + tab.id} aria-selected={index === tabPicker.index} onClick={() => pickTab(index)}>
          <strong>{tabTitle(tab)}</strong><small>{describeTab?.(tab)?.split(' · ').slice(1).join(' · ') || '分栏 ' + (workspace.groups.indexOf(group) + 1)}</small>
        </button>)}</div>
      </div>}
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
            onFocusCapture={event => { if (event.target instanceof HTMLElement) focusByGroup.current.set(group.id, event.target); workspace.activateTab(group.id) }}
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
                      + (tab.preview ? ' editor-tab-preview' : '')
                      + (currentDrop?.zone === 'tabs' && currentDrop.index === index ? ' editor-tab-drop-before' : '')}
                    draggable
                    onAuxClick={(event) => {
                      if (event.button !== 1 || tab.pinned) return
                      event.preventDefault()
                      workspace.closeTab(tab.id, group.id)
                    }}
                    onContextMenu={(event) => { event.preventDefault(); showTabMenu(tab, group, event.currentTarget) }}
                    onDoubleClick={() => { if (tab.preview) workspace.updateTab(tab.id, { preview: false } as TabPatch<T>, group.id) }}
                    onDragStart={(event) => {
                      const transferKey = prepareTransfer && crypto.randomUUID()
                      if (transferKey) prepareTransfer?.(tab, group.id, transferKey)
                      const source: DraggedTab = { workspaceId: workspace.workspaceId, groupId: group.id, tabId: tab.id, transferKey }
                      dragTransfer.current = source
                      event.dataTransfer.setData(tabDragType, JSON.stringify(source))
                      event.dataTransfer.effectAllowed = 'move'
                    }}
                    onDragEnd={(event) => {
                      setDropTarget(undefined)
                      const transfer = dragTransfer.current
                      const key = transfer?.transferKey
                      if (!transfer || !key || transfer.tabId !== tab.id) return
                      const { screenX: x, screenY: y } = event
                      const outside = (x !== 0 || y !== 0) && (x < window.screenX || y < window.screenY ||
                        x >= window.screenX + window.outerWidth || y >= window.screenY + window.outerHeight)
                      if (outside && event.dataTransfer.dropEffect === 'none' && detachTab) {
                        void detachTab(tab, group.id, key).then(opened => { if (opened) workspace.closeTab(tab.id, group.id, false) })
                        dragTransfer.current = undefined
                      } else window.setTimeout(() => {
                        if (dragTransfer.current === transfer) {
                          localStorage.removeItem('pocket.editor.transfer.' + key)
                          dragTransfer.current = undefined
                        }
                      }, 700)
                    }}
                  >
                    <button type="button" className="editor-tab-select" role="tab" aria-selected={tab.id === group.activeTabId}
                      title={describeTab?.(tab) || tabTitle(tab)} tabIndex={tab.id === group.activeTabId ? 0 : -1} onClick={() => workspace.activateTab(group.id, tab.id)}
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
                      } }}>{isTabRunning?.(tab) && <ChatActivitySpinner />}{tab.pinned && <Pin size={11} />}{tabTitle(tab)}
                      {collisionNames.has(tabTitle(tab)) && <small className="editor-tab-origin">{(() => {
                        const [, host, location] = describeTab?.(tab)?.split(' · ') || []
                        const folders = location?.split(/[\\/]/).filter(Boolean) || []
                        if (folders.at(-1) === tab.title) folders.pop()
                        return [host, folders.slice(-2).join('/')].filter(Boolean).join(' · ')
                      })()}</small>}</button>
                    {!tab.pinned && <button type="button" className="editor-tab-close" tabIndex={tab.id === group.activeTabId ? 0 : -1} aria-label={'关闭 ' + tabTitle(tab)}
                      onClick={() => workspace.closeTab(tab.id, group.id)}><X size={13} /></button>}
                  </div>
                ))}
              </div>
              <div className="editor-group-actions">
                {group.tabs.length > 1 && <button type="button" aria-label="查找打开的标签页" title="查找打开的标签页"
                  onClick={() => setTabPicker(tabPicker?.groupId === group.id ? undefined : { groupId: group.id, query: '', index: 0 })}><ChevronDown size={14} /></button>}
                {workspace.groups.length > 1 && <button type="button" aria-label={focusedGroup === group.id ? '还原分栏' : '专注此分栏'} title={focusedGroup === group.id ? '还原分栏' : '专注此分栏'}
                  onClick={() => setFocusedGroup(current => current === group.id ? undefined : group.id)}>{focusedGroup === group.id ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>}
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
                if (onPin) onPin(tabMenu.tab, group.id, !tabMenu.tab.pinned)
                else workspace.updateTab(tabMenu.tab.id, { pinned: !tabMenu.tab.pinned, preview: false } as TabPatch<T>, group.id)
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
                return <EditorTabContent key={tab.id} active={active}
                  render={() => renderTab(tab, { groupId: group.id, active, groupActive })} />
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
