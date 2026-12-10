import { taskCode } from './taskCodes'
import { knowledgeHref, openChatLinkEvent, openKnowledgeEvent, type ChatLinkTarget } from './knowledgeReference'
import type { KnowledgePath } from './desktop'
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { Activity, ArrowDownRight, ArrowLeft, ArrowRight, Bell, BookOpen, Boxes, ChevronDown, Columns2, Layers3,
  CircleCheck, Compass, Folder, GitBranch, HardDrive, ListChecks, MessageSquare, PanelLeft, Plus, RefreshCw, Rows2, Search, Server, SquarePlus,
  Settings2, Terminal, Users, X, Zap } from 'lucide-react'
import { basename, pocket } from './desktop'
import type { AgentSourceChat, AppearancePatch, ArtifactOpenOptions, ArtifactSource, AutomationDefinition, AutomationState, CodexEvent, CodexStatus, HostProfile, KnowledgeDoc, LocalProject, ResourceProposal, SshHost, TeamAgent, TeamData, WindowContext, WorkData, WorkDeliverable, WorkDraft, WorkExecutionSettings, WorkItem, WorkStatus, Workspace, WorkspaceWorkflow } from './desktop'
import type { TaskComposerSeed } from './TaskComposer'
import type { PlanningChat, TaskPlannerSeed } from './TaskPlanner'
import type { WorkHubLocation } from './WorkHub'
import Sessions, { initialCatalogNavigation, type ChatLibrarySource, type OpenChatEntry, type SessionCatalogNavigation, type SessionCatalogPages } from './Sessions'
import { ChatKnowledgeDialog } from './ChatKnowledgeDialog'
import { ChatWorkLinks } from './ChatWorkLinks'
import { chatActivityKey, useChatActivity } from './ChatActivity'
import { workReportIndex } from './workReportPresentation'
import { currentExecutionChat, originatingChat, taskChatChoices, type ChatEvidence, type EvidenceFocus } from './collaborationLinks'
import { ResourceProposalDialog } from './ResourceProposal'
import { Dialog, errorText } from './components'
import { Appearance } from './Appearance'
import { EditorWorkspace, useEditorWorkspace } from './EditorWorkspace'
import { DocumentPane } from './DocumentPane'
import { useImageWindows } from './ImageWindows'
import { WorkspaceFileDrop } from './WorkspaceFileDrop'
import { useResizableSidebar } from './ResizableSidebar'
import { artifactKey, artifactName, createArtifactSource } from './sessionArtifacts'
import { copyWorkflowFromTemplate } from './workflow'
import { loadLocalWork, saveLocalWork, searchWorkItems } from './workFeatures'
import { nativeRequestLabel, useWorkInbox, type InboxTarget } from './WorkInbox'
import { useWindowNavigation } from './useWindowNavigation'
import { usePaletteSearch } from './usePaletteSearch'
import { shortcutAction, useShortcutLabel } from './Shortcuts'
import { SessionWakes } from './SessionWakes'
import { WorkExecutionSettingsFields } from './WorkExecutionSettingsFields'
import { useWindowAppearance } from './useWindowAppearance'
import type { WorkspaceAssistantWindowRequest } from './desktop'

const assistantName = '工作台 Agent'

const FlowScreen = lazy(() => import('./FlowScreen').then(({ FlowScreen }) => ({ default: FlowScreen })))
const WorkHub = lazy(() => import('./WorkHub').then(({ WorkHub }) => ({ default: WorkHub })))
const TaskComposer = lazy(() => import('./TaskComposer').then(({ TaskComposer }) => ({ default: TaskComposer })))
const TaskPlanner = lazy(() => import('./TaskPlanner').then(({ TaskPlanner }) => ({ default: TaskPlanner })))
const WakeEditor = lazy(() => import('./Automations').then(({ AutomationEditor }) => ({ default: AutomationEditor })))
const Automations = lazy(() => import('./Automations').then(({ Automations }) => ({ default: Automations })))
const TeamWorkspace = lazy(() => import('./TeamWorkspace').then(({ TeamWorkspace }) => ({ default: TeamWorkspace })))
const KnowledgeScreen = lazy(() => import('./KnowledgeScreen').then(({ KnowledgeScreen }) => ({ default: KnowledgeScreen })))

type UnreadChat = { id: string; host: string; title: string; directory?: string }
const unreadKey = 'pocket.chat.unread'
const runningWorkKey = 'pocket.chat.running-work'

type View = 'flows' | 'tasks' | 'sessions' | 'automations' | 'team' | 'knowledge' | 'workspace' | 'hosts' | 'settings'
type SessionSelection = { id: string; directory: string; title?: string }
type ChatTab = { pinned?: boolean; id: string; title: string; kind: 'chat'; hostId?: string; threadId?: string; directory?: string; request?: string; evidence?: ChatEvidence; restore?: boolean; agentId?: string; continueWorkId?: string; executionWorkId?: string; previousThreadId?: string; externalDraft?: { id: string; text: string; image?: string } }
type DocumentTab = { pinned?: boolean; id: string; title: string; kind: 'document'; source: ArtifactSource; gallery?: ArtifactSource[]; trail?: ArtifactSource[]; trailIndex?: number }
type WorkspaceTab = ChatTab | DocumentTab
type AppLocation = { view: View; workspaceId: string; work?: WorkHubLocation; knowledgeProject?: string;
  flow?: { id?: string; taskId?: string; runId?: string };
  automation?: { workId?: string; runId?: string };
  editor?: { groupId: string; hostId: string; tab?: WorkspaceTab };
}
type WorkComposerRequest = { workspaceId: string; seed: TaskComposerSeed; linkDirectory: boolean; deliverables?: WorkDeliverable[]; source?: { threadId: string; hostId: string; directory?: string }; resolve: (saved: boolean) => void }

const starterChat: ChatTab = { id: 'primary-chat', title: '新建会话', kind: 'chat', restore: true }
const noWork: WorkItem[] = []
const noHosts: HostProfile[] = []
const noProjects: LocalProject[] = []
const defaultWorkLocation: WorkHubLocation = { view: 'all', format: 'board' }

