import { taskCode } from './taskCodes'
import { AgentAvatar } from './AgentAvatar'
import { priorities, WorkPriorityIcon } from './WorkPriorityIcon'
import { BoardShare } from './BoardShare'
import { restoreWorkColumnWidths, WorkBoardColumn } from './WorkBoardColumn'
import { WorkInspectorPanel } from './WorkInspectorPanel'
import { useResizableSidebar } from './ResizableSidebar'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, Dispatch, DragEvent, MouseEvent, PointerEvent, PropsWithChildren, SetStateAction } from 'react'
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, ArrowUpRight, Bell, BellOff, Bookmark, Bot, CalendarDays, ChartGantt, ChevronDown, ChevronLeft, ChevronRight, Circle, CircleAlert, CircleCheck, CircleDashed, CircleDot, CircleX, ClipboardCheck, Columns3, Copy, Download, Ellipsis, FileText, Folder, GitBranch, History, Inbox, LayoutGrid, List, ListChecks, LoaderCircle, Maximize2, Network, PanelRight, PanelTop, Pencil, Plus, Quote, RefreshCw, RotateCcw, Search, SlidersHorizontal, Square, Table2, Terminal, Trash2, UserRound, X, UsersRound } from 'lucide-react'
import { pocket } from './desktop'
import type { ArtifactOpenOptions, ArtifactSource, HostProfile, ProjectCustomStage, ProjectStageTemplate, LocalProject, LocalWorkspace, ProjectStageRule, TeamData, WorkAcceptanceCheck, WorkBulkPatch, WorkData, WorkDraft, WorkExecutionSettings, WorkItem, WorkLifecycleAction, WorkMoveImpact, WorkPriority, WorkStage, WorkStatus, WorkflowRun, WorkspaceWorkflow } from './desktop'
import { useArtifactContextMenu } from './ArtifactContextMenu'
import { ActionMenu, anchorMenu, WorkActionMenu, type MenuAnchor, type WorkMenuAction, type WorkMenuAnchor } from './WorkActionMenu'
import { Dialog, errorText } from './components'
import { DocumentPane } from './DocumentPane'
import { Markdown } from './Sessions'
import { WorkInspectorTable, WorkGantt, WorkLaneScroll, cardFields, defaultCardFields, groupedProjects, ProjectActivity, workStatusLabels as statuses, type BoardDisplay } from './WorkViews'
import { WorkBindChat, WorkOrganize, WorkCustomFields, WorkPromptActions } from './WorkManagement'
import { WorkStageDirectory, stageBehaviors } from './WorkStageDirectory'
import { WorkOverview } from './WorkOverview'
import { WorkPlanPreview } from './WorkPlanPreview'
import { BatchWorkDrafts } from './BatchWorkDrafts'
import { WorkExecutionSettingsFields } from './WorkExecutionSettingsFields'
import { RequestChanges, WorkAcceptanceChecks, WorkDiscussion, type DiscussionDraft } from './WorkDiscussion'
import { WorkCollaboration } from './WorkCollaboration'
import { MiniWorkInbox, WorkInbox, type InboxTarget, type WorkInboxModel } from './WorkInbox'
import { WorkExecutionPrompt, WorkPromptText, WorkTimeline } from './WorkTaskExtras'
import { RunInspector, type RunFocus } from './RunInspector'
import { currentExecutionChat } from './collaborationLinks'
import { isLegacyTaskReport } from './workReportPresentation'
import { artifactKey, artifactSources, createArtifactSource } from './sessionArtifacts'
import { dateInputValue, taskDueAt, workDate } from './workDates'
import { defaultWorkFilters, dueFilterMatches, loadLocalWork, prepareWorkSearch, projectStates, reorderWorkLane, saveLocalWork, sortWorkItems, unresolvedWorkDependencies, workBoardLane as boardLane, workSearchScore, type SavedWorkView, type WorkFilters } from './workFeatures'
import { useWorkScrollMemory } from './useWorkScrollMemory'
import './Controls.css'
import './WorkHub.css'

const views = [
  { id: 'overview', title: '项目总览', icon: LayoutGrid },
  { id: 'all', title: '全部任务', icon: ListChecks },
  { id: 'mine', title: '我的工作', icon: UserRound },
  { id: 'running', title: '运行中', icon: ActivityIcon },
  { id: 'review', title: '审核中', icon: ClipboardCheck },
  { id: 'subscribed', title: '已订阅', icon: Bell },
  { id: 'archive', title: '已归档', icon: Archive },
  { id: 'trash', title: '回收站', icon: Trash2 },
] as const

function ActivityIcon({ size }: { size?: number }) { return <LoaderCircle size={size} /> }

const columns = [
  { id: 'backlog', label: '待规划', icon: CircleDashed },
  { id: 'queued', label: '待办', icon: Circle },
  { id: 'running', label: '进行中', icon: CircleDot },
  { id: 'review', label: '审核中', icon: ClipboardCheck },
  { id: 'blocked', label: '已阻塞', icon: CircleAlert },
  { id: 'done', label: '已完成', icon: CircleCheck },
] as const
const canceledColumn = { id: 'canceled', label: '已取消', icon: CircleX } as const
const editableStates = [...columns, canceledColumn]
const runStatuses: Record<string, string> = {
  queued: '已排队', running: '执行中', succeeded: '成功', completed: '完成', done: '完成',
  failed: '失败', canceled: '取消', interrupted: '中断',
}
type BoardLane = { id: string; status: WorkStatus; customStageId?: string; projectId?: string }
type CardPlacement = { id?: string; after: boolean }
type BoardMove = { item: WorkItem; lane: BoardLane; placement: CardPlacement }
type BoardUndo = { previous: WorkItem; moved: WorkItem; lane: BoardLane; placement: CardPlacement }
const hasLiveRun = (item: WorkItem) => item.status === 'running' && !!(item.runId || item.workflowRunId)
const noDependencies: readonly string[] = []
const noCustomStages: readonly ProjectCustomStage[] = []
const needsActiveHost = ({ hostId, projectId, assignee }: Pick<WorkDraft, 'hostId' | 'projectId' | 'assignee'>) =>
  !hostId && !projectId && assignee?.kind !== 'agent' && assignee?.kind !== 'squad'

function WorkBoard({ archived, children, storageKey }: PropsWithChildren<{ archived: boolean; storageKey: string }>) {
  const scrollMemory = useWorkScrollMemory(storageKey, 'scrollLeft')
  const gesture = useRef<{ board: HTMLDivElement; pointerId: number; lastX: number; panning: boolean } | undefined>(undefined)
  const dragScroll = useRef({ speed: 0, frame: 0 })
  const stopDragScroll = useCallback(() => {
    cancelAnimationFrame(dragScroll.current.frame)
    dragScroll.current = { speed: 0, frame: 0 }
  }, [])

  const finishPan = useCallback((pointerId?: number) => {
    const drag = gesture.current
    if (!drag || (pointerId !== undefined && pointerId !== drag.pointerId)) return
    gesture.current = undefined
    drag.board.removeAttribute('data-panning')
    if (drag.board.hasPointerCapture(drag.pointerId)) drag.board.releasePointerCapture(drag.pointerId)
  }, [])

  useEffect(() => {
    const onBlur = () => { finishPan(); stopDragScroll() }
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('blur', onBlur)
      onBlur()
    }
  }, [finishPan, stopDragScroll])

  function beginPan(event: PointerEvent<HTMLDivElement>) {
    const board = event.currentTarget
    if (gesture.current || event.pointerType !== 'mouse' || event.button !== 0 || event.ctrlKey || board.scrollWidth <= board.clientWidth) return
    const target = event.target
    if (!(target instanceof Element) || target.closest('.work-card, button, input, select, textarea, label, a, [contenteditable]')) return

    // Let Chromium handle scrollbars, including a lane's vertical scrollbar.
    const scroller = target.closest<HTMLElement>('.work-column-rows') || board
    const bounds = scroller.getBoundingClientRect()
    if (event.clientX >= bounds.left + scroller.clientLeft + scroller.clientWidth ||
        event.clientY >= bounds.top + scroller.clientTop + scroller.clientHeight) return
    try { board.setPointerCapture(event.pointerId) } catch { return }
    gesture.current = { board, pointerId: event.pointerId, lastX: event.clientX, panning: false }
    event.preventDefault()
  }

  function movePan(event: PointerEvent<HTMLDivElement>) {
    const drag = gesture.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (!(event.buttons & 1)) { finishPan(event.pointerId); return }
    const distance = event.clientX - drag.lastX
    if (!drag.panning) {
      if (Math.abs(distance) < 4) return
      drag.panning = true
      drag.board.dataset.panning = 'true'
    }
    drag.board.scrollLeft -= distance
    drag.lastX = event.clientX
  }

  const endPan = (event: PointerEvent<HTMLDivElement>) => finishPan(event.pointerId)
  function scrollDuringDrag(event: DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes(itemMime)) return
    const board = event.currentTarget
    const { left, right } = board.getBoundingClientRect()
    const nearLeft = Math.max(0, 46 - (event.clientX - left))
    const nearRight = Math.max(0, 46 - (right - event.clientX))
    dragScroll.current.speed = Math.max(-18, Math.min(18, (nearRight - nearLeft) * .4))
    if (!dragScroll.current.speed) { stopDragScroll(); return }
    if (dragScroll.current.frame) return
    function scroll() {
      const previous = board.scrollLeft
      board.scrollLeft += dragScroll.current.speed
      if (board.scrollLeft === previous) stopDragScroll()
      else dragScroll.current.frame = requestAnimationFrame(scroll)
    }
    dragScroll.current.frame = requestAnimationFrame(scroll)
  }
  return <div className="work-board" ref={scrollMemory} data-archive={archived} aria-label="任务看板" role="region" tabIndex={0}
    onPointerDown={beginPan} onPointerMove={movePan} onPointerUp={endPan} onPointerCancel={endPan} onLostPointerCapture={endPan}
    onDragOver={scrollDuringDrag} onDropCapture={stopDragScroll} onDragEndCapture={stopDragScroll}
    onDragLeave={event => {
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
      if (event.clientX <= left || event.clientX >= right || event.clientY <= top || event.clientY >= bottom) stopDragScroll()
    }}>
    {children}
  </div>
}
const itemMime = 'application/x-pocket-work'

function WorkState({ item, waitingInput, blocked, inLane = false }: { item: WorkItem; waitingInput: string | undefined; blocked?: boolean; inLane?: boolean }) {
  if (item.tracking === 'unverified') return <span className="work-state state-blocked">执行待核对</span>
  if (item.remoteBoard && item.status === 'queued') return <span className="work-state state-dispatch" title={item.queueReason}>
    {inLane ? 'SSH 队列' : item.queueReason || 'SSH 队列'}</span>
  if (waitingInput) return <span className="work-state state-dispatch" title={waitingInput}>{waitingInput}</span>
  if (item.tracking === 'reconnecting') return <span className="work-state state-dispatch">正在重新连接</span>
  if (blocked && (item.status === 'queued' || item.status === 'claimed')) return <span className="work-state state-blocked">等待依赖</span>
  const pending = item.status === 'queued' && item.dispatchRequestedAt !== undefined
  if (inLane && !pending && item.status !== 'failed') return null
  return <span className={'work-state state-' + (pending ? 'dispatch' : item.status)} title={item.queueReason}>
    {pending ? inLane ? '排队中' : item.queueReason || '等待 Codex' : statuses[item.status]}
  </span>
}

export interface WorkHubLocation {
  view: string
  detailId?: string
  format: WorkFilters['format']
  fullDetail?: boolean
  searchSection?: 'description' | 'acceptance' | 'summary'
}

