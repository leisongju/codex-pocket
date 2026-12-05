import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent } from 'react'
import { Activity, ArrowDownRight, ArrowLeft, ArrowRight, Bell, BookOpen, Boxes, ChevronDown, Columns2, Layers3,
  CircleCheck, Command, Folder, GitBranch, HardDrive, ListChecks, MessageSquare, PanelLeft, Plus, RefreshCw, Rows2, Search, Server, SquarePlus,
  Settings2, Terminal, Users, X, Zap } from 'lucide-react'
import { basename, pocket } from './desktop'
import type { AppearancePatch, ArtifactSource, AutomationState, CodexEvent, CodexStatus, HostProfile, KnowledgeDoc, LocalProject, SshHost, TeamAgent, TeamData, WindowContext, WorkData, WorkDeliverable, WorkDraft, WorkItem, WorkStatus, Workspace, WorkspaceWorkflow } from './desktop'
import type { TaskComposerSeed } from './TaskComposer'
import type { TaskPlannerSeed } from './TaskPlanner'
import type { WorkHubLocation } from './WorkHub'
import Sessions from './Sessions'
import { Dialog, errorText } from './components'
import { Appearance } from './Appearance'
import { EditorWorkspace, useEditorWorkspace } from './EditorWorkspace'
import { DocumentPane } from './DocumentPane'
import { useImageWindows } from './ImageWindows'
import { useResizableSidebar } from './ResizableSidebar'
import { artifactKey, artifactName } from './sessionArtifacts'
import { copyWorkflowFromTemplate, draftWorkflowFromChat } from './workflow'
import { loadLocalWork, saveLocalWork, searchWorkItems } from './workFeatures'
import { useWorkInbox } from './WorkInbox'
import { useWindowNavigation } from './useWindowNavigation'

const FlowScreen = lazy(() => import('./FlowScreen').then(({ FlowScreen }) => ({ default: FlowScreen })))
const WorkHub = lazy(() => import('./WorkHub').then(({ WorkHub }) => ({ default: WorkHub })))
const TaskComposer = lazy(() => import('./TaskComposer').then(({ TaskComposer }) => ({ default: TaskComposer })))
const TaskPlanner = lazy(() => import('./TaskPlanner').then(({ TaskPlanner }) => ({ default: TaskPlanner })))
const Automations = lazy(() => import('./Automations').then(({ Automations }) => ({ default: Automations })))
const TeamWorkspace = lazy(() => import('./TeamWorkspace').then(({ TeamWorkspace }) => ({ default: TeamWorkspace })))
const KnowledgeScreen = lazy(() => import('./KnowledgeScreen').then(({ KnowledgeScreen }) => ({ default: KnowledgeScreen })))

type View = 'flows' | 'tasks' | 'sessions' | 'automations' | 'team' | 'knowledge' | 'workspace' | 'hosts' | 'settings'
type SessionSelection = { id: string; directory: string; title?: string }
type ChatTab = { id: string; title: string; kind: 'chat'; hostId?: string; threadId?: string; directory?: string; request?: string; restore?: boolean; agentId?: string; externalDraft?: { id: string; text: string } }
type DocumentTab = { id: string; title: string; kind: 'document'; source: ArtifactSource }
type WorkspaceTab = ChatTab | DocumentTab
type AppLocation = { view: View; workspaceId: string; work?: WorkHubLocation; knowledgeProject?: string;
  flow?: { id?: string; taskId?: string; runId?: string };
  automation?: { workId?: string; runId?: string };
  editor?: { groupId: string; hostId: string; tab?: WorkspaceTab };
}
type WorkComposerRequest = { workspaceId: string; seed: TaskComposerSeed; linkDirectory: boolean; deliverables?: WorkDeliverable[]; source?: { threadId: string; hostId: string; directory?: string }; resolve: (saved: boolean) => void }