function projectDirectory(directory: string) {
  return directory.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

function chatProject(projects: LocalProject[], workspaceId: string, hostId: string, directory: string) {
  if (!directory) return
  const current = projectDirectory(directory)
  return projects.filter((project) => project.workspaceId === workspaceId).flatMap((project) =>
    [project, ...(project.environments || [])].flatMap((environment) => {
      if (environment.hostId !== hostId || !environment.directory) return []
      const root = projectDirectory(environment.directory)
      return current === root || current.startsWith(root.endsWith('/') ? root : root + '/') ? [{ project, root }] : []
    })).sort((a, b) => b.root.length - a.root.length)[0]?.project
}

function newChat(selection?: SessionSelection, hostId?: string): ChatTab {
  return {
    id: selection ? 'thread:' + (hostId || '') + ':' + selection.id : crypto.randomUUID(),
    title: selection?.title || '新建会话',
    kind: 'chat',
    hostId,
    threadId: selection?.id,
    directory: selection?.directory,
    request: selection ? crypto.randomUUID() : undefined,
  }
}
type Modal = 'new-flow' | 'search' | 'connection' | 'window-name' | null
const demoHost: HostProfile = { id: 'demo', name: '离线演示', alias: 'pocket-demo', cwd: '/demo/codex-pocket' }
const mainNavigation = [
  { id: 'tasks', label: '工作', icon: ListChecks },
  { id: 'flows', label: '工作流', icon: GitBranch },
  { id: 'sessions', label: '会话', icon: MessageSquare },
  { id: 'automations', label: '自动化', icon: Zap },
  { id: 'team', label: 'Agent', icon: Users },
  { id: 'knowledge', label: '资料', icon: BookOpen },
] as const
const navigation = [
  ...mainNavigation,
  { id: 'workspace', label: '工作区设置', icon: Layers3 },
  { id: 'hosts', label: '执行环境', icon: Server },
  { id: 'settings', label: '外观设置', icon: Settings2 },
] as const

function Logo({ size = 21 }: { size?: number }) {
  return <span className="brand-mark"><Boxes size={size} strokeWidth={1.8} /></span>
}

export default function App() {
  const [workspace, setWorkspace] = useState<Workspace>()
  const [team, setTeam] = useState<TeamData>()
  const [work, setWork] = useState<WorkData>()
  const [workComposer, setWorkComposer] = useState<WorkComposerRequest>()
  const [taskPlanner, setTaskPlanner] = useState<TaskPlannerSeed>()
  const [agentSetup, setAgentSetup] = useState<{ hostId?: string; projectId?: string; draft?: Partial<TeamAgent>; sourceChat?: AgentSourceChat }>()
  const plannerAfterSetup = useRef<TaskPlannerSeed | undefined>(undefined)
  const workComposerRef = useRef<WorkComposerRequest | undefined>(undefined)
  const chatDirectory = useRef(new Map<string, string>())
  const [scopeId, setScopeId] = useState(() => window.localStorage.getItem('pocket.workspaceScope') || 'personal')
  const [managementError, setManagementError] = useState('')
  const [wakeWorkId, setWakeWorkId] = useState<string>()
  const [automationRun, setAutomationRun] = useState<string>()
  const assistantShortcut = useShortcutLabel('workspace-assistant')
  const workbenchFrame = useRef<HTMLDivElement>(null)
  const [selectedAutomation, setSelectedAutomation] = useState<string>()
  const [selectedKnowledge, setSelectedKnowledge] = useState<KnowledgePath>()
  const [view, setView] = useState<View>('sessions')
  const [windowContext, setWindowContext] = useState<WindowContext>()
  const rememberingProject = useRef(false)
  const [sidebarHidden, setSidebarHidden] = useState<boolean>()
  const editor = useEditorWorkspace<WorkspaceTab>(starterChat)
  const agentChatEditor = useRef(editor)
  const agentChatRequest = useRef(0)
  useLayoutEffect(() => { agentChatEditor.current = editor }, [editor])
  const [catalogTarget, setCatalogTarget] = useState<HTMLElement | null>(null)
  const [catalogNavigation, setCatalogNavigation] = useState<Record<string, SessionCatalogNavigation>>({})
  const [catalogPages] = useState<SessionCatalogPages>(() => new Map())
  function catalogNavigationFor(host: HostProfile) {
    const hostKey = JSON.stringify([host.id, host.alias])
    return {
      catalogPages,
      catalogNavigation: catalogNavigation[hostKey] ?? initialCatalogNavigation,
      onCatalogNavigation: (update: (current: SessionCatalogNavigation) => SessionCatalogNavigation) =>
        setCatalogNavigation(current => ({ ...current, [hostKey]: update(current[hostKey] ?? initialCatalogNavigation) })),
    }
  }
  const workflowSidebar = useResizableSidebar({ initial: 218, label: '调整工作流侧栏宽度', storageKey: 'pocket.workflow.sidebarWidth' })
  const chatSidebar = useResizableSidebar({ initial: 228, label: '调整会话侧栏宽度', storageKey: 'pocket.chat.sidebarWidth' })
  const [flowId, setFlowId] = useState<string>('')
  const [hostId, setHostId] = useState('local')
  const [selectedTask, setSelectedTask] = useState<string>()
  const [selectedFlowRun, setSelectedFlowRun] = useState<string>()
  const [workLocation, setWorkLocation] = useState(defaultWorkLocation)
  const [workVisited, setWorkVisited] = useState(false)
  useEffect(() => { if (view === 'tasks') setWorkVisited(true) }, [view])
  const [workSelectionRevision, setWorkSelectionRevision] = useState(0)
  const [knowledgeTarget, setKnowledgeTarget] = useState<KnowledgePath & {key: number}>()
  const [chatLibrarySource, setChatLibrarySource] = useState<ChatLibrarySource>()
  const followChatLink = useRef<((target: ChatLinkTarget) => void) | undefined>(undefined)
  const [pendingKnowledge, setPendingKnowledge] = useState<KnowledgePath>()
  useEffect(() => {
    const open = (event: Event) => setPendingKnowledge((event as CustomEvent<KnowledgePath>).detail)
    window.addEventListener(openKnowledgeEvent, open)
    const stop = pocket?.onWindowOpenKnowledge(setPendingKnowledge)
    return () => { window.removeEventListener(openKnowledgeEvent, open); stop?.() }
  }, [])
  useEffect(() => {
    if (!team || !pendingKnowledge) return
    const project = team.projects.find(item => item.id === pendingKnowledge.projectId)
    setPendingKnowledge(undefined)
    if (!project) return
    setScopeId(project.workspaceId)
    setKnowledgeProject(project.id)
    setKnowledgeTarget({ ...pendingKnowledge, key: Date.now() })
    setView('knowledge')
  }, [team, pendingKnowledge])
  const [knowledgeProject, setKnowledgeProject] = useState<string>()
  const [automationState, setAutomationState] = useState<AutomationState>()
  const [wakeEdit, setWakeEdit] = useState<AutomationDefinition>()
  const [quickChat, setQuickChat] = useState(false)
  const [quickPicked, setQuickSelection] = useState<{ id: string; hostId: string; directory?: string; scope: string }>()
  const quickScope = JSON.stringify([scopeId, workLocation.detailId || '', hostId])
  const quickSelection = quickPicked?.scope === quickScope ? quickPicked : undefined
  const [unread, setUnread] = useState(() => loadLocalWork<UnreadChat[]>(unreadKey, []))
  const eventWindow = useRef<string | undefined>(undefined)
  eventWindow.current = windowContext?.key
  const updateUnread = useCallback((change: (previous: UnreadChat[]) => UnreadChat[]) => {
    const previous = loadLocalWork<UnreadChat[]>(unreadKey, [])
    const next = change(previous)
    if (next !== previous) saveLocalWork(unreadKey, next)
    setUnread(next)
  }, [])
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === unreadKey) setUnread(loadLocalWork(unreadKey, []))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  const visibleChatKeys = useRef(new Set<string>())
  const visibleThreadKeys = view === 'sessions' ? editor.groups.flatMap(group => {
    const tab = group.tabs.find(tab => tab.id === group.activeTabId)
    if (tab?.kind !== 'chat' || !tab.threadId) return []
    const profile = workspace?.hosts.find(p => p.id === (tab.hostId || hostId))
    return profile ? [JSON.stringify([profile.alias || '', tab.threadId])] : []
  }) : view === 'tasks' && quickChat && quickSelection
    ? [JSON.stringify([workspace?.hosts.find(p => p.id === quickSelection.hostId)?.alias || '', quickSelection.id])] : []
  const visibleSnapshot = JSON.stringify(visibleThreadKeys)
  visibleChatKeys.current = new Set(visibleThreadKeys)
  const unreadChats = useMemo(() => new Set(unread.map(entry => chatActivityKey(entry.host, entry.id))), [unread])
  const announceUnread = useCallback((entry: UnreadChat) => {
    if (document.hasFocus() && !document.hidden && visibleChatKeys.current.has(chatActivityKey(entry.host, entry.id))) return
    updateUnread(previous => [entry, ...previous.filter(item => item.id !== entry.id || item.host !== entry.host)].slice(0, 200))
  }, [updateUnread])
  useEffect(() => {
    const readVisible = () => {
      if (!document.hasFocus() || document.hidden) return
      updateUnread(previous => {
        const next = previous.filter(entry => !visibleChatKeys.current.has(JSON.stringify([entry.host, entry.id])))
        return next.length === previous.length ? previous : next
      })
    }
    readVisible()
    window.addEventListener('focus', readVisible)
    document.addEventListener('visibilitychange', readVisible)
    return () => {
      window.removeEventListener('focus', readVisible)
      document.removeEventListener('visibilitychange', readVisible)
    }
  }, [visibleSnapshot, updateUnread])
  const [modal, setModal] = useState<Modal>(null)
  const [search, setSearch] = useState('')
  const [searchSelection, setSearchSelection] = useState('')
  const searchShortcut = useShortcutLabel('search')
  const searchInput = useRef<HTMLInputElement>(null)
  const searchListId = useId()
  const searchList = useRef<HTMLDivElement>(null)
  const [hint, setHint] = useState('')
  const [delegatedWork, setDelegatedWork] = useState<{ workspaceId: string; items: NonNullable<CodexEvent['items']> }>()
  const [proposal, setProposal] = useState<{ workspaceId: string; proposal: ResourceProposal }>()
  const [fatal, setFatal] = useState('')
  const [health, setHealth] = useState<CodexStatus>()
  const [sshHosts, setSshHosts] = useState<SshHost[]>([])
  const [sshLoading, setSshLoading] = useState(false)
  const [sshError, setSshError] = useState('')
  const [connecting, setConnecting] = useState<string>()
  const [nativeRequests, setNativeRequests] = useState<(CodexEvent & { receivedAt: number })[]>([])
  const { activity: nativeChatActivity, observe: observeChatActivity, onEvent: trackChatEvent } = useChatActivity()
  const chatActivity = useMemo(() => {
    const activity = new Map(nativeChatActivity)
    for (const item of work?.items || []) {
      if (item.status !== 'running' || item.tracking === 'unverified') continue
      const attempt = item.attempts?.find(entry => entry.id === item.runId)
      const id = attempt?.sessionId || item.sessionId
      const host = workspace?.hosts.find(entry => entry.id === (attempt?.hostId || item.sessionHostId || item.hostId))
      if (id && host) activity.set(chatActivityKey(host.alias, id), true)
    }
    return activity
  }, [nativeChatActivity, work?.items, workspace?.hosts])
  const previouslyRunning = useRef(new Set(loadLocalWork<string[]>(runningWorkKey, [])))
  useEffect(() => {
    if (!work || !workspace || !windowContext?.primary) return
    const next = new Set<string>()
    for (const item of work.items) {
      if (item.status === 'running' && item.runId) next.add(item.runId)
      for (const attempt of previouslyRunning.current.size ? item.attempts || [] : []) {
        if (!previouslyRunning.current.has(attempt.id) || !['succeeded', 'failed'].includes(attempt.status) || !attempt.sessionId) continue
        const host = workspace.hosts.find(entry => entry.id === (attempt.hostId || item.sessionHostId || item.hostId))
        if (host) announceUnread({ id: attempt.sessionId, host: host.alias || '', directory: attempt.directory, title: item.title })
      }
    }
    if (next.size !== previouslyRunning.current.size || [...next].some(id => !previouslyRunning.current.has(id))) {
      previouslyRunning.current = next
      saveLocalWork(runningWorkKey, [...next])
    }
  }, [work, workspace, windowContext?.primary, announceUnread])
  const reportTurnsBySession = useMemo(() => workReportIndex(work), [work])
  const notify = useCallback((message: string) => setHint(message), [])
  const openViewer = useImageWindows(notify)
  const closeModal = useCallback(() => { setModal(null); setSearch(''); setSearchSelection('') }, [])

  useLayoutEffect(() => {
    if (!searchList.current) return
    const choices = [...searchList.current.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    if (!choices.some(({ id }) => id === searchSelection)) {
      setSearchSelection(choices[0]?.id || '')
      searchList.current.scrollTop = 0
    }
  })

  function searchKey(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || !searchList.current) return
    const choices = [...searchList.current.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    if (!choices.length) return
    const current = choices.findIndex(({ id }) => id === searchSelection)
    if (event.key === 'Enter') {
      event.preventDefault()
      choices[Math.max(0, current)]?.click()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const nextIndex = current < 0 ? (event.key === 'ArrowDown' ? 0 : choices.length - 1)
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length
    const next = choices[nextIndex]
    setSearchSelection(next.id)
    next.scrollIntoView({ block: 'nearest' })
  }

  function searchOption(key: string, action: () => void, content: ReactNode) {
    const id = searchListId + '-' + key
    return <button key={key} id={id} type="button" role="option" aria-selected={id === searchSelection}
      tabIndex={-1} onPointerMove={() => setSearchSelection(id)} onClick={action}>{content}</button>
  }

  const refreshSsh = useCallback(async () => {
    setSshLoading(true)
    setSshError('')
    try { setSshHosts(await pocket.listSshHosts()) }
    catch (error) { setSshError(errorText(error)) }
    finally { setSshLoading(false) }
  }, [])

  useEffect(() => {
    if (pocket && (view === 'hosts' || modal === 'connection')) void refreshSsh()
  }, [modal, refreshSsh, view])

  useEffect(() => {
    if (!pocket) {
      setFatal('请从 Codex Pocket 桌面应用打开此工作台。')
      return
    }
    const unsubscribe = pocket.onWorkspace(setWorkspace)
    const unsubscribeWindow = pocket.onWindowChanged(setWindowContext)
    void pocket.getWindowContext().then((context) => {
      const launch = context.launch
      let saved: { editor?: typeof editor.state; view?: View; hostId?: string; scopeId?: string; work?: WorkHubLocation; knowledgeProject?: string; flowId?: string; automationRun?: string; sidebarHidden?: boolean } | undefined
      try { saved = JSON.parse(localStorage.getItem('pocket.window:' + context.key) || 'null') }
      catch { /* A new editor can open if a local snapshot is corrupt. */ }
      setHostId(saved?.hostId || launch?.hostId || (context.primary ? window.localStorage.getItem('pocket.host') : '') || 'local')
      if (saved?.editor) editor.restore(saved.editor)
      else if (launch?.threadId) editor.reset(newChat({ id: launch.threadId, directory: launch.directory || '' }, launch.hostId))
      if (saved?.view) setView(saved.view)
      if (saved?.scopeId) setScopeId(saved.scopeId)
      if (saved?.work) setWorkLocation(saved.work)
      if (saved?.flowId) setFlowId(saved.flowId)
      setAutomationRun(saved?.automationRun)
      setKnowledgeProject(saved?.knowledgeProject)
      setSidebarHidden(saved?.sidebarHidden)
      setWindowContext(context)
      if (context.initialKnowledge) setPendingKnowledge(context.initialKnowledge)
    }).catch((error) => setFatal(errorText(error)))
    const stopListening = pocket.onCodexEvent((event) => {
      trackChatEvent(event)
      if (event.type === 'request') {
        setNativeRequests((previous) => [...previous.filter((item) => item.id !== event.id || item.host !== event.host), { ...event, receivedAt: Date.now() }])
      }
      if (event.type === 'requestResolved') {
        setNativeRequests(previous => previous.some(item => item.id === event.id && item.host === event.host)
          ? previous.filter(item => item.id !== event.id || item.host !== event.host) : previous)
      }
      if (event.type === 'status' && event.status !== 'running' && event.runId) {
        setNativeRequests(previous => previous.some(item => item.runId === event.runId)
          ? previous.filter(item => item.runId !== event.runId) : previous)
      }
      if (event.type === 'resourceProposed' && event.workspaceId && event.proposal) setProposal({ workspaceId: event.workspaceId, proposal: event.proposal })
      const completed = !event.connectionLost && (event.type === 'status' && ['succeeded', 'failed'].includes(event.status || '') ||
        event.type === 'sessionChanged' && event.method === 'turn/completed' && ['completed', 'failed'].includes(String(event.params?.status)))
      if (completed && event.sessionId) {
        if (event.unreadWindowKey && event.unreadWindowKey !== eventWindow.current) return
        const title = event.thread?.title || event.output?.trim().split('\n')[0].slice(0, 70) || '会话有新结果'
        announceUnread({ id: event.sessionId, host: event.host || '', title, directory: event.thread?.cwd })
      }
      if (event.type === 'workDelegated' && event.workspaceId && event.items?.length) {
        const failures = event.items.filter(item => item.dispatchError)
        if (failures.length) setDelegatedWork({ workspaceId: event.workspaceId, items: failures })
      }
    })
    const readingStarted = performance.now()
    void pocket.activeRuns().then(runs => {
      for (const run of runs) {
        if (run.sessionId && (run.turnId || run.host === demoHost.alias)) {
          observeChatActivity(run.host || undefined, [{ id: run.sessionId, status: 'active', activeTurnId: run.turnId }], readingStarted)
        }
      }
    }).catch(() => {})
    void pocket.loadWorkspace().then(setWorkspace).catch((error) => setFatal(errorText(error)))
    const stopTeam = pocket.onTeam(setTeam)
    const stopWork = pocket.onWork(setWork)
    const stopAutomations = pocket.onAutomations(setAutomationState)
    void pocket.loadTeam().then(setTeam).catch((error) => setManagementError(errorText(error)))
    void pocket.loadWork().then(setWork).catch((error) => setManagementError(errorText(error)))
    void pocket.listAutomations().then(setAutomationState).catch(() => {})
    return () => { unsubscribe(); unsubscribeWindow(); stopListening(); stopTeam(); stopWork(); stopAutomations() }
  }, [observeChatActivity, trackChatEvent, announceUnread])

  useEffect(() => {
    if (!windowContext?.key) return
    try {
      localStorage.setItem('pocket.window:' + windowContext.key, JSON.stringify({
        editor: editor.state, view, hostId, scopeId, work: workLocation, knowledgeProject, flowId, automationRun, sidebarHidden,
      }))
    } catch { /* The window can continue to operate without local placement state. */ }
  }, [windowContext?.key, editor.state, view, hostId, scopeId, workLocation, knowledgeProject, flowId, automationRun, sidebarHidden])

  const activeHost = hostId === demoHost.id ? demoHost : workspace?.hosts.find((item) => item.id === hostId) ?? workspace?.hosts[0]
  useEffect(() => {
    if (!activeHost || !windowContext) return
    let current = true
    setHealth(undefined)
    if (windowContext.primary) window.localStorage.setItem('pocket.host', activeHost.id)
    void pocket.status({ host: activeHost.alias || undefined }).then((result) => { if (current) setHealth(result) })
      .catch(() => { if (current) setHealth({ available: false }) })
    return () => { current = false }
  }, [activeHost?.id, activeHost?.alias, activeHost?.name, windowContext?.primary])

  const windowName = windowContext?.name || windowContext?.projectName || ''
  useEffect(() => {
    const name = windowName || activeHost?.name
    document.title = name ? 'Codex Pocket — ' + name : 'Codex Pocket'
  }, [windowName, activeHost?.name])

  const effectiveTheme = useWindowAppearance(windowContext)

  useEffect(() => {
    const follow = (event: Event) => followChatLink.current?.((event as CustomEvent<ChatLinkTarget>).detail)
    window.addEventListener(openChatLinkEvent, follow)
    return () => window.removeEventListener(openChatLinkEvent, follow)
  }, [])

  const activeChat = editor.activeTab?.kind === 'chat' ? editor.activeTab : undefined
  const openWindow = useCallback((selection?: SessionSelection, selectedHostId?: string) => {
    void pocket.newWindow({
      hostId: selectedHostId || activeChat?.hostId || activeHost?.id,
      threadId: selection?.id ?? activeChat?.threadId,
      directory: selection?.directory || activeChat?.directory || activeHost?.cwd,
    }).catch((error) => notify(errorText(error)))
  }, [activeHost?.id, activeHost?.cwd, activeChat, notify])

  const splitChat = useCallback((direction: 'right' | 'bottom') => {
    setView('sessions')
    const selected = editor.activeTab
    const tab = selected?.kind === 'chat'
      ? { ...selected, hostId: selected.hostId || activeHost?.id, id: crypto.randomUUID(), restore: false, externalDraft: undefined }
      : selected
    editor.splitActive(direction, tab)
  }, [activeHost?.id, editor.activeTab, editor.splitActive])

  const closeActiveTab = useCallback(() => {
    const group = editor.groups.find(({ id }) => id === editor.activeGroupId && editor.activeTab)
      ?? editor.groups.find(({ tabs }) => tabs.length > 0)
    const tab = group?.activeTabId ?? group?.tabs[0]?.id
    if (group?.tabs.find(({ id }) => id === tab)?.pinned) {
      notify('请先取消固定此标签页。')
      return
    }
    if (tab && group) editor.closeTab(tab, group.id)
    else void pocket.closeWindow().catch((error) => notify(errorText(error)))
  }, [editor.groups, editor.activeGroupId, editor.activeTab, editor.closeTab, notify])

  useEffect(() => {
    if (!pocket) return
    return pocket.onWindowAction((action) => {
      if (action === 'new-window') openWindow()
      if (action === 'close-tab') closeActiveTab()
      if (action === 'toggle-sidebar') setSidebarHidden((value) => !value)
      if (action === 'toggle-split') splitChat('right')
      if (action === 'settings') { closeModal(); setView('settings') }
    })
  }, [closeModal, openWindow, splitChat, closeActiveTab])

  const updateAppearance = useCallback((patch: AppearancePatch) => {
    void pocket.updateAppearance(patch).then(setWindowContext).catch((error) => notify(errorText(error)))
  }, [notify])

  const rememberProject = useCallback((selection: SessionSelection) => {
    if (windowContext?.projectName || activeHost?.id === demoHost.id || !selection.title || rememberingProject.current) return
    const project = [...(basename(selection.directory) || selection.title).trim()].slice(0, 80).join('')
    if (!project) return
    rememberingProject.current = true
    void pocket.rememberWindowProject(project).then(setWindowContext).catch(() => {
      rememberingProject.current = false
    })
  }, [windowContext?.projectName, activeHost?.id])


  useEffect(() => {
    if (!hint) return
    const timer = setTimeout(() => setHint(''), 5000)
    return () => clearTimeout(timer)
  }, [hint])

  const scope = team?.workspaces.find(({ id }) => id === scopeId) ?? team?.workspaces[0]
  const workspaceId = scope?.id ?? 'personal'
  const destination = (() => {
    if (!workspace || !windowContext) return
    const value: AppLocation = { view, workspaceId: scope?.id ?? scopeId }
    let detail: unknown
    if (view === 'sessions') {
      const tab = editor.activeTab
      const editorHost = tab?.kind === 'chat' && tab.hostId || hostId
      value.editor = { groupId: editor.activeGroupId, hostId: editorHost,
        tab: tab?.kind === 'chat' ? { ...tab, externalDraft: undefined } : tab }
      detail = [editorHost, editor.activeGroupId, tab?.id, tab?.kind === 'document' ? artifactKey(tab.source) : tab?.threadId]
    } else if (view === 'tasks') {
      value.work = workLocation
      detail = [workLocation.view, workLocation.detailId]
    } else if (view === 'flows') {
      const available = workspace.workflows.filter((item) => !item.template && (item.workspaceId || 'personal') === workspaceId)
      const id = (available.find((item) => item.id === flowId) || available[0])?.id
      value.flow = { id, taskId: selectedTask, runId: selectedFlowRun }
      detail = [id, selectedTask, selectedFlowRun]
    } else if (view === 'automations') {
      value.automation = { workId: wakeWorkId, runId: automationRun }
      detail = [wakeWorkId, automationRun]
    } else if (view === 'knowledge') {
      const available = team?.projects.filter((item) => item.workspaceId === workspaceId)
      value.knowledgeProject = (available?.find((item) => item.id === knowledgeProject) || available?.[0])?.id
      detail = value.knowledgeProject
    }
    return { key: JSON.stringify([view, value.workspaceId, detail]), value }
  })()

  const history = useWindowNavigation(destination, (location) => {
    setView(location.view)
    if (location.workspaceId !== scopeId && team?.workspaces.some((entry) => entry.id === location.workspaceId)) {
      setScopeId(location.workspaceId)
      window.localStorage.setItem('pocket.workspaceScope', location.workspaceId)
    }
    if (location.work) setWorkLocation(location.work)
    if (location.flow) {
      setFlowId(location.flow.id || '')
      setSelectedTask(location.flow.taskId)
      setSelectedFlowRun(location.flow.runId)
    }
    if (location.automation) {
      setWakeWorkId(location.automation.workId)
      setAutomationRun(location.automation.runId)
    }
    if (location.view === 'knowledge') setKnowledgeProject(location.knowledgeProject)
    if (location.editor) {
      const { tab, groupId, hostId: previousHost } = location.editor
      if (previousHost === demoHost.id || workspace?.hosts.some((entry) => entry.id === previousHost)) setHostId(previousHost)
      if (!tab) return
      const formerGroup = editor.groups.find((group) => group.id === groupId)
      const openGroup = formerGroup?.tabs.some((item) => item.id === tab.id) ? formerGroup
        : editor.groups.find((group) => group.tabs.some((item) => item.id === tab.id))
      if (openGroup) {
        const current = openGroup.tabs.find((entry) => entry.id === tab.id)
        if (tab.kind === 'document' && current?.kind === 'document' && artifactKey(current.source) !== artifactKey(tab.source)) {
          editor.updateTab(tab.id, { source: tab.source, title: tab.title, trail: tab.trail, trailIndex: tab.trailIndex }, openGroup.id)
        }
        editor.activateTab(openGroup.id, tab.id)
      }
      else editor.openTab(tab.kind === 'chat' ? { ...tab, restore: false, request: crypto.randomUUID() } : tab, { groupId: formerGroup?.id })
    }
  }, windowContext?.key && 'pocket.navigation:' + windowContext.key)
  const waitingRequests = useMemo(() => {
    const idsByRun = new Map<string, string[]>()
    const labelsByRun = new Map<string, string>()
    const requests = new Map<string, { label: string; actor?: string; agentId?: string; chat?: Extract<InboxTarget, { type: 'chat' }> }>()
    const byRequest = new Map<(typeof nativeRequests)[number], string>()
    const active = work?.items.filter((item) => item.status === 'running' && item.runId) || []
    for (const request of nativeRequests) {
      const sessionId = request.sessionId || request.params?.threadId || request.thread?.id
      const host = workspace?.hosts.find((entry) => request.host ? entry.alias === request.host : entry.id === 'local')
      const key = [host?.id || request.host || 'local', sessionId, request.id ?? request.runId, request.receivedAt].join(':')
      byRequest.set(request, key)
      const label = nativeRequestLabel(request)
      const workItem = request.runId ? active.find((item) => item.runId === request.runId) : active.find((item) => {
        const attempt = item.attempts?.find(({ id }) => id === item.runId)
        const itemHost = attempt?.hostId || item.sessionHostId || item.hostId || 'local'
        return !!sessionId && item.sessionId === sessionId && !!host && host.id === itemHost &&
          (!request.params?.turnId || !attempt?.turnId || request.params.turnId === attempt.turnId)
      })
      const runId = workItem?.runId || request.runId
      const run = team?.runs.find((entry) => entry.id === runId && entry.hostId === host?.id)
      const attempt = workItem?.attempts?.find(({ id }) => id === runId)
      const agentId = run?.agentId || attempt?.agentId
      const actor = team?.agents.find(({ id }) => id === agentId)?.name
      const directory = request.thread?.cwd || run?.directory || (typeof request.params?.cwd === 'string' ? request.params.cwd : undefined) || attempt?.directory
      const chat = host && typeof sessionId === 'string' ? { type: 'chat' as const, id: sessionId, hostId: host.id, directory } : undefined
      requests.set(key, { label, actor, agentId, chat })
      if (!runId) continue
      idsByRun.set(runId, [...(idsByRun.get(runId) || []), key])
      const present = labelsByRun.get(runId)
      const next = [actor, label].filter(Boolean).join(' · ')
      if (!present || label === '等待人工输入') labelsByRun.set(runId, next)
    }
    return { idsByRun, labelsByRun, requests, byRequest, linkedIds: new Set([...idsByRun].filter(([id]) => active.some((item) => item.runId === id)).flatMap(([, keys]) => keys)) }
  }, [nativeRequests, team, work, workspace])
  const approvalIds = waitingRequests.idsByRun
  const approvalRunIds = useMemo(() => new Set(approvalIds.keys()), [approvalIds])
  const inboxWorkflowRuns = useMemo(() => {
    const flows = new Set(workspace?.workflows.filter((item) => !item.template &&
      (item.workspaceId || 'personal') === workspaceId).map((item) => item.id))
    return workspace?.runs.filter((entry) => flows.has(entry.workflowId))
  }, [workspace, workspaceId])
  const standaloneApprovals = useMemo(() => {
    return nativeRequests.flatMap((request) => {
      const sessionId = request.sessionId || request.params?.threadId || request.thread?.id
      const id = waitingRequests.byRequest.get(request)
      if (typeof sessionId !== 'string' || !id || waitingRequests.linkedIds.has(id)) return []
      const profile = workspace?.hosts.find((entry) => request.host ? entry.alias === request.host : entry.id === 'local')
      if (!profile) return []
      const run = team?.runs.find((entry) => entry.hostId === profile.id && (entry.id === request.runId || (!entry.workId && entry.sessionId === sessionId)))
      const cwd = request.thread?.cwd || run?.directory || (typeof request.params?.cwd === 'string' ? request.params.cwd : undefined)
      const inferred = cwd ? team?.workspaces.find((space) => chatProject(team.projects, space.id, profile.id, cwd)) : undefined
      if ((run?.workspaceId || inferred?.id || 'personal') !== workspaceId) return []
      const project = cwd && team ? chatProject(team.projects, workspaceId, profile.id, cwd) : undefined
      return [{ id, sessionId, hostId: profile.id, projectId: run?.projectId || project?.id,
        agentId: run?.agentId, directory: cwd || profile.cwd, title: request.thread?.title || run?.title || '会话等待确认', at: request.receivedAt }]
    })
  }, [nativeRequests, team, workspace, workspaceId, waitingRequests])
  const inbox = useWorkInbox({ workspaceId, items: work?.items || noWork, approvalRunIds, approvalIds,
    workflowRuns: inboxWorkflowRuns, automationRuns: automationState?.runs, standaloneApprovals,
    requests: waitingRequests.requests, agents: team?.agents, projects: team?.projects.filter((entry) => entry.workspaceId === workspaceId) })

  const catalogAgents = useMemo(() => {
    const sessions = new Map<string, TeamAgent>()
    const agents = new Map(team?.agents.map((agent) => [agent.id, agent]))
    for (const agent of agents.values()) {
      if (!agent.chat || agent.archivedAt || agent.workspaceId !== workspaceId) continue
      const key = agent.chat.hostId + ':' + agent.chat.sessionId
      if ((sessions.get(key)?.chat?.startedAt || 0) <= agent.chat.startedAt) sessions.set(key, agent)
    }
    for (const run of team?.runs || []) {
      const agent = agents.get(run.agentId)
      if (agent && run.sessionId) {
        const key = run.hostId + ':' + run.sessionId
        if (!sessions.has(key)) sessions.set(key, agent)
      }
    }
    for (const card of work?.items || []) {
      for (const attempt of card.attempts || []) {
        const agent = attempt.agentId && agents.get(attempt.agentId)
        const hostId = attempt.hostId || (attempt.sessionId === card.sessionId ? card.sessionHostId : undefined)
        if (!agent || !attempt.sessionId || !hostId) continue
        const key = hostId + ':' + attempt.sessionId
        if (!sessions.has(key)) sessions.set(key, agent)
      }
    }
    return sessions
  }, [team, work?.items, workspaceId])

  const paletteProjects = useMemo(() => team?.projects.filter((project) => project.workspaceId === workspaceId && !project.archivedAt) || noProjects, [team?.projects, workspaceId])
  const palette = usePaletteSearch(modal === 'search', search, workspace?.hosts || noHosts, paletteProjects, activeHost?.id)
  const referenceItems = useMemo(() => [
    ...paletteProjects.map((project) => ({
      id: 'project:' + project.id, label: '项目 · ' + project.name,
      text: ['引用项目：' + project.name, project.goal, project.description].filter(Boolean).join('\n').slice(0, 12000),
    })),
    ...(work?.items || []).filter((item) => item.workspaceId === workspaceId && !item.trashedAt).map((item) => ({
      id: 'task:' + item.id, label: taskCode(item, scope?.taskPrefix || 'CP') + ' · ' + item.title,
      text: [`引用任务 ${taskCode(item, scope?.taskPrefix || 'CP')}：${item.title}`, item.description, item.acceptance && '验收要求：' + item.acceptance, item.summary && '交付摘要：' + item.summary].filter(Boolean).join('\n').slice(0, 12000),
    })),
  ], [paletteProjects, work?.items, workspaceId, scope?.taskPrefix])

  useEffect(() => {
    if (!workspace || !windowContext) return
    return pocket.onArtifactCitation(({ text, target, image }) => draftInChat(text, target, image))
  })

  const workspaceFlows = workspace?.workflows.filter(item => (item.workspaceId || 'personal') === workspaceId) || []
  const scopedWorkflows = workspaceFlows.filter(item => !item.template)
  const flow = scopedWorkflows.find(item => item.id === flowId) ?? scopedWorkflows[0]
  const assistantRequest = useMemo<WorkspaceAssistantWindowRequest | undefined>(() => scope && activeHost ? ({
    workspaceId,
    location: {
      hostId: activeHost.id,
      projectId: view === 'knowledge' ? selectedKnowledge?.projectId || knowledgeProject || paletteProjects[0]?.id
        : view === 'tasks' && workLocation.view.startsWith('project:') ? workLocation.view.slice('project:'.length) : undefined,
      taskId: view === 'tasks' ? workLocation.detailId : view === 'sessions' ? activeChat?.executionWorkId : undefined,
      workflowId: view === 'flows' ? flow?.id : undefined,
      automationId: view === 'automations' ? selectedAutomation : undefined,
      document: view === 'knowledge' ? selectedKnowledge : undefined,
    },
  }) : undefined, [scope?.id, activeHost?.id, workspaceId, view, selectedKnowledge, knowledgeProject, paletteProjects[0]?.id,
    workLocation.view, workLocation.detailId, activeChat?.executionWorkId, flow?.id, selectedAutomation])

  useEffect(() => {
    if (assistantRequest) void pocket.syncWorkspaceAssistantLocation(assistantRequest).catch(() => {})
  }, [assistantRequest])

  const openAssistant = useCallback(() => {
    if (!assistantRequest) return
    const stored = loadLocalWork<WorkspaceAssistantWindowRequest['previousPanel']>('pocket.workspace-assistant.layout:' + windowContext?.key, undefined)
    const frame = workbenchFrame.current?.getBoundingClientRect()
    const previousPanel = stored && frame ? { ...stored, x: frame.x + stored.x, y: frame.y + stored.y } : undefined
    void pocket.openWorkspaceAssistant({ ...assistantRequest, previousPanel }).catch(error => notify(errorText(error)))
  }, [assistantRequest, windowContext?.key, notify])

  useEffect(() => {
    const shortcuts = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (navigator.platform.startsWith('Mac') && event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'w') {
        event.preventDefault()
        if (!event.repeat) closeActiveTab()
      }
      const action = shortcutAction(event)
      if (!action) return
      event.preventDefault()
      if (action === 'search') setModal('search')
      if (action === 'workspace-assistant' && !event.repeat) openAssistant()
      if (action === 'new-chat') {
        editor.openTab(newChat(undefined, activeHost?.id))
        setView('sessions')
      }
      if (action === 'quick-chat') {
        setView('tasks')
        setQuickChat((value) => !value)
      }
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [activeHost?.id, closeActiveTab, editor.openTab, openAssistant])

  if (!workspace || !windowContext) return <div className="initial-view"><Logo /><strong>Codex Pocket</strong><span>{fatal || '正在打开工作台…'}</span></div>

  const workflowTemplates = workspaceFlows.filter((item) => item.template)
  const scopedWorkspace = { ...workspace, workflows: scopedWorkflows,
    runs: workspace.runs.filter((run) => scopedWorkflows.some((item) => item.id === run.workflowId)) }
  const host = activeHost ?? workspace.hosts[0]
  const runs = workspace.runs.filter((run) => run.status === 'running')
  const unsavedSsh = sshHosts.filter(({ alias }) => !workspace.hosts.some((item) => item.alias.toLowerCase() === alias.toLowerCase()))
  const projects = team?.projects.filter((item) => item.workspaceId === workspaceId) || []
  const recentWorkKey = 'pocket.work.recent.' + workspaceId
  const workMatches = modal === 'search' && scope ? (() => {
    const items = work?.items.filter((item) => item.workspaceId === workspaceId) || []
    const hasQuery = Boolean(search.trim())
    const names = new Map([...(team?.agents || []), ...(team?.squads || []), ...(team?.members || [])].map((entry) => [entry.id, entry.name]))
    return searchWorkItems(items, scope.taskPrefix, search, { projects, names, limit: hasQuery ? 12 : 6,
      recentIds: hasQuery ? undefined : loadLocalWork<string[]>(recentWorkKey, []) })
  })() : []

  function navigate(next: View) {
    agentChatRequest.current++
    if (next === 'automations') { setWakeWorkId(undefined); setAutomationRun(undefined) }
    if (next === 'tasks' && view === 'tasks') setWorkLocation((current) => ({ view: 'all', format: current.format }))
    if (next === 'knowledge') { openKnowledge(); return }
    setView(next)
  }

  function openWorkComposer(options: { text?: string; directory?: string; project?: LocalProject; status?: WorkStatus; customStageId?: string; parentId?: string; threadId?: string; hostId?: string; deliverables?: WorkDeliverable[] } = {}) {
    if (workComposerRef.current) return Promise.resolve(false)
    if (!team) {
      notify(managementError || '工作区正在打开，请稍后再试。')
      return Promise.resolve(false)
    }
    const activePane = activeChat ?? editor.groups
      .map((group) => group.tabs.find((tab): tab is ChatTab => tab.id === group.activeTabId && tab.kind === 'chat'))
      .find(Boolean)
    const contextHost = options.hostId || activePane?.hostId || host.id
    const directory = options.directory || (activePane && chatDirectory.current.get(contextHost + ':' + activePane.id)) || activePane?.directory
    const executionHost = contextHost === demoHost.id ? undefined : contextHost
    const project = options.project || (executionHost && directory ? chatProject(team.projects, workspaceId, executionHost, directory) : undefined)
    const seed: TaskComposerSeed = {
      text: options.text,
      hostId: options.project?.hostId || executionHost || project?.hostId,
      directory: options.project ? options.project.directory : executionHost ? directory || project?.directory || workspace?.hosts.find((entry) => entry.id === executionHost)?.cwd : undefined,
      projectId: project?.id,
      status: options.status,
      customStageId: options.customStageId,
      parentId: options.parentId,
      sourceSessionId: options.threadId,
      sourceHostId: executionHost,
      sourceDirectory: directory,
    }
    return new Promise<boolean>((resolve) => {
      const source = options.threadId && executionHost ? { threadId: options.threadId, hostId: executionHost, directory } : undefined
      const request = { workspaceId, seed, source, deliverables: options.deliverables, linkDirectory: !!(executionHost && directory && !project), resolve }
      workComposerRef.current = request
      setWorkComposer(request)
    })
  }

  function finishWorkComposer(saved: boolean) {
    workComposerRef.current?.resolve(saved)
    workComposerRef.current = undefined
    setWorkComposer(undefined)
  }

  function openTaskPlanner(options: Omit<TaskPlannerSeed, 'workspaceId'> = {}) {
    if (!team || !workspace) {
      notify(managementError || '工作区正在打开，请稍后再试。')
      return
    }
    const current = activeChat?.hostId || host.id
    const matchHost = options.hostId || current
    const paneDirectory = activeChat && chatDirectory.current.get(current + ':' + activeChat.id)
    const matchDirectory = options.directory || paneDirectory || activeChat?.directory
    const project = team.projects.find(({ id }) => id === options.projectId)
      || (!options.parentId && (!options.agentId || options.source) && matchDirectory
        && chatProject(team.projects, workspaceId, matchHost, matchDirectory)) || undefined
    const scopedHost = options.hostId || project?.hostId
    const planningDirectory = project?.hostId === scopedHost ? project?.directory
      : project?.environments?.find((entry) => entry.hostId === scopedHost)?.directory
    setTaskPlanner({
      ...options, workspaceId, projectId: project?.id, preferredHostId: current,
      hostId: scopedHost === demoHost.id ? undefined : scopedHost,
      directory: options.directory || planningDirectory,
    })
  }

  function planWorkForBoard(project?: LocalProject, item?: WorkItem) {
    const assignee = item?.assignee
    const agentId = assignee?.kind === 'agent' ? assignee.id
      : assignee?.kind === 'squad' ? team?.squads.find(({ id }) => id === assignee.id)?.leadId : undefined
    const source = item?.sessionId && item.sessionHostId
      ? { hostId: item.sessionHostId, sessionId: item.sessionId, directory: item.directory } : undefined
    openTaskPlanner({
      projectId: project?.id, agentId, parentId: item?.id, source,
      hostId: item?.hostId || project?.hostId || item?.sessionHostId, directory: item?.directory || project?.directory,
      prompt: item ? ['围绕任务「' + item.title + '」规划可验收的交付。', item.description].filter(Boolean).join('\n\n').slice(0, 24000) : undefined,
    })
  }

  async function submitWork(draft: WorkDraft, dispatch: boolean) {
    const request = workComposerRef.current
    if (!request) return
    const followsAgent = draft.assignee?.kind === 'agent' || draft.assignee?.kind === 'squad'
    if (dispatch && !draft.hostId && !draft.projectId && !followsAgent) throw new Error('请在高级选项中选择执行环境。')
    const linkCurrentProject = request.linkDirectory && draft.hostId === request.seed.hostId && draft.directory === request.seed.directory
    const submission = { ...draft, workspaceId: request.workspaceId, linkCurrentProject,
      deliverables: request.deliverables ?? draft.deliverables,
      sourceSessionId: request.source?.threadId, sourceHostId: request.source?.hostId, sourceDirectory: request.source?.directory }
    if (dispatch) await pocket.enqueueWorkItem(submission)
    else await pocket.saveWorkItem(submission)
    finishWorkComposer(true)
  }

  function selectWorkspace(id: string) {
    agentChatRequest.current++
    setScopeId(id)
    setSelectedTask(undefined)
    setWorkLocation(defaultWorkLocation)
    setWakeWorkId(undefined)
    setKnowledgeProject(undefined)
    window.localStorage.setItem('pocket.workspaceScope', id)
  }

  async function launchAgent(agent: TeamAgent, prompt: string, squadId?: string) {
    const title = [...prompt.trim().split('\n')[0]].slice(0, 170).join('')
    if (!title) throw new Error('请输入任务。')
    const project = team?.projects.find((entry) => entry.id === agent.projectId)
    await pocket.enqueueWorkItem({ workspaceId, title, description: prompt, projectId: project?.id, linkCurrentProject: true,
      hostId: agent.hostId, directory: agent.directory || project?.directory,
      assignee: squadId ? { kind: 'squad', id: squadId } : { kind: 'agent', id: agent.id },
    })
  }

  function selectHost(id: string) {
    if ((activeChat?.hostId || hostId) !== id) editor.openTab(newChat(undefined, id))
    setHostId(id)
    navigate('sessions')
    closeModal()
  }

  async function connectSsh(alias: string) {
    setConnecting(alias)
    try {
      const { workspace: next, host: connectedHost } = await pocket.connectSshHost(alias)
      setWorkspace(next)
      selectHost(connectedHost.id)
    } catch (error) { notify(errorText(error)) }
    finally { setConnecting(undefined) }
  }

  function openFlow(id: string, taskId?: string, runId?: string) {
    setFlowId(id)
    setSelectedTask(taskId)
    setSelectedFlowRun(runId)
    setView('flows')
    closeModal()
  }

  function matchingChatGroup(id: string, profileId?: string) {
    const matches = (entry: typeof editor.groups[number]) => entry.tabs.some(tab => tab.kind === 'chat' && tab.threadId === id && (tab.hostId || hostId) === profileId)
    return editor.activeGroup && matches(editor.activeGroup) ? editor.activeGroup : editor.groups.find(matches)
  }

  function linkedChatWork(id: string, profileId: string, historyUnavailable: boolean, directory: string, executionWorkId?: string) {
    if (!team || !work) return null
    return <ChatWorkLinks key={workspaceId + ':' + profileId + ':' + id + ':' + historyUnavailable} work={work} team={team} workspaceId={workspaceId}
      hostId={profileId} threadId={id} executionWorkId={executionWorkId} openCard={openTaskFromChat}
      openChat={(target, workId) => openThread(target.id, target.hostId, target.directory, undefined, workId)}
      continueWork={historyUnavailable && directory ? item => continueTaskChat(item, profileId, directory, id) : undefined} />
  }

  function taskChatsFor(profileId: string, threadId: string) {
    return work && team ? taskChatChoices(work, team, workspaceId, profileId, threadId) : []
  }

  function continueTaskChat(item: WorkItem, profileId: string, directory: string, previousThreadId: string) {
    if (!workspace?.hosts.some(profile => profile.id === profileId)) {
      notify('此任务的执行环境已移除。')
      return
    }
    const isDraft = (tab: WorkspaceTab) => tab.kind === 'chat' && !tab.threadId &&
      tab.continueWorkId === item.id && tab.hostId === profileId && tab.directory === directory
    const existing = editor.groups.find(group => group.tabs.some(isDraft))
    const draft = existing?.tabs.find(isDraft)
    if (existing && draft) editor.activateTab(existing.id, draft.id)
    else editor.openTab({ ...newChat(undefined, profileId), directory, continueWorkId: item.id, previousThreadId,
      title: '追问 · ' + item.title })
    setHostId(profileId)
    setView('sessions')
  }

  function openThread(id: string, taskHostId: string, directory: string, focus?: EvidenceFocus, executionWorkId?: string) {
    if (!workspace?.hosts.some((profile) => profile.id === taskHostId)) {
      notify('此运行的执行环境已移除。')
      return
    }
    const group = matchingChatGroup(id, taskHostId)
    openChat({ id, directory }, group?.id, taskHostId, focus, executionWorkId)
    setHostId(taskHostId)
    setView('sessions')
  }
  followChatLink.current = ({ id, hostId, directory }) => openThread(id, hostId, directory)

  function openTaskChat(item: WorkItem) {
    const target = currentExecutionChat(item, projects.find(project => project.id === item.projectId)?.hostId)
    if (target) openThread(target.id, target.hostId, target.directory, undefined,
      item.tracking === 'unverified' || item.remoteBoard ? undefined : item.id)
  }

  function openTaskFromChat(id: string) {
    if (workLocation.detailId === id) {
      setView('tasks')
      closeModal()
    } else openWork(id)
  }

  function openQuickChatInEditor() {
    if (!quickSelection) return
    const item = work?.items.find(card => card.id === workLocation.detailId)
    const target = item && currentExecutionChat(item, projects.find(project => project.id === item.projectId)?.hostId)
    if (item && target?.id === quickSelection.id && target.hostId === quickSelection.hostId) openTaskChat(item)
    else openThread(quickSelection.id, quickSelection.hostId, quickSelection.directory || '')
  }

  function openWork(id: string) {
    const recent = loadLocalWork<string[]>(recentWorkKey, [])
    saveLocalWork(recentWorkKey, [id, ...recent.filter((entry) => entry !== id)].slice(0, 15))
    setWorkLocation((current) => ({ view: 'all', detailId: id, format: current.format }))
    setWorkSelectionRevision((value) => value + 1)
    setView('tasks')
    closeModal()
  }

  function openAgentSession(agent: TeamAgent, { sessionId, hostId: profileId, directory }: Omit<PlanningChat, 'sessionId'> & { sessionId?: string }) {
    if (sessionId && profileId !== agent.hostId) {
      openThread(sessionId, profileId, directory)
      return
    }
    if (!workspace?.hosts.some((profile) => profile.id === profileId)) {
      notify('此会话的执行环境已移除。')
      return
    }
    const { activeGroup, groups, activateTab, updateTab, openTab } = agentChatEditor.current
    const matches = (tab: WorkspaceTab): tab is ChatTab => tab.kind === 'chat' &&
      (sessionId ? tab.threadId === sessionId && (tab.hostId || hostId) === profileId
        : !tab.threadId && tab.agentId === agent.id && tab.hostId === profileId)
    const group = activeGroup?.tabs.some(matches) ? activeGroup : groups.find((entry) => entry.tabs.some(matches))
    const existing = group?.tabs.find(matches)
    if (existing && group) {
      updateTab(existing.id, { hostId: profileId, agentId: agent.id, directory: directory || existing.directory }, group.id)
      activateTab(group.id, existing.id)
    } else {
      const tab = newChat(sessionId ? { id: sessionId, title: agent.name, directory } : undefined, profileId)
      openTab({ ...tab, title: agent.name, directory, agentId: agent.id })
    }
    setHostId(profileId)
    setView('sessions')
  }

  function agentPlanningScope(agent: TeamAgent) {
    const project = team?.projects.find((entry) => entry.id === agent.projectId)
    return { agentId: agent.id, projectId: project?.id, hostId: project?.hostId === agent.hostId ? undefined : agent.hostId }
  }

  async function openAgentChat(agent: TeamAgent) {
    const request = ++agentChatRequest.current
    const planning = await pocket.getPlanningChat({
      workspaceId: agent.workspaceId, ...agentPlanningScope(agent),
    }).catch(() => null)
    if (request !== agentChatRequest.current) return
    if (planning) {
      openAgentSession(agent, planning)
      return
    }
    const prior = agent.chat?.hostId === agent.hostId ? agent.chat : team?.runs.find((run) => run.chat &&
      run.agentId === agent.id && !run.workId && !run.squadId && run.hostId === agent.hostId && run.sessionId)
    const project = team?.projects.find((entry) => entry.id === agent.projectId)
    const directory = prior?.directory || agent.directory || project?.directory || workspace?.hosts.find((entry) => entry.id === agent.hostId)?.cwd || ''
    openAgentSession(agent, { sessionId: prior?.sessionId, hostId: agent.hostId, directory })
  }

  function draftInChat(text: string, target?: { id?: string; hostId?: string; directory?: string; executionWorkId?: string }, image?: string) {
    if (target?.hostId && !workspace?.hosts.some(entry => entry.id === target.hostId)) {
      notify('此会话的执行环境已移除。')
      return
    }
    const group = target?.id ? matchingChatGroup(target.id, target.hostId)
      : editor.groups.find((entry) => entry.id === editor.activeGroupId)
    const tab = group?.tabs.find((entry) => {
      if (entry.kind !== 'chat') return false
      const tabHost = entry.hostId || host.id
      if (target?.id) return entry.threadId === target.id && tabHost === target.hostId
      const directory = chatDirectory.current.get(tabHost + ':' + entry.id) || entry.directory
      return entry.id === group.activeTabId && (!target?.hostId || tabHost === target.hostId) &&
        (!target?.directory || !!directory && projectDirectory(directory) === projectDirectory(target.directory))
    })
    const externalDraft = { id: crypto.randomUUID(), text, image }
    if (tab && group) {
      editor.updateTab(tab.id, { externalDraft, executionWorkId: target?.executionWorkId }, group.id)
      editor.activateTab(group.id, tab.id)
    } else {
      const profile = workspace?.hosts.find((entry) => entry.id === (target?.hostId || host.id))
      const next = newChat(target?.id ? { id: target.id, directory: target.directory || profile?.cwd || '' } : undefined, profile?.id || host.id)
      editor.openTab({ ...next, directory: next.directory || target?.directory, externalDraft, executionWorkId: target?.executionWorkId })
    }
    setView('sessions')
  }

  function knowledgeReference(doc: KnowledgeDoc, path: KnowledgePath, targetHost: string) {
    const link = `[${doc.relative.replace(/[\[\]]/g, '')}](${knowledgeHref(path)})`
    return targetHost === doc.hostId ? `参考资料 ${link} (\`${doc.absolute}\`)` :
      `参考资料 ${link}\n\n${doc.text.slice(0, 32_000)}${doc.text.length > 32_000 ? '\n\n（仅引用开头 32,000 字符）' : ''}`
  }

  function openKnowledge(projectId?: string) {
    const previous = projects.find(item => item.id === knowledgeProject)?.id
    let saved: string | null | undefined
    try { saved = localStorage.getItem('pocket.knowledge.project.' + workspaceId) } catch { /* Storage may be unavailable. */ }
    const remembered = projects.find(item => item.id === saved)?.id
    const chat = activeChat?.directory && chatProject(team?.projects || [], workspaceId, activeChat.hostId || host.id, activeChat.directory)?.id
    setKnowledgeTarget(undefined)
    setKnowledgeProject(projectId || previous || remembered || chat || projects[0]?.id)
    setView('knowledge')
  }

  function draftTaskPrompt(item: WorkItem, text: string) {
    const project = projects.find((entry) => entry.id === item.projectId)
    const execution = currentExecutionChat(item, project?.hostId)
    const target = execution ? { ...execution, executionWorkId: item.id } : originatingChat(item, project?.hostId) || {
      hostId: item.hostId || project?.hostId || host.id, directory: item.directory || project?.directory,
    }
    draftInChat(text, target)
  }

  async function createWorkflowDraft({ text, directory, threadId, paneHost }: { text: string; directory: string; threadId?: string; paneHost: HostProfile }) {
    if (!text.trim()) throw new Error('请输入希望交给多个 Agent 的步骤或目标。')
    if (paneHost.id === demoHost.id) throw new Error('请选择一个 Codex 执行环境。')
    const cwd = directory || paneHost.cwd
    const project = chatProject(team?.projects || [], workspaceId, paneHost.id, cwd)
    const tasks = await pocket.suggestWorkflow({ hostId: paneHost.id, directory: cwd, description: text, workspaceId })
    const draft: WorkspaceWorkflow = {
      id: crypto.randomUUID(), name: text.trim().split('\n')[0].trim().slice(0, 70), hostId: paneHost.id,
      directory: cwd, workspaceId, concurrency: 2, createdAt: Date.now(), projectId: project?.id, description: text, tasks,
      source: { sessionId: threadId, hostId: paneHost.id, directory: cwd },
    }
    setWorkspace(await pocket.saveWorkflow(draft))
    openFlow(draft.id)
    return true
  }

  async function createFlow(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const template = workflowTemplates.find((item) => item.id === fields.get('template'))
    const name = String(fields.get('name') ?? '').trim() || template?.name
    if (!name) { notify('请填写工作流名称或选择模板。'); return }
    const profile = workspace?.hosts.find((item) => item.id === fields.get('host')) ?? workspace!.hosts[0]
    const base = { id: crypto.randomUUID(), name, hostId: profile.id, directory: profile.cwd,
      description: String(fields.get('description') ?? '').trim(), concurrency: 2, createdAt: Date.now(), workspaceId,
    }
    const newFlow: WorkspaceWorkflow = template
      ? { ...copyWorkflowFromTemplate(template, base), description: base.description || template.description }
      : { ...base, tasks: [] }
    try {
      setWorkspace(await pocket.saveWorkflow(newFlow))
      openFlow(newFlow.id)
    } catch (error) { notify(errorText(error)) }
  }

  function openChat(selection: SessionSelection, groupId = editor.activeGroupId, selectionHostId = host.id, focus?: EvidenceFocus, executionWorkId?: string) {
    const evidence = focus && (focus.messageId || focus.turnId) ? { ...focus, threadId: selection.id, key: crypto.randomUUID() } : undefined
    const group = editor.groups.find((item) => item.id === groupId)
    const existing = group?.tabs.find((tab) => tab.kind === 'chat' && tab.threadId === selection.id && (tab.hostId || host.id) === selectionHostId)
    if (group && existing) {
      if (executionWorkId) editor.updateTab(existing.id, { executionWorkId, request: crypto.randomUUID(), evidence: undefined }, group.id)
      else editor.updateTab(existing.id, { evidence, executionWorkId: undefined, request: crypto.randomUUID() }, group.id)
      editor.activateTab(group.id, existing.id)
      return
    }
    const active = group?.tabs.find((tab) => tab.id === group.activeTabId)
    if (!active?.pinned && active?.kind === 'chat' && !active.agentId && !active.threadId && (!active.hostId || active.hostId === selectionHostId)) {
      editor.updateTab(active.id, {
        title: selection.title || '会话', evidence, executionWorkId,
        threadId: selection.id,
        hostId: selectionHostId,
        directory: selection.directory,
        request: crypto.randomUUID(),
      }, groupId)
      return
    }
    editor.openTab({ ...newChat(selection, selectionHostId), evidence, executionWorkId }, { groupId })
  }

  function openCatalogChat(selection: SessionSelection, originHost: string, groupId?: string) {
    const existing = matchingChatGroup(selection.id, originHost)
    const tab = existing?.tabs.find(row => row.kind === 'chat' && row.threadId === selection.id && (row.hostId || host.id) === originHost)
    if (existing && tab) editor.activateTab(existing.id, tab.id)
    else openChat(selection, groupId, originHost)
  }

  function newChatAt(directory: string, hostId: string, groupId?: string) {
    if (hostId !== demoHost.id && !workspace?.hosts.some(candidate => candidate.id === hostId)) {
      notify('此项目的执行环境已移除。')
      return
    }
    editor.openTab({ ...newChat(undefined, hostId), directory }, { groupId })
    setHostId(hostId)
    setView('sessions')
  }

  const openedChats = new Map<string, OpenChatEntry>()
  const hostsById = new Map([demoHost, ...workspace.hosts].map(profile => [profile.id, profile]))
  for (const group of editor.groups) for (const tab of group.tabs) {
    if (tab.kind !== 'chat' || !tab.threadId) continue
    const profile = hostsById.get(tab.hostId || host.id)
    if (!profile) continue
    const key = profile.id + ':' + tab.threadId
    const active = editor.activeGroupId === group.id && group.activeTabId === tab.id
    if (active || !openedChats.has(key)) openedChats.set(key, { id: tab.threadId, tabId: tab.id, groupId: group.id,
      title: tab.title, host: profile, directory: tab.directory || profile.cwd, pinned: tab.pinned, active })
  }
  const catalogChatActions = {
    openChats: [...openedChats.values()],
    onOpenChatTab: ({ groupId, tabId }: OpenChatEntry) => editor.activateTab(groupId, tabId),
    onCloseChatTab: ({ groupId, tabId }: OpenChatEntry) => editor.closeTab(tabId, groupId),
    onPinChatTab: ({ groupId, tabId, pinned }: OpenChatEntry) => editor.updateTab(tabId, { pinned: !pinned }, groupId),
    onAddChatToKnowledge: setChatLibrarySource,
    onChatChanged: ({ hostId, id, title, deleted }: { hostId: string; id: string; title?: string; deleted?: boolean }) => {
      for (const group of editor.groups) for (const tab of group.tabs) {
        if (tab.kind !== 'chat' || (tab.hostId || host.id) !== hostId || tab.threadId !== id) continue
        if (deleted) editor.closeTab(tab.id, group.id)
        else if (title) editor.updateTab(tab.id, { title }, group.id)
      }
    },
  }

  function openArtifact(source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions, groupId = editor.activeGroupId) {
    if (source.kind !== 'image' && !options?.independent) {
      const existing = editor.groups.find((group) => group.tabs.some((tab) => tab.kind === 'document'))
      editor.openTab({ id: 'artifact:' + artifactKey(source), title: artifactName(source), kind: 'document', source, gallery: options?.collection || gallery },
        existing ? { groupId: existing.id } : { groupId, split: 'right' })
      return
    }
    const chat = editor.groups.find(group => group.id === groupId)?.tabs
      .find((tab) => tab.kind === 'chat' && !!source.id && source.id === tab.threadId)
    openViewer(source, gallery.filter(entry => (entry.kind === 'image') === (source.kind === 'image')), {
      ...options, context: { workspaceId, workspaceName: scope?.name, chatTitle: chat?.title, ...options?.context },
    })
  }

  const visibleChats = editor.groups.flatMap((group) => group.tabs
    .filter((tab) => tab.kind === 'chat' && tab.id === group.activeTabId)
    .map((tab) => ({ groupId: group.id, tabId: tab.id })))
  const catalogOwner = visibleChats.find(({ groupId }) => groupId === editor.activeGroupId) ?? visibleChats[0]
  const restoreGroupId = editor.groups.find((group) => group.tabs.some((tab) => tab.kind === 'chat' && tab.restore))?.id

  function droppedChat(payload: string) {
    try {
      const { id, title, directory, hostId: draggedHost } = JSON.parse(payload)
      return typeof id === 'string' && typeof title === 'string' && typeof directory === 'string'
        ? newChat({ id, title, directory }, draggedHost === demoHost.id || workspace?.hosts.some((profile) => profile.id === draggedHost) ? draggedHost : host.id) : undefined
    } catch { return undefined }
  }

  const isWindows = windowContext.platform === 'win32'
  return <div className="app-shell" data-platform={windowContext.platform} style={{ '--window-color': windowContext.color ?? 'var(--chrome)' } as CSSProperties}>
    <header className="titlebar">
      <div className="titlebar-leading">
        <div className="titlebar-navigation" role="group" aria-label="窗口导航">
          <button type="button" className="icon-button" onClick={() => setSidebarHidden((value) => !value)}
            aria-label={sidebarHidden ? '展开侧栏' : '收起侧栏'} aria-expanded={!sidebarHidden}
            title={sidebarHidden ? '展开侧栏' : '收起侧栏'}><PanelLeft size={16} strokeWidth={1.8} /></button>
          <button type="button" className="icon-button" disabled={!history.back} onClick={() => history.step(-1)}
            aria-label="后退" title={isWindows ? '后退 Alt+←' : '后退 ⌘←'}><ArrowLeft size={16} strokeWidth={1.8} /></button>
          <button type="button" className="icon-button" disabled={!history.forward} onClick={() => history.step(1)}
            aria-label="前进" title={isWindows ? '前进 Alt+→' : '前进 ⌘→'}><ArrowRight size={16} strokeWidth={1.8} /></button>
        </div>
        <button type="button" className="titlebar-brand" title="双击重命名窗口" aria-label={windowName ? '重命名窗口 ' + windowName : '重命名窗口'}
          onDoubleClick={() => setModal('window-name')}
          onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setModal('window-name') }}>
          Codex Pocket{windowName && <span className="titlebar-project"><span aria-hidden="true">—</span> {windowName}</span>}
        </button>
      </div>
      <button className="titlebar-search" onClick={() => setModal('search')} aria-label="搜索工作台" title={'搜索工作台 ' + searchShortcut}>
        <Search size={15} /><span>搜索工作台</span><kbd>{searchShortcut}</kbd>
      </button>
      <div className="titlebar-tools">
        {scope && <div className="titlebar-scope" title="切换工作区"><Layers3 size={14} aria-hidden="true" />
          <select aria-label="切换工作区" value={scope.id} onChange={(event) => {
            if (event.target.value === '__settings__') navigate('workspace')
            else selectWorkspace(event.target.value)
          }}>
            {team?.workspaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            <option value="__settings__">工作区设置…</option>
          </select>
        </div>}
        <div className="titlebar-layout" role="group" aria-label="窗口布局">
          <button className="icon-button" onClick={() => splitChat('right')} aria-label="向右拆分会话" title="向右拆分会话"><Columns2 size={16} /></button>
          <button className="icon-button" onClick={() => splitChat('bottom')} aria-label="向下拆分会话" title="向下拆分会话"><Rows2 size={16} /></button>
          <button className="icon-button" onClick={() => openWindow()} aria-label="新建窗口" title={isWindows ? '新建窗口 Ctrl+N' : '新建窗口 ⌘N'}><SquarePlus size={16} /></button>
        </div>
        <span className="titlebar-separator" aria-hidden="true" />
        <button className="titlebar-runtime" onClick={() => setModal('connection')} aria-label="切换 Codex 连接" title={health?.error || health?.version || '切换连接'}>
          <span className={health?.available ? 'live-dot' : 'live-dot offline'} />
          <span>{host.id === demoHost.id ? host.name : host.alias ? host.name : '本机'}</span><ChevronDown size={13} />
        </button>
      </div>
      <WorkspaceFileDrop notify={notify} />
    </header>
    <div className="app-body">
      <aside className="rail" aria-label="主导航">
        <button className="rail-home" onClick={() => navigate('sessions')} aria-label="Codex Pocket 工作台"><Logo /></button>
        <button type="button" className="rail-button workspace-assistant-button"
          disabled={!scope} onClick={openAssistant} aria-label={assistantName}
          title={assistantName + ' · ' + assistantShortcut}><Compass size={19} strokeWidth={1.8} /></button>
        <button className="icon-button rail-create" onClick={() => { void openWorkComposer() }} aria-label="快速新建任务" title="快速新建任务"><Plus size={18} strokeWidth={1.8} /></button>
        <div className="rail-group">
          {mainNavigation.map(({ id, label, icon: Icon }) => <button key={id} className={view === id ? 'rail-button active' : 'rail-button'} onClick={() => navigate(id)} title={label} aria-label={label} aria-current={view === id ? 'page' : undefined}><Icon size={18} strokeWidth={1.8} /><span>{label}</span></button>)}
        </div>
        <div className="rail-bottom">
          <button className="rail-button rail-inbox" onClick={() => { setWorkLocation((current) => ({ view: 'inbox', format: current.format })); setView('tasks') }}
            title={inbox.unreadCount ? `待处理 · ${inbox.unreadCount} 条未读` : '待处理'} aria-label="待处理">
            <Bell size={18} strokeWidth={1.8} />{inbox.unreadCount > 0 && <i aria-hidden="true">{Math.min(inbox.unreadCount, 99)}</i>}
          </button>
          <button className={view === 'workspace' ? 'rail-button active' : 'rail-button'} onClick={() => navigate('workspace')} title="工作区设置" aria-label="工作区设置"><Layers3 size={18} strokeWidth={1.8} /></button>
          <button className={view === 'hosts' ? 'rail-button active' : 'rail-button'} onClick={() => navigate('hosts')} title="执行环境" aria-label="执行环境"><Server size={18} strokeWidth={1.8} /></button>
          <button className={view === 'settings' ? 'rail-button active' : 'rail-button'} onClick={() => navigate('settings')} title="外观设置" aria-label="外观设置"><Settings2 size={19} strokeWidth={1.8} /></button>
        </div>
      </aside>

      <div ref={workbenchFrame} className="workbench-frame" style={{ '--sidebar-width': workflowSidebar.width + 'px' } as CSSProperties}>
        {view === 'flows' && !sidebarHidden && <><aside className="workspace-nav">
          <div className="workspace-header"><h2>工作流</h2><button className="icon-button" aria-label="新建工作流" title="新建工作流" onClick={() => setModal('new-flow')}><Plus size={17} /></button></div>
          <nav className="flow-navigation" aria-label="工作流列表">
            {scopedWorkflows.map((item) => <button key={item.id} className={item.id === flow?.id ? 'nav-item active-sub' : 'nav-item'} onClick={() => openFlow(item.id)}>
              <GitBranch size={16} strokeWidth={1.7} /><span>{item.name}</span>{runs.some((run) => run.workflowId === item.id) && <span className="live-dot" aria-label="运行中" />}
            </button>)}
            {!scopedWorkflows.length && <span className="nav-empty">暂无工作流</span>}
          </nav>
        </aside>{workflowSidebar.divider}</>}

        <main className="main-pane">
        {view === 'flows' && Boolean(workspace.markdownErrors?.length) && <div className="markdown-alert" role="status" title={workspace.markdownErrors?.map((item) => item.filename + ' · ' + item.message).join('\n')}>
          {workspace.markdownErrors?.length} 个 Markdown 工作流文件无法读取
        </div>}
        <Suspense fallback={<div className="center-state"><span className="quiet">正在打开视图…</span></div>}>
        {view === 'flows' && (flow
          ? <FlowScreen key={flow.id} flow={flow} workspace={scopedWorkspace} team={team} initialTask={selectedTask} initialRunId={selectedFlowRun} notify={notify} onOpenThread={openThread} nativeRequests={nativeRequests}
              onOpenArtifact={(source, gallery, options) => {
                if (source.kind !== 'image' && !options?.independent) setView('sessions')
                openArtifact(source, gallery, options)
              }}
              onRemove={() => setFlowId('')} theme={effectiveTheme} />
          : <div className="center-state"><span className="page-icon"><GitBranch size={26} /></span><h2>创建第一个工作流</h2><p>添加 Codex 任务，再用连线指定执行顺序。</p><button className="button primary" onClick={() => setModal('new-flow')}><Plus size={15} />新建工作流</button></div>)}
        {(view === 'tasks' || workVisited) && (scope && team && work
          ? <WorkHub key={'work:' + workspaceId} hidden={view !== 'tasks'} hosts={workspace.hosts} scope={scope} team={team} work={work} activeHostId={host.id} sidebarHidden={sidebarHidden} notify={notify}
              approvalRunIds={approvalRunIds} waitingRequestLabels={waitingRequests.labelsByRun} inbox={inbox} location={workLocation} onLocationChange={setWorkLocation} selectionRevision={workSelectionRevision}
              workflowOptions={scopedWorkspace.workflows} workflowRuns={scopedWorkspace.runs}
              onOpenWorkflow={(id, runId) => openFlow(id, undefined, runId)}
              onOpenDocuments={openKnowledge} onNewProjectChat={project => newChatAt(project.directory, project.hostId)} onDraftPrompt={draftTaskPrompt}
              onOpenArtifact={(source, gallery, options) => {
                if (source.kind !== 'image' && !options?.independent) setView('sessions')
                openArtifact(source, gallery, options)
              }}
              onOpenAutomation={(_id, runId) => { setWakeWorkId(undefined); setAutomationRun(runId); setView('automations') }}
              onCreateTask={(status, project, parentId, customStageId) => { void openWorkComposer({ status, project, parentId, customStageId }) }}
              onPlanWork={planWorkForBoard}
              onOpenThread={openThread} onOpenTaskChat={openTaskChat} onSchedule={(id) => { setAutomationRun(undefined); setWakeWorkId(id); setView('automations') }} />
          : view === 'tasks' && <div className="center-state">{managementError || '正在读取任务…'}</div>)}
        {view === 'tasks' && <div className="quick-chat-control">
          {quickChat && <section className="quick-chat-panel" aria-label="看板快捷会话">
            <header><strong>快捷会话</strong>
              {quickSelection && <button className="button secondary compact" type="button" onClick={openQuickChatInEditor}>完整会话</button>}
              <button className="icon-button" type="button" aria-label="关闭快捷会话" onClick={() => setQuickChat(false)}><X size={15} /></button>
            </header>
            {!!unread.length && <div className="quick-chat-unread">{unread.map((entry) => <button className="button secondary compact" type="button" key={entry.host + entry.id} onClick={() => {
              const selected = workspace.hosts.find((item) => (item.alias || '') === entry.host)
              if (!selected) { notify('此会话的执行环境已移除。'); return }
              openThread(entry.id, selected.id, entry.directory || selected.cwd)
            }}>{entry.title}</button>)}</div>}
            {(() => {
              const task = work?.items.find((item) => item.id === workLocation.detailId)
              const projectHost = projects.find(p => p.id === task?.projectId)?.hostId
              const taskExecution = task && currentExecutionChat(task, projectHost)
              const selectedTaskChat = taskExecution || (task && originatingChat(task, projectHost))
              const target = quickSelection || selectedTaskChat || (!task && activeChat?.threadId ? { id: activeChat.threadId, hostId: activeChat.hostId || host.id, directory: activeChat.directory } : undefined)
              const profileId = target?.hostId || task?.hostId || projectHost || host.id
              const targetHost = workspace.hosts.find(item => item.id === profileId)
              if (!targetHost) return <p>此会话的执行环境已移除。</p>
              const executionWorkId = taskExecution && target?.id === taskExecution.id && profileId === taskExecution.hostId ? task?.id : undefined
              return <Sessions key={quickScope} host={targetHost} paneId={'quick:' + (windowContext.key || 'primary') + ':' + (task?.id || 'general')}
                linkedWork={(id, unavailable, directory, taskId) => linkedChatWork(id, targetHost.id, unavailable, directory, taskId)} onOpenRelatedThread={(id,cwd) => openThread(id,targetHost.id,cwd)}
                taskChatChoices={id => taskChatsFor(targetHost.id, id)}
                compact sidebarHidden catalogTarget={null} catalogAgents={catalogAgents}
                openThreadId={target?.id} initialDirectory={target?.directory || task?.directory || targetHost.cwd}
                workContext={{ workspaceId, executionWorkId }} nativeRequests={nativeRequests} chatActivity={chatActivity} unreadChats={unreadChats} onActivityObserved={observeChatActivity}
                reportTurnsBySession={reportTurnsBySession}
                onSelectionChange={(picked) => {
                  if (picked && quickSelection?.id !== picked.id) setQuickSelection({ id: picked.id, hostId: targetHost.id, directory: picked.directory, scope: quickScope })
                }}
                onOpenArtifact={(source, gallery, options) => {
                if (source.kind !== 'image' && !options?.independent) setView('sessions')
                openArtifact(source, gallery, options)
              }} />
            })()}
          </section>}
          <button className="button secondary" type="button" aria-expanded={quickChat} onClick={() => setQuickChat(!quickChat)}>
            <MessageSquare size={15} />快捷会话{unread.length ? ' · ' + unread.length + ' 未读' : ''}
          </button>
        </div>}
        {view === 'automations' && (team && work
          ? <Automations key={workspaceId} workspace={scopedWorkspace} workspaceId={workspaceId} team={team} work={work} notify={notify}
              tab={wakeWorkId ? 'wakes' : 'all'} initialWorkId={wakeWorkId} initialRunId={automationRun} onOpenThread={openThread} onSelection={setSelectedAutomation}
              onOpenWorkflow={openFlow} onOpenWork={openWork} onOpenReport={(path, hostId, cwd) => {
                const ssh = scopedWorkspace.hosts.find(host => host.id === hostId)
                if (ssh) openArtifact({ path, cwd, host: ssh.alias || undefined, cacheHost: ssh.id,
                  kind: /\.(?:md|markdown)$/i.test(path) ? 'markdown' : 'text' }, [], { independent: true })
              }} />
          : <div className="center-state">{managementError || '正在读取自动化…'}</div>)}
        {(view === 'team' || view === 'workspace') && (team && work
          ? <TeamWorkspace view={view} workspace={scopedWorkspace} workspaceId={workspaceId} team={team} work={work} onSelectWorkspace={selectWorkspace}
              onOpenSession={(run) => openThread(run.sessionId, run.hostId, run.directory || '')} onOpenWork={openWork}
              preferredHostId={host.id} setupAgent={agentSetup} onAgentSetupOpened={() => setAgentSetup(undefined)}
              onPlannerAgentSaved={(agent) => {
                const seed = plannerAfterSetup.current
                plannerAfterSetup.current = undefined
                if (seed?.workspaceId === agent.workspaceId) setTaskPlanner({
                  ...seed, agentId: agent.id, hostId: agent.hostId, directory: seed.hostId === agent.hostId ? seed.directory : undefined,
                })
              }}
              onPlanWork={(agent) => openTaskPlanner(agentPlanningScope(agent))}
              onLaunchAgent={launchAgent} onOpenAgentChat={openAgentChat} onOpenHosts={() => navigate('hosts')} onTeamChange={setTeam} notify={notify} />
          : <div className="center-state">{managementError || '正在读取工作区…'}</div>)}
        {view === 'knowledge' && <KnowledgeScreen target={knowledgeTarget} key={workspaceId + ':' + (knowledgeProject || projects[0]?.id || '')}
          workspaceId={workspaceId} agents={team?.agents || []} onWork={openWork} projects={projects} projectId={knowledgeProject} workItems={work?.items || noWork}
          onProject={(id) => { setKnowledgeTarget(undefined); setKnowledgeProject(id) }} onSelection={setSelectedKnowledge}
          onUseInChat={(doc, path) => draftInChat(knowledgeReference(doc, path, activeChat?.hostId || host.id))}
          onUseInTask={(doc, path, project) => { void openWorkComposer({ project, text: knowledgeReference(doc, path, project.hostId), deliverables: [
            { path: doc.absolute, label: doc.relative, hostId: doc.hostId, directory: doc.directory },
          ] }) }}
          onOpenFile={(source, gallery, options) => {
            if (source.kind !== 'image' && !options?.independent) setView('sessions')
            openArtifact(source, gallery, options)
          }} />}
        </Suspense>
        {view === 'sessions' && <div className="chat-workspace" style={{ '--sidebar-width': chatSidebar.width + 'px' } as CSSProperties}>
          {!sidebarHidden && <><aside ref={setCatalogTarget} className="sessions shared-session-catalog" aria-label="会话侧栏" />{chatSidebar.divider}</>}
          {!catalogOwner && !sidebarHidden && <div hidden><Sessions host={host} visible={false} paneId="catalog-only"
            {...catalogNavigationFor(host)}
            {...catalogChatActions}
            catalogTarget={catalogTarget} catalogAgents={catalogAgents} chatActivity={chatActivity} unreadChats={unreadChats} onActivityObserved={observeChatActivity}
            onCatalogOpen={selection => openCatalogChat(selection, host.id)} onCatalogNew={() => editor.openTab(newChat(undefined, host.id))}
            onNewChatAt={directory => newChatAt(directory, host.id)}
            onOpenInSplit={(id, directory, source = host.id) => editor.openTab(newChat({ id, directory }, source), { split: 'right' })}
            onOpenInWindow={(id, directory, source = host.id) => openWindow({ id, directory }, source)}
            onToggleSidebar={() => setSidebarHidden((value) => !value)} /></div>}
          <EditorWorkspace workspace={editor} extraTabActions={(tab, close) => {
            if (tab.kind !== 'chat' || !tab.threadId || (tab.hostId || host.id) === demoHost.id) return
            const source = { id: tab.threadId, hostId: tab.hostId || host.id, title: tab.title, directory: tab.directory || '' }
            return <button type="button" role="menuitem" onClick={() => { close(); setChatLibrarySource(source) }}>添加到资料库…</button>
          }} isTabRunning={tab => {
            if (tab.kind !== 'chat' || !tab.threadId) return false
            const profile = workspace.hosts.find(item => item.id === (tab.hostId || host.id)) || (tab.hostId === demoHost.id ? demoHost : undefined)
            return !!profile && chatActivity.get(chatActivityKey(profile.alias, tab.threadId)) === true
          }} describeTab={(tab) => {
              const place = tab.kind === 'chat' ? (workspace.hosts.find((h) => h.id === (tab.hostId || host.id)) || host) : undefined
              return [tab.title, tab.kind === 'chat' ? place?.name : tab.source.host || '本机', tab.kind === 'chat' ? tab.directory || place?.cwd : tab.source.path].filter(Boolean).join(' · ')
            }} createTab={() => newChat(undefined, activeChat?.hostId || host.id)} resolveDroppedTab={droppedChat}
            renderTab={(tab, { groupId, active, groupActive }) => {
              if (tab.kind === 'document') {
                const trail = tab.trail || [tab.source]
                const index = tab.trailIndex ?? 0
                const navigateDocument = (next: number) => {
                  const source = trail[next]
                  if (source) editor.updateTab(tab.id, { source, title: artifactName(source), trailIndex: next }, groupId)
                }
                return <DocumentPane key={artifactKey(tab.source)} source={tab.source} gallery={tab.gallery} active={active && groupActive} visible={active}
                  onClose={() => editor.closeTab(tab.id, groupId)}
                  onCite={(source, citation) => pocket.citeArtifact({ source, citation })}
                  onBack={index > 0 ? () => navigateDocument(index - 1) : undefined}
                  onForward={index < trail.length - 1 ? () => navigateDocument(index + 1) : undefined}
                  onOpenArtifact={(source, gallery, options) => {
                    if (options?.independent || source.kind === 'image' || tab.pinned) { openArtifact(source, gallery, options, groupId); return }
                    if (artifactKey(source) === artifactKey(tab.source)) return
                    const next = [...trail.slice(0, index + 1), source].slice(-40)
                    editor.updateTab(tab.id, { source, title: artifactName(source), trail: next, trailIndex: next.length - 1 }, groupId)
                  }} />
              }
              const paneHost = tab.hostId === demoHost.id ? demoHost : tab.hostId ? workspace.hosts.find((profile) => profile.id === tab.hostId) : host
              if (!paneHost) return <div className="center-state">此会话的执行环境已移除。</div>
              return <Sessions host={paneHost} visible={active} paneId={windowContext.primary && tab.restore && groupId === restoreGroupId ? undefined : groupId + ':' + tab.id}
                  compact={editor.groups.length > 1} sidebarHidden={sidebarHidden ?? false} initialDirectory={tab.directory || paneHost.cwd}
                  openThreadId={tab.threadId} openRequestId={tab.request} focusTaskComposer={!!tab.executionWorkId}
                  chatActivity={chatActivity} unreadChats={unreadChats} onActivityObserved={observeChatActivity} reportTurnsBySession={reportTurnsBySession}
                  requestedEvidence={active && view === 'sessions' ? tab.evidence : undefined}
                  onEvidenceHandled={key => { if (tab.evidence?.key === key) editor.updateTab(tab.id, { evidence: undefined }, groupId) }}
                  linkedWork={(id, unavailable, directory, taskId) => linkedChatWork(id, paneHost.id, unavailable, directory, taskId)} onOpenRelatedThread={(id, cwd) => openThread(id,paneHost.id,cwd)}
                  taskChatChoices={id => taskChatsFor(paneHost.id, id)}
                  references={referenceItems}
                  wakes={(id) => <SessionWakes state={automationState} hostId={paneHost.id} sessionId={id} workspaceId={workspaceId}
                    onEdit={setWakeEdit} onRuns={(run) => { setWakeWorkId(undefined); setAutomationRun(run); setView('automations') }} />}
                  workContext={scope && paneHost.id !== demoHost.id ? { workspaceId, continueWorkId: tab.threadId ? undefined : tab.continueWorkId, previousThreadId: tab.previousThreadId, executionWorkId: tab.executionWorkId } : undefined}
                  agent={team?.agents.find((entry) => entry.id === tab.agentId)} externalDraft={tab.externalDraft}
                  onExternalDraftApplied={(id) => { if (tab.externalDraft?.id === id) editor.updateTab(tab.id, { externalDraft: undefined }, groupId) }}
                  nativeRequests={nativeRequests} catalogAgents={catalogAgents} catalogTarget={catalogOwner?.groupId === groupId && catalogOwner?.tabId === tab.id ? catalogTarget : null}
                  {...catalogNavigationFor(paneHost)}
                  {...(catalogOwner?.groupId === groupId && catalogOwner?.tabId === tab.id ? catalogChatActions : { onAddChatToKnowledge: setChatLibrarySource })}
                  onCatalogOpen={(selection) => openCatalogChat(selection, paneHost.id, groupId)} onCatalogNew={() => editor.openTab(newChat(undefined, paneHost.id), { groupId })}
                  onNewChatAt={directory => newChatAt(directory, paneHost.id, groupId)}
                  onCreateWork={({ text, directory, threadId }) => openWorkComposer({ text, directory, threadId, hostId: paneHost.id })}
                  onPlanWork={({ text, directory, threadId }) => openTaskPlanner({
                    prompt: text, agentId: tab.agentId, directory, hostId: paneHost.id === demoHost.id ? undefined : paneHost.id,
                    source: threadId && paneHost.id !== demoHost.id ? { sessionId: threadId, hostId: paneHost.id, directory } : undefined,
                  })}
                  onSaveAgent={scope && paneHost.id !== demoHost.id ? ({ title, text, directory, threadId }) => {
                    const projectId = chatProject(team?.projects || [], workspaceId, paneHost.id, directory)?.id
                    plannerAfterSetup.current = undefined
                    setAgentSetup({ hostId: paneHost.id, projectId, draft: { name: title.slice(0, 100), instructions: text, directory },
                      sourceChat: threadId ? { hostId: paneHost.id, sessionId: threadId, directory } : undefined })
                    navigate('team')
                  } : undefined}
                  onCreateWorkflow={(request) => createWorkflowDraft({ ...request, paneHost })}
                  onDirectoryChange={(directory) => { chatDirectory.current.set(paneHost.id + ':' + tab.id, directory) }}
                  onToggleSidebar={active && groupActive ? () => setSidebarHidden((value) => !value) : undefined}
                  onOpenArtifact={(source, gallery, options) => openArtifact(source, gallery, options, groupId)}
                  onSelectionChange={(selection) => {
                    if (selection && active && groupActive) rememberProject(selection)
                    const title = (tab.agentId && team?.agents.find((entry) => entry.id === tab.agentId)?.name) ||
                      selection?.title || (selection || tab.continueWorkId ? tab.title : '新建会话')
                    const directory = selection?.directory || tab.directory
                    if (selection?.id !== tab.threadId || title !== tab.title || directory !== tab.directory) {
                      editor.updateTab(tab.id, { hostId: paneHost.id, threadId: selection?.id, title, directory,
                        ...(selection?.id !== tab.threadId ? { executionWorkId: undefined } : {}),
                        ...(selection?.id && tab.continueWorkId ? { continueWorkId: undefined, previousThreadId: undefined } : {}) }, groupId)
                    }
                  }}
                  onOpenInSplit={(id, directory, source = paneHost.id) => editor.openTab(newChat({ id, directory }, source), { groupId, split: 'right' })}
                  onOpenInWindow={(id, directory, source = paneHost.id) => openWindow({ id, directory }, source)} />
            }} />
        </div>}
        {view === 'settings' && <Appearance context={windowContext} update={updateAppearance} />}
        {view === 'hosts' && <Hosts hosts={workspace.hosts} activeHost={host.id} notify={notify} onSelect={selectHost}
          onRefresh={setHealth} onDemo={() => selectHost(demoHost.id)}
          sshHosts={sshHosts} unsavedSsh={unsavedSsh} loading={sshLoading} sshError={sshError}
          connecting={connecting} onConnect={(alias) => void connectSsh(alias)} onReload={() => void refreshSsh()} />}
        </main>
      </div>
    </div>

    {chatLibrarySource && <ChatKnowledgeDialog source={chatLibrarySource} workspaceId={workspaceId} projects={projects.filter(project => !project.archivedAt)}
      preferred={chatProject(projects.filter(project => !project.archivedAt), workspaceId, chatLibrarySource.hostId, chatLibrarySource.directory)?.id}
      close={() => setChatLibrarySource(undefined)} open={path => { setChatLibrarySource(undefined); setPendingKnowledge(path) }} />}
    {workComposer && team && <Suspense fallback={null}>
      <TaskComposer seed={workComposer.seed} workspaceId={workComposer.workspaceId} hosts={workspace.hosts} team={team}
        onClose={() => finishWorkComposer(false)} onSubmit={submitWork}
        onPlan={(seed) => {
          const source = workComposer.source
          finishWorkComposer(false)
          openTaskPlanner({ ...seed, source: source && { sessionId: source.threadId, hostId: source.hostId, directory: source.directory } })
        }} />
    </Suspense>}
    {taskPlanner && team && <Suspense fallback={null}>
      <TaskPlanner seed={taskPlanner} hosts={workspace.hosts} team={team} onReport={notify}
        onClose={() => setTaskPlanner(undefined)} onOpenTask={openWork}
        onOpenPlanningChat={(agent, chat) => {
          agentChatRequest.current++
          openAgentSession(agent, chat)
        }}
        onCreateAgent={(seed) => {
          plannerAfterSetup.current = seed
          setAgentSetup({ hostId: seed.hostId || seed.preferredHostId, projectId: seed.projectId })
          navigate('team')
        }} />
    </Suspense>}
    {modal === 'window-name' && <Dialog title="重命名窗口" onClose={closeModal}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        const name = String(new FormData(event.currentTarget).get('name') || '').trim()
        updateAppearance({ name: name || null })
        closeModal()
      }}>
        <label>窗口名称<input name="name" autoFocus maxLength={80} defaultValue={windowContext.name || ''}
          placeholder={windowContext.projectName || '留空时使用首个项目名'} /></label>
        <div className="form-actions">
          {windowContext.name && <button className="button secondary push-left" type="button" onClick={() => { updateAppearance({ name: null }); closeModal() }}>恢复自动名称</button>}
          <button className="button secondary" type="button" onClick={closeModal}>取消</button>
          <button className="button primary" type="submit">保存</button>
        </div>
      </form>
    </Dialog>}
    {modal === 'connection' && <Dialog title="连接 Codex" onClose={closeModal}>
      <div className="connection-list">
        {workspace.hosts.map((item) => <button className="connection-option" key={item.id} onClick={() => selectHost(item.id)}>
          {item.alias ? <Terminal size={16} /> : <HardDrive size={16} />}<span>{item.name}</span>
          {host.id === item.id && <CircleCheck size={15} className="connection-selected" />}
        </button>)}
        {(unsavedSsh.length > 0 || sshLoading || sshError) && <div className="connection-divider">SSH 配置</div>}
        {sshLoading && <p className="quiet">正在读取 SSH 配置…</p>}
        {sshError && <p className="check-error">{sshError}</p>}
        {unsavedSsh.map(({ alias }) => <button className="connection-option" key={alias} disabled={Boolean(connecting)} onClick={() => void connectSsh(alias)}>
          <Terminal size={16} /><span>{alias}</span><small>{connecting === alias ? '正在连接…' : '连接'}</small>
        </button>)}
      </div>
      <div className="connection-footer"><button className="button secondary compact" onClick={() => { closeModal(); navigate('hosts') }}><Settings2 size={14} />管理执行环境</button></div>
    </Dialog>}
    {modal === 'new-flow' && <Dialog title="新建工作流" onClose={closeModal}>
      <form className="form-stack" onSubmit={createFlow}>
        <label>名称<input name="name" placeholder="例：并行调查与复核" required={!workflowTemplates.length} autoFocus maxLength={100} /></label>
        <label>说明<textarea name="description" placeholder="这个工作流需要完成什么？" rows={3} maxLength={400} /></label>
        {!!workflowTemplates.length && <label>模板<select name="template"><option value="">空白工作流</option>
          {workflowTemplates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}</select></label>}
        <label>执行环境<select name="host" defaultValue={host.id}>{workspace.hosts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <div className="form-actions"><button type="button" className="button secondary" onClick={closeModal}>取消</button><button className="button primary" type="submit"><Plus size={15} />创建</button></div>
      </form>
    </Dialog>}
    {wakeEdit && team && work && <Dialog title={'编辑会话唤醒 · ' + wakeEdit.name} onClose={() => setWakeEdit(undefined)}>
      <Suspense fallback={<p>正在打开规则…</p>}><WakeEditor kind={wakeEdit.kind} inputs={{ workspace: scopedWorkspace, workspaceId, team, work }}
        definition={wakeEdit} cancel={() => setWakeEdit(undefined)} save={async (draft) => {
          await pocket.saveAutomation({ ...draft, id: wakeEdit.id, workspaceId })
          setWakeEdit(undefined)
        }} /></Suspense>
    </Dialog>}
    {modal === 'search' && <Dialog title="搜索工作台" onClose={closeModal}>
      <div className="search-input"><Search size={16} aria-hidden="true" /><input ref={searchInput} aria-label="搜索工作台" role="combobox"
        aria-expanded="true" aria-controls={searchListId} aria-activedescendant={searchSelection || undefined}
        aria-autocomplete="list" autoFocus placeholder="搜索任务、项目、Agent、文档和 SSH 会话…" value={search}
        onKeyDown={searchKey} onChange={(event) => { setSearch(event.target.value); setSearchSelection('') }} />
        {search && <button type="button" className="icon-button" aria-label="清空搜索" onClick={() => { setSearch(''); searchInput.current?.focus() }}><X size={14} /></button>}</div>
      <div className="search-results" ref={searchList} id={searchListId} role="listbox" aria-label="搜索结果">
        {!search.trim() || search.startsWith('>') ? <>
          <div className="search-section-label">操作</div>
          {searchOption('action:workspace-assistant', () => { closeModal(); openAssistant() },
            <><Compass size={16} /><span>{assistantName}</span></>)}
          {searchOption('action:new-chat', () => {
            closeModal(); editor.openTab(newChat(undefined, host.id)); setView('sessions')
          }, <><Plus size={16} /><span>新建会话</span></>)}
          {workLocation.detailId && (() => {
            const item = work?.items.find((entry) => entry.id === workLocation.detailId && entry.workspaceId === workspaceId)
            if (!item) return null
            const command = search.startsWith('>') ? search.slice(1).trim() : ''
            return searchOption('action:draft', () => {
              closeModal()
              draftTaskPrompt(item, [command || '请分析这张任务卡并建议下一步', '任务：' + item.title, item.description].join('\n\n'))
            }, <><MessageSquare size={16} /><span>{command ? '在任务会话中准备指令' : '从当前任务起草指令'}</span><small>{item.title}</small></>)
          })()}
        </> : <>
          {paletteProjects.filter((project) => [project.name, project.description].join(' ').toLowerCase().includes(search.trim().toLowerCase())).slice(0, 10).map((project) =>
            searchOption('project:' + project.id, () => {
              setWorkLocation((current) => ({ ...current, view: 'project:' + project.id, detailId: undefined })); setView('tasks'); closeModal()
            }, <><Folder size={16} /><span>{project.name}</span><small>项目</small><ArrowRight size={14} /></>))}
          {team?.agents.filter((agent) => agent.workspaceId === workspaceId && !agent.archivedAt && [agent.name, agent.role, agent.description].join(' ').toLowerCase().includes(search.trim().toLowerCase())).slice(0, 10).map((agent) =>
            searchOption('agent:' + agent.id, () => { openAgentChat(agent); closeModal() },
              <><Users size={16} /><span>{agent.name}</span><small>Agent</small><ArrowRight size={14} /></>))}
          {palette.sessions.slice(0, 18).map(({ thread, host: source }) => searchOption('session:' + source.id + ':' + thread.id,
            () => { openThread(thread.id, source.id, thread.cwd); closeModal() },
            <><MessageSquare size={16} /><span>{thread.title}</span><small title={thread.cwd}>{[source.name, thread.cwd].filter(Boolean).join(' · ')}</small><ArrowRight size={14} /></>))}
          {palette.documents.slice(0, 18).map((doc) => searchOption('doc:' + [doc.projectId, doc.location, doc.relative].map(encodeURIComponent).join(':'), () => {
            closeModal()
            void pocket.readKnowledge(doc).then((file) => {
              const source = createArtifactSource(file.absolute, { cwd: file.directory, host: file.host, cacheHost: file.hostId })
              if (source) { openArtifact(source, []); setView('sessions') }
              else openKnowledge(doc.projectId)
            }).catch((error) => notify(errorText(error)))
          }, <><BookOpen size={16} /><span>{doc.relative}</span><small title={doc.label}>{doc.label}</small><ArrowRight size={14} /></>))}
          {!searchSelection && !palette.loading && <p className="search-section-label" role="status">{search.trim().length < 2 ? '没有本地匹配项。输入至少两个字符可搜索会话和资料。' : '没有匹配结果，试试任务名、目录或 SSH 别名。'}</p>}
          {palette.loading && <p className="search-section-label" role="status">正在查询会话和项目资料…</p>}
          {palette.unavailable > 0 && <p className="search-section-label" role="status">{palette.unavailable} 个来源暂不可用</p>}
        </>}
        {!!workMatches.length && <div className="search-section-label">{search.trim() ? '任务' : '最近任务'}</div>}
        {workMatches.map(({ item, label, project, snippet }) => searchOption('work:' + item.id, () => openWork(item.id), <>
          <ListChecks size={16} /><span className="search-work-copy"><strong>{item.title}</strong>{snippet && <small>{snippet}</small>}</span>
          <small>{[label, project].filter(Boolean).join(' · ')}</small><ArrowRight size={14} />
        </>))}
        {navigation.filter(({ label }) => !search || label.includes(search)).map(({ id, label, icon: Icon }) =>
          searchOption('view:' + id, () => { navigate(id); closeModal() }, <><Icon size={16} /><span>{label}</span><ArrowRight size={14} /></>))}
        {scopedWorkflows.flatMap((item) => [
          ...(item.name.toLowerCase().includes(search.toLowerCase()) ? [searchOption('flow:' + item.id, () => openFlow(item.id),
            <><GitBranch size={16} /><span>{item.name}</span><ArrowRight size={14} /></>)] : []),
          ...item.tasks.filter((task) => search && task.title.toLowerCase().includes(search.toLowerCase())).map((task) =>
            searchOption('flow-task:' + item.id + ':' + task.id, () => openFlow(item.id, task.id),
              <><ListChecks size={16} /><span>{task.title}</span><small>{item.name}</small><ArrowDownRight size={14} /></>)),
        ])}
      </div>
    </Dialog>}
    {proposal && team && <ResourceProposalDialog key={proposal.proposal.name} {...proposal} team={team}
      close={() => setProposal(undefined)} onTeam={setTeam} />}
    {delegatedWork ? <div className="toast" role="status">
      <ListChecks size={16} /><details open><summary>{delegatedWork.items.length} 项任务未能派发</summary>
        <ul style={{ maxHeight: '30vh', overflow: 'auto', paddingLeft: 18 }}>{delegatedWork.items.map((item) => <li key={item.id}>
          <button className="button text-button compact" onClick={() => {
            if (delegatedWork.workspaceId !== workspaceId) selectWorkspace(delegatedWork.workspaceId)
            openWork(item.id)
          }}>{item.label || (item.number ? '#' + item.number : '')} · {item.title}{item.reused ? ' · 复用' : ''}</button>
          <small>{item.dispatchError}</small>
        </li>)}</ul>
      </details>
      <button className="icon-button" aria-label="关闭任务通知" onClick={() => setDelegatedWork(undefined)}><X size={15} /></button>
    </div> : hint && <div className="toast" role="status"><Activity size={16} />{hint}<button className="icon-button" aria-label="关闭通知" onClick={() => setHint('')}><X size={15} /></button></div>}
  </div>
}

function Hosts({ hosts, activeHost, onSelect, notify, onRefresh, onDemo, sshHosts, unsavedSsh, loading, sshError, connecting, onConnect, onReload }: {
  hosts: HostProfile[]; activeHost: string; onSelect: (id: string) => void; notify: (message: string) => void; onRefresh: (status: CodexStatus) => void; onDemo: () => void
  sshHosts: SshHost[]; unsavedSsh: SshHost[]; loading: boolean; sshError: string; connecting?: string
  onConnect: (alias: string) => void; onReload: () => void
}) {
  const [editing, setEditing] = useState<HostProfile>()
  const [editingDefaults, setEditingDefaults] = useState<{ hostId: string; value?: WorkExecutionSettings }>()
  const defaultsHost = hosts.find((host) => host.id === editingDefaults?.hostId)
  const [status, setStatus] = useState<Record<string, CodexStatus>>({})
  const [checking, setChecking] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [saveError, setSaveError] = useState('')
  const [saving, setSaving] = useState(false)
  const writing = useRef(false)
  const matches = (...parts: (string | undefined)[]) => parts.some((part) => part?.toLowerCase().includes(filter.trim().toLowerCase()))
  const saved = hosts.filter((host) => matches(host.name, host.alias, host.cwd))
  const discovered = unsavedSsh.filter((host) => matches(host.alias, host.hostname, host.user))
  const [removing, setRemoving] = useState<HostProfile>()
  const close = useCallback(() => {
    if (writing.current) return
    setEditing(undefined)
    setEditingDefaults(undefined)
    setSaveError('')
  }, [])
  const closeRemove = useCallback(() => setRemoving(undefined), [])

  async function check(host: HostProfile) {
    setChecking((current) => new Set(current).add(host.id))
    try {
      const result = await pocket.status({ host: host.alias || undefined })
      setStatus((previous) => ({ ...previous, [host.id]: result }))
      if (!host.alias) onRefresh(result)
    } catch (error) { notify(errorText(error)) }
    finally { setChecking((current) => { const next = new Set(current); next.delete(host.id); return next }) }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const profile = editing ?? (defaultsHost && { ...defaultsHost, workExecutionDefaults: editingDefaults?.value })
    if (!profile || writing.current) return
    writing.current = true
    setSaving(true)
    setSaveError('')
    try {
      await pocket.saveHost(profile)
      setEditing(undefined)
      setEditingDefaults(undefined)
    } catch (error) { setSaveError(errorText(error)) }
    finally { writing.current = false; setSaving(false) }
  }

  return <div className="page-scroll host-page">
    <div className="standard-hero">
      <div><h1>执行环境</h1><p>连接本机 Codex 或 OpenSSH 主机</p></div>
      <div className="host-actions"><button className="button secondary" onClick={onDemo}>离线演示</button><button className="button secondary" onClick={() => setEditing({ id: crypto.randomUUID(), name: '', alias: '', cwd: '' })}><Plus size={16} />手动添加</button></div>
    </div>
    <div className="search-input"><Search size={15} /><input type="search" aria-label="筛选执行环境" placeholder="搜索名称、SSH 别名或目录…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {filter && <button type="button" className="icon-button" aria-label="清空环境筛选" onClick={() => setFilter('')}><X size={14} /></button>}</div>
    <div className="host-section-header"><h2>已保存</h2></div>
    <div className="host-list">
      {!saved.length && filter && <p className="quiet host-empty">没有匹配的已保存环境</p>}
      {saved.map((host) => <article className="host-card" key={host.id}>
        <span className="host-symbol">{host.alias ? <Terminal size={18} /> : <HardDrive size={18} />}</span>
        <div className="host-name"><strong>{host.name}</strong><span>{host.alias
          ? sshHosts.some(({ alias }) => alias.toLowerCase() === host.alias.toLowerCase()) ? 'SSH 配置 · ' + host.alias : 'SSH · ' + host.alias
          : 'Codex CLI'}</span></div>
        {host.cwd && <div className="host-path" title={host.cwd}><Folder size={15} /><span>{basename(host.cwd)}</span></div>}
        {status[host.id] && <span className={status[host.id].available ? 'check-ok' : 'check-error'} title={status[host.id].error}>{status[host.id].available ? status[host.id].version || '可连接' : status[host.id].error || '连接失败'}</span>}
        <button className="button secondary compact" disabled={checking.has(host.id)} onClick={() => void check(host)}>{checking.has(host.id) ? '检测中…' : '检测'}</button>
        <button className="button secondary compact" onClick={() => setEditingDefaults({ hostId: host.id, value: host.workExecutionDefaults })}
          aria-label={host.name + '的任务默认模型'}>任务默认模型</button>
        <button className="button secondary compact" onClick={() => {
          const { workExecutionDefaults: _defaults, ...connection } = host
          setEditing(connection)
        }}>编辑</button>
        <button className="button secondary compact" disabled={activeHost === host.id} onClick={() => onSelect(host.id)}>{activeHost === host.id ? <><CircleCheck size={14} />当前连接</> : '切换'}</button>
      </article>)}
    </div>

    <div className="host-section-header"><h2>SSH 配置</h2>
      <button className="icon-button" onClick={onReload} disabled={loading} title="重新读取 SSH 配置" aria-label="重新读取 SSH 配置"><RefreshCw size={15} /></button>
    </div>
    <div className="host-list">
      {discovered.map(({ alias }) => <article className="host-card" key={alias}>
        <span className="host-symbol"><Terminal size={18} /></span>
        <div className="host-name"><strong>{alias}</strong></div>
        <button className="button secondary compact" disabled={Boolean(connecting)} onClick={() => onConnect(alias)} aria-label={'连接 ' + alias}>
          {connecting === alias ? '正在连接…' : '连接'}
        </button>
      </article>)}
      {!discovered.length && <p className={sshError ? 'check-error host-empty' : 'quiet host-empty'}>{sshError || (loading ? '正在读取 SSH 配置…' : filter ? '没有匹配的 SSH 配置' : '暂无其他主机别名')}</p>}
    </div>
    {editing && <Dialog title={hosts.some((host) => host.id === editing.id) ? '编辑环境' : '添加 SSH 主机'} onClose={close}>
      <form className="form-stack" onSubmit={save}>
        <label>显示名称<input value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} required autoFocus /></label>
        {editing.id !== 'local' && <label>OpenSSH 主机 / 别名<input value={editing.alias} onChange={(event) => setEditing({ ...editing, alias: event.target.value })} placeholder="例：gpu-server" required /><small>使用本机 ~/.ssh/config 中的连接参数与认证。</small></label>}
        <label>默认项目目录<div className="input-row"><input value={editing.cwd} onChange={(event) => setEditing({ ...editing, cwd: event.target.value })} placeholder={editing.alias ? '/srv/projects/experiment' : '/Users/…/project'} required />
          {editing.id === 'local' && <button className="button secondary" type="button" onClick={() => void pocket.chooseDirectory().then((directory) => { if (directory) setEditing({ ...editing, cwd: directory }) }).catch((error) => notify(errorText(error)))}><Folder size={15} />选择</button>}</div></label>
        <label>任务并发上限<input type="number" min={1} max={64} value={editing.maxConcurrent ?? ''} placeholder="不限"
          onChange={(event) => setEditing({ ...editing, maxConcurrent: event.target.value ? Number(event.target.value) : undefined })} /></label>
        <label className="check-label"><input type="checkbox" checked={editing.serializeDirectory === true}
          onChange={(event) => setEditing({ ...editing, serializeDirectory: event.target.checked || undefined })} />同目录任务串行</label>
        {saveError && <p role="alert" className="check-error">{saveError}</p>}
        <div className="form-actions">
          {editing.id !== 'local' && hosts.some((host) => host.id === editing.id) && <button className="button danger text-button push-left" type="button" disabled={saving} onClick={() => { setRemoving(editing); close() }}>移除配置</button>}
          <button className="button secondary" type="button" disabled={saving} onClick={close}>取消</button><button className="button primary" type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </form>
    </Dialog>}
    {editingDefaults && defaultsHost && <Dialog title={'任务默认模型 · ' + defaultsHost.name} onClose={close}>
      <form className="form-stack" onSubmit={save}>
        <p>应用于在此执行环境中运行的任务。留空的选项沿用该环境的 Codex 配置。</p>
        <WorkExecutionSettingsFields host={{ ...defaultsHost, workExecutionDefaults: undefined }}
          cwd={defaultsHost.cwd || undefined} label="默认 Codex 设置" value={editingDefaults.value}
          onChange={(value) => setEditingDefaults({ ...editingDefaults, value })} disabled={saving} />
        {saveError && <p role="alert" className="check-error">{saveError}</p>}
        <div className="form-actions">
          <button className="button secondary" type="button" disabled={saving} onClick={close}>取消</button>
          <button className="button primary" type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </form>
    </Dialog>}
    {removing && <Dialog title="移除此执行环境？" onClose={closeRemove}>
      <div className="form-stack"><p>即将移除「{removing.name}」的本地连接配置。</p><div className="form-actions">
        <button className="button secondary" onClick={closeRemove}><ArrowLeft size={14} />返回</button>
        <button className="button danger" onClick={() => void pocket.removeHost(removing.id).then(closeRemove).catch((error) => notify(errorText(error)))}>移除</button>
      </div></div>
    </Dialog>}
  </div>
}