interface Props {
  hidden?: boolean
  hosts: HostProfile[]
  scope: LocalWorkspace
  team: TeamData
  work: WorkData
  activeHostId: string
  approvalRunIds: Set<string>
  waitingRequestLabels?: ReadonlyMap<string, string>
  workflowOptions?: WorkspaceWorkflow[]
  workflowRuns?: WorkflowRun[]
  location: WorkHubLocation
  onLocationChange: Dispatch<SetStateAction<WorkHubLocation>>
  selectionRevision?: number
  inbox?: WorkInboxModel
  sidebarHidden?: boolean
  notify: (text: string) => void
  onCreateTask: (status: WorkStatus, project?: LocalProject, parentId?: string, customStageId?: string) => void
  onOpenThread: (id: string, hostId: string, directory: string, focus?: RunFocus) => void
  onOpenTaskChat: (item: WorkItem) => void
  onOpenHosts: () => void
  onOpenWorkflow?: (id: string, runId?: string) => void
  onOpenAutomation?: (id: string, runId: string) => void
  onOpenArtifact?: (source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => void
  onOpenDocuments?: (projectId?: string) => void
  onNewProjectChat?: (project: LocalProject) => void
  onDraftPrompt?: (item: WorkItem, text: string) => void
  onPlanWork: (project?: LocalProject, parent?: WorkItem) => void
  onSchedule: (id: string) => void
}

type DetailLanding = 'dependencies' | 'summary' | 'acceptance'

function WorkSidebarSection({ label, expanded, onExpanded, action, children }: PropsWithChildren<{
  label: string; expanded: boolean; onExpanded: (value: boolean) => void; action?: PropsWithChildren['children']
}>) {
  const id = useId()
  return <section className="work-sidebar-section">
    <div className="work-project-heading">
      <button type="button" className="work-sidebar-disclosure" aria-expanded={expanded} aria-controls={id}
        onClick={() => onExpanded(!expanded)}><ChevronRight size={13} />{label}</button>
      {action}
    </div>
    <div id={id} hidden={!expanded}>{children}</div>
  </section>
}

export const WorkHub = memo(function WorkHub({
  hidden, hosts, scope, team, work, activeHostId, approvalRunIds, waitingRequestLabels, sidebarHidden, notify, onCreateTask, onOpenThread, onOpenTaskChat, onOpenHosts, onSchedule,
  workflowOptions = [], workflowRuns = [], location, onLocationChange, selectionRevision, inbox,
  onOpenWorkflow, onOpenAutomation, onOpenArtifact, onOpenDocuments, onNewProjectChat, onDraftPrompt, onPlanWork,
}: Props) {
  const { view: selectedView, detailId, format, fullDetail } = location
  const setSelectedView = (view: string) => onLocationChange((current) => current.view === view ? current : { ...current, view })
  const setFormat = (format: WorkHubLocation['format']) => onLocationChange((current) => current.format === format ? current : { ...current, format })
  const setDetailId = useCallback((detailId?: string) => onLocationChange((current) => current.detailId === detailId ? current :
    { ...current, detailId, searchSection: undefined }), [onLocationChange])
  const [shareBoard, setShareBoard] = useState<LocalProject>()
  const [viewDisplays, setViewDisplays] = useState<Record<string, BoardDisplay>>({})
  const [fieldFilter, setFieldFilter] = useState('')
  const [showStageDirectory, setShowStageDirectory] = useState(false)
  const [workspaceStages, setWorkspaceStages] = useState<ProjectCustomStage[]>([])
  const [stageTemplates, setStageTemplates] = useState<ProjectStageTemplate[]>([])
  const [stageTemplateName, setStageTemplateName] = useState('')
  const [bulkMoveStage, setBulkMoveStage] = useState('')
  const [bulkMoveDirectory, setBulkMoveDirectory] = useState(false)
  const [bulkMoveDefaultAgent, setBulkMoveDefaultAgent] = useState(false)
  const [movePreview, setMovePreview] = useState<{ workspaceId: string; patch: WorkBulkPatch; rows: WorkMoveImpact[] }>()
  const [moveReceipt, setMoveReceipt] = useState<{ workspaceId: string; moved: WorkMoveImpact[] }>()
  const [projectActivity, setProjectActivity] = useState(false)
  const [quotedPassage, setQuotedPassage] = useState<{ text: string }>()
  const descriptionRef = useRef<HTMLDivElement>(null)
  const [organize, setOrganize] = useState<'merge' | 'batch'>()
  const [bulkReceipts, setBulkReceipts] = useState<{ action: string; value: string; rows: { id: string; ok: boolean; error?: string }[] }>()
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const [priorityFilter, setPriorityFilter] = useState('')
  const [assigneeFilter, setAssigneeFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [labelFilter, setLabelFilter] = useState('')
  const [dueFilter, setDueFilter] = useState('')
  const [sort, setSort] = useState<WorkFilters['sort']>('manual')
  const viewKey = 'pocket.work.views.' + scope.id
  const sidebarKey = 'pocket.work.sidebar.' + scope.id
  const inspectorWidthKey = 'pocket.work.inspector.width.' + scope.id
  const workSidebar = useResizableSidebar({
    initial: 192, label: '调整工作侧栏宽度', storageKey: 'pocket.work.sidebar.width.' + scope.id,
    minContentWidth: container => Number.parseFloat(getComputedStyle(container).getPropertyValue('--work-sidebar-reserve')),
  })
  const [sidebarSections, setSidebarSections] = useState(() => loadLocalWork<Partial<Record<'inbox' | 'views' | 'saved' | 'projects', boolean>>>(sidebarKey, {}))
  const [inboxShowAll, setInboxShowAll] = useState(false)
  useEffect(() => { saveLocalWork(sidebarKey, sidebarSections) }, [sidebarKey, sidebarSections])
  const [savedViews, setSavedViews] = useState(() => loadLocalWork<SavedWorkView[]>(viewKey, []))
  const [activeSavedView, setActiveSavedView] = useState('')
  const displayKey = ['pocket.work.display', scope.id, selectedView, activeSavedView].join('.')
  const display = viewDisplays[displayKey] ?? loadLocalWork<BoardDisplay>(displayKey, savedViews.find(({ id }) => id === activeSavedView)?.display || {})
  function setDisplay(next: BoardDisplay) {
    setViewDisplays(previous => ({ ...previous, [displayKey]: next }))
    saveLocalWork(displayKey, next)
  }
  const [columnWidthRevision, setColumnWidthRevision] = useState(0)
  const [saveViewName, setSaveViewName] = useState<string>()
  const [filtersOpen, setFiltersOpen] = useState(false)
  const projectActionsId = useId()
  const boardDisplayId = useId()
  const [bulkMode, setBulkMode] = useState(false)
  const [bulk, setBulk] = useState<Set<string>>(() => new Set())
  const [bulkAction, setBulkAction] = useState('')
  const [bulkValue, setBulkValue] = useState('')
  const [bulkRunning, setBulkRunning] = useState(false)
  const [menu, setMenu] = useState<WorkMenuAnchor>()
  const [purgeIds, setPurgeIds] = useState<string[]>([])
  const lifecycleBusy = useRef(false)
  const [editing, setEditing] = useState<WorkDraft>()
  const [inlineTitle, setInlineTitle] = useState<{ id: string; title: string }>()
  const [batchDrafts, setBatchDrafts] = useState(false)
  const [boardUndo, setBoardUndo] = useState<BoardUndo>()
  const [dispatchDraft, setDispatchDraft] = useState<{ id: string; settings?: WorkExecutionSettings }>()
  const [dependencyQuery, setDependencyQuery] = useState('')
  const [detailHistory, setDetailHistory] = useState<{ id: string; title: string; view: string; scrollTop: number }[]>([])
  const [detailLanding, setDetailLanding] = useState<{ id: string; section?: DetailLanding; scrollTop?: number }>()
  const detailScroll = useRef<HTMLDivElement>(null)
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const restoreFocus = useRef<HTMLElement>(null)
  const discussionDrafts = useRef(new Map<string, DiscussionDraft>())
  useEffect(() => { setDependencyQuery('') }, [editing?.id])
  useEffect(() => {
    setDetailHistory([])
    discussionDrafts.current.clear()
    restoreFocus.current = null
  }, [scope.id])
  const [projectEditor, setProjectEditor] = useState<LocalProject>()
  const [projectMenu, setProjectMenu] = useState<{ project: LocalProject; anchor: MenuAnchor }>()
  const [artifact, setArtifact] = useState<ArtifactSource>()
  const [inspectionId, setInspectionId] = useState<string>()
  const [stageConfirm, setStageConfirm] = useState<{ item: WorkItem; patch: Partial<WorkDraft>; after?: (saved: WorkItem) => void }>()
  const [handoff, setHandoff] = useState<{ agentId: string; note: string; directory?: string }>()
  const [bindChat, setBindChat] = useState(false)
  const [rebindAfterRecovery, setRebindAfterRecovery] = useState<string>()
  const [chatRecovery, setChatRecovery] = useState<{ item: WorkItem; kind: 'host' | 'connection' | 'directory' | 'missing' | 'permission' | 'unknown';
    detail?: string; path?: string }>()
  const diagnosingTaskChat = useRef(false)
  const cardClickTimer = useRef<number | undefined>(undefined)
  const [confirmInterrupted, setConfirmInterrupted] = useState(false)
  const [replanSquad, setReplanSquad] = useState<{ id: string; note: string }>()
  const [workflowTarget, setWorkflowTarget] = useState<string>()
  const dragFeedback = useRef<{ source?: HTMLElement; lane?: HTMLElement; insert?: HTMLElement }>({})
  const [launching, setLaunching] = useState<string>()
  const [planPreview, setPlanPreview] = useState<{ workspaceId: string; requestId: string }>()
  const [planDispatchSummary, setPlanDispatchSummary] = useState<{ workspaceId: string; requestId: string; message: string }>()
  const pendingBoardMoves = useRef(new Set<string>())
  const [pendingPlacements, setPendingPlacements] = useState<BoardMove[]>([])
  const draftBase = useRef<WorkDraft | undefined>(undefined)
  useEffect(() => {
    setMenu(undefined)
    setProjectActivity(false)
    setPurgeIds(previous => previous.length ? [] : previous)
    setBulkMode(false)
    setBulk(previous => previous.size ? new Set() : previous)
    setBulkAction('')
    setPlanPreview(undefined)
  }, [scope.id, selectedView])
  useEffect(() => {
    if (!selectionRevision) return
    setActiveSavedView('')
    setQuery('')
    setStatusFilter('')
    setPriorityFilter('')
    setAssigneeFilter('')
    setLabelFilter('')
    setDueFilter('')
  }, [selectionRevision])
  useEffect(() => {
    setArtifact(undefined)
    setInspectionId(undefined)
    setHandoff(undefined)
    setBindChat(false)
    setConfirmInterrupted(false)
    setWorkflowTarget(undefined)
    setQuotedPassage(undefined)
    setOrganize(undefined)
  }, [detailId])

  const projects = useMemo(() => team.projects.filter(({ workspaceId }) => workspaceId === scope.id), [team.projects, scope.id])
  const projectGroups = useMemo(() => groupedProjects(projects), [projects])
  const agents = useMemo(() => team.agents.filter(({ workspaceId }) => workspaceId === scope.id), [team.agents, scope.id])
  const squads = useMemo(() => team.squads.filter(({ workspaceId }) => workspaceId === scope.id), [team.squads, scope.id])
  const activeHost = hosts.find(({ id }) => id === activeHostId)
  const myId = scope.id + '-owner'
  const myAgents = useMemo(() => new Set(team.agents.filter(({ ownerId }) => ownerId === myId).map(({ id }) => id)), [team.agents, myId])
  const project = projects.find(({ id }) => selectedView === 'project:' + id)
  const projectMap = useMemo(() => new Map(projects.map((item) => [item.id, item])), [projects])
  const agentMap = useMemo(() => new Map(team.agents.map((agent) => [agent.id, agent])), [team.agents])
  const ownerMap = useMemo(() => new Map([...team.members, ...team.agents, ...team.squads].map((item) => [item.id, item.name])), [team.members, team.agents, team.squads])
  const hostName = (id?: string) => hosts.find((entry) => entry.id === id)?.name || id || '默认环境'
  const items = useMemo(() => work.items.filter(({ workspaceId, id }) => workspaceId === scope.id && !deletingIds.has(id)), [work.items, scope.id, deletingIds])
  const archived = useMemo(() => (work.archived || []).filter(({ workspaceId, id }) => workspaceId === scope.id && !deletingIds.has(id)), [work.archived, scope.id, deletingIds])
  const trash = useMemo(() => (work.trash || []).filter(({ workspaceId, id }) => workspaceId === scope.id && !deletingIds.has(id)), [work.trash, scope.id, deletingIds])
  const itemsById = useMemo(() => new Map([...items, ...archived].map((item) => [item.id, item])), [items, archived])
  const allById = useMemo(() => new Map([...itemsById, ...trash.map((item) => [item.id, item] as const)]), [itemsById, trash])
  const dependenciesFor = useMemo(() => {
    const resolved = new WeakMap<WorkItem, readonly string[]>()
    return (item: WorkItem) => {
      if (!item.dependencies?.length) return noDependencies
      const known = resolved.get(item)
      if (known) return known
      const unresolved = unresolvedWorkDependencies(item, itemsById)
      resolved.set(item, unresolved)
      return unresolved
    }
  }, [itemsById])
  const shelf = selectedView === 'archive' || selectedView === 'trash' ? selectedView : undefined
  const shelfItems = shelf === 'trash' ? trash : archived
  const storedDetail = shelf && shelfItems.find(({ id }) => id === detailId)
  const detail = !shelf ? items.find(({ id }) => id === detailId) : undefined
  useEffect(() => {
    if (!rebindAfterRecovery || detail?.id !== rebindAfterRecovery) return
    setBindChat(true)
    setRebindAfterRecovery(undefined)
  }, [detail?.id, rebindAfterRecovery])
  const [acceptanceReview, setAcceptanceReview] = useState<{ id: string; checks: WorkAcceptanceCheck[] }>()
  const checks = acceptanceReview?.id === detail?.id ? acceptanceReview?.checks || [] : []
  useEffect(() => {
    if (!detail?.acceptance || hidden) return
    let current = true
    void pocket.getWorkAcceptanceChecks(detail.id).then(checks => {
      if (current) setAcceptanceReview({ id: detail.id, checks })
    }).catch(error => { if (current) notify(errorText(error)) })
    return () => { current = false }
  }, [detail?.id, detail?.acceptance, detail?.updatedAt, hidden, notify])
  const menuItem = menu && allById.get(menu.id)
  const viewedItem = detail || storedDetail
  useEffect(() => () => window.clearTimeout(cardClickTimer.current), [hidden, scope.id, selectedView])
  const detailProject = projectMap.get(viewedItem?.projectId || '')
  const detailHost = hosts.find(({ id }) => id === (viewedItem?.sessionHostId || viewedItem?.hostId || detailProject?.hostId || 'local'))
  const detailExecution = detail && taskExecution(detail)
  useEffect(() => {
    if (!projectEditor?.id) return
    let current = true
    setStageTemplateName('')
    void pocket.loadWorkStageCatalog(scope.id).then(({ stages }) => { if (current) setWorkspaceStages(stages) })
      .catch((error) => notify(errorText(error)))
    void pocket.listStageTemplates(scope.id).then((items) => { if (current) setStageTemplates(items) })
      .catch((error) => notify(errorText(error)))
    return () => { current = false }
  }, [scope.id, projectEditor?.id])
  const workflow = workflowOptions.find(({ id }) => id === detail?.workflowId)
  const workflowRun = workflowRuns.find(({ id }) => id === detail?.workflowRunId)
  const overview = selectedView === 'overview'
  const showingInbox = selectedView === 'inbox'
  const title = showingInbox ? '待处理箱' : project?.name || views.find(({ id }) => id === selectedView)?.title || '全部任务'
  const labels = useMemo(() => [...new Set(items.flatMap((item) => item.labels))].sort((a, b) => a.localeCompare(b, 'zh-CN')), [items])
  const fields = useMemo(() => [...new Set(items.flatMap((item) => Object.entries(item.customFields || {}).map(([name, value]) => JSON.stringify([name, value]))))], [items])
  const counts = useMemo(() => {
    const value = { running: 0, review: 0 }
    for (const item of items) if (item.status === 'running' || item.status === 'review') value[item.status]++
    return value
  }, [items])
  const filterNow = dueFilter ? Date.now() : 0
  const rows = useMemo(() => {
    const hasQuery = Boolean(query.trim())
    const score = prepareWorkSearch(query)
    const customStage = statusFilter.startsWith('custom:') ? statusFilter.slice(7) : undefined
    return sortWorkItems((shelf ? shelfItems : items).filter((item) => {
      if (shelf) return !hasQuery || score([taskCode(item, scope.taskPrefix), item.legacyTaskCode || '', item.title,
        projectMap.get(item.projectId || '')?.name || '', item.description]) >= 0
      if (selectedView === 'mine') {
        const assignee = item.assignee
        if (!assignee || (assignee.id !== myId && !myAgents.has(assignee.id))) return false
      }
      if (selectedView === 'subscribed' && !item.subscribers.includes(myId)) return false
      if (selectedView === 'running' && item.status !== 'running') return false
      if (selectedView === 'review' && item.status !== 'review') return false
      if (display.includeChildren === false && item.parentId) return false
      if (fieldFilter && !Object.entries(item.customFields || {}).some(([key, value]) => JSON.stringify([key, value]) === fieldFilter)) return false
      if (project && item.projectId !== project.id) return false
      if (priorityFilter && item.priority !== priorityFilter) return false
      if (assigneeFilter && item.assignee?.id !== assigneeFilter) return false
      if (customStage !== undefined && item.customStageId !== customStage) return false
      if (statusFilter && customStage === undefined && (statusFilter === 'failed' ? item.status : boardLane(item, dependenciesFor(item).length > 0)) !== statusFilter) return false
      if (labelFilter && !item.labels.includes(labelFilter)) return false
      if (!dueFilterMatches(item, dueFilter, filterNow)) return false
      return !hasQuery || score([taskCode(item, scope.taskPrefix), item.legacyTaskCode || '', item.title, projectMap.get(item.projectId || '')?.name || '', item.labels.join(' '),
        ownerMap.get(item.assignee?.id || '') || '', item.description, item.summary || '']) >= 0
    }), shelf ? 'recent' : sort)
  }, [query, statusFilter, shelf, shelfItems, items, scope.taskPrefix, projectMap, ownerMap, selectedView, myId, myAgents,
    display.includeChildren, fieldFilter, project, priorityFilter, assigneeFilter, dependenciesFor, labelFilter, dueFilter, filterNow, sort])
  const customStages = project?.customStages || noCustomStages
  const cardsByLane = useMemo(() => {
    const lanes = new Map<string, WorkItem[]>()
    if (shelf || format !== 'board') return lanes
    const stages = new Set(customStages.map(({ id }) => id))
    for (const item of rows) {
      const lane = display.group === 'agent' ? item.assignee?.id || '' : display.group === 'parent' ? item.parentId || ''
        : item.customStageId && stages.has(item.customStageId) ? 'stage:' + item.customStageId : boardLane(item, dependenciesFor(item).length > 0)
      const cards = lanes.get(lane)
      if (cards) cards.push(item)
      else lanes.set(lane, [item])
    }
    return lanes
  }, [shelf, format, customStages, rows, display.group, dependenciesFor])
  const detailPending = detail?.status === 'queued' && detail.dispatchRequestedAt !== undefined
  const detailSquadPlan = detail?.assignee?.kind === 'squad' && detail.squadCoordination?.squadId === detail.assignee.id
    ? detail.squadCoordination : undefined
  const detailRunning = detail?.status === 'running' && (!!detail.runId || workflowRun?.status === 'running')
  const handoffCandidates = detail ? agents.filter(agent => !agent.archivedAt &&
    (!agent.projectId || agent.projectId === detail.projectId) &&
    (detail.assignee?.kind !== 'agent' || detail.assignee.id !== agent.id)) : []
  const currentOwner = detail?.assignee?.kind === 'squad' ? squads.find(squad => squad.id === detail.assignee?.id)?.leadId
    : detail?.assignee?.kind === 'agent' ? detail.assignee.id : !detail?.planRequest ? detailProject?.defaultAgentId : undefined
  const handoffHostId = detail?.hostId || detailProject?.hostId || agentMap.get(currentOwner || '')?.hostId || 'local'
  const handoffAgent = handoffCandidates.find(({ id }) => id === handoff?.agentId)
  const handoffMoves = !!handoffAgent && handoffAgent.hostId !== handoffHostId
  const children = detail ? items.filter(({ parentId }) => parentId === detail.id) : []
  const parent = detail?.parentId ? allById.get(detail.parentId) : undefined
  const dependents = detail ? items.filter((item) => item.dependencies?.includes(detail.id)) : []
  const detailIndex = rows.findIndex(({ id }) => id === detailId)
  const inspected = detail?.attempts?.find(({ id }) => id === inspectionId)
  const detailPlan = detail?.planRequest?.squadId ? undefined : detail?.planRequest || detail?.reuseReceipts?.at(-1)

  useLayoutEffect(() => {
    if (!detailLanding || detailLanding.id !== detailId || !detailScroll.current) return
    const target = detailLanding.section && detailScroll.current.querySelector<HTMLElement>('[data-work-section="' + detailLanding.section + '"]')
    if (target) {
      target.scrollIntoView({ block: 'start' })
      target.focus({ preventScroll: true })
    } else {
      detailScroll.current.scrollTop = detailLanding.scrollTop ?? 0
      detailHeading.current?.focus({ preventScroll: true })
    }
    setDetailLanding(undefined)
  }, [detailId, detailLanding])

  useLayoutEffect(() => {
    const section = location.searchSection
    if (!section || !detailId) return
    const target = detailScroll.current?.querySelector<HTMLElement>('[data-work-section="' + section + '"]')
    if (target) {
      target.scrollIntoView({ block: 'start' })
      target.focus({ preventScroll: true })
    }
  }, [detailId, location.searchSection, selectionRevision])

  useEffect(() => {
    if (hidden || !detailId || editing || projectEditor || handoff || workflowTarget !== undefined || stageConfirm || saveViewName !== undefined || inspectionId) return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('[role="dialog"][aria-modal="true"]')) return
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229 &&
        !(event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) {
        if (artifact) setArtifact(undefined)
        else closeDetail()
      }
      if (event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key) && !(event.target instanceof HTMLElement &&
          event.target.closest('input, textarea, select, [contenteditable]')) && !artifact) {
        const next = rows[detailIndex + (event.key === 'ArrowLeft' ? -1 : 1)]
        if (detailIndex >= 0 && next) { event.preventDefault(); setDetailId(next.id) }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hidden, detailId, artifact, editing, projectEditor, handoff, workflowTarget, stageConfirm, saveViewName, inspectionId, rows, detailIndex, setDetailId])

  function taskNumber(item: WorkItem) { return taskCode(item, scope.taskPrefix) }
  function blocked(item: WorkItem) {
    return dependenciesFor(item).length > 0
  }
  function waitingInput(item: WorkItem) {
    return item.status === 'running' && item.runId && approvalRunIds.has(item.runId)
      ? waitingRequestLabels?.get(item.runId) || '等待操作确认' : undefined
  }

  function createTask(status: WorkStatus = 'queued', customStageId?: string) {
    onCreateTask(status, project, undefined, customStageId)
  }

  function expandSidebar(section: keyof typeof sidebarSections, expanded: boolean) {
    setSidebarSections((previous) => ({ ...previous, [section]: expanded }))
  }

  function showInbox(all = false) {
    setInboxShowAll(all)
    changeView('inbox')
  }

  function taskExecution(item: WorkItem) {
    return currentExecutionChat(item, projectMap.get(item.projectId || '')?.hostId)
  }

  function openTaskThread(item: WorkItem) {
    window.clearTimeout(cardClickTimer.current)
    const target = taskExecution(item)
    if (!target) {
      if (item.status === 'running') setChatRecovery({ item, kind: 'missing' })
      return
    }
    if (!hosts.some(profile => profile.id === target.hostId)) { setChatRecovery({ item, kind: 'host' }); return }
    setChatRecovery(undefined)
    onOpenTaskChat(item)
  }

  async function diagnoseTaskThread(item: WorkItem) {
    if (diagnosingTaskChat.current) return
    const target = taskExecution(item)
    if (!target) { setChatRecovery({ item, kind: 'missing' }); return }
    const host = hosts.find(profile => profile.id === target.hostId)
    if (!host) { setChatRecovery({ item, kind: 'host' }); return }
    diagnosingTaskChat.current = true
    setChatRecovery(undefined)
    const normalizePath = (path: string) => path.replace(/[/\\]+$/, '')
    try {
      const { thread } = await pocket.readThread({ id: target.id, host: host.alias || undefined, limit: 1 })
      if (target.directory && thread.cwd && normalizePath(target.directory) !== normalizePath(thread.cwd)) {
        setChatRecovery({ item, kind: 'directory', path: thread.cwd, detail: target.directory + ' → ' + thread.cwd })
      } else onOpenTaskChat(item)
    } catch (error) {
      const detail = errorText(error)
      const permission = /permission denied|access denied|unauthorized|forbidden|eacces|eperm|无权限|权限不足/i
      let kind: NonNullable<typeof chatRecovery>['kind'] = permission.test(detail) ? 'permission' :
        /POCKET_THREAD_UNAVAILABLE|thread not (?:loaded|found)|no rollout found/i.test(detail) ? 'missing' : 'unknown'
      try {
        const diagnosis = await pocket.diagnoseCodex({ host: host.alias || undefined, cwd: target.directory || undefined })
        const ssh = diagnosis.checks.find(check => check.id === 'ssh' && check.status === 'failed')
        const directory = diagnosis.checks.find(check => check.id === 'directory' && check.status === 'failed')
        if (ssh && !permission.test(ssh.error || '')) kind = 'connection'
        else if (ssh && permission.test(ssh.error || '')) kind = 'permission'
        else if (kind !== 'permission' && !diagnosis.connection.available) kind = 'connection'
        else if (kind !== 'permission' && directory) kind = permission.test(directory.error || '') ? 'permission' : 'directory'
      } catch { if (kind === 'unknown' && host.alias) kind = 'connection' }
      setChatRecovery({ item, kind, detail })
    } finally { diagnosingTaskChat.current = false }
  }

  function latestFollowUpLink(item: WorkItem) {
    const chat = [...(item.sourceChats || [])].reverse().find(entry => entry.followUp)
    const current = taskExecution(item)
    return chat && (chat.sessionId !== current?.id || chat.hostId !== current.hostId) && <button type="button" className="button secondary compact"
      onClick={() => onOpenThread(chat.sessionId, chat.hostId, chat.directory)}><ArrowUpRight size={14} />打开后续讨论</button>
  }

  function closeDetail() {
    setDetailId(undefined)
    setDetailHistory([])
    const trigger = restoreFocus.current
    restoreFocus.current = null
    if (trigger?.isConnected) trigger.focus({ preventScroll: true })
  }

  function visitRelated(id: string) {
    if (!viewedItem || id === viewedItem.id) return
    const entry = { id: viewedItem.id, title: viewedItem.title, view: selectedView, scrollTop: detailScroll.current?.scrollTop ?? 0 }
    setDetailHistory((history) => [...history, entry].slice(-30))
    showDetail(id)
    setDetailLanding({ id })
  }

  function backToRelated() {
    const previous = detailHistory.at(-1)
    if (!previous) return
    setDetailHistory(detailHistory.slice(0, -1))
    setSelectedView(previous.view)
    setDetailId(previous.id)
    setDetailLanding({ id: previous.id, scrollTop: previous.scrollTop })
  }

  function showDetail(id: string) {
    window.clearTimeout(cardClickTimer.current)
    const target = allById.get(id)
    if (target?.trashedAt) setSelectedView('trash')
    else if (target?.archivedAt) setSelectedView('archive')
    else if (shelf) setSelectedView('all')
    setDetailId(id)
    setArtifact(undefined)
    setInspectionId(undefined)
    setHandoff(undefined)
    setWorkflowTarget(undefined)
  }

  function openInboxTarget(target: InboxTarget) {
    setDetailHistory([])
    if (target.type === 'chat') {
      const host = hosts.find(({ id }) => id === target.hostId)
      if (host) onOpenThread(target.id, target.hostId, target.directory || host.cwd || '')
      else if (target.workId && allById.has(target.workId)) showDetail(target.workId)
      else notify('关联会话的执行环境已移除。')
    } else if (target.type === 'work' || target.type === 'review') {
      const item = allById.get(target.id)
      if (!item) {
        notify('找不到关联任务。')
        return
      }
      const chat = target.type === 'review' ? currentExecutionChat(item, projectMap.get(item.projectId || '')?.hostId) : undefined
      if (chat) void openTaskThread(item)
      else showDetail(item.id)
    }
    else if (target.type === 'workflow') onOpenWorkflow?.(target.id, target.runId)
    else onOpenAutomation?.(target.id, target.runId)
  }

  function changeView(id: string) {
    setDetailHistory([])
    setSelectedView(id)
    setActiveSavedView('')
    if (shelf || id === 'archive' || id === 'trash') setQuery('')
    if (shelf || id === 'archive' || id === 'trash' || id === 'inbox') { setDetailId(undefined); setArtifact(undefined) }
  }

  function applySaved(view: SavedWorkView) {
    changeView(view.view)
    setActiveSavedView(view.id)
    setFormat(view.format)
    setQuery(view.query)
    setPriorityFilter(view.priority)
    setAssigneeFilter(view.assignee)
    setStatusFilter(view.status)
    setLabelFilter(view.label)
    setDueFilter(view.due)
    setSort(view.sort)
    setFieldFilter(view.field || '')
  }

  function saveView(name: string) {
    const current = savedViews.find((row) => row.id === activeSavedView && row.name === name)
    const id = current?.id || crypto.randomUUID()
    const next: SavedWorkView[] = [...savedViews.filter((row) => row.id !== id), {
      id, name, view: selectedView, format, query, priority: priorityFilter, assignee: assigneeFilter,
      status: statusFilter, label: labelFilter, due: dueFilter, sort, display, field: fieldFilter,
    }]
    setSavedViews(next)
    saveLocalWork(viewKey, next)
    setActiveSavedView(id)
    setSaveViewName(undefined)
  }

  function removeSavedView() {
    const next = savedViews.filter(({ id }) => id !== activeSavedView)
    setSavedViews(next)
    saveLocalWork(viewKey, next)
    setActiveSavedView('')
  }

  function clickTask(item: WorkItem, event: MouseEvent<HTMLButtonElement>) {
    window.clearTimeout(cardClickTimer.current)
    if (event.detail > 1) return
    const trigger = event.currentTarget
    const keyboard = event.detail === 0
    const show = () => {
      if (!trigger.isConnected) return
      restoreFocus.current = trigger
      setDetailHistory([])
      showDetail(item.id)
      if (keyboard) setDetailLanding({ id: item.id })
    }
    // Opening the inspector for the first click can cover the card before the second click lands.
    if (!keyboard && (!viewedItem || fullDetail) && taskExecution(item)) cardClickTimer.current = window.setTimeout(show, 500)
    else show()
  }

  function createProject() {
    const host = activeHost ?? hosts[0]
    if (!host) { notify('请先设置项目执行环境。'); return }
    setProjectEditor({ id: crypto.randomUUID(), workspaceId: scope.id, name: '', description: '',
      hostId: host.id, directory: host.cwd, color: '#887bc4' })
  }

  function revealProject(id: string) {
    void pocket.revealProject(id).catch((error) => notify(errorText(error)))
  }

  function exportProject(id: string) {
    void pocket.exportProject(id).catch((error) => notify(errorText(error)))
  }

  async function perform(item: WorkItem, action: () => Promise<unknown>) {
    if (launching) return false
    setLaunching(item.id)
    try {
      await action()
      return true
    } catch (error) { notify(errorText(error)); return false }
    finally { setLaunching(undefined) }
  }

  async function change(item: WorkItem, patch: Partial<WorkDraft>) {
    try { return await pocket.saveWorkItem({ id: item.id, workspaceId: item.workspaceId, ...patch }) }
    catch (error) { notify(errorText(error)) }
  }

  function stageRule(item: WorkItem, status?: WorkStatus) {
    return status ? projectMap.get(item.projectId || '')?.stageHandoffs?.[status as WorkStage] : undefined
  }

  function transition(item: WorkItem, patch: Partial<WorkDraft>, after?: (saved: WorkItem) => void) {
    if ((patch.status !== item.status || patch.customStageId && patch.customStageId !== item.customStageId) && stageRule(item, patch.status)?.autoDispatch) {
      setStageConfirm({ item, patch, after })
    } else void change(item, patch).then((saved) => { if (saved) after?.(saved) })
  }

  function withExecutionHost(draft: WorkDraft) {
    if (!needsActiveHost(draft)) return draft
    if (!activeHost) throw new Error('请为任务选择执行环境。')
    return { ...draft, hostId: activeHost.id }
  }

  function executionScope(item: WorkDraft) {
    const project = projectMap.get(item.projectId || '')
    const legacyPlanner = item.planRequest?.agentId && !item.planRequest.separateWorkers && !item.planAssigneeConfirmed &&
      item.assignee?.kind === 'agent' && item.assignee.id === item.planRequest.agentId
    const agentId = legacyPlanner ? undefined : item.assignee?.kind === 'agent' ? item.assignee.id
      : !item.assignee && !item.planRequest ? project?.defaultAgentId : undefined
    const agent = agentId ? agentMap.get(agentId) : undefined
    const host = hosts.find(({ id }) => id === (item.hostId || project?.hostId || agent?.hostId || activeHost?.id))
    return { host, agent, cwd: item.directory || project?.directory || agent?.directory || host?.cwd }
  }

  async function dispatch(item: WorkItem, settings?: WorkExecutionSettings) {
    if (item.status === 'queued' && item.dispatchRequestedAt !== undefined) return false
    const { id, title, workspaceId, hostId, projectId, assignee } = item
    return perform(item, () => pocket.enqueueWorkItem({ ...withExecutionHost({ id, title, workspaceId, hostId, projectId, assignee }),
      ...(settings && { executionSettings: settings }), dispatchToRunning: true }))
  }

  async function withdraw(id: string) {
    try { await pocket.withdrawWorkItem(id) }
    catch (error) { notify(errorText(error)) }
  }

  function laneContains(lane: BoardLane, item: WorkItem) {
    if (lane.projectId && item.projectId !== lane.projectId) return false
    if (lane.customStageId) return item.customStageId === lane.customStageId
    const inCustomLane = lane.projectId && projectMap.get(lane.projectId)?.customStages?.some(stage => stage.id === item.customStageId)
    return !inCustomLane && boardLane(item, blocked(item)) === lane.status
  }

  async function placeCard(item: WorkItem, lane: BoardLane, placement: CardPlacement) {
    if (!laneContains(lane, item)) return
    const laneItems = items.filter(candidate => candidate.id !== item.id && laneContains(lane, candidate))
    const order = sortWorkItems([...laneItems, item], 'manual').map(card => card.id)
    const target = placement.id && order.includes(placement.id) ? placement.id : undefined
    const ids = reorderWorkLane(order, item.id, target, placement.after)
    if (!ids || ids.every((id, index) => id === order[index])) return false
    try { await pocket.reorderWorkItems({ ids }); return true }
    catch (error) { notify(errorText(error)) }
  }

  useEffect(() => {
    if (!pendingPlacements.length) return
    const settled = pendingPlacements.filter(move => {
      const current = work.items.find(candidate => candidate.id === move.item.id)
      return move.item.workspaceId !== scope.id || !current || current.status === 'running' ||
        current.updatedAt >= move.item.updatedAt && current.dispatchRequestedAt !== move.item.dispatchRequestedAt
    })
    if (!settled.length) return
    setPendingPlacements(previous => previous.filter(move => !settled.includes(move)))
    for (const move of settled) {
      if (move.item.workspaceId !== scope.id) continue
      const current = work.items.find(candidate => candidate.id === move.item.id)
      if (current?.status === 'running') void placeCard(current, move.lane, move.placement)
    }
  }, [pendingPlacements, work.items, scope.id])

  async function dispatchFromBoard(item: WorkItem, lane: BoardLane, placement: CardPlacement) {
    if (pendingBoardMoves.current.has(item.id)) return
    pendingBoardMoves.current.add(item.id)
    try {
      const { id, title, workspaceId, hostId, projectId, assignee } = item
      const saved = await pocket.enqueueWorkItem({ ...withExecutionHost({ id, title, workspaceId, hostId, projectId, assignee }),
        customStageId: lane.customStageId, dispatchToRunning: true })
      rememberBoardMove(item, saved, lane)
      if (sort === 'manual' && saved.dispatchRequestedAt !== undefined) {
        setPendingPlacements(previous => [...previous.filter(move => move.item.id !== saved.id), { item: saved, lane, placement }])
      }
    } catch (error) { notify(errorText(error)) }
    finally { pendingBoardMoves.current.delete(item.id) }
  }

  function rememberBoardMove(previous: WorkItem, moved: WorkItem, destination: BoardLane) {
    const lane = { ...destination, status: boardLane(previous, blocked(previous)), customStageId: previous.customStageId }
    const ordered = sortWorkItems(items.filter(candidate => laneContains(lane, candidate)), 'manual')
    const index = ordered.findIndex(({ id }) => id === previous.id)
    const preceding = ordered[index - 1]
    setBoardUndo({ previous, moved, lane, placement: { id: preceding?.id || ordered[index + 1]?.id, after: !!preceding } })
  }

  async function undoBoardMove(move: BoardUndo) {
    const current = itemsById.get(move.moved.id)
    if (!current || current.workspaceId !== scope.id) return
    if (move.previous === move.moved && laneContains(move.lane, current)) {
      await placeCard(current, move.lane, move.placement)
      setBoardUndo(undefined)
      return
    }
    if (hasLiveRun(current) || move.moved.dispatchRequestedAt && current.dispatchRequestedAt !== move.moved.dispatchRequestedAt) {
      showDetail(current.id)
      notify('任务已离开本次队列。可在任务详情查看当前执行和会话。')
      return
    }
    if (current.status !== move.moved.status || current.customStageId !== move.moved.customStageId) {
      setBoardUndo(undefined)
      return
    }
    setLaunching(current.id)
    try {
      const status = hasLiveRun(move.previous) ? 'queued' : move.previous.status
      const sameMovedOwner = current.assignee?.kind === move.moved.assignee?.kind && current.assignee?.id === move.moved.assignee?.id
      const saved = await pocket.saveWorkItem({ id: current.id, workspaceId: current.workspaceId, status,
        customStageId: hasLiveRun(move.previous) ? undefined : move.previous.customStageId,
        ...(sameMovedOwner && { assignee: move.previous.assignee }),
        undoBoardState: { status: move.moved.status, customStageId: move.moved.customStageId, revision: move.moved.stageRevision },
        undoDispatchAt: move.moved.dispatchRequestedAt, confirmStageDispatch: false })
      if (sort === 'manual') await placeCard(saved, { ...move.lane, status: hasLiveRun(move.previous) ? 'queued' : move.lane.status }, move.placement)
      setPendingPlacements(previous => previous.filter(({ item }) => item.id !== current.id))
      setBoardUndo(undefined)
    } catch (error) { notify(errorText(error)); if (move.moved.dispatchRequestedAt) showDetail(current.id) }
    finally { setLaunching(undefined) }
  }

  function moveCard(item: WorkItem, lane: BoardLane, placement: CardPlacement) {
    if (laneContains(lane, item)) {
      if (sort === 'manual') void placeCard(item, lane, placement).then(moved => { if (moved) rememberBoardMove(item, item, lane) })
      return
    }
    if (hasLiveRun(item)) {
      if (!item.runId || launching) return
      setLaunching(item.id)
      void change(item, { status: lane.status, customStageId: lane.customStageId, expectedRunId: item.runId,
        restartAfterStop: lane.status === 'running' }).then(saved => {
        if (!saved) return
        rememberBoardMove(item, saved, lane)
        if (sort !== 'manual') return
        if (lane.status === 'running' && saved.dispatchRequestedAt !== undefined) {
          setPendingPlacements(previous => [...previous.filter(move => move.item.id !== saved.id), { item: saved, lane, placement }])
        } else void placeCard(saved, lane, placement)
      }).finally(() => setLaunching(undefined))
      return
    }
    if (lane.status === 'running') {
      void dispatchFromBoard(item, lane, placement)
      return
    }
    transition(item, { status: lane.status, customStageId: lane.customStageId }, saved => {
      rememberBoardMove(item, saved, lane)
      if (sort === 'manual') void placeCard(saved, lane, placement)
    })
  }

  function placementAt(event: DragEvent<HTMLElement>): CardPlacement & { card?: HTMLElement } {
    const card = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-work-card-id]') : null
    if (!card || !event.currentTarget.contains(card) || sort !== 'manual') return { after: false }
    const bounds = card.getBoundingClientRect()
    return { card, id: card.dataset.workCardId, after: event.clientY > bounds.top + bounds.height / 2 }
  }

  function clearDropFeedback() {
    const feedback = dragFeedback.current
    feedback.lane?.classList.remove('work-drop-target')
    feedback.insert?.removeAttribute('data-insert')
    feedback.lane = undefined
    feedback.insert = undefined
  }

  function endCardDrag() {
    clearDropFeedback()
    dragFeedback.current.source?.classList.remove('is-dragging')
    dragFeedback.current.source = undefined
  }

  function hoverLane(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes(itemMime)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const feedback = dragFeedback.current
    const lane = event.currentTarget
    if (lane !== feedback.lane) {
      clearDropFeedback()
      lane.classList.add('work-drop-target')
      feedback.lane = lane
    }
    const { card, after } = placementAt(event)
    const target = card !== feedback.source ? card : undefined
    if (feedback.insert !== target) {
      feedback.insert?.removeAttribute('data-insert')
      feedback.insert = target
    }
    const position = after ? 'after' : 'before'
    if (target && target.dataset.insert !== position) target.dataset.insert = position
  }

  function leaveLane(event: DragEvent<HTMLElement>) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
    if (dragFeedback.current.lane === event.currentTarget) clearDropFeedback()
  }