const starterChat: ChatTab = { id: 'primary-chat', title: '新建会话', kind: 'chat', restore: true }
const noWork: WorkItem[] = []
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
  const [agentSetup, setAgentSetup] = useState<{ hostId?: string; projectId?: string }>()
  const plannerAfterSetup = useRef<TaskPlannerSeed | undefined>(undefined)
  const workComposerRef = useRef<WorkComposerRequest | undefined>(undefined)
  const chatDirectory = useRef(new Map<string, string>())
  const [scopeId, setScopeId] = useState(() => window.localStorage.getItem('pocket.workspaceScope') || 'personal')
  const [managementError, setManagementError] = useState('')
  const [wakeWorkId, setWakeWorkId] = useState<string>()
  const [automationRun, setAutomationRun] = useState<string>()
  const [view, setView] = useState<View>('sessions')
  const [windowContext, setWindowContext] = useState<WindowContext>()
  const rememberingProject = useRef(false)
  const [systemLight, setSystemLight] = useState(() => matchMedia('(prefers-color-scheme: light)').matches)
  const [sidebarHidden, setSidebarHidden] = useState<boolean>()
  const editor = useEditorWorkspace<WorkspaceTab>(starterChat)
  const [catalogTarget, setCatalogTarget] = useState<HTMLElement | null>(null)
  const workflowSidebar = useResizableSidebar({ initial: 218, label: '调整工作流侧栏宽度', storageKey: 'pocket.workflow.sidebarWidth' })
  const chatSidebar = useResizableSidebar({ initial: 228, label: '调整会话侧栏宽度', storageKey: 'pocket.chat.sidebarWidth' })
  const [flowId, setFlowId] = useState<string>('')
  const [hostId, setHostId] = useState('local')
  const [selectedTask, setSelectedTask] = useState<string>()
  const [selectedFlowRun, setSelectedFlowRun] = useState<string>()
  const [workLocation, setWorkLocation] = useState(defaultWorkLocation)
  const [workSelectionRevision, setWorkSelectionRevision] = useState(0)
  const [knowledgeProject, setKnowledgeProject] = useState<string>()
  const [automationState, setAutomationState] = useState<AutomationState>()
  const [modal, setModal] = useState<Modal>(null)
  const [search, setSearch] = useState('')
  const [hint, setHint] = useState('')
  const [delegatedWork, setDelegatedWork] = useState<{ workspaceId: string; count: number; firstId: string; dispatch: boolean }>()
  const [fatal, setFatal] = useState('')
  const [health, setHealth] = useState<CodexStatus>()
  const [sshHosts, setSshHosts] = useState<SshHost[]>([])
  const [sshLoading, setSshLoading] = useState(false)
  const [sshError, setSshError] = useState('')
  const [connecting, setConnecting] = useState<string>()
  const [nativeRequests, setNativeRequests] = useState<(CodexEvent & { receivedAt: number })[]>([])
  const notify = useCallback((message: string) => setHint(message), [])
  const openImage = useImageWindows(notify)
  const closeModal = useCallback(() => { setModal(null); setSearch('') }, [])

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
      setHostId(launch?.hostId || (context.primary ? window.localStorage.getItem('pocket.host') : '') || 'local')
      if (launch?.threadId) editor.reset(newChat({ id: launch.threadId, directory: launch.directory || '' }, launch.hostId))
      setWindowContext(context)
    }).catch((error) => setFatal(errorText(error)))
    const stopListening = pocket.onCodexEvent((event) => {
      if (event.type === 'request') {
        setNativeRequests((previous) => [...previous.filter((item) => item.id !== event.id || item.host !== event.host), { ...event, receivedAt: Date.now() }])
      }
      if (event.type === 'requestResolved') {
        setNativeRequests((previous) => previous.filter((item) => item.id !== event.id || item.host !== event.host))
      }
      if (event.type === 'status' && event.status !== 'running') {
        setNativeRequests((previous) => previous.filter((item) => item.runId !== event.runId))
      }
      if (event.type === 'workDelegated' && event.workspaceId && event.items?.length) {
        setDelegatedWork({ workspaceId: event.workspaceId, count: event.items.length, firstId: event.items[0].id, dispatch: event.dispatch === true })
      }
    })
    void pocket.loadWorkspace().then(setWorkspace).catch((error) => setFatal(errorText(error)))
    const stopTeam = pocket.onTeam(setTeam)
    const stopWork = pocket.onWork(setWork)
    const stopAutomations = pocket.onAutomations(setAutomationState)
    void pocket.loadTeam().then(setTeam).catch((error) => setManagementError(errorText(error)))
    void pocket.loadWork().then(setWork).catch((error) => setManagementError(errorText(error)))
    void pocket.listAutomations().then(setAutomationState).catch(() => {})
    return () => { unsubscribe(); unsubscribeWindow(); stopListening(); stopTeam(); stopWork(); stopAutomations() }
  }, [])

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

  const effectiveTheme = windowContext?.theme === 'system' ? (systemLight ? 'light' : 'dark') : windowContext?.theme ?? 'dark'
  useEffect(() => {
    const preference = matchMedia('(prefers-color-scheme: light)')
    const changed = (event: MediaQueryListEvent) => setSystemLight(event.matches)
    preference.addEventListener('change', changed)
    return () => preference.removeEventListener('change', changed)
  }, [])
  useEffect(() => {
    const size = windowContext?.fontSize ?? 14
    document.documentElement.dataset.theme = effectiveTheme
    document.documentElement.style.fontSize = size + 'px'
    document.documentElement.style.setProperty('--font-scale', String(size / 14))
  }, [effectiveTheme, windowContext?.fontSize])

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
    const shortcuts = (event: KeyboardEvent) => {
      if (navigator.platform.startsWith('Mac') && event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'w') {
        event.preventDefault()
        if (!event.repeat) closeActiveTab()
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setModal('search')
      }
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [closeActiveTab])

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
      detail = [editorHost, editor.activeGroupId, tab?.id]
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
      if (openGroup) editor.activateTab(openGroup.id, tab.id)
      else editor.openTab(tab.kind === 'chat' ? { ...tab, restore: false, request: crypto.randomUUID() } : tab, { groupId: formerGroup?.id })
    }
  })
  const approvalIds = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const request of nativeRequests) {
      if (!request.runId) continue
      const key = [request.host || 'local', request.sessionId, request.id ?? request.runId, request.receivedAt].join(':')
      const ids = map.get(request.runId) || []
      ids.push(key)
      map.set(request.runId, ids)
    }
    return map
  }, [nativeRequests])
  const approvalRunIds = useMemo(() => new Set(approvalIds.keys()), [approvalIds])
  const inboxWorkflowRuns = useMemo(() => {
    const flows = new Set(workspace?.workflows.filter((item) => !item.template &&
      (item.workspaceId || 'personal') === workspaceId).map((item) => item.id))
    return workspace?.runs.filter((entry) => flows.has(entry.workflowId))
  }, [workspace, workspaceId])
  const standaloneApprovals = useMemo(() => {
    const workRuns = new Set(work?.items.flatMap((item) => item.runId ? [item.runId] : []))
    return nativeRequests.flatMap((request) => {
      const sessionId = request.sessionId || request.params?.threadId
      if (typeof sessionId !== 'string' || (request.runId && workRuns.has(request.runId))) return []
      const profile = workspace?.hosts.find((entry) => request.host ? entry.alias === request.host : entry.id === 'local')
      if (!profile) return []
      const run = team?.runs.find((entry) => entry.id === request.runId || (!entry.workId && entry.sessionId === sessionId && entry.hostId === profile.id))
      const cwd = request.thread?.cwd || run?.directory || (typeof request.params?.cwd === 'string' ? request.params.cwd : undefined)
      const inferred = cwd ? team?.workspaces.find((space) => chatProject(team.projects, space.id, profile.id, cwd)) : undefined
      if ((run?.workspaceId || inferred?.id || 'personal') !== workspaceId) return []
      return [{ id: [profile.id, sessionId, request.id, request.receivedAt].join(':'), sessionId, hostId: profile.id,
        directory: cwd || profile.cwd, title: request.thread?.title || run?.title || '会话等待确认', at: request.receivedAt }]
    })
  }, [nativeRequests, team, work, workspace, workspaceId])
  const inbox = useWorkInbox({ workspaceId, items: work?.items || noWork, approvalRunIds, approvalIds,
    workflowRuns: inboxWorkflowRuns, automationRuns: automationState?.runs, standaloneApprovals })

  if (!workspace || !windowContext) return <div className="initial-view"><Logo /><strong>Codex Pocket</strong><span>{fatal || '正在打开工作台…'}</span></div>

  const workspaceFlows = workspace.workflows.filter((item) => (item.workspaceId || 'personal') === workspaceId)
  const scopedWorkflows = workspaceFlows.filter((item) => !item.template)
  const workflowTemplates = workspaceFlows.filter((item) => item.template)
  const scopedWorkspace = { ...workspace, workflows: scopedWorkflows,
    runs: workspace.runs.filter((run) => scopedWorkflows.some((item) => item.id === run.workflowId)) }
  const flow = scopedWorkflows.find((item) => item.id === flowId) ?? scopedWorkflows[0]
  const host = activeHost ?? workspace.hosts[0]
  const runs = workspace.runs.filter((run) => run.status === 'running')
  const unsavedSsh = sshHosts.filter(({ alias }) => !workspace.hosts.some((item) => item.alias.toLowerCase() === alias.toLowerCase()))
  const projects = team?.projects.filter((item) => item.workspaceId === workspaceId) || []
  const recentWorkKey = 'pocket.work.recent.' + workspaceId
  const workMatches = modal === 'search' && scope ? (() => {
    const items = work?.items.filter((item) => item.workspaceId === workspaceId) || []
    const recent = loadLocalWork<string[]>(recentWorkKey, [])
    const names = new Map([...(team?.agents || []), ...(team?.squads || []), ...(team?.members || [])].map((entry) => [entry.id, entry.name]))
    const matches = searchWorkItems(items, scope.taskPrefix, search, { projects, names, limit: search.trim() ? 12 : undefined })
    if (search.trim()) return matches
    const rank = new Map(recent.map((id, index) => [id, index]))
    return matches.sort((a, b) => (rank.get(a.item.id) ?? 99) - (rank.get(b.item.id) ?? 99)).slice(0, 6)
  })() : []

  function navigate(next: View) {
    if (next === 'automations') { setWakeWorkId(undefined); setAutomationRun(undefined) }
    if (next === 'tasks') setWorkLocation((current) => ({ view: 'all', format: current.format }))
    if (next === 'knowledge') { openKnowledge(); return }
    setView(next)
  }

  function openWorkComposer(options: { text?: string; directory?: string; project?: LocalProject; status?: WorkStatus; parentId?: string; threadId?: string; hostId?: string; deliverables?: WorkDeliverable[] } = {}) {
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
    setTaskPlanner({
      ...options, workspaceId, projectId: project?.id, preferredHostId: current,
      hostId: scopedHost === demoHost.id ? undefined : scopedHost,
      directory: options.directory || project?.directory,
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
      prompt: item ? ['将任务「' + item.title + '」拆成可执行的子任务。', item.description].filter(Boolean).join('\n\n').slice(0, 24000) : undefined,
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
    notify(dispatch ? '任务已交给 Codex。' : '任务已保存。')
  }

  function selectWorkspace(id: string) {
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
    notify('已提交任务。可在 Agent 工作台查看运行和排队状态。')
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

  function openThread(id: string, taskHostId: string, directory: string) {
    if (!workspace?.hosts.some((profile) => profile.id === taskHostId)) {
      notify('此运行的执行环境已移除。')
      return
    }
    const group = editor.groups.find((entry) => entry.tabs.some((tab) => tab.kind === 'chat' && tab.threadId === id && (tab.hostId || hostId) === taskHostId))
    openChat({ id, directory }, group?.id, taskHostId)
    setHostId(taskHostId)
    setView('sessions')
  }

  function openWork(id: string) {
    const recent = loadLocalWork<string[]>(recentWorkKey, [])
    saveLocalWork(recentWorkKey, [id, ...recent.filter((entry) => entry !== id)].slice(0, 15))
    setWorkLocation((current) => ({ view: 'all', detailId: id, format: current.format }))
    setWorkSelectionRevision((value) => value + 1)
    setView('tasks')
    closeModal()
  }

  function openAgentChat(agent: TeamAgent) {
    const group = editor.groups.find((entry) => entry.tabs.some((tab) => tab.kind === 'chat' && tab.agentId === agent.id))
    const existing = group?.tabs.find((tab) => tab.kind === 'chat' && tab.agentId === agent.id)
    if (existing && group) editor.activateTab(group.id, existing.id)
    else {
      const prior = agent.chat || team?.runs.find((run) => run.chat && run.agentId === agent.id && !run.workId &&
        !run.squadId && run.hostId === agent.hostId && run.sessionId)
      const project = team?.projects.find((entry) => entry.id === agent.projectId)
      const directory = agent.directory || project?.directory || workspace?.hosts.find((entry) => entry.id === agent.hostId)?.cwd || ''
      const tab = newChat(prior?.sessionId ? { id: prior.sessionId, title: agent.name, directory: prior.directory || directory } : undefined, agent.hostId)
      editor.openTab({ ...tab, id: 'agent:' + agent.id, title: agent.name, directory: tab.directory || directory, agentId: agent.id })
    }
    setHostId(agent.hostId)
    setView('sessions')
  }

  function draftInChat(text: string, target?: { id?: string; hostId?: string; directory?: string }) {
    const group = target?.id ? editor.groups.find((entry) => entry.tabs.some((tab) =>
      tab.kind === 'chat' && tab.threadId === target.id && (tab.hostId || host.id) === target.hostId))
      : editor.groups.find((entry) => entry.id === editor.activeGroupId)
    const tab = group?.tabs.find((entry) => {
      if (entry.kind !== 'chat') return false
      const tabHost = entry.hostId || host.id
      if (target?.id) return entry.threadId === target.id && tabHost === target.hostId
      const directory = chatDirectory.current.get(tabHost + ':' + entry.id) || entry.directory
      return entry.id === group.activeTabId && (!target?.hostId || tabHost === target.hostId) &&
        (!target?.directory || !!directory && projectDirectory(directory) === projectDirectory(target.directory))
    })
    const externalDraft = { id: crypto.randomUUID(), text }
    if (tab && group) {
      editor.updateTab(tab.id, { externalDraft }, group.id)
      editor.activateTab(group.id, tab.id)
    } else {
      const profile = workspace?.hosts.find((entry) => entry.id === (target?.hostId || host.id))
      const next = newChat(target?.id ? { id: target.id, directory: target.directory || profile?.cwd || '' } : undefined, profile?.id || host.id)
      editor.openTab({ ...next, directory: next.directory || target?.directory, externalDraft })
    }
    setView('sessions')
  }

  function knowledgeReference(doc: KnowledgeDoc, targetHost: string) {
    const link = `[${doc.relative.replace(/[\[\]]/g, '')}](<${doc.absolute.replaceAll('>', '%3E')}>)`
    return targetHost === doc.hostId ? `参考资料 ${link}` :
      `参考资料 ${doc.relative}\n\n${doc.text.slice(0, 32_000)}${doc.text.length > 32_000 ? '\n\n（仅引用开头 32,000 字符）' : ''}`
  }

  function openKnowledge(projectId?: string) {
    setKnowledgeProject(projectId || (activeChat?.directory && chatProject(team?.projects || [], workspaceId, activeChat.hostId || host.id, activeChat.directory)?.id) || undefined)
    setView('knowledge')
  }

  function draftTaskPrompt(item: WorkItem, text: string) {
    const project = projects.find((entry) => entry.id === item.projectId)
    const attempt = item.attempts?.find((entry) => entry.id === item.runId)
    const targetHost = item.sessionHostId || item.sourceHostId || item.hostId || project?.hostId
    const directory = attempt?.directory || (item.sessionId ? item.directory : item.sourceDirectory) || item.directory || project?.directory
    draftInChat(text, { id: item.sessionId || item.sourceSessionId, hostId: targetHost, directory })
  }

  async function createWorkflowDraft({ text, directory, threadId, paneHost }: { text: string; directory: string; threadId?: string; paneHost: HostProfile }) {
    if (!text.trim()) throw new Error('请输入希望交给多个 Agent 的步骤或目标。')
    if (paneHost.id === demoHost.id) throw new Error('请选择一个 Codex 执行环境。')
    const cwd = directory || paneHost.cwd
    const project = chatProject(team?.projects || [], workspaceId, paneHost.id, cwd)
    const suggestion = await pocket.suggestWorkflow({ hostId: paneHost.id, directory: cwd, description: text })
    const draft = draftWorkflowFromChat({ text: suggestion, source: { sessionId: threadId, hostId: paneHost.id, directory: cwd },
      base: { id: crypto.randomUUID(), name: text.split('\n')[0].trim().slice(0, 70), hostId: paneHost.id,
        directory: cwd, workspaceId, concurrency: 2, createdAt: Date.now() },
    })
    setWorkspace(await pocket.saveWorkflow({ ...draft, projectId: project?.id, description: text }))
    openFlow(draft.id)
    notify('工作流草稿已保存。可在画布里调整，再手动运行。')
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

  function openChat(selection: SessionSelection, groupId = editor.activeGroupId, selectionHostId = host.id) {
    const group = editor.groups.find((item) => item.id === groupId)
    const existing = group?.tabs.find((tab) => tab.kind === 'chat' && tab.threadId === selection.id && (tab.hostId || host.id) === selectionHostId)
    if (group && existing) {
      editor.activateTab(group.id, existing.id)
      return
    }
    const active = group?.tabs.find((tab) => tab.id === group.activeTabId)
    if (active?.kind === 'chat' && !active.agentId && !active.threadId && (!active.hostId || active.hostId === selectionHostId)) {
      editor.updateTab(active.id, {
        title: selection.title || '会话',
        threadId: selection.id,
        hostId: selectionHostId,
        directory: selection.directory,
        request: crypto.randomUUID(),
      }, groupId)
      return
    }
    editor.openTab(newChat(selection, selectionHostId), { groupId })
  }

  function openArtifact(source: ArtifactSource, gallery: ArtifactSource[], groupId = editor.activeGroupId) {
    if (source.kind !== 'image') {
      const existing = editor.groups.find((group) => group.tabs.some((tab) => tab.kind === 'document'))
      editor.openTab({ id: 'artifact:' + artifactKey(source), title: artifactName(source), kind: 'document', source },
        existing ? { groupId: existing.id } : { groupId, split: 'right' })
      return
    }
    openImage(source, gallery)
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
      <button className="titlebar-search" onClick={() => setModal('search')} aria-label="搜索工作台" title={isWindows ? '搜索工作台 Ctrl+K' : '搜索工作台 ⌘K'}>
        <Search size={15} /><span>搜索工作台</span><kbd>{isWindows ? 'Ctrl+' : <Command size={10} />}K</kbd>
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
    </header>
    <div className="app-body">
      <aside className="rail" aria-label="主导航">
        <button className="rail-home" onClick={() => navigate('sessions')} aria-label="Codex Pocket 工作台"><Logo /></button>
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

      <div className="workbench-frame" style={{ '--workspace-sidebar-width': workflowSidebar.width + 'px' } as CSSProperties}>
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
              onOpenArtifact={(source, gallery) => { if (source.kind !== 'image') setView('sessions'); openArtifact(source, gallery) }}
              onRemove={() => setFlowId('')} theme={effectiveTheme} />
          : <div className="center-state"><span className="page-icon"><GitBranch size={26} /></span><h2>创建第一个工作流</h2><p>添加 Codex 任务，再用连线指定执行顺序。</p><button className="button primary" onClick={() => setModal('new-flow')}><Plus size={15} />新建工作流</button></div>)}
        {view === 'tasks' && (scope && team && work
          ? <WorkHub key={workspaceId} hosts={workspace.hosts} scope={scope} team={team} work={work} activeHostId={host.id} sidebarHidden={sidebarHidden} notify={notify}
              approvalRunIds={approvalRunIds} inbox={inbox} location={workLocation} onLocationChange={setWorkLocation} selectionRevision={workSelectionRevision}
              workflowOptions={scopedWorkspace.workflows} workflowRuns={scopedWorkspace.runs}
              onOpenWorkflow={(id, runId) => openFlow(id, undefined, runId)}
              onOpenDocuments={openKnowledge} onDraftPrompt={draftTaskPrompt}
              onOpenArtifact={(source, gallery) => { if (source.kind !== 'image') setView('sessions'); openArtifact(source, gallery) }}
              onOpenAutomation={(_id, runId) => { setWakeWorkId(undefined); setAutomationRun(runId); setView('automations') }}
              onCreateTask={(status, project, parentId) => { void openWorkComposer({ status, project, parentId }) }}
              onPlanWork={planWorkForBoard}
              onOpenThread={openThread} onSchedule={(id) => { setAutomationRun(undefined); setWakeWorkId(id); setView('automations') }} />
          : <div className="center-state">{managementError || '正在读取任务…'}</div>)}
        {view === 'automations' && (team && work
          ? <Automations key={workspaceId} workspace={scopedWorkspace} workspaceId={workspaceId} team={team} work={work} notify={notify}
              tab={wakeWorkId ? 'wakes' : 'all'} initialWorkId={wakeWorkId} initialRunId={automationRun} onOpenThread={openThread}
              onOpenWorkflow={openFlow} onOpenWork={openWork} />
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
              onPlanWork={(agent) => openTaskPlanner({ agentId: agent.id, projectId: agent.projectId, hostId: agent.hostId, directory: agent.directory })}
              onLaunchAgent={launchAgent} onOpenAgentChat={openAgentChat} onOpenHosts={() => navigate('hosts')} onTeamChange={setTeam} notify={notify} />
          : <div className="center-state">{managementError || '正在读取工作区…'}</div>)}
        {view === 'knowledge' && <KnowledgeScreen key={workspaceId} projects={projects} projectId={knowledgeProject} workItems={work?.items || noWork} onProject={setKnowledgeProject}
          onUseInChat={(doc) => draftInChat(knowledgeReference(doc, activeChat?.hostId || host.id))}
          onUseInTask={(doc, project) => { void openWorkComposer({ project, text: knowledgeReference(doc, project.hostId), deliverables: [
            { path: doc.absolute, label: doc.relative, hostId: doc.hostId, directory: doc.directory },
          ] }) }}
          onOpenFile={(source, gallery) => { if (source.kind !== 'image') setView('sessions'); openArtifact(source, gallery) }} />}
        </Suspense>
        {view === 'sessions' && <div className="chat-workspace" style={{ '--sidebar-width': chatSidebar.width + 'px' } as CSSProperties}>
          {!sidebarHidden && <><aside ref={setCatalogTarget} className="sessions shared-session-catalog" aria-label="会话侧栏" />{chatSidebar.divider}</>}
          {!catalogOwner && !sidebarHidden && <div hidden><Sessions host={host} paneId="catalog-only"
            catalogTarget={catalogTarget} onCatalogOpen={openChat} onCatalogNew={() => editor.openTab(newChat(undefined, host.id))}
            onToggleSidebar={() => setSidebarHidden((value) => !value)} /></div>}
          <EditorWorkspace workspace={editor} createTab={() => newChat(undefined, activeChat?.hostId || host.id)} resolveDroppedTab={droppedChat}
            renderTab={(tab, { groupId, active, groupActive }) => {
              if (tab.kind === 'document') return <DocumentPane source={tab.source} onClose={() => editor.closeTab(tab.id, groupId)}
                  onOpenArtifact={(source, gallery) => openArtifact(source, gallery, groupId)} />
              const paneHost = tab.hostId === demoHost.id ? demoHost : tab.hostId ? workspace.hosts.find((profile) => profile.id === tab.hostId) : host
              if (!paneHost) return <div className="center-state">此会话的执行环境已移除。</div>
              return <Sessions host={paneHost} paneId={windowContext.primary && tab.restore && groupId === restoreGroupId ? undefined : groupId + ':' + tab.id}
                  compact={editor.groups.length > 1} sidebarHidden={sidebarHidden ?? false} initialDirectory={tab.directory || paneHost.cwd}
                  openThreadId={tab.threadId} openRequestId={tab.request}
                  workContext={scope && paneHost.id !== demoHost.id ? { workspaceId } : undefined}
                  agent={team?.agents.find((entry) => entry.id === tab.agentId)} externalDraft={tab.externalDraft}
                  onExternalDraftApplied={(id) => { if (tab.externalDraft?.id === id) editor.updateTab(tab.id, { externalDraft: undefined }, groupId) }}
                  nativeRequests={nativeRequests} catalogTarget={catalogOwner?.groupId === groupId && catalogOwner?.tabId === tab.id ? catalogTarget : null}
                  onCatalogOpen={(selection) => openChat(selection, groupId, paneHost.id)} onCatalogNew={() => editor.openTab(newChat(undefined, paneHost.id), { groupId })}
                  onCreateWork={({ text, directory, threadId }) => openWorkComposer({ text, directory, threadId, hostId: paneHost.id })}
                  onPlanWork={({ text, directory, threadId }) => openTaskPlanner({
                    prompt: text, agentId: tab.agentId, directory, hostId: paneHost.id === demoHost.id ? undefined : paneHost.id,
                    source: threadId && paneHost.id !== demoHost.id ? { sessionId: threadId, hostId: paneHost.id, directory } : undefined,
                  })}
                  onCreateWorkflow={(request) => createWorkflowDraft({ ...request, paneHost })}
                  onDirectoryChange={(directory) => { chatDirectory.current.set(paneHost.id + ':' + tab.id, directory) }}
                  onToggleSidebar={active && groupActive ? () => setSidebarHidden((value) => !value) : undefined}
                  onOpenArtifact={(source, gallery) => openArtifact(source, gallery, groupId)}
                  onSelectionChange={(selection) => {
                    if (selection && active && groupActive) rememberProject(selection)
                    const title = (tab.agentId && team?.agents.find((entry) => entry.id === tab.agentId)?.name) ||
                      selection?.title || (selection ? tab.title : '新建会话')
                    const directory = selection?.directory || tab.directory
                    if (selection?.id !== tab.threadId || title !== tab.title || directory !== tab.directory) {
                      editor.updateTab(tab.id, { hostId: paneHost.id, threadId: selection?.id, title, directory }, groupId)
                    }
                  }}
                  onOpenInSplit={(id, directory) => editor.openTab(newChat({ id, directory }, paneHost.id), { groupId, split: 'right' })}
                  onOpenInWindow={(id, directory) => openWindow({ id, directory }, paneHost.id)} />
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
        onClose={() => setTaskPlanner(undefined)} onOpenTask={openWork} onOpenThread={openThread}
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
    {modal === 'search' && <Dialog title="搜索工作台" onClose={closeModal}>
      <div className="search-input"><Search size={16} /><input aria-label="搜索任务和工作流" autoFocus placeholder="搜索任务编号、标题、项目或工作流…" value={search}
        onKeyDown={(event) => { if (event.key === 'Enter' && workMatches[0]) openWork(workMatches[0].item.id) }} onChange={(event) => setSearch(event.target.value)} /></div>
      <div className="search-results">
        {!!workMatches.length && <div className="search-section-label">{search.trim() ? '任务' : '最近任务'}</div>}
        {workMatches.map(({ item, label, project, snippet }) => <button key={item.id} onClick={() => openWork(item.id)}>
          <ListChecks size={16} /><span className="search-work-copy"><strong>{item.title}</strong>{snippet && <small>{snippet}</small>}</span>
          <small>{[label, project].filter(Boolean).join(' · ')}</small><ArrowRight size={14} />
        </button>)}
        {navigation.filter(({ label }) => !search || label.includes(search)).map(({ id, label, icon: Icon }) => <button key={id} onClick={() => { navigate(id); closeModal() }}><Icon size={16} /><span>{label}</span><ArrowRight size={14} /></button>)}
        {scopedWorkflows.flatMap((item) => [
          ...(item.name.toLowerCase().includes(search.toLowerCase()) ? [<button key={item.id} onClick={() => openFlow(item.id)}><GitBranch size={16} /><span>{item.name}</span><ArrowRight size={14} /></button>] : []),
          ...item.tasks.filter((task) => search && task.title.toLowerCase().includes(search.toLowerCase())).map((task) => <button key={item.id + task.id} onClick={() => openFlow(item.id, task.id)}><ListChecks size={16} /><span>{task.title}</span><small>{item.name}</small><ArrowDownRight size={14} /></button>),
        ])}
      </div>
    </Dialog>}
    {delegatedWork ? <div className="toast" role="status">
      <ListChecks size={16} /><span>已创建 {delegatedWork.count} 张任务卡{delegatedWork.dispatch && '，已请求执行'}</span>
      <button className="button secondary compact" onClick={() => {
        if (delegatedWork.workspaceId !== workspaceId) selectWorkspace(delegatedWork.workspaceId)
        openWork(delegatedWork.firstId)
        setDelegatedWork(undefined)
      }}>查看任务</button>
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
  const [status, setStatus] = useState<Record<string, CodexStatus>>({})
  const [checking, setChecking] = useState<string>()
  const [removing, setRemoving] = useState<HostProfile>()
  const close = useCallback(() => setEditing(undefined), [])
  const closeRemove = useCallback(() => setRemoving(undefined), [])

  async function check(host: HostProfile) {
    setChecking(host.id)
    try {
      const result = await pocket.status({ host: host.alias || undefined })
      setStatus((previous) => ({ ...previous, [host.id]: result }))
      if (!host.alias) onRefresh(result)
    } catch (error) { notify(errorText(error)) }
    finally { setChecking(undefined) }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editing) return
    try {
      await pocket.saveHost(editing)
      close()
    } catch (error) { notify(errorText(error)) }
  }

  return <div className="page-scroll host-page">
    <div className="standard-hero">
      <div><h1>执行环境</h1><p>连接本机 Codex 或 OpenSSH 主机</p></div>
      <div className="host-actions"><button className="button secondary" onClick={onDemo}>离线演示</button><button className="button secondary" onClick={() => setEditing({ id: crypto.randomUUID(), name: '', alias: '', cwd: '' })}><Plus size={16} />手动添加</button></div>
    </div>
    <div className="host-section-header"><h2>已保存</h2></div>
    <div className="host-list">
      {hosts.map((host) => <article className="host-card" key={host.id}>
        <span className="host-symbol">{host.alias ? <Terminal size={18} /> : <HardDrive size={18} />}</span>
        <div className="host-name"><strong>{host.name}</strong><span>{host.alias
          ? sshHosts.some(({ alias }) => alias.toLowerCase() === host.alias.toLowerCase()) ? 'SSH 配置 · ' + host.alias : 'SSH · ' + host.alias
          : 'Codex CLI'}</span></div>
        {host.cwd && <div className="host-path" title={host.cwd}><Folder size={15} /><span>{basename(host.cwd)}</span></div>}
        {status[host.id] && <span className={status[host.id].available ? 'check-ok' : 'check-error'} title={status[host.id].error}>{status[host.id].available ? status[host.id].version || '可连接' : status[host.id].error || '连接失败'}</span>}
        <button className="button secondary compact" disabled={Boolean(checking)} onClick={() => void check(host)}>{checking === host.id ? '检测中…' : '检测'}</button>
        <button className="button secondary compact" onClick={() => setEditing(host)}>编辑</button>
        <button className="button secondary compact" disabled={activeHost === host.id} onClick={() => onSelect(host.id)}>{activeHost === host.id ? <><CircleCheck size={14} />当前连接</> : '切换'}</button>
      </article>)}
    </div>

    <div className="host-section-header"><h2>SSH 配置</h2>
      <button className="icon-button" onClick={onReload} disabled={loading} title="重新读取 SSH 配置" aria-label="重新读取 SSH 配置"><RefreshCw size={15} /></button>
    </div>
    <div className="host-list">
      {unsavedSsh.map(({ alias }) => <article className="host-card" key={alias}>
        <span className="host-symbol"><Terminal size={18} /></span>
        <div className="host-name"><strong>{alias}</strong></div>
        <button className="button secondary compact" disabled={Boolean(connecting)} onClick={() => onConnect(alias)} aria-label={'连接 ' + alias}>
          {connecting === alias ? '正在连接…' : '连接'}
        </button>
      </article>)}
      {!unsavedSsh.length && <p className={sshError ? 'check-error host-empty' : 'quiet host-empty'}>{sshError || (loading ? '正在读取 SSH 配置…' : '暂无其他主机别名')}</p>}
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
        <div className="form-actions">
          {editing.id !== 'local' && hosts.some((host) => host.id === editing.id) && <button className="button danger text-button push-left" type="button" onClick={() => { setRemoving(editing); close() }}>移除配置</button>}
          <button className="button secondary" type="button" onClick={close}>取消</button><button className="button primary" type="submit">保存</button>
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