  function drop(event: DragEvent<HTMLElement>, lane: BoardLane) {
    if (!event.dataTransfer.types.includes(itemMime)) return
    event.preventDefault()
    event.stopPropagation()
    const source = event.dataTransfer.getData(itemMime)
    const item = items.find(({ id }) => id === source)
    const placement = placementAt(event)
    endCardDrag()
    if (item && placement.id !== item.id) moveCard(item, lane, placement)
  }

  function toggleBulk(id: string) {
    setBulk((before) => {
      const next = new Set(before)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function manageCards(action: WorkLifecycleAction, ids: string[]) {
    if (!ids.length) return
    if (action === 'purge') {
      setPurgeIds([])
      setDeletingIds((previous) => new Set([...previous, ...ids]))
      if (detailId && ids.includes(detailId)) setDetailId(undefined)
      setBulk((previous) => new Set([...previous].filter((id) => !ids.includes(id))))
      try {
        const { results = [] } = await pocket.manageWorkItems({ workspaceId: scope.id, ids, action, direct: true })
        const failures = results.filter(({ ok }) => !ok)
        if (failures.length) {
          const restore = new Set(failures.map(({ id }) => id))
          setDeletingIds((previous) => new Set([...previous].filter((id) => !restore.has(id))))
          notify(`永久删除 ${ids.length - failures.length} 项，${failures.length} 项失败并恢复显示。 ${failures[0].error || ''}`)
        }
      } catch (error) {
        setDeletingIds((previous) => new Set([...previous].filter((id) => !ids.includes(id))))
        notify('永久删除失败，任务已恢复显示。' + errorText(error))
      }
      return
    }
    if (lifecycleBusy.current) return
    lifecycleBusy.current = true
    setBulkRunning(true)
    try {
      await pocket.manageWorkItems({ workspaceId: scope.id, ids, action, from: action === 'restore' ? shelf : undefined })
      if (detailId && ids.includes(detailId)) setDetailId(undefined)
      setBulk(new Set())
      setPurgeIds([])
    } catch (error) { notify(errorText(error)) }
    finally { lifecycleBusy.current = false; setBulkRunning(false) }
  }

  function requestAction(action: WorkLifecycleAction, ids: string[]) {
    if (action === 'purge') setPurgeIds(ids)
    else void manageCards(action, ids)
  }

  async function duplicateTask(item: WorkItem) {
    const { workspaceId, description, assignee, workerRole, projectId, directory, hostId, acceptance, reviewRequired, priority,
      labels, parentId, dependencies, allowCanceledDependencies, isolate, dueAt, workflowId, executionSettings } = item
    try {
      if ([...(dependencies || []), ...(parentId ? [parentId] : [])].some((id) => !itemsById.has(id))) {
        throw new Error('请先恢复或解除已删除的关联任务，再创建副本。')
      }
      const suffix = '（副本）'
      const copy = await pocket.saveWorkItem({ workspaceId, title: item.title.slice(0, 180 - suffix.length) + suffix, status: 'backlog',
        description, assignee, workerRole, projectId, directory, hostId, acceptance, reviewRequired, priority, labels, parentId,
        dependencies, allowCanceledDependencies, isolate, dueAt, workflowId, executionSettings })
      setDetailId(copy.id)
    } catch (error) { notify(errorText(error)) }
  }

  function showMenu(item: WorkItem, event: MouseEvent<HTMLElement>, trigger = event.currentTarget) {
    event.preventDefault()
    event.stopPropagation()
    const box = trigger.getBoundingClientRect()
    const pointer = event.type === 'contextmenu' && (event.clientX !== 0 || event.clientY !== 0)
    setMenu({ id: item.id, x: pointer ? event.clientX : box.left, y: pointer ? event.clientY : box.bottom + 4, trigger })
  }

  function menuButton(item: WorkItem, className = '') {
    return <button className={'icon-button work-actions-trigger ' + className} type="button" title="更多任务操作"
      aria-label={taskNumber(item) + ' 更多操作'} aria-haspopup="menu" aria-expanded={menu?.id === item.id}
      onClick={(event) => showMenu(item, event)}><Ellipsis size={16} /></button>
  }

  function chooseAction(action: WorkMenuAction) {
    if (!menuItem) return
    const item = menuItem
    setMenu(undefined)
    switch (action) {
      case 'detail': showDetail(item.id); break
      case 'thread': openTaskThread(item); break
      case 'diagnose-thread': void diagnoseTaskThread(item); break
      case 'edit': showDetail(item.id); draftBase.current = item; setEditing(item); break
      case 'duplicate': void duplicateTask(item); break
      case 'identifier':
        void pocket.copyText(taskNumber(item)).catch((error) => notify(errorText(error)))
        break
      default: requestAction(action, [item.id])
    }
  }

  async function applyBulk(ids = selectedIds, action = bulkAction, value = bulkValue) {
    if (!ids.length || !action || bulkRunning) return
    if (['archive', 'trash', 'restore', 'purge'].includes(action)) {
      requestAction(action as WorkLifecycleAction, ids)
      return
    }
    const patch: Partial<WorkDraft> = {}
    const labelValues = value.split(/[,，]/).map((entry) => entry.trim()).filter(Boolean)
    if (action === 'status') { patch.status = value as WorkStatus; patch.customStageId = undefined }
    if (action === 'priority') patch.priority = value as WorkPriority
    if (action === 'projectId') {
      patch.projectId = value || undefined
      const target = projectMap.get(value)
      if (target && bulkMoveDirectory) { patch.hostId = target.hostId; patch.directory = target.directory }
      if (bulkMoveDefaultAgent) patch.assignee = undefined
      if (bulkMoveStage.startsWith('custom:')) patch.customStageId = bulkMoveStage.slice(7)
      else if (bulkMoveStage) patch.status = bulkMoveStage as WorkStatus
      setBulkRunning(true)
      try { setMovePreview({ workspaceId: scope.id, patch, rows: await pocket.previewWorkMoves({ workspaceId: scope.id, ids, patch }) }) }
      catch (error) { notify(errorText(error)) }
      finally { setBulkRunning(false) }
      return
    }
    if (action === 'dueAt') patch.dueAt = taskDueAt(value)
    if (action === 'labels') patch.labels = labelValues
    if (action === 'assignee') {
      const assignee = assigneeOptions.find((row) => row.id === value)
      patch.assignee = assignee ? { kind: assignee.kind, id: assignee.id } : undefined
    }
    setBulkRunning(true)
    try {
      const { results = [] } = await pocket.updateWorkItems({ ids, patch, workspaceId: scope.id, perItem: true,
        addLabels: action === 'addLabels' ? labelValues : undefined, removeLabels: action === 'removeLabels' ? labelValues : undefined })
      const failures = results.filter(({ ok }) => !ok)
      setBulkReceipts(failures.length ? { rows: failures, action, value } : undefined)
      setBulk(new Set(failures.map(({ id }) => id)))
    } catch (error) { notify(errorText(error)) }
    finally { setBulkRunning(false) }
  }

  async function confirmProjectMove() {
    if (!movePreview || movePreview.workspaceId !== scope.id || bulkRunning) return
    const candidates = movePreview.rows.filter(row => !row.error && row.updatedAt !== undefined)
    if (!candidates.length) return
    const expected = Object.fromEntries(candidates.map(row => [row.id, row.updatedAt!]))
    setBulkRunning(true)
    try {
      const { results = [] } = await pocket.updateWorkItems({ ids: candidates.map(({ id }) => id), patch: movePreview.patch,
        workspaceId: scope.id, expected, perItem: true })
      const successes = new Set(results.filter(({ ok }) => ok).map(({ id }) => id))
      const failures = [...results.filter(({ ok }) => !ok), ...movePreview.rows.filter(row => !!row.error).map(row => ({ id: row.id, ok: false, error: row.error }))]
      setMoveReceipt({ workspaceId: scope.id, moved: candidates.filter(({ id }) => successes.has(id)) })
      setBulkReceipts(failures.length ? { rows: failures, action: 'projectId', value: movePreview.patch.projectId || '' } : undefined)
      setBulk(new Set(failures.map(({ id }) => id)))
      setMovePreview(undefined)
    } catch (error) { notify(errorText(error)) }
    finally { setBulkRunning(false) }
  }

  function selectionButton(item: WorkItem) {
    return bulkMode && <label className="work-select-item"><input type="checkbox" aria-label={'选择 ' + taskNumber(item)}
      checked={bulk.has(item.id)} onChange={() => toggleBulk(item.id)} onClick={(event) => event.stopPropagation()} /></label>
  }

  function assigneeIcon(item: WorkItem, size: number) {
    const assignee = item.assignee
    if (assignee?.kind === 'agent') return <AgentAvatar identity={assignee.id} icon={agentMap.get(assignee.id)?.icon} size={size} />
    if (assignee?.kind === 'squad') return <UsersRound size={size} aria-hidden="true" />
    return <UserRound size={size} aria-hidden="true" />
  }

  function cardAssignee(item: WorkItem, owner: string) {
    const id = item.assignee?.id || ''
    const canAssign = (!item.remoteBoard || hasLiveRun(item)) && !item.archivedAt && !item.trashedAt && !item.workflowRunId
    const content = <>{assigneeIcon(item, 16)}<span>{owner}</span></>
    if (!canAssign) return <span className="work-card-context" title={owner}>{content}</span>
    const label = hasLiveRun(item) ? '停止本轮并更换执行者' : '更换执行者'
    return <label className="work-card-context work-card-picker" title={label + ' · ' + owner}>
      {content}
      <select value={id} disabled={!!launching} aria-label={taskNumber(item) + ' ' + label + ' · ' + owner}
        onChange={(event) => {
          const selected = assigneeOptions.find((row) => row.id === event.target.value)
          const assignee = selected ? { kind: selected.kind, id: selected.id } : undefined
          void perform(item, () => pocket.saveWorkItem({ id: item.id, workspaceId: item.workspaceId, assignee,
            expectedRunId: hasLiveRun(item) ? item.runId : undefined }))
        }}>
        <option value="">默认 Codex</option>
        {id && !assigneeOptions.some((row) => row.id === id) && <option value={id} disabled>{owner}</option>}
        {assigneeOptions.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select>
    </label>
  }

  function cardTitle(item: WorkItem) {
    if (inlineTitle?.id === item.id) return <form className="work-card-inline-title" onSubmit={async event => {
      event.preventDefault()
      const title = inlineTitle.title.trim()
      if (!title || launching) return
      if (title === item.title || await perform(item, () => pocket.saveWorkItem({ id: item.id, workspaceId: item.workspaceId, title }))) setInlineTitle(undefined)
    }}><input autoFocus required value={inlineTitle.title} maxLength={180} disabled={!!launching}
      aria-label={'编辑任务名称 ' + taskNumber(item)} onChange={event => setInlineTitle({ id: item.id, title: event.target.value })}
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setInlineTitle(undefined) } }} /></form>
    if (item.remoteBoard || item.archivedAt || item.trashedAt || bulkMode) return <strong>{item.title}</strong>
    return <div className="work-card-title"><strong>{item.title}</strong><button type="button" className="icon-button"
      aria-label={'编辑任务名称 ' + taskNumber(item)} title="编辑任务名称" onClick={() => setInlineTitle({ id: item.id, title: item.title })}><Pencil size={12} /></button></div>
  }

  function cardPriority(item: WorkItem) {
    const label = '更改优先级 · ' + priorities[item.priority]
    const icon = <WorkPriorityIcon priority={item.priority} />
    if (item.remoteBoard || item.archivedAt || item.trashedAt) return icon
    return <label className="work-card-picker work-card-priority" title={label}>
      {icon}
      <select value={item.priority} disabled={!!launching} aria-label={taskNumber(item) + ' ' + label}
        onChange={(event) => {
          const priority = event.target.value as WorkPriority
          void perform(item, () => pocket.saveWorkItem({ id: item.id, workspaceId: item.workspaceId, priority }))
        }}>
        {Object.entries(priorities).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
    </label>
  }

  function showCard(item: WorkItem) {
    const show = cardsShow
    const projectName = show('project') && !project && item.projectId ? projectMap.get(item.projectId)?.name : undefined
    const owner = show('assignee') && (item.assignee ? ownerMap.get(item.assignee.id) || '成员' : item.workerRole || '默认 Codex')
    const dependencies = dependenciesFor(item)
    const namedDependencies = dependencies.map(id => allById.get(id)).filter((dependency): dependency is WorkItem => !!dependency).slice(0, 3)
    const otherDependencies = dependencies.length - namedDependencies.length
    const queued = item.status === 'queued' && item.dispatchRequestedAt !== undefined
    const dependencyTitles = dependencies.map((id) => allById.get(id)?.title || id)
    const execution = taskExecution(item)
    const cardTooltip = [
      execution && '双击打开执行会话',
      dependencyTitles.length > 0 && '等待 ' + dependencyTitles.join('、'),
      queued && item.queueReason,
      show('labels') && item.labels.length > 2 && item.labels.join('、'),
    ].filter(Boolean).join('\n')
    const overdue = item.dueAt && item.dueAt < Date.now() && item.status !== 'done' && item.status !== 'canceled'
    return <article key={item.id} data-open={detailId === item.id} data-selected={bulk.has(item.id)}
      data-work-card-id={item.id} data-density={display.density}
      onContextMenu={(event) => showMenu(item, event, event.currentTarget.querySelector<HTMLButtonElement>('.work-actions-trigger') || event.currentTarget)}
      className="work-card" draggable={!display.group && !bulkMode && inlineTitle?.id !== item.id}
      onDragStart={(event) => {
        window.clearTimeout(cardClickTimer.current)
        if (event.target instanceof Element && event.target.closest('.work-card-picker, .work-card-dependencies, .work-card-title button')) {
          event.preventDefault()
          return
        }
        event.dataTransfer.setData(itemMime, item.id)
        event.dataTransfer.effectAllowed = 'move'
        endCardDrag()
        dragFeedback.current.source = event.currentTarget
        event.currentTarget.classList.add('is-dragging')
      }} onDragEnd={endCardDrag}>
      {selectionButton(item)}
      <button type="button" className="work-card-open" aria-label={taskNumber(item) + ' ' + item.title}
        title={cardTooltip || undefined}
        onClick={(event) => clickTask(item, event)} onDoubleClick={() => openTaskThread(item)} />
      <div className="work-card-main">
        <span className="work-card-meta"><span className="work-card-id">{show('priority') && cardPriority(item)}{show('identifier') && taskNumber(item)}</span>
          <WorkState item={item} waitingInput={waitingInput(item)} blocked={blocked(item)} inLane />
        </span>
        {cardTitle(item)}
        {dependencies.length > 0 && <div className="work-card-dependency-links">{namedDependencies.map(dependency => <button className="work-card-note work-card-dependencies" type="button"
          key={dependency.id} onClick={() => { restoreFocus.current = null; showDetail(dependency.id); setDetailHistory([{ id: item.id, title: item.title, view: selectedView, scrollTop: 0 }]) }}
          title={dependency.title}>{taskNumber(dependency)} · {dependency.trashedAt ? '在回收站' : statuses[dependency.status]}</button>)}
        {otherDependencies > 0 && <button type="button" className="work-card-note work-card-dependencies"
          aria-label={'查看前置依赖 ' + taskNumber(item)} title={'等待 ' + dependencyTitles.join('、')}
          onClick={(event) => {
            restoreFocus.current = event.currentTarget
            setDetailHistory([])
            showDetail(item.id)
            setDetailLanding({ id: item.id, section: 'dependencies' })
          }}>
          +{otherDependencies} 项未满足依赖
        </button>}</div>}
        {show('activity') && <small className="work-card-note">{workDate(item.updatedAt, true)}</small>}
        {queued && item.queueReason && <small className="work-card-note">{item.queueReason}</small>}
        {(projectName || owner || show('due') && item.dueAt || show('labels') && item.labels.length > 0) &&
          <span className="work-card-footer">
            {projectName && <span className="work-card-context" title={projectName}><Folder size={11} /><span>{projectName}</span></span>}
            {owner && cardAssignee(item, owner)}
            {show('due') && !!item.dueAt && <span className={overdue ? 'work-overdue' : undefined}><CalendarDays size={11} />{workDate(item.dueAt)}</span>}
            {show('labels') && item.labels.slice(0, 2).map((label) => <span key={label} className="work-card-tag" title={label}>{label}</span>)}
            {show('labels') && item.labels.length > 2 && <span className="work-card-tag" title={item.labels.join('、')}>+{item.labels.length - 2}</span>}
          </span>}
      </div>
      {execution && <button type="button" className="icon-button work-card-chat" title="打开执行会话" aria-label={`打开执行会话 ${taskNumber(item)}`}
        onClick={() => openTaskThread(item)}><ArrowUpRight size={15} /></button>}
      {menuButton(item, 'work-card-menu')}
    </article>
  }

  function changesActiveExecution(draft: WorkDraft, base?: WorkDraft) {
    return !!base && (draft.assignee?.kind !== base.assignee?.kind || draft.assignee?.id !== base.assignee?.id ||
      draft.status !== base.status || draft.customStageId !== base.customStageId || draft.projectId !== base.projectId ||
      draft.hostId !== base.hostId || draft.directory !== base.directory || draft.isolate !== base.isolate || draft.workerRole !== base.workerRole)
  }

  async function saveTask() {
    if (!editing?.id || !draftBase.current || launching) return
    const base = draftBase.current
    const fields = Object.fromEntries(Object.entries(editing).filter(([key, value]) => base[key as keyof WorkDraft] !== value))
    const latest = itemsById.get(editing.id)
    const expectedRunId = latest && hasLiveRun(latest) && (changesActiveExecution(editing, base) || latest.remoteBoard && Object.keys(fields).length > 0) ? latest.runId : undefined
    if (expectedRunId && expectedRunId !== base.runId) { notify('任务开始了新的执行，请重新打开任务编辑。'); return }
    const patch = { ...fields, expectedRunId, id: editing.id, workspaceId: editing.workspaceId, title: editing.title === base.title ? latest?.title || editing.title : editing.title }
    if (latest && editing.status !== base.status && projectMap.get(editing.projectId || '')?.stageHandoffs?.[editing.status as WorkStage]?.autoDispatch) {
      setStageConfirm({ item: latest, patch, after: () => { setEditing(undefined); setDetailId(latest.id) } })
      return
    }
    setLaunching(editing.id)
    try {
      const item = await pocket.saveWorkItem(patch)
      setEditing(undefined)
      setDetailId(item.id)
    } catch (error) { notify(errorText(error)) }
    finally { setLaunching(undefined) }
  }

  function linkedTask(id: string, reason?: string) {
    const linked = allById.get(id)
    return linked ? <button key={id} type="button" className="work-linked-task" onClick={() => visitRelated(id)}>
      <small>{taskNumber(linked)}</small><span>{linked.title}</span>
      {reason && <small className="work-dependency-reason">{reason}</small>}
      {linked.trashedAt || linked.archivedAt ? <small>{linked.trashedAt ? '回收站' : '已归档'}</small> : <WorkState item={linked} waitingInput={waitingInput(linked)} blocked={blocked(linked)} />}<ChevronRight size={14} />
    </button> : <p key={id} className="work-missing-link">{reason || '此任务当前无法读取。'}</p>
  }

  const dueOptions = [['overdue', '已逾期'], ['week', '未来七天'], ['none', '无截止日期']] as const
  const assigneeOptions = [
    ...agents.filter(row => !row.archivedAt).map((row) => ({ ...row, kind: 'agent' as const })),
    ...squads.map((row) => ({ ...row, kind: 'squad' as const })),
  ]
  const customColumns = customStages.map(({ id, name, color, status }) => ({ id, label: name, color, status }))
  const cardsShow = (field: keyof typeof cardFields) => (display.fields || defaultCardFields).includes(field)
  const activeFilters = [
    { value: statusFilter, label: statusFilter.startsWith('custom:') ? customStages.find(({ id }) => 'custom:' + id === statusFilter)?.name : statuses[statusFilter as WorkStatus], clear: () => setStatusFilter('') },
    { value: priorityFilter, label: priorities[priorityFilter as WorkPriority], clear: () => setPriorityFilter('') },
    { value: assigneeFilter, label: ownerMap.get(assigneeFilter), clear: () => setAssigneeFilter('') },
    { value: labelFilter, label: labelFilter, clear: () => setLabelFilter('') },
    { value: dueFilter, label: dueOptions.find(([id]) => id === dueFilter)?.[1], clear: () => setDueFilter('') },
    { value: fieldFilter, label: fields.includes(fieldFilter) ? (JSON.parse(fieldFilter) as unknown[]).join(' · ') : '自定义字段', clear: () => setFieldFilter('') },
  ].filter(({ value }) => value)
  function clearFilters() {
    const empty = defaultWorkFilters
    setQuery(empty.query)
    activeFilters.forEach(({ clear }) => clear())
  }
  const baseColumnIds = (statusFilter === 'canceled' ? [canceledColumn] : columns).filter(({ id }) => !display.hidden?.includes(id))
  const customColumnIds = customColumns.filter(({ id }) => !display.hidden?.includes(id))
  const activityShowing = !!project && projectActivity
  const showingTasks = !overview && !showingInbox && !activityShowing
  const selectionRows = useMemo(() => !shelf && format === 'board' && statusFilter !== 'canceled' ? rows.filter((item) => item.status !== 'canceled') : rows,
    [rows, shelf, format, statusFilter])
  const selectedIds = bulk.size ? selectionRows.filter((item) => bulk.has(item.id)).map((item) => item.id) : []
  const purgeReferences = purgeIds.length ? [...allById.values()].filter((item) => !purgeIds.includes(item.id) &&
    ((item.parentId && purgeIds.includes(item.parentId)) || item.dependencies?.some((id) => purgeIds.includes(id)) || item.mergedSources?.some(({ id }) => purgeIds.includes(id)))) : []
  const editableParent = editing?.parentId && allById.get(editing.parentId)
  const dependencyOptions = editing ? [...allById.values()].filter((item) =>
    item.id !== editing.id && ((!item.archivedAt && !item.trashedAt) || editing.dependencies?.includes(item.id))) : []
  const parentOptions = editing ? items.filter((item) => {
    if (item.id === editing.parentId) return true
    const visited = new Set<string>()
    let ancestor: string | undefined = item.id
    while (ancestor && !visited.has(ancestor)) {
      if (ancestor === editing.id) return false
      visited.add(ancestor)
      ancestor = allById.get(ancestor)?.parentId
    }
    return true
  }) : []
  const dependencySelection = new Set(editing?.dependencies || [])
  const visibleDependencies = dependencyOptions.filter((item) => dependencySelection.has(item.id) ||
    workSearchScore(dependencyQuery, [taskNumber(item), item.title]) >= 0)
  const unresolved = new Set(detail ? dependenciesFor(detail) : noDependencies)
  const orderedDependencies = [...unresolved, ...(detail?.dependencies || []).filter((id) => !unresolved.has(id))]
  const returnStage = detail?.stageHandoff?.returnTo || 'queued'
  const returnRule = detail && stageRule(detail, returnStage)
  const returnAssignee = returnRule?.assignee || detail?.assignee
  const lastExecutor = detail?.attempts?.find(({ id }) => id === detail.runId)?.agentId || detail?.attempts?.at(-1)?.agentId
  const currentRecipient = ownerMap.get(lastExecutor || detail?.assignee?.id || '') || '默认 Codex'
  const returnAgent = returnAssignee?.kind === 'agent' ? agentMap.get(returnAssignee.id)
    : returnAssignee?.kind === 'squad' ? agentMap.get(squads.find(({ id }) => id === returnAssignee.id)?.leadId || '') : undefined
  const returnRecipient = [returnAssignee ? ownerMap.get(returnAssignee.id) || '当前接手人' : '默认 Codex',
    returnAgent && hostName(returnAgent.hostId)].filter(Boolean).join(' · ')
  const nextReviewStage = detail?.stageHandoff?.next || 'done'
  const confirmReviewDispatch = detail && nextReviewStage !== detail.status && stageRule(detail, nextReviewStage)?.autoDispatch
  const queuedAfterReview = detail?.status === 'review' && nextReviewStage === 'done' && !confirmReviewDispatch
    ? dependents.filter((item) => item.status === 'queued' && item.dispatchRequestedAt) : []
  const editingAutoAcceptance = editing?.planRequest?.separateWorkers && !editing.workflowId
    && (editing.assignee?.kind !== 'squad' || editing.planRequest.autoAcceptSynthesis)
  const editingRequiresReview = !editingAutoAcceptance && (editing?.assignee?.kind === 'squad' || !!editing?.acceptance?.trim())
  const dispatchItem = dispatchDraft && itemsById.get(dispatchDraft.id)
  const undoCurrent = boardUndo && itemsById.get(boardUndo.moved.id)
  const undoRunAdvanced = undoCurrent && boardUndo && boardUndo.previous !== boardUndo.moved &&
    (hasLiveRun(undoCurrent) || !!boardUndo.moved.dispatchRequestedAt && undoCurrent.dispatchRequestedAt !== boardUndo.moved.dispatchRequestedAt)
  const dispatchAssignee = detail && (stageRule(detail, 'running')?.assignee || detail.assignee)

  function openDelivery(source: ArtifactSource, images?: ArtifactSource[], options?: ArtifactOpenOptions) {
    if (source.kind === 'image' || options?.independent) {
      const gallery = images || (source.kind === 'image' && viewedItem ? artifactSources(
        [viewedItem.description, viewedItem.summary, viewedItem.acceptance].filter(Boolean).join('\n\n'), source,
      ).filter(entry => entry.kind === 'image') : [])
      onOpenArtifact?.(source, gallery, options)
    }
    else setArtifact(source)
  }

  function taskFileSource(path: string) {
    if (!viewedItem || !detailHost) return
    return createArtifactSource(path, { host: detailHost.alias || undefined, cacheHost: detailHost.id, id: viewedItem.sessionId,
      cwd: viewedItem.directory || detailProject?.directory || detailHost.cwd })
  }
  function openTaskFile(path: string) {
    const source = taskFileSource(path)
    if (source) openDelivery(source)
  }
  const fileActions = useArtifactContextMenu({
    resolve: taskFileSource,
    open: onOpenArtifact && ((source, options) => openDelivery(source, undefined, options)),
    onError: notify,
  })

  async function resolveStage(confirmStageDispatch: boolean) {
    if (!stageConfirm || launching) return
    const { item, patch, after } = stageConfirm
    const saved = await perform(item, async () => {
      const updated = await pocket.saveWorkItem({ id: item.id, title: item.title, workspaceId: item.workspaceId, ...patch, confirmStageDispatch })
      after?.(updated)
    })
    if (saved) setStageConfirm(undefined)
  }

  function laneMemory(id: string) { return ['pocket.work.lane', scope.id, selectedView, activeSavedView, id].join('.') }
  function toggleLane(id: string, label: string) {
    const collapsed = display.collapsed?.includes(id)
    return <button className="icon-button work-lane-toggle" type="button" aria-expanded={!collapsed}
      title={(collapsed ? '展开' : '收起') + label} aria-label={(collapsed ? '展开' : '收起') + label}
      onClick={() => setDisplay({ ...display, collapsed: collapsed ? display.collapsed?.filter(entry => entry !== id) : [...(display.collapsed || []), id] })}>
      {collapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
    </button>
  }
  function resetColumnWidths() {
    restoreWorkColumnWidths(laneMemory('width:'))
    setColumnWidthRevision(revision => revision + 1)
  }
  function openService(url: string) { void pocket.openLink(url).catch((error) => notify(errorText(error))) }
  function drillProject(id: string, state: string, agent = '') {
    changeView('project:' + id)
    setProjectActivity(false)
    setStatusFilter(state); setAssigneeFilter(agent)
    setQuery(''); setPriorityFilter(''); setDueFilter(''); setLabelFilter(''); setFieldFilter('')
    setFormat('list'); setDetailId(undefined)
  }
  function updateCustomStage(id: string, patch: Partial<NonNullable<LocalProject['customStages']>[number]>) {
    if (projectEditor) setProjectEditor({ ...projectEditor, customStages: projectEditor.customStages?.map((stage) => stage.id === id ? { ...stage, ...patch } : stage) })
  }
  function moveCustomStage(index: number, direction: number) {
    if (!projectEditor?.customStages) return
    const customStages = [...projectEditor.customStages]
    const target = index + direction
    if (target < 0 || target >= customStages.length) return
    ;[customStages[index], customStages[target]] = [customStages[target], customStages[index]]
    setProjectEditor({ ...projectEditor, customStages })
  }

  return <div className="work-page" inert={hidden} style={workSidebar.preferredWidth === undefined
    ? undefined : { '--sidebar-width': workSidebar.preferredWidth + 'px' } as CSSProperties}>
    {fileActions.menu}
    {!hidden && chatRecovery?.item.workspaceId === scope.id && (() => {
      const { kind, detail: failure, path } = chatRecovery
      const item = allById.get(chatRecovery.item.id) || chatRecovery.item
      const target = taskExecution(item)
      const canEdit = !item.archivedAt && !item.trashedAt && !item.remoteBoard
      const canRebind = canEdit && item.status !== 'running' && !item.dispatchRequestedAt
      const reasons = { host: '会话原执行环境已移除', connection: '无法连接会话的执行环境', directory: '会话工作目录已变动或不可访问',
        missing: '找不到原任务会话', permission: '当前身份没有读取会话的权限', unknown: '暂时无法读取任务会话' }
      return <Dialog title="任务会话不可用" onClose={() => setChatRecovery(undefined)}>
        <div className="form-stack">
          <strong>{reasons[kind]} · {taskNumber(item)}</strong>
          {target && <small>{hostName(target.hostId)}{target.directory && ' · ' + target.directory}</small>}
          {failure && <details><summary>诊断详情</summary><p className="work-detail-note">{failure}</p></details>}
          <div className="form-actions">
            {(kind === 'host' || kind === 'connection' || kind === 'permission') && <button type="button" className="button secondary" onClick={() => {
              setChatRecovery(undefined); onOpenHosts()
            }}>管理执行环境</button>}
            {kind !== 'host' && <button type="button" className="button secondary" onClick={() => {
              if (taskExecution(item)) openTaskThread(item)
              else setChatRecovery(undefined)
            }}>{target ? '打开会话并重试' : '返回任务'}</button>}
            {kind === 'directory' && target && path && <button type="button" className="button secondary" onClick={() => {
              setChatRecovery(undefined); onOpenThread(target.id, target.hostId, path)
            }}>打开实际目录中的会话</button>}
            {canEdit && (kind === 'directory' || kind === 'host') && <button type="button" className="button secondary" onClick={() => {
              setChatRecovery(undefined); showDetail(item.id); draftBase.current = item; setEditing(path ? { ...item, directory: path } : item)
            }}>更新任务执行环境与目录</button>}
            {canRebind && (kind === 'missing' || kind === 'directory' || kind === 'permission') && <button type="button" className="button primary" onClick={() => {
              setChatRecovery(undefined); showDetail(item.id); setRebindAfterRecovery(item.id)
            }}>重新绑定会话</button>}
          </div>
        </div>
      </Dialog>
    })()}
    {!hidden && movePreview?.workspaceId === scope.id && <Dialog title="跨项目迁移预览" onClose={() => { if (!bulkRunning) setMovePreview(undefined) }}>
      <div className="form-stack">
        <p>目标项目 · {projectMap.get(movePreview.patch.projectId || '')?.name || '无项目'} · 可迁移 {movePreview.rows.filter(row => !row.error).length} 张</p>
        <ol className="work-draft-preview work-move-preview">{movePreview.rows.map(row => <li key={row.id}>
          <strong>{row.taskCode || row.id} · {row.title}</strong>
          {row.error ? <p className="check-error">{row.error}</p> : <>
            <p>{projectMap.get(row.fromProject || '')?.name || '无项目'} → {projectMap.get(row.toProject || '')?.name || '无项目'}</p>
            <p>编号照常跳转 · {[row.taskCode, row.legacyTaskCode].filter(Boolean).join('、')}</p>
            <p>执行位置 · {hostName(row.fromHost)} {row.fromDirectory} → {hostName(row.toHost)} {row.toDirectory}</p>
            <p>执行者 · {ownerMap.get(row.fromAssignee?.id || '') || '默认 Codex'} → {ownerMap.get(row.toAssignee?.id || '') || '默认 Codex'}</p>
            {row.oldSession && <p>{row.detachedSession ? '原会话保留在执行记录，迁移后可重新绑定' : '保留关联会话'} · {row.oldSession.slice(0, 8)}</p>}
            {row.withdrawnDispatch && <p>迁移将撤回原队列中的派发，确认目录和执行者后可重新派发。</p>}
            {!!row.links?.length && <details><summary>{row.links.length} 项依赖关系 · {row.links.filter(link => link.crossesProject).length} 项跨项目</summary>
              <ul>{row.links.map(link => <li key={link.id}>{link.taskCode || link.id} · {link.title || '前置任务不可用'}
                {link.status && ' · ' + statuses[link.status]}{link.crossesProject && ' · 跨项目'}</li>)}</ul>
            </details>}
          </>}
        </li>)}</ol>
        <div className="form-actions">
          <button type="button" className="button secondary" disabled={bulkRunning} onClick={() => setMovePreview(undefined)}>取消</button>
          <button type="button" className="button primary" disabled={bulkRunning || movePreview.rows.every(row => !!row.error)}
            onClick={() => void confirmProjectMove()}>{bulkRunning ? '正在迁移…' : '确认迁移可用任务'}</button>
        </div>
      </div>
    </Dialog>}
    {batchDrafts && <BatchWorkDrafts workspaceId={scope.id} project={project} projects={projects} agents={agents}
      onClose={() => setBatchDrafts(false)} notify={notify} />}
    {!hidden && planPreview?.workspaceId === scope.id && <WorkPlanPreview {...planPreview} hosts={hosts} agents={agents} squads={squads}
      relatedItems={[...items, ...archived]} projects={projects} onOpenTask={showDetail} onOpenThread={onOpenThread}
      onClose={() => setPlanPreview(undefined)} onExecuted={({ queued }) => {
        setPlanDispatchSummary({ ...planPreview, message: queued.length
          ? '已将 ' + queued.length + ' 张卡加入执行队列。' : '这组计划没有待入队的任务。' })
        setPlanPreview(undefined)
      }} />}
    {shareBoard && <BoardShare project={shareBoard} hosts={hosts} close={() => setShareBoard(undefined)} />}
    {!sidebarHidden && <><aside className="work-sidebar" aria-label="工作侧栏">
      <header><h2>工作</h2><button className="icon-button" aria-label="新建任务" title="新建任务" onClick={() => createTask()}><Plus size={17} /></button></header>
      {inbox && <MiniWorkInbox inbox={inbox} selected={showingInbox} expanded={sidebarSections.inbox !== false}
        onExpanded={(expanded) => expandSidebar('inbox', expanded)} onShow={showInbox} onOpen={openInboxTarget} />}
      <WorkSidebarSection label="任务视图" expanded={sidebarSections.views !== false} onExpanded={(expanded) => expandSidebar('views', expanded)}>
        <nav aria-label="任务视图">
          {views.map(({ id, title, icon: Icon }) => <button key={id} className={selectedView === id && !activeSavedView ? 'selected' : ''} onClick={() => changeView(id)}>
            <Icon size={16} />{title}{(id === 'running' || id === 'review') && counts[id] > 0 && <small>{counts[id]}</small>}
            {id === 'trash' && trash.length > 0 && <small>{trash.length}</small>}
            {id === 'archive' && archived.length > 0 && <small>{archived.length}</small>}
          </button>)}
        </nav>
      </WorkSidebarSection>
      {!!savedViews.length && <WorkSidebarSection label="已保存视图" expanded={sidebarSections.saved !== false} onExpanded={(expanded) => expandSidebar('saved', expanded)}>
        <nav aria-label="已保存视图">{savedViews.map((row) => <button key={row.id} className={activeSavedView === row.id ? 'selected' : ''} onClick={() => applySaved(row)}><Bookmark size={15} /><span>{row.name}</span></button>)}</nav>
      </WorkSidebarSection>}
      <WorkSidebarSection label="项目" expanded={sidebarSections.projects !== false} onExpanded={(expanded) => expandSidebar('projects', expanded)}
        action={<button type="button" className="icon-button" title="新建项目" aria-label="新建项目" onClick={createProject}><Plus size={15} /></button>}>
        <nav aria-label="项目列表">
          {projectGroups.map(([group, members]) => <details key={group} open={group !== '已归档' || members.some(({ id }) => id === project?.id)}><summary className="work-project-group-title">{group}</summary>
            {members.map((row) => <div className="work-sidebar-project" key={row.id}>
              <button type="button" className={project?.id === row.id && !activeSavedView ? 'selected' : ''}
                aria-haspopup="menu" onClick={() => changeView('project:' + row.id)}
                onContextMenu={event => { event.preventDefault(); setProjectMenu({ project: row, anchor: anchorMenu(event.currentTarget, event) }) }}
                onKeyDown={event => {
                  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
                  event.preventDefault()
                  setProjectMenu({ project: row, anchor: anchorMenu(event.currentTarget) })
                }}>
                <Folder size={16} style={{ color: row.color }} /><span>{row.name}</span>
              </button>
              {!row.archivedAt && <button type="button" className="icon-button work-sidebar-project-add" title={'在 ' + row.name + ' 新建任务'}
                aria-label={'在 ' + row.name + ' 新建任务'} onClick={() => onCreateTask('queued', row)}><Plus size={14} /></button>}
            </div>)}</details>)}
        </nav>
      </WorkSidebarSection>
    </aside>{workSidebar.divider}</>}
    <section className="work-content" aria-label={title}>
      <header className="work-header">
        <div><h1>{title}</h1>{project && (project.goal || project.description) && <p>{project.goal || project.description}</p>}</div>
        <div className="work-header-actions">
          {sidebarHidden && inbox && !showingInbox && <button className="button secondary compact" onClick={() => showInbox()}><Inbox size={15} />待处理箱{!!inbox.unreadCount && ` ${inbox.unreadCount}`}</button>}
          {overview ? <>
            <button className="button secondary compact" onClick={() => setShowStageDirectory(true)}><Columns3 size={15} />阶段目录</button>
            <button className="button secondary compact" onClick={createProject}><Folder size={15} />新建项目</button>
            <button className="button secondary compact" onClick={() => changeView('all')}><ListChecks size={15} />全部任务</button>
          </> : showingInbox ? <button className="button secondary compact" onClick={() => changeView('all')}><ListChecks size={15} />全部任务</button> : <>
            {sidebarHidden && <button className="button secondary compact" onClick={() => changeView('overview')}><LayoutGrid size={15} />项目总览</button>}
            <div className="work-search"><Search size={15} aria-hidden="true" /><input ref={searchInput} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索任务…" aria-label="搜索任务" />
              {query && <button type="button" aria-label="清除任务搜索" title="清除任务搜索" onClick={() => { setQuery(''); searchInput.current?.focus() }}><X size={13} /></button>}
            </div>
            {showingTasks && !shelf && <button type="button" className="button secondary compact work-filter-toggle" aria-expanded={filtersOpen}
              title="筛选和排序" onClick={() => setFiltersOpen(value => !value)}>
              <SlidersHorizontal size={14} />筛选
              {activeFilters.length || ''}
            </button>}
            {!shelf && <div className="segmented-control work-view-switch" role="group" aria-label="任务显示">
              {([
                ['board', '看板', Columns3], ['list', '列表', List], ['table', '表格', Table2], ['gantt', '甘特', ChartGantt],
              ] as const).map(([id, label, Icon]) => <button key={id} type="button" title={label} aria-label={label}
                aria-pressed={format === id} onClick={() => setFormat(id)}><Icon size={15} /><span>{label}</span></button>)}
            </div>}
            {showingTasks && !shelf && format === 'board' && <>
              <button className="button secondary compact work-board-display-button" type="button" popoverTarget={boardDisplayId}>
                <PanelTop size={15} />看板显示<ChevronDown size={12} />
              </button>
              <div id={boardDisplayId} className="work-board-display" aria-label="看板显示" popover="auto">
                <label className="work-board-display-group">分组<select className="control-select" value={display.group || ''} onChange={(event) => setDisplay({ ...display, group: (event.target.value || undefined) as BoardDisplay['group'] })}>
                  <option value="">按状态</option><option value="agent">按 Agent</option><option value="parent">按父任务</option>
                </select></label>
                <label><input type="checkbox" checked={display.includeChildren !== false} onChange={(event) => setDisplay({ ...display, includeChildren: event.target.checked })} />显示子任务</label>
                <label className="work-board-display-group">卡片密度<select className="control-select" value={display.density || 'comfortable'}
                  onChange={event => setDisplay({ ...display, density: event.target.value as BoardDisplay['density'] })}>
                  <option value="comfortable">舒展</option><option value="compact">紧凑</option>
                </select></label>
                <fieldset><legend>卡片字段</legend>{Object.entries(cardFields).map(([key, label]) => {
                  const id = key as keyof typeof cardFields
                  const selected = display.fields || defaultCardFields
                  return <label key={key}><input type="checkbox" checked={selected.includes(id)} onChange={(event) => setDisplay({ ...display, fields: event.target.checked ? [...selected, id] : selected.filter((field) => field !== id) })} />{label}</label>
                })}</fieldset>
                {!display.group && <fieldset><legend>显示列</legend>{[...columns, ...customColumns].map(({ id, label }) => <label key={id}><input type="checkbox" checked={!display.hidden?.includes(id)} onChange={(event) => setDisplay({ ...display, hidden: event.target.checked ? display.hidden?.filter((value) => value !== id) : [...(display.hidden || []), id] })} />{label}</label>)}</fieldset>}
              </div>
            </>}
          </>}
          {project && <>
            <button type="button" className="icon-button" aria-label="项目操作" title="项目操作" popoverTarget={projectActionsId}><Ellipsis size={17} /></button>
            <div key={project.id} id={projectActionsId} className="work-project-actions-menu" popover="auto"
              onClick={event => { if ((event.target as Element).closest('button')) event.currentTarget.hidePopover() }}>
              <button type="button" aria-pressed={projectActivity} onClick={() => setProjectActivity(!projectActivity)}><History size={15} />项目活动</button>
              {project.directory && <button type="button" onClick={() => void pocket.copyText(project.directory).catch(error => notify(errorText(error)))}><Copy size={15} />复制项目路径</button>}
              {onOpenDocuments && <button type="button" onClick={() => onOpenDocuments(project.id)}><FileText size={15} />项目文档</button>}
              {project.serviceUrl && <button type="button" onClick={() => openService(project.serviceUrl!)}><ArrowUpRight size={15} />打开服务</button>}
              <button type="button" onClick={() => revealProject(project.id)}><Folder size={15} />定位项目 Markdown</button>
              <button type="button" onClick={() => setShareBoard(project)}><LayoutGrid size={15} />共享手机看板</button>
              <button type="button" onClick={() => exportProject(project.id)}><Download size={15} />导出项目进展</button>
              <button type="button" onClick={() => setProjectEditor(project)}><SlidersHorizontal size={15} />编辑项目</button>
            </div>
          </>}
          {!shelf && <><button className="button secondary compact" onClick={() => onPlanWork(project)}><Bot size={15} />Agent 规划</button>
          <button className="button secondary compact" onClick={() => setBatchDrafts(true)}><ListChecks size={15} />批量草稿</button>
          <button className="button primary compact" onClick={() => createTask()}><Plus size={15} />新建任务</button></>}
          {showingTasks && !shelf && format === 'board' && <button type="button" className="button secondary compact"
            title="恢复当前看板各列的默认宽度" onClick={resetColumnWidths}><RotateCcw size={14} />恢复列宽</button>}
        </div>
      </header>
      {!!work.errors?.length && <div className="markdown-alert" role="status" title={work.errors.map(({ filename, message }) => filename + ' · ' + message).join('\n')}>
        {work.errors.length} 个 Markdown 任务文件无法读取
      </div>}
      {project && <div className="work-project-defaults">
        <span>{projectStates[project.status || 'planned']}</span>
        {project.priority && project.priority !== 'none' && <span><WorkPriorityIcon priority={project.priority} />{priorities[project.priority]}优先级</span>}
        <span title={project.directory}><Folder size={14} />{hostName(project.hostId)}{project.directory && ' · ' + project.directory}</span>
        {project.defaultAgentId && <span><AgentAvatar identity={project.defaultAgentId} icon={agentMap.get(project.defaultAgentId)?.icon} size={17} />{ownerMap.get(project.defaultAgentId) || '智能体'}</span>}
        {!!project.environments?.length && <span>{1 + project.environments.length} 个执行环境</span>}
        {project.maxConcurrent && <span>并发上限 {project.maxConcurrent}</span>}
        {project.dueAt && <span><CalendarDays size={14} />{workDate(project.dueAt)} 截止</span>}
      </div>}
      {showingTasks && (shelf || filtersOpen) && <div className="work-filters" aria-label="任务筛选">
        {!shelf && <>
        <SlidersHorizontal size={14} aria-hidden="true" />
        <select className="control-select" value={statusFilter} aria-label="按状态筛选" onChange={(event) => setStatusFilter(event.target.value)}>
          <option value="">所有状态</option>{editableStates.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}<option value="failed">失败</option>{customStages.map(({ id, name }) => <option key={id} value={'custom:' + id}>{name}</option>)}
        </select>
        <select className="control-select" value={priorityFilter} aria-label="按优先级筛选" onChange={(event) => setPriorityFilter(event.target.value)}>
          <option value="">所有优先级</option>{Object.entries(priorities).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        {!!assigneeOptions.length && <select className="control-select" value={assigneeFilter} aria-label="按智能体筛选" onChange={(event) => setAssigneeFilter(event.target.value)}>
          <option value="">所有执行者</option>{assigneeOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>}
        {!!labels.length && <select className="control-select" value={labelFilter} aria-label="按标签筛选" onChange={(event) => setLabelFilter(event.target.value)}>
          <option value="">所有标签</option>{labels.map((label) => <option key={label}>{label}</option>)}
        </select>}
        <select className="control-select" value={dueFilter} aria-label="按截止日期筛选" onChange={(event) => setDueFilter(event.target.value)}>
          <option value="">所有截止日期</option>{dueOptions.map(([id, label]) => <option value={id} key={id}>{label}</option>)}
        </select>
        <select className="control-select" value={sort} aria-label="任务排序" onChange={(event) => setSort(event.target.value as WorkFilters['sort'])}>
          <option value="manual">手动顺序</option><option value="recent">最近更新</option><option value="priority">按优先级</option><option value="due">按截止日期</option>
        </select>
        {!!fields.length && <select className="control-select" aria-label="按自定义字段筛选" value={fieldFilter} onChange={(event) => setFieldFilter(event.target.value)}>
          <option value="">所有自定义字段</option>{fields.map((key) => { const [name, value] = JSON.parse(key); return <option key={key} value={key}>{name} · {String(value)}</option> })}
        </select>}

        {(activeFilters.length > 0 || query) && <button type="button" className="button secondary compact"
          onClick={clearFilters}><X size={13} />清除筛选</button>}
        {sidebarHidden && !!savedViews.length && <select className="control-select" aria-label="已保存视图" value={activeSavedView} onChange={(event) => {
          const chosen = savedViews.find(({ id }) => id === event.target.value)
          if (chosen) applySaved(chosen)
          else setActiveSavedView('')
        }}><option value="">已保存视图</option>{savedViews.map((row) => <option value={row.id} key={row.id}>{row.name}</option>)}</select>}
        <button type="button" className="button secondary compact" onClick={() => setSaveViewName(savedViews.find(({ id }) => id === activeSavedView)?.name || '')}><Bookmark size={13} />保存视图</button>
        {activeSavedView && <button type="button" className="icon-button" title="移除已保存视图" aria-label="移除已保存视图" onClick={removeSavedView}><Trash2 size={14} /></button>}
        </>}
        <button type="button" className="button secondary compact" aria-pressed={bulkMode} onClick={() => { setBulkMode(!bulkMode); setBulk(new Set()) }}><ListChecks size={14} />{bulkMode ? '退出多选' : '多选'}</button>
        <span className="work-filter-count" aria-live="polite">{selectionRows.length} 个任务</span>
      </div>}
      {showingTasks && !shelf && activeFilters.length > 0 && <div className="work-filters work-active-filters" aria-label="已应用筛选">
        {activeFilters.map(({ value, label, clear }, index) => <button className="button secondary compact" type="button" key={index} onClick={clear}
          aria-label={'移除筛选 ' + (label || value)}>{label || value}<X size={12} /></button>)}
      </div>}
      {showingTasks && !shelf && format === 'board' && !selectionRows.length && (query || activeFilters.length > 0) &&
        <p className="work-board-empty" role="status">没有匹配的任务 <button className="button secondary compact" type="button" onClick={clearFilters}>清除当前搜索与筛选</button></p>}
      {showingTasks && format === 'board' && boardUndo?.moved.workspaceId === scope.id && !shelf && <div className="work-bulk" role="status">
        <span>已移动 {taskNumber(boardUndo.moved)}</span>{undoRunAdvanced ? <>
          <WorkState item={undoCurrent} waitingInput={waitingInput(undoCurrent)} blocked={blocked(undoCurrent)} />
          <button className="button secondary compact" type="button" onClick={() => showDetail(undoCurrent.id)}>查看当前执行</button>
        </> : <button className="button secondary compact" type="button" disabled={!!launching}
          onClick={() => void undoBoardMove(boardUndo)}><RotateCcw size={13} />撤销移动</button>}
        <button className="icon-button" type="button" aria-label="关闭撤销提示" onClick={() => setBoardUndo(undefined)}><X size={14} /></button>
      </div>}
      {showingTasks && bulkMode && <div className="work-bulk" aria-label="批量编辑">
        <label><input type="checkbox" aria-label="选择所有可见任务" checked={!!selectionRows.length && selectionRows.every(({ id }) => bulk.has(id))} onChange={(event) => setBulk(event.target.checked ? new Set(selectionRows.map(({ id }) => id)) : new Set())} />已选 {selectedIds.length} 项</label>
        <select className="control-select" aria-label="批量编辑项目" value={bulkAction} onChange={(event) => { setBulkAction(event.target.value); setBulkValue(''); setBulkMoveStage('') }}>
          <option value="">选择操作</option>{!shelf && <><option value="status">改状态</option><option value="priority">改优先级</option><option value="assignee">改执行者</option><option value="projectId">移动项目</option><option value="dueAt">改截止日期</option><option value="addLabels">添加标签</option><option value="removeLabels">移除标签</option><option value="labels">替换标签</option><option value="archive">归档任务</option></>}
          {shelf && <option value="restore">恢复任务</option>}
          <option value="purge">永久删除…</option>
        </select>
        {bulkAction === 'status' && <select className="control-select" aria-label="目标状态" value={bulkValue} onChange={(event) => setBulkValue(event.target.value)}><option value="">选择状态</option>{editableStates.filter(({ id }) => id !== 'running').map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</select>}
        {bulkAction === 'priority' && <select className="control-select" aria-label="目标优先级" value={bulkValue} onChange={(event) => setBulkValue(event.target.value)}><option value="">选择优先级</option>{Object.entries(priorities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>}
        {bulkAction === 'assignee' && <select className="control-select" aria-label="目标执行者" value={bulkValue} onChange={(event) => setBulkValue(event.target.value)}><option value="">默认 Codex</option>{assigneeOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>}
        {bulkAction === 'projectId' && <select className="control-select" aria-label="目标项目" value={bulkValue} onChange={(event) => { setBulkValue(event.target.value); setBulkMoveStage('') }}><option value="">无项目</option>{projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>}
        {bulkAction === 'projectId' && <select className="control-select" aria-label="移动到目标阶段" value={bulkMoveStage} onChange={(event) => setBulkMoveStage(event.target.value)}>
          <option value="">按当前状态映射</option>{editableStates.filter(({ id }) => id !== 'running').map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          {projectMap.get(bulkValue)?.customStages?.map(({ id, name }) => <option key={id} value={'custom:' + id}>{name}</option>)}
        </select>}
        {bulkAction === 'projectId' && bulkValue && <label className="work-toggle"><input type="checkbox" checked={bulkMoveDirectory}
          onChange={event => setBulkMoveDirectory(event.target.checked)} />使用目标项目主机和目录</label>}
        {bulkAction === 'projectId' && <label className="work-toggle"><input type="checkbox" checked={bulkMoveDefaultAgent}
          onChange={event => setBulkMoveDefaultAgent(event.target.checked)} />使用目标默认执行者</label>}
        {bulkAction === 'dueAt' && <input type="date" aria-label="新截止日期（留空清除）" value={bulkValue} onChange={(event) => setBulkValue(event.target.value)} />}
        {['labels', 'addLabels', 'removeLabels'].includes(bulkAction) && <input type="text" aria-label="新标签（留空清除）" placeholder="逗号分隔" value={bulkValue} onChange={(event) => setBulkValue(event.target.value)} />}
        <button className="button secondary compact" disabled={!selectedIds.length || !bulkAction || bulkRunning || (['status', 'priority'].includes(bulkAction) && !bulkValue)}
          onClick={() => void applyBulk()}>{bulkAction === 'projectId' ? '预览迁移影响' : '批量应用'}</button>
      </div>}
      {showingTasks && moveReceipt?.workspaceId === scope.id && !!moveReceipt.moved.length && <div className="work-bulk" role="status">
        <span>已迁移 {moveReceipt.moved.length} 张卡，原编号仍可跳转。</span>
        {moveReceipt.moved.slice(0, 5).map(row => <button className="button text-button compact" key={row.id} type="button" onClick={() => showDetail(row.id)}>{row.taskCode || row.title}</button>)}
        <button className="icon-button" type="button" aria-label="关闭迁移回执" onClick={() => setMoveReceipt(undefined)}><X size={13} /></button>
      </div>}
      {showingTasks && bulkReceipts && <details open className="work-bulk">
        <summary>{bulkReceipts.rows.length} 项批量操作失败</summary>
        <ul>{bulkReceipts.rows.map(({ id, error }) => <li key={id}>{allById.get(id)?.title || id} · {error || '更新失败'}</li>)}</ul>
        <button className="button secondary compact" disabled={bulkRunning} onClick={() => void applyBulk(bulkReceipts.rows.map(({ id }) => id), bulkReceipts.action, bulkReceipts.value)}>重试失败项</button>
        <button className="button secondary compact" onClick={() => setBulkReceipts(undefined)}>关闭回执</button>
      </details>}
      {showingInbox && inbox ? <WorkInbox key={inboxShowAll ? 'all' : 'unread'} inbox={inbox} all={inboxShowAll} onOpen={openInboxTarget} /> : overview ? <WorkOverview projects={projects} items={items} prefix={scope.taskPrefix}
        onProjectMenu={(project, event) => { event.preventDefault(); setProjectMenu({ project, anchor: anchorMenu(event.currentTarget, event) }) }}
        onProject={(id) => changeView('project:' + id)} onTask={showDetail} onReveal={revealProject} onExport={exportProject}
        onCreateProject={createProject} onDrill={drillProject} owners={ownerMap} agents={agentMap} /> : activityShowing ? <ProjectActivity items={[...items, ...archived]} projectId={project.id} open={showDetail} statuses={statuses} />
      : !shelf && format === 'table' ? <WorkInspectorTable rows={rows} assignees={[...assigneeOptions, ...team.members.filter(({ workspaceId }) => workspaceId === scope.id).map((row) => ({ ...row, kind: 'member' as const }))]} number={taskNumber} change={change} open={showDetail}
        action={(item) => <>{selectionButton(item)}{menuButton(item)}</>} stage={(item) => <WorkState item={item} waitingInput={waitingInput(item)} blocked={blocked(item)} />} />
      : !shelf && format === 'gantt' ? <WorkGantt rows={rows} open={showDetail} />
      : !shelf && format === 'board' && display.group ? <WorkBoard archived={false} storageKey={laneMemory('horizontal:' + display.group)}>
        {[...cardsByLane].map(([key, cards]) => {
          const label = display.group === 'agent' ? key ? ownerMap.get(key) || '执行者已移除' : '默认 Codex' : allById.get(key)?.title || '无父任务'
          const widthKey = laneMemory('width:' + display.group + ':' + key)
          return <WorkBoardColumn key={widthKey + ':' + columnWidthRevision} storageKey={widthKey} label={label}>
            <header>{display.group === 'agent' && assigneeIcon(cards[0], 16)}<h2>{label}</h2><span>{cards.length}</span></header>
            <WorkLaneScroll storageKey={laneMemory(display.group + ':' + key)}>{cards.map(showCard)}</WorkLaneScroll>
          </WorkBoardColumn>
        })}
      </WorkBoard> : !shelf && format === 'board' ? <WorkBoard archived={statusFilter === 'canceled'} storageKey={laneMemory('horizontal')}>
        {baseColumnIds.map(({ id, label, icon: Icon }) => {
          const lane = { id, status: id, projectId: project?.id }
          const cards = cardsByLane.get(id) || []
          const widthKey = laneMemory('width:status:' + id)
          const collapsed = display.collapsed?.includes(id)
          return <WorkBoardColumn key={widthKey + ':' + columnWidthRevision} storageKey={widthKey} label={label} data-lane={id} collapsed={collapsed}
            onDragOver={hoverLane} onDragLeave={leaveLane} onDrop={event => drop(event, lane)}>
            <header><Icon size={14} aria-hidden="true" /><h2>{label}</h2><span>{cards.length}</span>
              {!collapsed && id !== 'canceled' && <button className="icon-button" title={'在' + label + '创建任务'} aria-label={'在' + label + '创建任务'} onClick={() => createTask(id)}><Plus size={14} /></button>}
              {toggleLane(id, label)}
            </header>
            {!collapsed && <WorkLaneScroll storageKey={laneMemory(id)}>{cards.map(showCard)}</WorkLaneScroll>}
          </WorkBoardColumn>
        })}
        {customColumnIds.map(({ id, label, color, status }) => {
          const lane = { id, status, customStageId: id, projectId: project?.id }
          const cards = cardsByLane.get('stage:' + id) || []
          const widthKey = laneMemory('width:stage:' + id)
          const collapsed = display.collapsed?.includes('stage:' + id)
          return <WorkBoardColumn key={widthKey + ':' + columnWidthRevision} storageKey={widthKey} label={label} collapsed={collapsed}
            onDragOver={hoverLane} onDragLeave={leaveLane} onDrop={event => drop(event, lane)}>
          <header><Circle size={14} style={{ color }} /><h2>{label}</h2><span>{cards.length}</span>
            {!collapsed && status !== 'canceled' && <button className="icon-button" title={'在' + label + '创建任务'} aria-label={'在' + label + '创建任务'} onClick={() => createTask(status, id)}><Plus size={14} /></button>}
            {toggleLane('stage:' + id, label)}
          </header>
            {!collapsed && <WorkLaneScroll storageKey={laneMemory(id)}>{cards.map(showCard)}</WorkLaneScroll>}
          </WorkBoardColumn>
        })}
      </WorkBoard> : <div className="work-rows">
        {rows.length > 0 && <div className="work-list-heading"><span>编号</span><span>任务</span><span>{shelf === 'trash' ? '删除时间' : shelf ? '归档时间' : '状态'}</span></div>}
        {!rows.length && <div className="center-state moderate"><Circle size={22} /><h2>{query ? '没有匹配的任务' : shelf === 'archive' ? '暂无归档任务' : shelf === 'trash' ? '回收站为空' : '暂无任务'}</h2></div>}
        {rows.map((item) => <article className="work-list-item" key={item.id} data-open={detailId === item.id} data-selected={bulk.has(item.id)}
          onContextMenu={(event) => showMenu(item, event, event.currentTarget.querySelector<HTMLButtonElement>('.work-actions-trigger') || event.currentTarget)}>
          {selectionButton(item)}
          <button className="work-list-row" title={taskExecution(item) ? '双击打开执行会话' : undefined}
            onClick={(event) => clickTask(item, event)} onDoubleClick={() => openTaskThread(item)}>
            <small className="work-card-id">{cardsShow('priority') && <WorkPriorityIcon priority={item.priority} />}{taskNumber(item)}</small>
            <span className="work-list-name"><strong>{item.title}</strong>
              {!shelf && <small>{[cardsShow('project') && !project && projectMap.get(item.projectId || '')?.name,
                cardsShow('assignee') && (item.assignee ? ownerMap.get(item.assignee.id) || '执行者已移除' : item.workerRole || '默认 Codex')].filter(Boolean).join(' · ')}</small>}
            </span>{shelf ? <small>{workDate(item.trashedAt || item.archivedAt || item.updatedAt, true)}</small> : <WorkState item={item} waitingInput={waitingInput(item)} blocked={blocked(item)} />}
          </button>
          {taskExecution(item) && <button type="button" className="icon-button work-list-chat" title="打开执行会话" aria-label={`打开执行会话 ${taskNumber(item)}`}
            onClick={() => openTaskThread(item)}><ArrowUpRight size={15} /></button>}
          {menuButton(item, 'work-list-menu')}
        </article>)}
      </div>}
    </section>
    {detail && <WorkInspectorPanel full={fullDetail} storageKey={inspectorWidthKey}>
      {artifact ? <DocumentPane key={artifactKey(artifact)} source={artifact} onClose={() => setArtifact(undefined)} onOpenArtifact={openDelivery} /> : <>
      <header className="work-inspector-heading">
        {showingInbox && inbox && (() => {
          const reviews = inbox.records.filter(row => row.target.type === 'review' && !row.archived &&
            inbox.active.has(row.id) && (row.snoozedUntil || 0) <= inbox.now && (!row.snoozedRunId || !inbox.activeRuns.has(row.snoozedRunId)))
          const at = reviews.findIndex(row => row.target.id === detail.id)
          const candidate = (at < 0 ? reviews[0] : reviews[at + 1] || reviews[0])
          if (!candidate || candidate.target.id === detail.id) return
          return <button className="button secondary compact" type="button" onClick={() => {
            inbox.markRead(candidate.id)
            showDetail(candidate.target.id)
          }}>下一条待验收<ChevronRight size={14} /></button>
        })()}
        {detailHistory.length > 0 && <button type="button" className="icon-button" aria-label={'返回任务 ' + detailHistory.at(-1)?.title}
          title={'返回任务 ' + detailHistory.at(-1)?.title} onClick={backToRelated}><ChevronLeft size={16} /></button>}
        <button type="button" className="work-copy-task" title="复制任务编号" aria-label={'复制任务编号 ' + taskNumber(detail)}
          onClick={() => void pocket.copyText(taskNumber(detail)).catch((error) => notify(errorText(error)))}>
          {taskNumber(detail)}<Copy size={13} />
        </button>
        <div className="work-detail-navigation" role="group" aria-label="相邻任务">
          <button className="icon-button" aria-label="上一任务" title="上一任务" disabled={detailIndex < 1} onClick={() => showDetail(rows[detailIndex - 1].id)}><ChevronLeft size={15} /></button>
          <button className="icon-button" aria-label="下一任务" title="下一任务" disabled={detailIndex < 0 || detailIndex >= rows.length - 1} onClick={() => showDetail(rows[detailIndex + 1].id)}><ChevronRight size={15} /></button>
        </div>
        <button className="icon-button" type="button" aria-pressed={!!fullDetail} aria-label={fullDetail ? '侧栏详情' : '整页详情'}
          title={fullDetail ? '侧栏详情' : '整页详情'} onClick={() => onLocationChange((current) => ({ ...current, fullDetail: !current.fullDetail }))}>
          {fullDetail ? <PanelRight size={16} /> : <Maximize2 size={15} />}
        </button>
        {menuButton(detail)}
        <button className="icon-button" aria-label="关闭任务详情" title="关闭任务详情" onClick={closeDetail}><X size={17} /></button>
      </header>
      <div className="work-inspector-scroll" key={detail.id} ref={detailScroll}><div className="work-detail">
        <div className="work-detail-hero">
          <div className="work-detail-title"><h2 ref={detailHeading} tabIndex={-1}>{detail.title}</h2><WorkState item={detail} waitingInput={waitingInput(detail)} blocked={blocked(detail)} /></div>
          <div className="work-detail-meta">
            {detail.legacyTaskCode && <span>原编号 {detail.legacyTaskCode}</span>}
            {detailProject && <button type="button" className="button secondary compact" title="打开项目看板"
              onClick={() => { drillProject(detailProject.id, ''); setFormat('board') }}><Folder size={14} />{detailProject.name}</button>}
            {(detail.assignee || detail.workerRole) && <span>{assigneeIcon(detail, 17)}
              {detail.assignee ? ownerMap.get(detail.assignee.id) : detail.workerRole}
            </span>}
            <span><WorkPriorityIcon priority={detail.priority} />{priorities[detail.priority]}</span>
            {detail.dueAt && <span><CalendarDays size={14} />{workDate(detail.dueAt)} 截止</span>}
            {detail.isolate && <span><GitBranch size={14} />独立 Git 工作树</span>}
            {detail.continueAgentChat && <span><GitBranch size={14} />从 Agent 会话分支</span>}
            {detail.labels.map((label) => <span key={label}>{label}</span>)}
          </div>
          {detail.error && <p role="alert" className="check-error">{detail.error}</p>}
          {detail.queueReason && <p className="work-detail-note">{detail.queueReason}</p>}
          {detail.tracking && detail.runId && !detail.remoteBoard && <div className="work-detail-actions">
            <button className="button secondary compact" disabled={!!launching} onClick={() => void perform(detail, () =>
              pocket.reconcileWorkExecution({ id: detail.id, runId: detail.runId! }))}><RefreshCw size={14} />核对原执行</button>
            {detail.tracking === 'unverified' && <button className="button secondary compact" disabled={!!launching}
              onClick={() => setConfirmInterrupted(true)}>确认原执行已中断</button>}
          </div>}
          <div className="work-quick-actions" role="group" aria-label="任务快捷操作">
            {detailExecution ? <button className="button primary compact" onClick={() => void openTaskThread(detail)}
              title={!detailRunning ? '在原会话里发送补充要求，Codex 开始后任务进入进行中' : undefined}><ArrowUpRight size={14} />
              {waitingInput(detail) ? '在会话中处理' : detailRunning ? '打开执行会话' : '在会话中继续'}</button>
              : !detailRunning && !detailPending && !detail.remoteBoard && detail.status !== 'review' && detail.status !== 'done' && detail.status !== 'canceled' &&
                <button className="button primary compact" disabled={!!launching || blocked(detail)} title={blocked(detail) ? '前置任务完成后可派发' : undefined}
                  onClick={() => {
                    if (detail.workflowId || dispatchAssignee?.kind === 'squad' || dispatchAssignee?.kind === 'member') void dispatch(detail)
                    else setDispatchDraft({ id: detail.id, settings: detail.executionSettings })
                  }}><Terminal size={14} />交给 {executionScope({ ...detail, assignee: dispatchAssignee }).agent?.name || 'Codex'}</button>}
            {detailPlan && <button className="button secondary compact" type="button" disabled={!!launching || !!editing}
              title={'查看「' + detailPlan.title + '」的卡片、负责人和依赖'} onClick={() => {
                setPlanDispatchSummary(undefined)
                setPlanPreview({ workspaceId: detail.workspaceId, requestId: detailPlan.id })
              }}><ListChecks size={14} />预览整组计划</button>}
            <button className="button secondary compact" onClick={() => { draftBase.current = detail; setEditing(detail) }}><Pencil size={14} />编辑</button>
            {detail.status === 'review' && <button className={'button compact ' + (detailExecution ? 'secondary' : 'primary')}
              onClick={() => setDetailLanding({ id: detail.id, section: 'acceptance' })}><ClipboardCheck size={14} />去验收</button>}
          </div>
          <div className="work-detail-utilities">
            {!detailRunning && !detailPending && !detail.remoteBoard && (!detailExecution || detail.status === 'blocked') &&
              <button className="button secondary compact" onClick={() => setBindChat(true)}>绑定已有会话</button>}
            {!detailRunning && !detailPending && detail.status !== 'done' && detail.status !== 'canceled' &&
              <button className="button secondary compact" onClick={() => transition(detail, { status: detail.status === 'blocked' ? 'queued' : 'blocked' })}><CircleAlert size={14} />{detail.status === 'blocked' ? '恢复待办' : '标记阻塞'}</button>}
            {onDraftPrompt && <WorkPromptActions notify={notify} workspaceId={scope.id} canRun={!!detailExecution} onRun={(prompt) => onDraftPrompt(detail, prompt)} />}
            {(detail.serviceUrl || detailProject?.serviceUrl) && <button className="button secondary compact" onClick={() => openService((detail.serviceUrl || detailProject?.serviceUrl)!)}><ArrowUpRight size={14} />打开服务</button>}
          </div>
        </div>
        {planDispatchSummary && planDispatchSummary.workspaceId === detail.workspaceId && planDispatchSummary.requestId === detailPlan?.id &&
          <p className="work-detail-note" role="status">{planDispatchSummary.message}</p>}
        {!!Object.keys(detail.customFields || {}).length && <dl className="work-detail-meta">{Object.entries(detail.customFields || {}).map(([name, value]) =>
          <div key={name}><dt>{name}</dt><dd>{String(value)}</dd></div>)}</dl>}
        {detail.description && <section className="work-detail-section" data-work-section="description" tabIndex={-1}>
          <div className="work-section-head"><h3><FileText size={16} />任务说明</h3>
          <button type="button" className="icon-button" aria-label="引用选中的任务说明" title="引用选中的任务说明"
            onMouseDown={(event) => event.preventDefault()} onClick={() => {
            const selected = window.getSelection()
            if (!selected?.anchorNode || !selected.focusNode || !descriptionRef.current?.contains(selected.anchorNode) || !descriptionRef.current.contains(selected.focusNode) || !selected.toString().trim()) {
              notify('请先选中任务说明中的段落。'); return
            }
            setQuotedPassage({ text: selected.toString().trim().slice(0, 12000) })
          }}><Quote size={15} /></button></div>
          <div className="session-message-body" ref={descriptionRef}><Markdown text={detail.description} openFile={openTaskFile} onFileContextMenu={fileActions.showMenu} /></div>
        </section>}
        {(detail.acceptance || detail.reviewRequired || detail.status === 'review') && <section className="work-detail-section" data-work-section="acceptance" tabIndex={-1}>
          <h3><ClipboardCheck size={15} /> 验收标准</h3>
          {detail.acceptance ? <div className="session-message-body"><Markdown text={detail.acceptance} openFile={openTaskFile} onFileContextMenu={fileActions.showMenu} /></div> : <p>完成后由你验收。</p>}
          <WorkAcceptanceChecks item={detail} checks={checks} notify={notify} openThread={onOpenThread} />
          {detail.status === 'review' && <>
            {detail.summary && <button type="button" className="button text-button compact work-source-link"
              onClick={() => setDetailLanding({ id: detail.id, section: 'summary' })}><FileText size={14} />查看交付摘要</button>}
            {queuedAfterReview.length > 0 && <div className="work-link-group">
              <small>验收通过后，以下已排队任务会在前置齐全时自动执行。</small>
              {queuedAfterReview.map((item) => linkedTask(item.id, dependenciesFor(item).some((id) => id !== detail.id) ? '还有其他前置' : undefined))}
            </div>}
            <div className="work-detail-actions">
              <button type="button" className="button primary compact" disabled={!!launching}
                title={confirmReviewDispatch ? '通过后可确认派发至' + statuses[nextReviewStage] : undefined}
                onClick={() => transition(detail, { status: nextReviewStage })}><CircleCheck size={14} />
                {confirmReviewDispatch ? '验收通过…' : '验收通过'}</button>
              <RequestChanges key={detail.id} item={detail} checks={checks} disabled={!!launching || blocked(detail)}
                recipient={returnRecipient} currentRecipient={currentRecipient} destination={returnStage !== 'queued' && !returnRule?.autoDispatch
                  ? '退回' + statuses[returnStage] : '退回并派发'} />
            </div>
          </>}
        </section>}
        {!!detail.summary && <section className="work-detail-section" data-work-section="summary" tabIndex={-1}>
          <h3><FileText size={15} /> 交付摘要</h3>
          <div className="session-message-body"><Markdown text={detail.summary} visualizationSource={taskFileSource} openFile={openTaskFile} onFileContextMenu={fileActions.showMenu} /></div>
        </section>}
        <WorkExecutionPrompt key={detail.id + '-execution-prompt'} item={detail} hidden={hidden} hostId={needsActiveHost(detail) ? activeHost?.id : undefined} notify={notify} />
        <WorkCollaboration key={detail.id + '-collaboration'} item={detail} team={team} hosts={hosts} onOpenThread={onOpenThread} />
        <WorkDiscussion key={detail.id} item={detail} notify={notify} draft={discussionDrafts.current.get(detail.id)}
          onDraftChange={(draft) => {
            if (draft.text || draft.reference) discussionDrafts.current.set(detail.id, draft)
            else discussionDrafts.current.delete(detail.id)
          }}
          activeAgentName={ownerMap.get(detail.attempts?.find(({ id }) => id === detail.runId)?.agentId || detail.assignee?.id || '')}
          quotedPassage={quotedPassage} onConvert={(body, commentId) => {
          const description = body + '\n\n来源：' + taskNumber(detail) + ' · 留言 ' + commentId
          void pocket.saveWorkItem({ title: body.replace(/^> /gm, '').split(/\r?\n/).find(Boolean)?.slice(0, 150) || '审核修改', description,
            workspaceId: scope.id, parentId: detail.id, projectId: detail.projectId, hostId: detail.hostId, directory: detail.directory,
            sourceSessionId: detail.sessionId, sourceHostId: detail.sessionHostId || detail.hostId,
          }).then((item) => showDetail(item.id)).catch((error) => notify(errorText(error)))
        }} />
        {detail.stageHandoff && <section className="work-detail-section">
          <h3><Network size={15} /> 项目阶段 · {statuses[detail.stageHandoff.stage]}</h3>
          {detail.stageHandoff.assignee && <p>阶段执行者 · {ownerMap.get(detail.stageHandoff.assignee.id) || 'Codex'}</p>}
          {detail.stageHandoff.instructions && <div className="session-message-body"><Markdown text={detail.stageHandoff.instructions} /></div>}
          {detail.status !== 'review' && !detailRunning && !detailPending && <div className="work-detail-actions">
            {detail.stageHandoff.next && <button type="button" className="button secondary compact" onClick={() => transition(detail, { status: detail.stageHandoff?.next })}>推进到{statuses[detail.stageHandoff.next]}</button>}
            {detail.stageHandoff.returnTo && <button type="button" className="button secondary compact" onClick={() => transition(detail, { status: detail.stageHandoff?.returnTo })}>退回{statuses[detail.stageHandoff.returnTo]}</button>}
          </div>}
        </section>}
        <section className="work-detail-section" data-work-section="dependencies" tabIndex={-1}>
          <div className="work-section-head">
            <h3><GitBranch size={15} /> 子任务与依赖</h3>
            <div className="work-detail-actions">
              {children.length >= 2 && <button type="button" className="button secondary compact" onClick={() => setOrganize('batch')}>按批次放行</button>}
              {detailSquadPlan && !detail.remoteBoard && <button type="button" className="button secondary compact"
                disabled={!!launching || detailRunning || !!(detailSquadPlan.replan && detailPending)}
                onClick={() => setReplanSquad({ id: detail.id, note: detailSquadPlan.replan?.note || '' })}><RefreshCw size={14} />
                {detailSquadPlan.replan ? detailPending ? '重新分工已排队' : '继续重新分工' : '重新分工'}</button>}
              <button type="button" className="button secondary compact" onClick={() => onPlanWork(detailProject, detail)}><Bot size={14} />Agent 规划</button>
              <button type="button" className="button secondary compact" onClick={() => onCreateTask('queued', detailProject, detail.id)}>
                <Plus size={14} />新建子任务
              </button>
            </div>
          </div>
          {!!detail.mergedSources?.length && <div className="work-link-group"><small>已合并的来源</small>{detail.mergedSources.map(({ id }) => linkedTask(id))}</div>}
          {items.length > 1 && <button className="button secondary compact" onClick={() => setOrganize('merge')}>合并重复任务</button>}
          {!!parent && <div className="work-link-group"><small>父任务</small>{linkedTask(parent.id)}</div>}
          {!!orderedDependencies.length && <div className="work-link-group"><small>前置任务{unresolved.size > 0 && ' · ' + unresolved.size + ' 项未满足'}</small>
            {orderedDependencies.map((id) => {
              const item = allById.get(id)
              const reason = !unresolved.has(id) ? undefined : !item ? '前置任务当前无法读取' : item.trashedAt ? '已在回收站'
                : item.status === 'review' ? '待验收通过' : item.status === 'canceled' ? '取消后仍需处理' : '等待完成'
              return linkedTask(id, reason)
            })}
          </div>}
          {detail.allowCanceledDependencies && <p>已取消的前置任务允许通过。</p>}
          {!!detailSquadPlan?.memberIds?.length && <div className="work-link-group">
            <small>当前小队分工 · 第 {detailSquadPlan.generation || 1} 次</small>
            {detailSquadPlan.memberIds.map((id) => linkedTask(id, detailSquadPlan.reusedIds?.includes(id) ? '沿用已有成果' : undefined))}
          </div>}
          {!!children.some(({ id }) => !detailSquadPlan?.memberIds?.includes(id)) && <div className="work-link-group"><small>子任务</small>
            {children.filter(({ id }) => !detailSquadPlan?.memberIds?.includes(id)).map(({ id, planRequest }) => linkedTask(id,
              detailSquadPlan?.memberIds && planRequest?.squadId === detailSquadPlan.squadId ? '已移出当前分工' : undefined))}
          </div>}
          {!!dependents.length && <div className="work-link-group"><small>依赖此任务</small>{dependents.map(({ id }) => linkedTask(id))}</div>}
          {!parent && !detail.dependencies?.length && !children.length && !dependents.length && <p>尚无子任务或前置任务。</p>}
        </section>
        {(workflow || workflowRun || workflowOptions.length > 0) && <section className="work-detail-section">
          <div className="work-section-head">
            <h3><Network size={15} /> 关联工作流</h3>
            {!!workflowOptions.length && !detailRunning && !detailPending && !detail.remoteBoard && <button type="button" className="button secondary compact"
              onClick={() => setWorkflowTarget(workflow?.id || '')}><Terminal size={14} />运行工作流</button>}
          </div>
          {workflow ? <button className="work-linked-task" type="button" onClick={() => onOpenWorkflow?.(workflow.id, workflowRun?.id)}>
            <Network size={14} /><span>{workflow.name}</span>
            {workflowRun && <span className={'work-state state-' + workflowRun.status}>{runStatuses[workflowRun.status] || workflowRun.status}</span>}
            <ArrowUpRight size={14} />
          </button> : <p>{workflowRun?.title || '没有关联的工作流。'}</p>}
        </section>}
        {(detail.sourceSessionId || detail.planRequest?.sessionId || !!detail.attempts?.length || !!detail.handoffs?.length ||
          detail.sourceChats?.some(chat => chat.followUp || chat.migrated)) && <section className="work-detail-section">
          <h3><History size={15} /> 执行记录</h3>
          {latestFollowUpLink(detail)}
          {detail.sourceChats?.filter(chat => chat.migrated).map(chat => <button type="button" className="button secondary compact work-source-link"
            key={chat.hostId + ':' + chat.sessionId} onClick={() => onOpenThread(chat.sessionId, chat.hostId, chat.directory)}>
            <ArrowUpRight size={14} />迁移前的会话 · {hostName(chat.hostId)}
          </button>)}
          {detail.sourceSessionId && <button type="button" className="button secondary compact work-source-link"
            onClick={() => onOpenThread(detail.sourceSessionId!, detail.sourceHostId || detail.hostId || 'local', detail.sourceDirectory || '')}>
            <ArrowUpRight size={14} />来源会话
          </button>}
          {detail.planRequest?.sessionId && <button type="button" className="button secondary compact work-source-link" title={detail.planRequest.title}
            onClick={() => {
              const plan = detail.planRequest
              if (plan?.sessionId) onOpenThread(plan.sessionId, plan.hostId || detail.hostId || 'local', plan.directory || detail.directory || '')
            }}><AgentAvatar identity={detail.planRequest.agentId || 'Codex'} icon={agentMap.get(detail.planRequest.agentId || '')?.icon} size={17} />规划会话{detail.planRequest.agentId && ownerMap.has(detail.planRequest.agentId) && ' · ' + ownerMap.get(detail.planRequest.agentId)}
          </button>}
          {!!detail.attempts?.length && <ol className="work-attempts">
            {[...detail.attempts].sort((a, b) => b.startedAt - a.startedAt).map((attempt) => {
              const attemptWorkflow = workflowRuns.find(({ id }) => id === attempt.id)
              return <li key={attempt.id}>
              <div className="work-attempt-head">
                {attempt.agentId && <AgentAvatar identity={attempt.agentId} icon={agentMap.get(attempt.agentId)?.icon} size={18} />}
                <strong>{attemptWorkflow?.title || ownerMap.get(attempt.agentId || '') || 'Codex'} <small>· {attempt.squadPhase === 'planning' ? '小队分工 · ' : attempt.squadPhase === 'synthesis' ? '队长复核 · ' : ''}{attempt.squadGeneration && attempt.squadGeneration > 1 ? `第 ${attempt.squadGeneration} 次 · ` : ''}{hostName(attempt.hostId)}</small></strong>
                <span className={'work-state state-' + attempt.status}>{runStatuses[attempt.status] || attempt.status}</span>
                {attempt.sessionId && <button type="button" className="icon-button" title="查看本次执行" aria-label="查看本次执行"
                  onClick={() => setInspectionId(attempt.id)}>
                  <Terminal size={15} />
                </button>}
                {attemptWorkflow && <button type="button" className="icon-button" title="打开工作流运行" aria-label="打开工作流运行"
                  onClick={() => onOpenWorkflow?.(attemptWorkflow.workflowId, attemptWorkflow.id)}><ArrowUpRight size={15} /></button>}
              </div>
              <small>{workDate(attempt.startedAt, true)}{attempt.finishedAt && ' – ' + workDate(attempt.finishedAt, true)}</small>
              {attempt.error && <p className="work-overdue">{attempt.error}</p>}
              {attempt.prompt && <details className="work-execution-prompt"><summary>本次执行提示词</summary>
                <WorkPromptText prompt={attempt.prompt} instructions={attempt.instructions} notify={notify} />
              </details>}
              {!!attempt.prerequisiteBriefings?.length && <details className="work-execution-prompt"><summary>本次收到的前置交接</summary>
                {attempt.prerequisiteBriefings.map(({ id, briefing, session, files }) => <div key={id} className="work-detail-section">
                  {linkedTask(id)}
                  {briefing && <Markdown text={briefing} />}
                  {session?.id && session.hostId && <button type="button" className="button text-button compact" onClick={() =>
                    onOpenThread(session.id!, session.hostId!, session.directory || '', { turnId: session.turnId })}>打开交付会话</button>}
                  {files?.map((file, index) => {
                    const host = hosts.find(({ id }) => id === (file.hostId || session?.hostId || 'local'))
                    const source = host && createArtifactSource(file.path, { host: host.alias, cacheHost: host.id,
                      cwd: file.directory || session?.directory || host.cwd, id: file.sessionId || session?.id })
                    return source ? <button key={file.path + index} type="button" className="button text-button compact"
                      onClick={() => openDelivery(source)}>{file.label || file.path}</button> : <small key={file.path + index}>{file.label || file.path}</small>
                  })}
                </div>)}
              </details>}
              {attempt.status !== 'running' && !attemptWorkflow && <div className="work-detail-actions">
                <button className="button secondary compact" disabled={!!launching || detailRunning || detailPending || blocked(detail) || !attempt.prompt || !attempt.hostId || !attempt.directory}
                  title={!attempt.prompt || !attempt.hostId || !attempt.directory ? '此执行没有保存原始提示词或执行环境' : '使用此记录中的提示词和执行配置再次运行'}
                  onClick={() => void perform(detail, () => pocket.retryWorkAttempt({ id: detail.id, attemptId: attempt.id }))}><RefreshCw size={13} />按本次提示词重试</button>
                {attempt.model && <small>{[attempt.model, attempt.effort].filter(Boolean).join(' · ')}</small>}
              </div>}
              </li>
            })}
          </ol>}
          {!!detail.handoffs?.length && <details className="work-handoffs">
            <summary>交接记录（{detail.handoffs.length}）</summary>
            <ol className="work-attempts">
              {[...detail.handoffs].reverse().map((item, index) => <li key={item.at + ':' + index}>
                <div className="work-attempt-head">
                  <strong>{ownerMap.get(item.fromAgentId || '') || 'Codex'} → {item.agentName || ownerMap.get(item.agentId) || '智能体'}</strong>
                  <small>{workDate(item.at, true)}</small>
                  {item.sessionId && <button type="button" className="icon-button" title="打开交接前会话" aria-label="打开交接前会话"
                    onClick={() => {
                      const attempt = [...(detail.attempts || [])].reverse().find((entry) => entry.sessionId === item.sessionId &&
                        (!item.hostId || entry.hostId === item.hostId) && entry.startedAt <= item.at)
                      onOpenThread(item.sessionId!, item.hostId || attempt?.hostId || detail.hostId || 'local',
                        item.directory || attempt?.directory || detail.directory || '', { turnId: item.turnId || attempt?.turnId })
                    }}><ArrowUpRight size={15} /></button>}
                </div>
                {item.note && <p className="work-detail-note">{item.note}</p>}
              </li>)}
            </ol>
          </details>}
        </section>}
        <WorkTimeline item={detail} statuses={statuses} onOpenThread={onOpenThread} />
        <div className="work-detail-actions">
          <button className="button secondary compact" onClick={() => void change(detail, {
            subscribers: detail.subscribers.includes(myId) ? detail.subscribers.filter((id) => id !== myId) : [...detail.subscribers, myId],
          })}>{detail.subscribers.includes(myId) ? <><BellOff size={14} />取消订阅</> : <><Bell size={14} />订阅</>}</button>
          <button className="button secondary compact" onClick={() => void pocket.revealWorkItem(detail.id).catch((error) => notify(errorText(error)))}><FileText size={14} />Markdown</button>
          {detail.status !== 'done' && detail.status !== 'canceled' && <button className="button secondary compact" onClick={() => onSchedule(detail.id)}>添加唤醒</button>}
          {detail.status === 'queued' && !detailPending && <button className="button secondary compact" onClick={() => void change(detail, { status: 'claimed', assignee: detail.assignee || { kind: 'member', id: myId } })}>领取</button>}
          {detailPending && <button className="button secondary compact" onClick={() => void withdraw(detail.id)}>撤回派发</button>}
          {detailRunning && detail.tracking !== 'unverified' && <button className="button danger compact" disabled={!!launching} onClick={() => void perform(detail, () =>
            workflowRun?.status === 'running' && detail.workflowId ? pocket.stopWorkflow(detail.workflowId) : pocket.stopWorkItem(detail.id)
          )}><Square size={14} />停止执行</button>}
          {!detailRunning && !detailPending && !detail.remoteBoard && detail.status !== 'done' && detail.status !== 'canceled' &&
            handoffCandidates.length > 0 &&
            <button className="button secondary compact" onClick={() => setHandoff({ agentId: '', note: '' })}><UserRound size={14} />交接给智能体</button>}
          {format === 'board' && sort === 'manual' && (() => {
            const status = boardLane(detail, blocked(detail))
            const customStageId = customStages.find(stage => stage.id === detail.customStageId)?.id
            const lane = { id: customStageId || status, status, customStageId, projectId: project?.id }
            const ids = sortWorkItems(items.filter(item => laneContains(lane, item)), 'manual').map(item => item.id)
            const index = ids.indexOf(detail.id)
            return <>
              <button className="icon-button" aria-label="上移任务" title="上移任务" disabled={index < 1} onClick={() => void placeCard(detail, lane, { id: ids[index - 1], after: false })}><ArrowUp size={15} /></button>
              <button className="icon-button" aria-label="下移任务" title="下移任务" disabled={index < 0 || index >= ids.length - 1} onClick={() => void placeCard(detail, lane, { id: ids[index + 1], after: true })}><ArrowDown size={15} /></button>
            </>
          })()}
        </div>
      </div></div></>}
    </WorkInspectorPanel>}
    {storedDetail && <WorkInspectorPanel storageKey={inspectorWidthKey}>
      {artifact ? <DocumentPane key={artifactKey(artifact)} source={artifact} onClose={() => setArtifact(undefined)} onOpenArtifact={openDelivery} /> : <>
      <header className="work-inspector-heading"><span>{taskNumber(storedDetail)}</span>{menuButton(storedDetail)}
        {detailHistory.length > 0 && <button type="button" className="icon-button" aria-label={'返回任务 ' + detailHistory.at(-1)?.title}
          title={'返回任务 ' + detailHistory.at(-1)?.title} onClick={backToRelated}><ChevronLeft size={16} /></button>}
        <button className="icon-button" aria-label="关闭任务详情" title="关闭任务详情" onClick={closeDetail}><X size={17} /></button>
      </header>
      <div className="work-inspector-scroll" key={storedDetail.id} ref={detailScroll}><div className="work-detail">
        <div className="work-detail-title"><h2 ref={detailHeading} tabIndex={-1}>{storedDetail.title}</h2><span className="work-state">{shelf === 'trash' ? '回收站' : '已归档'}</span></div>
        <div className="work-detail-meta"><span>{statuses[storedDetail.status]}</span>{storedDetail.projectId && <span>{projectMap.get(storedDetail.projectId)?.name}</span>}</div>
        <div className="work-quick-actions">
          <button type="button" className="button secondary compact" disabled={bulkRunning} onClick={() => requestAction('restore', [storedDetail.id])}>
            <ArchiveRestore size={14} />{storedDetail.trashedAt && storedDetail.archivedAt ? '恢复到归档' : '恢复到看板'}
          </button>
          {taskExecution(storedDetail) && <button type="button" className="button secondary compact" onClick={() => openTaskThread(storedDetail)}><ArrowUpRight size={14} />打开执行会话</button>}
          {latestFollowUpLink(storedDetail)}
          <button type="button" className="button secondary compact" onClick={() => void pocket.revealWorkItem(storedDetail.id).catch((error) => notify(errorText(error)))}><FileText size={14} />Markdown</button>
          <button type="button" className="button danger compact" disabled={bulkRunning} onClick={() => requestAction('purge', [storedDetail.id])}>
            <Trash2 size={14} />永久删除…</button>
        </div>
        {storedDetail.description && <section className="work-detail-section"><h3><FileText size={15} />任务说明</h3>
          <div className="session-message-body"><Markdown text={storedDetail.description} openFile={openTaskFile} onFileContextMenu={fileActions.showMenu} /></div></section>}
        {storedDetail.acceptance && <section className="work-detail-section"><h3><ClipboardCheck size={15} />验收标准</h3>
          <div className="session-message-body"><Markdown text={storedDetail.acceptance} openFile={openTaskFile} onFileContextMenu={fileActions.showMenu} /></div></section>}
        {storedDetail.summary && <section className="work-detail-section"><h3><FileText size={15} />交付摘要</h3>
          <div className="session-message-body"><Markdown text={storedDetail.summary} visualizationSource={taskFileSource} openFile={openTaskFile} onFileContextMenu={fileActions.showMenu} /></div></section>}
        {storedDetail.mergedInto && <section className="work-detail-section"><h3>合并到</h3>{linkedTask(storedDetail.mergedInto)}</section>}
        {storedDetail.parentId && <section className="work-detail-section"><h3>父任务</h3>{linkedTask(storedDetail.parentId)}</section>}
        {!!storedDetail.dependencies?.length && <section className="work-detail-section"><h3>前置任务</h3>{storedDetail.dependencies.map((id) => linkedTask(id))}</section>}
        <WorkCollaboration key={storedDetail.id + '-collaboration'} item={storedDetail} team={team} hosts={hosts} onOpenThread={onOpenThread} />
        <WorkDiscussion key={storedDetail.id} item={storedDetail} notify={notify} />
        <WorkTimeline item={storedDetail} statuses={statuses} onOpenThread={onOpenThread} />
      </div></div></>}
    </WorkInspectorPanel>}
    {menu && menuItem && <WorkActionMenu anchor={menu} item={menuItem} canOpenChat={!!taskExecution(menuItem)} close={() => setMenu(undefined)} choose={chooseAction} />}
    {!hidden && projectMenu && (() => {
      const { project: row, anchor } = projectMenu
      const run = (action: () => void) => { setProjectMenu(undefined); action() }
      const copy = (directory: string) => run(() => { void pocket.copyText(directory).catch(error => notify(errorText(error))) })
      return <ActionMenu anchor={anchor} className="work-action-menu" label="项目操作" close={() => setProjectMenu(undefined)}>
        {row.directory && <button type="button" role="menuitem" title={row.directory} onClick={() => copy(row.directory)}><Copy size={15} />复制项目路径</button>}
        {row.environments?.map(({ hostId, directory }) => <button key={hostId + ':' + directory} type="button" role="menuitem" title={directory}
          onClick={() => copy(directory)}><Copy size={15} />复制路径 · {hosts.find(host => host.id === hostId)?.name || hostId} · {directory.split(/[\\/]/).filter(Boolean).at(-1) || directory}</button>)}
        <hr />
        {row.directory && onNewProjectChat && <button type="button" role="menuitem" onClick={() => run(() => onNewProjectChat(row))}><Plus size={15} />在项目中开始会话</button>}
        {onOpenDocuments && <button type="button" role="menuitem" onClick={() => run(() => onOpenDocuments(row.id))}><FileText size={15} />打开项目资料</button>}
        {!row.archivedAt && <button type="button" role="menuitem" onClick={() => run(() => onCreateTask('queued', row))}><Plus size={15} />新建任务</button>}
        <button type="button" role="menuitem" onClick={() => run(() => {
          void pocket.saveTeamRecord({ kind: 'project', record: { ...row, pinned: !row.pinned } }).catch(error => notify(errorText(error)))
        })}><Bookmark size={15} />{row.pinned ? '取消置顶项目' : '置顶项目'}</button>
        <button type="button" role="menuitem" onClick={() => run(() => setProjectEditor(row))}><Pencil size={15} />编辑项目</button>
      </ActionMenu>
    })()}
    {detail && organize && <WorkOrganize key={detail.id + organize} mode={organize} primary={detail} items={organize === 'batch' ? children : items.filter(({ id }) => id !== detail.id)}
      number={taskNumber} onClose={() => setOrganize(undefined)} notify={notify} />}
    {purgeIds.length > 0 && <Dialog title="永久删除任务" onClose={() => { if (!bulkRunning) setPurgeIds([]) }}>
      <div className="form-stack">
        <p>将永久删除 {purgeIds.length} 张任务卡及其 Markdown 文件。此操作无法撤销。执行会话仍可在会话页打开。</p>
        <ul className="work-purge-list">{purgeIds.map((id) => { const card = allById.get(id); return card && <li key={id}>{taskNumber(card)} · {card.title}</li> })}</ul>
        {purgeReferences.length > 0 && <p className="check-error">请先解除以下任务的父任务或前置依赖：{purgeReferences.map(taskNumber).join('、')}。</p>}
        <div className="form-actions"><button autoFocus className="button secondary" disabled={bulkRunning} onClick={() => setPurgeIds([])}>取消</button>
          <button className="button danger" disabled={bulkRunning || !!purgeReferences.length} onClick={() => void manageCards('purge', purgeIds)}>永久删除</button></div>
      </div>
    </Dialog>}
    {detail && inspected?.sessionId && <RunInspector hosts={hosts}
      target={{ hostId: inspected.hostId || detail.sessionHostId || detail.hostId || 'local', sessionId: inspected.sessionId,
        turnId: inspected.turnId, directory: inspected.directory || detail.directory, title: taskNumber(detail) + ' · 本次执行',
        agentId: inspected.agentId, agentName: ownerMap.get(inspected.agentId || ''), agentIcon: agentMap.get(inspected.agentId || '')?.icon,
        running: inspected.status === 'running', structuredReport: isLegacyTaskReport(detail, inspected),
        summary: inspected.summary, error: inspected.error, usage: inspected.usage }}
      onClose={() => setInspectionId(undefined)} onOpenSession={onOpenThread} />}
    {saveViewName !== undefined && <Dialog title="保存当前视图" onClose={() => setSaveViewName(undefined)}>
      <form className="form-stack" onSubmit={(event) => { event.preventDefault(); if (saveViewName.trim()) saveView(saveViewName.trim()) }}>
        <label>视图名称<input autoFocus required maxLength={64} value={saveViewName} onChange={(event) => setSaveViewName(event.target.value)} /></label>
        <div className="form-actions"><button type="button" className="button secondary" onClick={() => setSaveViewName(undefined)}>取消</button><button type="submit" className="button primary">保存</button></div>
      </form>
    </Dialog>}
    {stageConfirm && <Dialog title={'进入' + statuses[stageConfirm.patch.status || 'queued']} onClose={() => { if (!launching) setStageConfirm(undefined) }}>
      <div className="form-stack">
        <p>此项目阶段配置了 Codex 派发。你可以确认派发，或仅改变任务阶段。</p>
        {stageConfirm.item.status === 'review' && <p>通过后进入{statuses[stageConfirm.patch.status || 'queued']}。接手人是{
          ownerMap.get((stageRule(stageConfirm.item, stageConfirm.patch.status)?.assignee || stageConfirm.item.assignee)?.id || '') || '默认 Codex'
        }。</p>}
        <div className="form-actions"><button type="button" className="button secondary" disabled={!!launching} onClick={() => void resolveStage(false)}>仅改变阶段</button>
          <button type="button" className="button primary" disabled={!!launching} onClick={() => void resolveStage(true)}>确认并派发</button></div>
      </div>
    </Dialog>}
    {detail && detailSquadPlan && replanSquad?.id === detail.id && <Dialog title="重新分工" onClose={() => { if (!launching) setReplanSquad(undefined) }}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        void perform(detail, () => pocket.replanSquad({ id: detail.id, workspaceId: scope.id, note: replanSquad.note })).then((saved) => {
          if (saved) setReplanSquad(undefined)
        })
      }}>
        <p>队长将按最新要求复用仍有效的已完成子卡，派发剩余工作。旧子卡和会话保留。</p>
        <label>这次要调整什么<textarea autoFocus rows={4} maxLength={6000} readOnly={!!detailSquadPlan.replan} value={replanSquad.note}
          onChange={(event) => setReplanSquad({ id: detail.id, note: event.target.value })} /></label>
        <div className="form-actions"><button type="button" className="button secondary compact" disabled={!!launching} onClick={() => setReplanSquad(undefined)}>取消</button>
          <button type="submit" className="button primary compact" disabled={!!launching}>交给队长</button></div>
      </form>
    </Dialog>}
    {detail && handoff && <Dialog title="交接给智能体" onClose={() => { if (!launching) setHandoff(undefined) }}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        const { agentId, note, directory } = handoff
        const destination = handoffMoves && handoffAgent && directory?.trim() ? { hostId: handoffAgent.hostId, directory: directory.trim() } : undefined
        void perform(detail, () => pocket.handoffWorkItem({ id: detail.id, agentId, note: note.trim() || undefined, destination })).then((saved) => {
          if (saved) setHandoff(undefined)
        })
      }}>
        <label>接手智能体<select autoFocus required value={handoff.agentId} onChange={(event) => {
          const agent = handoffCandidates.find(({ id }) => id === event.target.value)
          const directory = detailProject?.environments?.find(({ hostId }) => hostId === agent?.hostId)?.directory ||
            agent?.directory || hosts.find(({ id }) => id === agent?.hostId)?.cwd
          setHandoff({ ...handoff, agentId: event.target.value, directory })
        }}>
          <option value="">选择智能体</option>{handoffCandidates.map(({ id, name, hostId }) => <option key={id} value={id}>{name} · {hostName(hostId)}</option>)}
        </select></label>
        {handoffMoves && <label>接手目录 · {hostName(handoffAgent.hostId)}<input required value={handoff.directory || ''} placeholder="输入目标主机上的绝对目录"
          onChange={(event) => setHandoff({ ...handoff, directory: event.target.value })} /></label>}
        <label>交接说明<textarea rows={4} maxLength={12000} value={handoff.note} onChange={(event) => setHandoff({ ...handoff, note: event.target.value })}
          placeholder="说明已有成果和下一步" /></label>
        <div className="form-actions"><button type="button" className="button secondary" disabled={!!launching} onClick={() => setHandoff(undefined)}>取消</button>
          <button type="submit" disabled={!handoff.agentId || !!launching || handoffMoves && !handoff.directory?.trim()} className="button primary">
            {handoffMoves ? '迁移并派发' : '交接并派发'}</button></div>
      </form>
    </Dialog>}
    {detail && bindChat && <WorkBindChat item={detail} onClose={() => setBindChat(false)} onBound={saved => {
      setBindChat(false)
      onOpenTaskChat(saved)
    }} />}
    {detail?.runId && confirmInterrupted && <Dialog title="确认原执行已中断" onClose={() => { if (!launching) setConfirmInterrupted(false) }}>
      <div className="form-stack">
        <p>请先检查原会话。确认后，这次执行会保留在历史中，任务可以重新派发。</p>
        <div className="form-actions"><button type="button" className="button secondary" disabled={!!launching} onClick={() => setConfirmInterrupted(false)}>取消</button>
          <button type="button" className="button primary" disabled={!!launching} onClick={() => void perform(detail, () =>
            pocket.reconcileWorkExecution({ id: detail.id, runId: detail.runId!, acknowledgeInterrupted: true })
          ).then(saved => { if (saved) setConfirmInterrupted(false) })}>确认已中断</button></div>
      </div>
    </Dialog>}
    {detail && workflowTarget !== undefined && <Dialog title="为任务运行工作流" onClose={() => { if (!launching) setWorkflowTarget(undefined) }}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        if (!workflowTarget) return
        void perform(detail, () => pocket.runWorkflow({ id: workflowTarget, workId: detail.id })).then((started) => {
          if (started) setWorkflowTarget(undefined)
        })
      }}>
        <label>工作流<select autoFocus required value={workflowTarget} onChange={(event) => setWorkflowTarget(event.target.value)}>
          <option value="">选择工作流</option>{workflowOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <div className="form-actions"><button type="button" className="button secondary" disabled={!!launching} onClick={() => setWorkflowTarget(undefined)}>取消</button>
          <button type="submit" disabled={!workflowTarget || !!launching} className="button primary">运行工作流</button></div>
      </form>
    </Dialog>}
    {dispatchDraft && dispatchItem && <Dialog title="派发任务" onClose={() => { if (!launching) setDispatchDraft(undefined) }}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        void dispatch(dispatchItem, dispatchDraft.settings || {}).then((saved) => {
          if (saved) setDispatchDraft(undefined)
        })
      }}>
        <div>{taskNumber(dispatchItem)} · {dispatchItem.title}</div>
        <WorkExecutionSettingsFields {...executionScope({ ...dispatchItem, assignee: stageRule(dispatchItem, 'running')?.assignee || dispatchItem.assignee })}
          value={dispatchDraft.settings} disabled={!!launching}
          onChange={(settings) => setDispatchDraft({ id: dispatchItem.id, settings })} />
        <div className="form-actions">
          <button type="button" className="button secondary" disabled={!!launching} onClick={() => setDispatchDraft(undefined)}>取消</button>
          <button type="submit" className="button primary" disabled={!!launching || blocked(dispatchItem)}>确认派发</button>
        </div>
      </form>
    </Dialog>}
    {editing && !stageConfirm && <Dialog title="编辑任务" onClose={() => { if (!launching) setEditing(undefined) }}>
      <form className="form-stack work-edit-form" onSubmit={(event) => { event.preventDefault(); void saveTask() }}>
        <label>任务名称<input autoFocus required value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} /></label>
        <label>任务说明<textarea rows={5} placeholder="支持 Markdown" value={editing.description || ''} onChange={(event) => setEditing({ ...editing, description: event.target.value })} /></label>
        <div className="work-form-grid">
          <label>项目<select value={editing.projectId || ''} onChange={(event) => {
            const chosen = projectMap.get(event.target.value)
            setEditing({ ...editing, projectId: chosen?.id, customStageId: chosen?.customStages?.find(({ status }) => status === boardLane(editing as WorkItem))?.id, ...(chosen ? { hostId: chosen.hostId, directory: chosen.directory } : {}) })
          }}>
            <option value="">无项目</option>{projects.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select></label>
          <label>执行者<select value={editing.assignee ? editing.assignee.kind + ':' + editing.assignee.id : ''} onChange={(event) => {
            const item = assigneeOptions.find((row) => row.kind + ':' + row.id === event.target.value)
            setEditing({ ...editing, assignee: item ? { kind: item.kind, id: item.id } : undefined, continueAgentChat: false })
          }}>
            <option value="">默认 Codex</option>
            {editing.assignee?.kind === 'member' && <option value={'member:' + editing.assignee.id}>{ownerMap.get(editing.assignee.id) || '当前成员'}</option>}
            {assigneeOptions.map((row) => <option key={row.kind + row.id} value={row.kind + ':' + row.id}>{row.name}</option>)}
          </select></label>
          <label>状态<select value={editing.status === 'claimed' ? 'queued' : editing.status || 'queued'} onChange={(event) => setEditing({ ...editing, status: event.target.value as WorkStatus, customStageId: undefined })}>
            {editableStates.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            {editing.status === 'failed' && <option value="failed" disabled>失败</option>}
          </select></label>
          {!!projectMap.get(editing.projectId || '')?.customStages?.length && <label>自定义阶段<select value={editing.customStageId || ''} onChange={(event) => setEditing({ ...editing, customStageId: event.target.value || undefined })}>
            <option value="">使用内置状态</option>{projectMap.get(editing.projectId || '')?.customStages?.map(({ id, name, status }) => <option key={id} value={id}>{name} · {statuses[status]}</option>)}
          </select></label>}
          <label>优先级<select value={editing.priority || 'normal'} onChange={(event) => setEditing({ ...editing, priority: event.target.value as WorkPriority })}>
            {Object.entries(priorities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <label>执行环境<select value={editing.hostId || ''} onChange={(event) => setEditing({ ...editing, hostId: event.target.value || undefined, directory: undefined })}>
            <option value="">自动选择</option>{hosts.map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}
          </select></label>
          <label>执行目录<input value={editing.directory || ''} placeholder="沿用智能体或项目目录" onChange={(event) => setEditing({ ...editing, directory: event.target.value })} /></label>
          <label>计划开始<input type="date" value={dateInputValue(editing.plannedStartAt)}
            onChange={(event) => setEditing({ ...editing, plannedStartAt: event.target.value ? new Date(event.target.value + 'T00:00:00').getTime() : undefined })} /></label>
          <label>截止日期<input type="date" value={dateInputValue(editing.dueAt)}
            onChange={(event) => setEditing({ ...editing, dueAt: taskDueAt(event.target.value) })} /></label>
          {(!!workflowOptions.length || editing.workflowId) && <label>关联工作流
            <select disabled={detailRunning} value={editing.workflowId || ''} onChange={(event) => setEditing({ ...editing, workflowId: event.target.value || undefined })}>
              <option value="">无关联</option>{workflowOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>}
        </div>
        {!editing.workflowId && !detail?.attempts?.length && editing.assignee?.kind === 'agent' && <label className="work-toggle">
          <input type="checkbox" checked={!!editing.continueAgentChat} disabled={detailRunning || !!detailPending}
            onChange={event => setEditing({ ...editing, continueAgentChat: event.target.checked })} />从该 Agent 的同项目会话分支
        </label>}
        {!editing.workflowId && editing.assignee?.kind !== 'squad' && editing.assignee?.kind !== 'member' &&
          <WorkExecutionSettingsFields {...executionScope(editing)} value={editing.executionSettings} disabled={!!launching || !!detailPending}
            onChange={(executionSettings) => setEditing({ ...editing, executionSettings: executionSettings || {} })} />}
        <label>运行中的服务地址<input type="url" placeholder="https://…" value={editing.serviceUrl || ''} onChange={(event) => setEditing({ ...editing, serviceUrl: event.target.value })} /></label>
        <WorkCustomFields fields={editing.customFields || {}} onChange={(customFields) => setEditing({ ...editing, customFields })} />
        <label>验收标准<textarea rows={3} maxLength={12000} value={editing.acceptance || ''}
          onChange={(event) => setEditing({ ...editing, acceptance: event.target.value })} /></label>
        <label className="work-toggle"><input type="checkbox" checked={!!editing.reviewRequired || editingRequiresReview}
          disabled={editingRequiresReview} onChange={(event) => setEditing({ ...editing, reviewRequired: event.target.checked })} />需要人工验收</label>
        <label className="work-toggle"><input type="checkbox" checked={!!editing.isolate} disabled={detailRunning}
          onChange={(event) => setEditing({ ...editing, isolate: event.target.checked })} />使用独立 Git 工作树</label>
        <label>交付摘要<textarea rows={2} maxLength={12000} value={editing.summary || ''}
          onChange={(event) => setEditing({ ...editing, summary: event.target.value })} /></label>
        {(items.length > 1 || editing.parentId) && <label>父任务<select value={editing.parentId || ''} disabled={detailRunning}
          onChange={(event) => setEditing({ ...editing, parentId: event.target.value || undefined })}>
          <option value="">无父任务</option>
          {editableParent && (editableParent.archivedAt || editableParent.trashedAt) && <option value={editableParent.id}>{taskNumber(editableParent)} · {editableParent.title}</option>}
          {parentOptions.map((item) => <option key={item.id} value={item.id}>{taskNumber(item)} · {item.title}</option>)}
        </select></label>}
        {dependencyOptions.length > 0 && <fieldset className="work-dependency-fields" disabled={detailRunning}>
          <legend>前置任务（已选 {dependencySelection.size} 项）</legend>
          <label>搜索前置任务<input type="search" value={dependencyQuery} placeholder="任务编号或标题"
            onChange={(event) => setDependencyQuery(event.target.value)} /></label>
          {dependencyQuery.trim() && !visibleDependencies.some((item) => workSearchScore(dependencyQuery, [taskNumber(item), item.title]) >= 0) &&
            <small role="status">没有匹配的前置任务。</small>}
          {visibleDependencies.map((item) => <label key={item.id} className="work-toggle">
            <input type="checkbox" checked={editing.dependencies?.includes(item.id) || false} onChange={(event) => {
              const dependencies = (editing.dependencies || []).filter((id) => id !== item.id)
              setEditing({ ...editing, dependencies: event.target.checked ? [...dependencies, item.id] : dependencies })
            }} />
            <span>{taskNumber(item)} · {item.title}{item.trashedAt ? '（回收站）' : item.archivedAt ? '（已归档）' : ''}</span>
          </label>)}
        </fieldset>}
        {!!editing.dependencies?.length && <label className="work-toggle"><input type="checkbox" checked={!!editing.allowCanceledDependencies} disabled={detailRunning}
          onChange={(event) => setEditing({ ...editing, allowCanceledDependencies: event.target.checked })} />允许通过已取消的前置任务</label>}
        <label>标签<input value={editing.labels?.join(', ') || ''} placeholder="逗号分隔" onChange={(event) => setEditing({ ...editing, labels: event.target.value.split(/[,，]/) })} /></label>
        {detailRunning && changesActiveExecution(editing, draftBase.current) && <small role="status">保存时会先停止当前轮次，原会话和执行记录可以继续查看。</small>}
        <div className="form-actions"><button type="button" className="button secondary" disabled={!!launching} onClick={() => setEditing(undefined)}>取消</button>
          <button type="submit" className="button primary" disabled={!!launching}>{launching === editing.id ? '正在保存…' : detailRunning && changesActiveExecution(editing, draftBase.current) ? '停止本轮并保存' : '保存'}</button></div>
      </form>
    </Dialog>}
    {showStageDirectory && <WorkStageDirectory key={scope.id} workspaceId={scope.id} onClose={() => setShowStageDirectory(false)}
      onSaved={({ stages }) => setWorkspaceStages(stages)} />}
    {projectEditor && !showStageDirectory && <Dialog title={projectMap.has(projectEditor.id) ? '编辑项目' : '新建项目'} onClose={() => setProjectEditor(undefined)}>
      <form className="form-stack work-edit-form" onSubmit={(event) => {
        event.preventDefault()
        void pocket.saveTeamRecord({ kind: 'project', record: projectEditor }).then(() => {
          setSelectedView('project:' + projectEditor.id)
          setProjectEditor(undefined)
        }).catch((error) => notify(errorText(error)))
      }}>
        <label>项目名称<input autoFocus required value={projectEditor.name} onChange={(event) => setProjectEditor({ ...projectEditor, name: event.target.value })} /></label>
        <label>项目分组<input value={projectEditor.folder || ''} maxLength={100} placeholder="例如「研发」，留空则不分组"
          onChange={(event) => setProjectEditor({ ...projectEditor, folder: event.target.value })} /></label>
        <label className="work-toggle"><input type="checkbox" checked={!!projectEditor.pinned} onChange={(event) => setProjectEditor({ ...projectEditor, pinned: event.target.checked })} />置顶项目</label>
        <label className="work-toggle"><input type="checkbox" checked={!!projectEditor.archivedAt} onChange={(event) => setProjectEditor({ ...projectEditor, archivedAt: event.target.checked ? Date.now() : undefined })} />归档项目</label>
        <label>服务地址<input type="url" placeholder="https://…" value={projectEditor.serviceUrl || ''} onChange={(event) => setProjectEditor({ ...projectEditor, serviceUrl: event.target.value })} /></label>
        <label>项目描述<textarea rows={3} value={projectEditor.description} onChange={(event) => setProjectEditor({ ...projectEditor, description: event.target.value })} /></label>
        <label>项目目标<textarea rows={2} maxLength={12000} value={projectEditor.goal || ''} onChange={(event) => setProjectEditor({ ...projectEditor, goal: event.target.value })} /></label>
        <div className="work-form-grid">
          <label>项目状态<select value={projectEditor.status || 'planned'} onChange={(event) => setProjectEditor({ ...projectEditor, status: event.target.value as LocalProject['status'] })}>
            {Object.entries(projectStates).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <label>项目优先级<select value={projectEditor.priority || 'none'} onChange={(event) => setProjectEditor({ ...projectEditor, priority: event.target.value as WorkPriority })}>
            {Object.entries(priorities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <label>默认智能体<select value={projectEditor.defaultAgentId || ''} onChange={(event) => setProjectEditor({ ...projectEditor, defaultAgentId: event.target.value || undefined })}>
            <option value="">默认 Codex</option>{agents.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select></label>
          <label>目标截止日期<input type="date" value={dateInputValue(projectEditor.dueAt)}
            onChange={(event) => setProjectEditor({ ...projectEditor, dueAt: taskDueAt(event.target.value) })} /></label>
          <label>任务并发上限<input type="number" min={1} max={64} placeholder="不限" value={projectEditor.maxConcurrent ?? ''}
            onChange={(event) => setProjectEditor({ ...projectEditor, maxConcurrent: event.target.value ? event.target.valueAsNumber : undefined })} /></label>
        </div>
        <label>默认执行环境<select value={projectEditor.hostId} onChange={(event) => setProjectEditor({ ...projectEditor, hostId: event.target.value, directory: hosts.find((host) => host.id === event.target.value)?.cwd || '' })}>
          {hosts.map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}
        </select></label>
        <label>项目目录<div className="input-row"><input value={projectEditor.directory} placeholder="/path/to/project" onChange={(event) => setProjectEditor({ ...projectEditor, directory: event.target.value })} />
          {projectEditor.hostId === 'local' && <button className="button secondary" type="button" onClick={() => {
            void pocket.chooseDirectory().then((directory) => { if (directory) setProjectEditor({ ...projectEditor, directory }) }).catch((error) => notify(errorText(error)))
          }}><Folder size={15} />选择</button>}</div></label>
        <fieldset className="work-environment-fields">
          <legend>备用执行环境</legend>
          {(projectEditor.environments || []).map((environment, index) => <div className="work-extra-environment" key={index}>
            <select aria-label={`执行环境 ${index + 1}`} value={environment.hostId} onChange={(event) => {
              const host = hosts.find(({ id }) => id === event.target.value)
              if (host) setProjectEditor({ ...projectEditor, environments: projectEditor.environments?.map(
                (item, at) => at === index ? { hostId: host.id, directory: host.cwd } : item,
              ) })
            }}>{hosts.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>
            <input required aria-label={`执行目录 ${index + 1}`} value={environment.directory} placeholder="绝对项目目录"
              onChange={(event) => setProjectEditor({ ...projectEditor, environments: projectEditor.environments?.map(
                (item, at) => at === index ? { ...item, directory: event.target.value } : item,
              ) })} />
            <button type="button" className="icon-button" aria-label={`移除环境 ${index + 1}`}
              onClick={() => setProjectEditor({ ...projectEditor, environments: projectEditor.environments?.filter((_, at) => at !== index) })}><X size={15} /></button>
          </div>)}
          <button type="button" className="button secondary compact" onClick={() => setProjectEditor({
            ...projectEditor,
            environments: [...(projectEditor.environments || []), { hostId: projectEditor.hostId, directory: '' }],
          })}><Plus size={14} />添加环境</button>
        </fieldset>
        <fieldset className="work-stage-fields"><legend>自定义阶段</legend>
          <div className="input-row">
            <select aria-label="选用工作区阶段" value="" onChange={(event) => {
              const selected = workspaceStages.find(({ id }) => id === event.target.value)
              if (selected && !projectEditor.customStages?.some(({ id }) => id === selected.id)) {
                setProjectEditor({ ...projectEditor, customStages: [...(projectEditor.customStages || []), { ...selected }] })
              }
            }}>
              <option value="">从工作区目录选用</option>{workspaceStages.map((stage) => <option key={stage.id} value={stage.id}
                disabled={projectEditor.customStages?.some(({ id }) => id === stage.id)}>{stage.name} · {stageBehaviors[stage.status]}</option>)}
            </select>
            <button type="button" className="button secondary compact" disabled={!workspaceStages.some((stage) => !projectEditor.customStages?.some(({ id }) => id === stage.id))}
              onClick={() => {
                const existing = projectEditor.customStages || []
                setProjectEditor({ ...projectEditor, customStages: [...existing, ...workspaceStages.filter((stage) => !existing.some(({ id }) => id === stage.id))].slice(0, 30) })
              }}>选用全部阶段</button>
            <button type="button" className="button secondary compact" onClick={() => setShowStageDirectory(true)}>编辑工作区目录</button>
          </div>
          {projectEditor.customStages?.map((stage, index) => <div className="work-extra-environment" key={stage.id}>
            <input required aria-label="阶段名称" placeholder="阶段名称" value={stage.name} onChange={(event) => updateCustomStage(stage.id, { name: event.target.value })} />
            <input type="color" aria-label="阶段颜色" value={stage.color} onChange={(event) => updateCustomStage(stage.id, { color: event.target.value })} />
            <select aria-label="阶段执行行为" value={stage.status} onChange={(event) => updateCustomStage(stage.id, { status: event.target.value as typeof stage.status })}>
              {Object.entries(stageBehaviors).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
            <button type="button" className="icon-button" disabled={!index} title="阶段上移" onClick={() => moveCustomStage(index, -1)}><ArrowUp size={14} /></button>
            <button type="button" className="icon-button" disabled={index >= (projectEditor.customStages?.length || 0) - 1} title="阶段下移" onClick={() => moveCustomStage(index, 1)}><ArrowDown size={14} /></button>
            <button type="button" className="icon-button" aria-label="删除自定义阶段" onClick={() => setProjectEditor({ ...projectEditor, customStages: projectEditor.customStages?.filter(({ id }) => id !== stage.id) })}><X size={14} /></button>
          </div>)}
          <button type="button" className="button secondary compact" onClick={() => setProjectEditor({ ...projectEditor, customStages: [...(projectEditor.customStages || []), { id: crypto.randomUUID(), name: '', color: '#6f90ff', status: 'queued' }] })}><Plus size={14} />添加阶段</button>
        </fieldset>
        <fieldset className="work-stage-fields">
          <legend>项目阶段交接</legend>
          <div className="input-row">
            <select aria-label="应用项目阶段模板" value="" onChange={(event) => {
              const template = stageTemplates.find(({ id }) => id === event.target.value)
              if (template) setProjectEditor({ ...projectEditor, stageHandoffs: template.rules })
            }}><option value="">应用已保存的模板</option>{stageTemplates.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>
            <input aria-label="阶段模板名称" placeholder="阶段模板名称" maxLength={100} value={stageTemplateName} onChange={(event) => setStageTemplateName(event.target.value)} />
            <button type="button" className="button secondary compact" disabled={!stageTemplateName.trim() || !Object.keys(projectEditor.stageHandoffs || {}).length}
              onClick={() => void pocket.saveStageTemplate({ workspaceId: scope.id, name: stageTemplateName.trim(), rules: projectEditor.stageHandoffs || {} }).then((template) => {
                setStageTemplates((before) => [...before.filter(({ id }) => id !== template.id), template]); setStageTemplateName('')
              }).catch((error) => notify(errorText(error)))}>保存模板</button>
          </div>
          {columns.map(({ id, label }) => {
            const rule = projectEditor.stageHandoffs?.[id]
            function update(patch?: ProjectStageRule) {
              if (!projectEditor) return
              const stageHandoffs = { ...projectEditor.stageHandoffs }
              if (patch) stageHandoffs[id] = patch
              else delete stageHandoffs[id]
              setProjectEditor({ ...projectEditor, stageHandoffs })
            }
            return rule ? <details key={id} className="work-stage-rule">
              <summary>{label}{rule.assignee && ' · ' + (ownerMap.get(rule.assignee.id) || 'Codex')}{rule.autoDispatch && ' · 确认可派发'}</summary>
              <div className="work-form-grid">
                <label>阶段执行者<select value={rule.assignee?.id || ''} onChange={(event) => {
                  const choice = assigneeOptions.find(({ id: optionId }) => optionId === event.target.value)
                  update({ ...rule, assignee: choice ? { kind: choice.kind, id: choice.id } : undefined })
                }}><option value="">保留当前执行者</option>{assigneeOptions.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
                <label>通过后推进至<select value={rule.next || ''} onChange={(event) => update({ ...rule, next: (event.target.value || undefined) as WorkStage | undefined })}>
                  <option value="">无</option>{columns.filter((row) => row.id !== id).map((row) => <option key={row.id} value={row.id}>{row.label}</option>)}
                </select></label>
                <label>退回至<select value={rule.returnTo || ''} onChange={(event) => update({ ...rule, returnTo: (event.target.value || undefined) as WorkStage | undefined })}>
                  <option value="">无</option>{columns.filter((row) => row.id !== id).map((row) => <option key={row.id} value={row.id}>{row.label}</option>)}
                </select></label>
              </div>
              <label>交接说明<textarea rows={2} maxLength={12000} value={rule.instructions || ''} onChange={(event) => update({ ...rule, instructions: event.target.value })} /></label>
              <label className="work-toggle"><input type="checkbox" checked={!!rule.autoDispatch} onChange={(event) => update({ ...rule, autoDispatch: event.target.checked })} />进入此阶段时询问是否派发</label>
              <button className="button secondary compact" type="button" onClick={() => update()}><Trash2 size={14} />移除此阶段规则</button>
            </details> : <button className="button secondary compact" type="button" key={id} onClick={() => update({})}><Plus size={14} />配置{label}</button>
          })}
        </fieldset>
        <div className="form-actions"><button type="button" className="button secondary" onClick={() => setProjectEditor(undefined)}>取消</button>
          <button type="submit" className="button primary">保存项目</button></div>
      </form>
    </Dialog>}
  </div>
}, (previous, next) => Boolean(previous.hidden && next.hidden))
