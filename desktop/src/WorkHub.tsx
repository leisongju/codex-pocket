import { useEffect, useRef, useState } from 'react'
import type { DragEvent, MouseEvent } from 'react'
import { ArrowUpRight, Bell, BellOff, CalendarDays, ChevronRight, Circle, CircleAlert, CircleCheck, CircleDashed, CircleDot, CircleX, ClipboardCheck, Columns3, Download, FileText, Folder, GitBranch, History, LayoutGrid, List, ListChecks, LoaderCircle, Network, Plus, RefreshCw, Search, SlidersHorizontal, Square, Terminal, UserRound, X, Zap } from 'lucide-react'
import { pocket } from './desktop'
import type { HostProfile, LocalProject, LocalWorkspace, TeamData, WorkData, WorkDraft, WorkItem, WorkPriority, WorkStatus, WorkflowRun, WorkspaceWorkflow } from './desktop'
import { Dialog, errorText } from './components'
import { Markdown } from './Sessions'
import { WorkOverview } from './WorkOverview'
import { dateInputValue, taskDueAt, workDate } from './workDates'
import { nativeAgentStatus, useNativeAgents } from './nativeAgents'
import './WorkHub.css'

const views = [
  { id: 'overview', title: '项目总览', icon: LayoutGrid },
  { id: 'all', title: '全部任务', icon: ListChecks },
  { id: 'mine', title: '我的工作', icon: UserRound },
  { id: 'running', title: '运行中', icon: ActivityIcon },
  { id: 'review', title: '审核中', icon: ClipboardCheck },
  { id: 'subscribed', title: '已订阅', icon: Bell },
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
const statuses: Record<WorkStatus, string> = {
  backlog: '待规划', queued: '待办', claimed: '已领取', running: '进行中', review: '审核中', blocked: '已阻塞', done: '已完成', failed: '失败', canceled: '已取消',
}
const runStatuses: Record<string, string> = {
  queued: '已排队', running: '执行中', succeeded: '成功', completed: '完成', done: '完成',
  failed: '失败', canceled: '取消', interrupted: '中断',
}
const priorities: Record<WorkPriority, string> = { none: '无优先级', low: '低', normal: '普通', high: '高', urgent: '紧急' }
const itemMime = 'application/x-pocket-work'

function boardLane(item: WorkItem, blocked?: boolean): WorkStatus {
  if (item.status === 'failed' || (blocked && (item.status === 'queued' || item.status === 'claimed'))) return 'blocked'
  return item.status === 'claimed' ? 'queued' : item.status
}

function WorkState({ item, waitingInput, blocked, inLane = false }: { item: WorkItem; waitingInput: boolean; blocked?: boolean; inLane?: boolean }) {
  if (waitingInput) return <span className="work-state state-dispatch">等待确认</span>
  if (item.tracking === 'reconnecting') return <span className="work-state state-dispatch">正在重新连接</span>
  if (blocked && (item.status === 'queued' || item.status === 'claimed')) return <span className="work-state state-blocked">等待依赖</span>
  const pending = item.status === 'queued' && item.dispatchRequestedAt !== undefined
  if (inLane && !pending && item.status !== 'failed') return null
  return <span className={'work-state state-' + (pending ? 'dispatch' : item.status)} title={item.queueReason}>
    {pending ? item.queueReason || '等待 Codex' : statuses[item.status]}
  </span>
}

function TaskAgents({ item, host, onOpenThread }: { item: WorkItem; host: HostProfile; onOpenThread: Props['onOpenThread'] }) {
  const { agents, loading, error, refresh } = useNativeAgents(item.sessionId, host.alias || undefined, item.status === 'running')
  return <details className="work-detail-section work-native-agents">
    <summary><ChevronRight size={14} /><Network size={15} /> 原生子代理{agents.length > 0 && <span>{agents.length}</span>}</summary>
    <div className="work-agent-rows">
      <div className="work-section-head">
        <small>{loading ? '正在读取原生会话…' : error || (agents.length ? '' : '暂无已发现的子代理。')}</small>
        <button type="button" className="icon-button" aria-label="刷新子代理" title="刷新子代理" disabled={loading} onClick={refresh}><RefreshCw size={14} /></button>
      </div>
      {agents.map((agent) => <button type="button" className="work-linked-task" key={agent.id}
        onClick={() => onOpenThread(agent.id, host.id, item.directory || '')}>
        <Network size={14} /><span>{agent.name || 'Codex 子代理'}{agent.model && ' · ' + agent.model}</span>
        <small>{nativeAgentStatus(agent.status)}</small><ArrowUpRight size={14} />
      </button>)}
    </div>
  </details>
}

interface Props {
  hosts: HostProfile[]
  scope: LocalWorkspace
  team: TeamData
  work: WorkData
  activeHostId: string
  approvalRunIds: Set<string>
  workflowOptions?: WorkspaceWorkflow[]
  workflowRuns?: WorkflowRun[]
  selectedWorkId?: string
  sidebarHidden?: boolean
  notify: (text: string) => void
  onCreateTask: (status: WorkStatus, project?: LocalProject, parentId?: string) => void
  onOpenThread: (id: string, hostId: string, directory: string) => void
  onOpenWorkflow?: (id: string, runId?: string) => void
  onSchedule: (id: string) => void
}

export function WorkHub({
  hosts, scope, team, work, activeHostId, approvalRunIds, sidebarHidden, notify, onCreateTask, onOpenThread, onSchedule,
  workflowOptions = [], workflowRuns = [], selectedWorkId, onOpenWorkflow,
}: Props) {
  const [selectedView, setSelectedView] = useState('all')
  const [format, setFormat] = useState<'board' | 'list'>('board')
  const [query, setQuery] = useState('')
  const [priorityFilter, setPriorityFilter] = useState('')
  const [assigneeFilter, setAssigneeFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [editing, setEditing] = useState<WorkDraft>()
  const [projectEditor, setProjectEditor] = useState<LocalProject>()
  const [detailId, setDetailId] = useState(selectedWorkId)
  const [handoff, setHandoff] = useState<{ agentId: string; note: string }>()
  const [workflowTarget, setWorkflowTarget] = useState<string>()
  const [movingTo, setMovingTo] = useState<string>()
  const [draggingId, setDraggingId] = useState<string>()
  const [launching, setLaunching] = useState<string>()
  const draftBase = useRef<WorkDraft | undefined>(undefined)
  const cardClick = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(cardClick.current), [])
  useEffect(() => {
    if (!selectedWorkId) return
    setSelectedView('all')
    setDetailId(selectedWorkId)
  }, [selectedWorkId])

  const projects = team.projects.filter(({ workspaceId }) => workspaceId === scope.id)
  const agents = team.agents.filter(({ workspaceId }) => workspaceId === scope.id)
  const squads = team.squads.filter(({ workspaceId }) => workspaceId === scope.id)
  const activeHost = hosts.find(({ id }) => id === activeHostId)
  const myId = scope.id + '-owner'
  const myAgents = new Set(team.agents.filter(({ ownerId }) => ownerId === myId).map(({ id }) => id))
  const project = projects.find(({ id }) => selectedView === 'project:' + id)
  const projectMap = new Map(projects.map((item) => [item.id, item]))
  const ownerMap = new Map([...team.members, ...team.agents, ...team.squads].map((item) => [item.id, item.name]))
  const hostName = (id?: string) => hosts.find((entry) => entry.id === id)?.name || id || '默认环境'
  const items = work.items.filter(({ workspaceId }) => workspaceId === scope.id)
  const itemsById = new Map(items.map((item) => [item.id, item]))
  const detail = items.find(({ id }) => id === detailId)
  const detailHost = hosts.find(({ id }) => id === (detail?.sessionHostId || detail?.hostId || projectMap.get(detail?.projectId || '')?.hostId || 'local'))
  const workflow = workflowOptions.find(({ id }) => id === detail?.workflowId)
  const workflowRun = workflowRuns.find(({ id }) => id === detail?.workflowRunId)
  const overview = selectedView === 'overview'
  const title = project?.name || views.find(({ id }) => id === selectedView)?.title || '全部任务'
  const search = query.trim().toLowerCase()
  const rows = items.filter((item) => {
    if (selectedView === 'mine') {
      const assignee = item.assignee
      if (!assignee || (assignee.id !== myId && !myAgents.has(assignee.id))) return false
    }
    if (selectedView === 'subscribed' && !item.subscribers.includes(myId)) return false
    if (selectedView === 'running' && item.status !== 'running') return false
    if (selectedView === 'review' && item.status !== 'review') return false
    if (project && item.projectId !== project.id) return false
    if (priorityFilter && item.priority !== priorityFilter) return false
    if (assigneeFilter && item.assignee?.id !== assigneeFilter) return false
    if (statusFilter && (statusFilter === 'failed' ? item.status : boardLane(item, blocked(item))) !== statusFilter) return false
    return !search || [item.title, taskNumber(item), ...item.labels, ownerMap.get(item.assignee?.id || '') || '']
      .some((value) => value.toLowerCase().includes(search))
  })
  const detailPending = detail?.status === 'queued' && detail.dispatchRequestedAt !== undefined
  const detailRunning = detail?.status === 'running' && (!!detail.runId || workflowRun?.status === 'running')
  const children = detail ? items.filter(({ parentId }) => parentId === detail.id) : []
  const parent = detail?.parentId ? itemsById.get(detail.parentId) : undefined

  function taskNumber(item: WorkItem) { return scope.taskPrefix + '-' + item.number }
  function blocked(item: WorkItem) {
    return item.dependencies?.some((id) => itemsById.get(id)?.status !== 'done')
  }
  function waitingInput(item: WorkItem) {
    return item.status === 'running' && !!item.runId && approvalRunIds.has(item.runId)
  }

  function createTask(status: WorkStatus = 'queued') {
    onCreateTask(status, project)
  }

  function openTaskThread(item: WorkItem) {
    if (!item.sessionId) return
    onOpenThread(item.sessionId, item.sessionHostId || item.hostId || projectMap.get(item.projectId || '')?.hostId || 'local', item.directory || '')
  }

  function showDetail(id: string) {
    setDetailId(id)
    setHandoff(undefined)
    setWorkflowTarget(undefined)
  }

  function clickTask(item: WorkItem, event: MouseEvent<HTMLButtonElement>) {
    clearTimeout(cardClick.current)
    if (event.detail === 0 || item.status !== 'running' || !item.sessionId) {
      showDetail(item.id)
    } else if (event.detail === 1) {
      cardClick.current = setTimeout(() => showDetail(item.id), 450)
    }
  }

  function doubleClickTask(item: WorkItem) {
    clearTimeout(cardClick.current)
    openTaskThread(item)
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
    void pocket.exportProject(id).then((saved) => {
      if (saved) notify('项目进展已导出。')
    }).catch((error) => notify(errorText(error)))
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
    try { return await pocket.saveWorkItem({ id: item.id, title: item.title, workspaceId: item.workspaceId, ...patch }) }
    catch (error) { notify(errorText(error)) }
  }

  function withExecutionHost(draft: WorkDraft) {
    const followsAssignment = draft.assignee?.kind === 'agent' || draft.assignee?.kind === 'squad'
    if (draft.hostId || draft.projectId || followsAssignment) return draft
    if (!activeHost) throw new Error('请为任务选择执行环境。')
    return { ...draft, hostId: activeHost.id }
  }

  async function dispatch(item: WorkItem) {
    if (item.status === 'queued' && item.dispatchRequestedAt !== undefined) return
    const { id, title, workspaceId, hostId, projectId, assignee } = item
    await perform(item, () => pocket.enqueueWorkItem(withExecutionHost({ id, title, workspaceId, hostId, projectId, assignee })))
  }

  async function withdraw(id: string) {
    try { await pocket.withdrawWorkItem(id) }
    catch (error) { notify(errorText(error)) }
  }

  function drop(event: DragEvent, status: WorkStatus) {
    event.preventDefault()
    const source = event.dataTransfer.getData(itemMime)
    const item = items.find(({ id }) => id === source)
    setMovingTo(undefined)
    setDraggingId(undefined)
    if (!item) return
    if (boardLane(item, blocked(item)) === status || (item.status === 'running' && (item.runId || item.workflowRunId))) return
    if (status === 'running' && item.assignee?.kind !== 'member') {
      void dispatch(item)
      return
    }
    void change(item, { status })
  }

  function showCard(item: WorkItem) {
    const projectName = !project && item.projectId ? projectMap.get(item.projectId)?.name : undefined
    const owner = item.assignee && (ownerMap.get(item.assignee.id) || '成员')
    const overdue = item.dueAt && item.dueAt < Date.now() && item.status !== 'done' && item.status !== 'canceled'
    const priority = item.priority === 'urgent' || item.priority === 'high'
    return <article key={item.id} className={'work-card' + (draggingId === item.id ? ' is-dragging' : '')} draggable={!(item.status === 'running' && (item.runId || item.workflowRunId))}
      onDragStart={(event) => {
        event.dataTransfer.setData(itemMime, item.id)
        event.dataTransfer.effectAllowed = 'move'
        setDraggingId(item.id)
      }} onDragEnd={() => { setMovingTo(undefined); setDraggingId(undefined) }}>
      <button type="button" className="work-card-main" title={item.status === 'running' && item.sessionId ? '双击打开会话' : undefined}
        onClick={(event) => clickTask(item, event)} onDoubleClick={() => doubleClickTask(item)}>
        <span className="work-card-meta"><span>{taskNumber(item)}</span>
          <WorkState item={item} waitingInput={waitingInput(item)} blocked={blocked(item)} inLane />
          {priority && <span className="work-priority" title={priorities[item.priority]}><Zap size={12} aria-label={priorities[item.priority]} /></span>}
        </span>
        <strong>{item.title}</strong>
        {(projectName || owner || item.dueAt || item.labels.length > 0) &&
          <span className="work-card-footer">
            {projectName && <span className="work-card-context" title={projectName}><Folder size={11} /><span>{projectName}</span></span>}
            {owner && <span className="work-card-context" title={owner}><UserRound size={11} /><span>{owner}</span></span>}
            {!!item.dueAt && <span className={overdue ? 'work-overdue' : undefined}><CalendarDays size={11} />{workDate(item.dueAt)}</span>}
            {item.labels.slice(0, 2).map((label) => <span key={label} className="work-card-tag" title={label}>{label}</span>)}
          </span>}
      </button>
      {item.sessionId && <button type="button" className="icon-button work-card-chat" title="打开会话" aria-label={`打开会话 ${taskNumber(item)}`}
        onClick={() => openTaskThread(item)}><ArrowUpRight size={15} /></button>}
    </article>
  }

  async function saveTask() {
    if (!editing?.id || !draftBase.current || launching) return
    const base = draftBase.current
    const fields = Object.fromEntries(Object.entries(editing).filter(([key, value]) => base[key as keyof WorkDraft] !== value))
    const latest = itemsById.get(editing.id)
    setLaunching(editing.id)
    try {
      const item = await pocket.saveWorkItem({
        ...fields, id: editing.id, workspaceId: editing.workspaceId, title: editing.title === base.title ? latest?.title || editing.title : editing.title,
      })
      setEditing(undefined)
      setDetailId(item.id)
    } catch (error) { notify(errorText(error)) }
    finally { setLaunching(undefined) }
  }

  function linkedTask(id: string) {
    const linked = itemsById.get(id)
    return linked ? <button key={id} type="button" className="work-linked-task" onClick={() => showDetail(id)}>
      <small>{taskNumber(linked)}</small><span>{linked.title}</span>
      <WorkState item={linked} waitingInput={waitingInput(linked)} blocked={blocked(linked)} /><ChevronRight size={14} />
    </button> : <p key={id} className="work-missing-link">此任务当前无法读取。</p>
  }

  const assigneeOptions = [
    ...agents.map((row) => ({ ...row, kind: 'agent' as const })),
    ...squads.map((row) => ({ ...row, kind: 'squad' as const })),
  ]
  const visibleColumns = statusFilter === 'canceled' ? [canceledColumn] : columns

  return <div className="work-page">
    {!sidebarHidden && <aside className="work-sidebar" aria-label="工作侧栏">
      <header><h2>工作</h2><button className="icon-button" aria-label="新建任务" title="新建任务" onClick={() => createTask()}><Plus size={17} /></button></header>
      <nav aria-label="任务视图">
        {views.map(({ id, title, icon: Icon }) => <button key={id} className={selectedView === id ? 'selected' : ''} onClick={() => setSelectedView(id)}>
          <Icon size={16} />{title}{(id === 'running' || id === 'review') && !!items.filter((item) => item.status === id).length &&
            <small>{items.filter((item) => item.status === id).length}</small>}
        </button>)}
      </nav>
      <div className="work-project-heading"><h3>项目</h3><button className="icon-button" aria-label="新建项目" onClick={createProject}><Plus size={15} /></button></div>
      <nav aria-label="项目列表">
        {projects.map((row) => <button key={row.id} className={project?.id === row.id ? 'selected' : ''} onClick={() => setSelectedView('project:' + row.id)}>
          <Folder size={16} style={{ color: row.color }} /><span>{row.name}</span>
        </button>)}
        <button onClick={createProject}><Plus size={15} />新建项目</button>
      </nav>
    </aside>}
    <section className="work-content" aria-label={title}>
      <header className="work-header">
        <div><h1>{title}</h1>{project && (project.goal || project.description) && <p>{project.goal || project.description}</p>}</div>
        <div className="work-header-actions">
          {overview ? <>
            <button className="button secondary compact" onClick={createProject}><Folder size={15} />新建项目</button>
            <button className="button secondary compact" onClick={() => setSelectedView('all')}><ListChecks size={15} />全部任务</button>
          </> : <>
            {sidebarHidden && <button className="button secondary compact" onClick={() => setSelectedView('overview')}><LayoutGrid size={15} />项目总览</button>}
            <label className="work-search"><Search size={15} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索任务…" aria-label="搜索任务" /></label>
            <div className="work-format" role="group" aria-label="任务显示">
            <button title="看板" aria-label="看板" aria-pressed={format === 'board'} onClick={() => setFormat('board')}><Columns3 size={16} /></button>
            <button title="列表" aria-label="列表" aria-pressed={format === 'list'} onClick={() => setFormat('list')}><List size={16} /></button>
            </div>
          </>}
          {project && <>
            <button className="icon-button" title="定位项目 Markdown" aria-label="定位项目 Markdown" onClick={() => revealProject(project.id)}><FileText size={15} /></button>
            <button className="icon-button" title="导出项目进展" aria-label="导出项目进展" onClick={() => exportProject(project.id)}><Download size={15} /></button>
            <button className="button secondary compact" onClick={() => setProjectEditor(project)}>编辑项目</button>
          </>}
          <button className="button primary compact" onClick={() => createTask()}><Plus size={15} />新建任务</button>
        </div>
      </header>
      {!!work.errors?.length && <div className="markdown-alert" role="status" title={work.errors.map(({ filename, message }) => filename + ' · ' + message).join('\n')}>
        {work.errors.length} 个 Markdown 任务文件无法读取
      </div>}
      {project && <div className="work-project-defaults">
        <span title={project.directory}><Folder size={14} />{hostName(project.hostId)}{project.directory && ' · ' + project.directory}</span>
        {project.defaultAgentId && <span><UserRound size={14} />{ownerMap.get(project.defaultAgentId) || '智能体'}</span>}
        {!!project.environments?.length && <span>{1 + project.environments.length} 个执行环境</span>}
        {project.maxConcurrent && <span>并发上限 {project.maxConcurrent}</span>}
        {project.dueAt && <span><CalendarDays size={14} />{workDate(project.dueAt)} 截止</span>}
      </div>}
      {!overview && <div className="work-filters" aria-label="任务筛选">
        <SlidersHorizontal size={14} aria-hidden="true" />
        <select value={statusFilter} aria-label="按状态筛选" onChange={(event) => setStatusFilter(event.target.value)}>
          <option value="">所有状态</option>{editableStates.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}<option value="failed">失败</option>
        </select>
        <select value={priorityFilter} aria-label="按优先级筛选" onChange={(event) => setPriorityFilter(event.target.value)}>
          <option value="">所有优先级</option>{Object.entries(priorities).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        {!!assigneeOptions.length && <select value={assigneeFilter} aria-label="按智能体筛选" onChange={(event) => setAssigneeFilter(event.target.value)}>
          <option value="">所有执行者</option>{assigneeOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>}
        {(query || statusFilter || priorityFilter || assigneeFilter) && <button type="button" className="button secondary compact"
          onClick={() => { setQuery(''); setStatusFilter(''); setPriorityFilter(''); setAssigneeFilter('') }}><X size={13} />清除筛选</button>}
        <span className="work-filter-count" aria-live="polite">{rows.filter((item) => format === 'list' || statusFilter === 'canceled' || item.status !== 'canceled').length} 个任务</span>
      </div>}
      {overview ? <WorkOverview projects={projects} items={items} prefix={scope.taskPrefix}
        onProject={(id) => setSelectedView('project:' + id)} onTask={showDetail} onReveal={revealProject} onExport={exportProject}
        onCreateProject={createProject} /> : format === 'board' ? <div className="work-board" data-archive={statusFilter === 'canceled'} aria-label="任务看板" role="region" tabIndex={0}>
        {visibleColumns.map(({ id, label, icon: Icon }) => {
          const cards = rows.filter((item) => boardLane(item, blocked(item)) === id)
          return <section key={id} aria-label={label} data-lane={id} className={'work-column' + (movingTo === id ? ' work-drop-target' : '')}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes(itemMime)) {
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                setMovingTo(id)
              }
            }}
            onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setMovingTo(undefined) }}
            onDrop={(event) => drop(event, id)}>
            <header><Icon size={14} aria-hidden="true" /><h2>{label}</h2><span>{cards.length}</span>
              {id !== 'canceled' && <button className="icon-button" title={'在' + label + '创建任务'} aria-label={'在' + label + '创建任务'} onClick={() => createTask(id)}><Plus size={14} /></button>}
            </header>
            <div className="work-column-rows">{cards.map(showCard)}</div>
          </section>
        })}
      </div> : <div className="work-rows">
        {rows.length > 0 && <div className="work-list-heading"><span>编号</span><span>任务</span><span>状态</span></div>}
        {!rows.length && <div className="center-state moderate"><Circle size={22} /><h2>暂无任务</h2></div>}
        {rows.map((item) => <article className="work-list-item" key={item.id}>
          <button className="work-list-row" title={item.status === 'running' && item.sessionId ? '双击打开会话' : undefined}
            onClick={(event) => clickTask(item, event)} onDoubleClick={() => doubleClickTask(item)}>
            <small>{taskNumber(item)}</small><strong>{item.title}</strong><WorkState item={item} waitingInput={waitingInput(item)} blocked={blocked(item)} /><ChevronRight size={15} />
          </button>
          {item.sessionId && <button type="button" className="icon-button work-list-chat" title="打开会话" aria-label={`打开会话 ${taskNumber(item)}`}
            onClick={() => openTaskThread(item)}><ArrowUpRight size={15} /></button>}
        </article>)}
      </div>}
    </section>
    {detail && !editing && !handoff && workflowTarget === undefined && <Dialog title={taskNumber(detail)} onClose={() => setDetailId(undefined)}>
      <div className="work-detail">
        <div className="work-detail-title"><h2>{detail.title}</h2><WorkState item={detail} waitingInput={waitingInput(detail)} blocked={blocked(detail)} /></div>
        <div className="work-detail-meta">
          {detail.projectId && <span><Folder size={14} />{projectMap.get(detail.projectId)?.name || '项目'}</span>}
          {detail.assignee && <span><UserRound size={14} />{ownerMap.get(detail.assignee.id)}</span>}
          {detail.dueAt && <span><CalendarDays size={14} />{workDate(detail.dueAt)} 截止</span>}
          {detail.isolate && <span><GitBranch size={14} />独立 Git 工作树</span>}
          {detail.labels.map((label) => <span key={label}>{label}</span>)}
        </div>
        {detail.error && <p role="alert" className="check-error">{detail.error}</p>}
        {detail.queueReason && <p className="work-detail-note">{detail.queueReason}</p>}
        {detail.description && <div className="session-message-body"><Markdown text={detail.description} /></div>}
        {(detail.acceptance || detail.reviewRequired || detail.status === 'review') && <section className="work-detail-section">
          <h3><ClipboardCheck size={15} /> 验收标准</h3>
          {detail.acceptance ? <div className="session-message-body"><Markdown text={detail.acceptance} /></div> : <p>完成后由你验收。</p>}
          {detail.status === 'review' && <div className="work-detail-actions">
            <button type="button" className="button primary compact" disabled={!!launching}
              onClick={() => void change(detail, { status: 'done' })}><CircleCheck size={14} />验收通过</button>
            <button type="button" className="button secondary compact" disabled={!!launching}
              onClick={() => void dispatch(detail)}>退回继续执行</button>
          </div>}
        </section>}
        {!!detail.summary && <section className="work-detail-section">
          <h3><FileText size={15} /> 交付摘要</h3>
          <div className="session-message-body"><Markdown text={detail.summary} /></div>
        </section>}
        <section className="work-detail-section">
          <div className="work-section-head">
            <h3><GitBranch size={15} /> 子任务与依赖</h3>
            <button type="button" className="button secondary compact" onClick={() => {
              setDetailId(undefined)
              onCreateTask('queued', projectMap.get(detail.projectId || ''), detail.id)
            }}>
              <Plus size={14} />新建子任务
            </button>
          </div>
          {!!parent && <div className="work-link-group"><small>父任务</small>{linkedTask(parent.id)}</div>}
          {!!detail.dependencies?.length && <div className="work-link-group"><small>前置任务</small>{detail.dependencies.map(linkedTask)}</div>}
          {!!children.length && <div className="work-link-group"><small>子任务</small>{children.map(({ id }) => linkedTask(id))}</div>}
          {!parent && !detail.dependencies?.length && !children.length && <p>尚无子任务或前置任务。</p>}
        </section>
        {(workflow || workflowRun || workflowOptions.length > 0) && <section className="work-detail-section">
          <div className="work-section-head">
            <h3><Network size={15} /> 关联工作流</h3>
            {!!workflowOptions.length && !detailRunning && !detailPending && <button type="button" className="button secondary compact"
              onClick={() => setWorkflowTarget(workflow?.id || '')}><Terminal size={14} />运行工作流</button>}
          </div>
          {workflow ? <button className="work-linked-task" type="button" onClick={() => onOpenWorkflow?.(workflow.id, workflowRun?.id)}>
            <Network size={14} /><span>{workflow.name}</span>
            {workflowRun && <span className={'work-state state-' + workflowRun.status}>{runStatuses[workflowRun.status] || workflowRun.status}</span>}
            <ArrowUpRight size={14} />
          </button> : <p>{workflowRun?.title || '没有关联的工作流。'}</p>}
        </section>}
        {(detail.sourceSessionId || !!detail.attempts?.length || !!detail.handoffs?.length) && <section className="work-detail-section">
          <h3><History size={15} /> 执行记录</h3>
          {detail.sourceSessionId && <button type="button" className="button secondary compact work-source-link"
            onClick={() => onOpenThread(detail.sourceSessionId!, detail.sourceHostId || detail.hostId || 'local', detail.sourceDirectory || '')}>
            <ArrowUpRight size={14} />来源会话
          </button>}
          {!!detail.attempts?.length && <ol className="work-attempts">
            {[...detail.attempts].sort((a, b) => b.startedAt - a.startedAt).map((attempt) => {
              const attemptWorkflow = workflowRuns.find(({ id }) => id === attempt.id)
              return <li key={attempt.id}>
              <div className="work-attempt-head">
                <strong>{attemptWorkflow?.title || ownerMap.get(attempt.agentId || '') || 'Codex'} <small>· {hostName(attempt.hostId)}</small></strong>
                <span className={'work-state state-' + attempt.status}>{runStatuses[attempt.status] || attempt.status}</span>
                {attempt.sessionId && <button type="button" className="icon-button" title="打开执行会话" aria-label="打开执行会话"
                  onClick={() => onOpenThread(attempt.sessionId!, attempt.hostId || detail.sessionHostId || detail.hostId || 'local', attempt.directory || detail.directory || '')}>
                  <ArrowUpRight size={15} />
                </button>}
                {attemptWorkflow && <button type="button" className="icon-button" title="打开工作流运行" aria-label="打开工作流运行"
                  onClick={() => onOpenWorkflow?.(attemptWorkflow.workflowId, attemptWorkflow.id)}><ArrowUpRight size={15} /></button>}
              </div>
              <small>{workDate(attempt.startedAt, true)}{attempt.finishedAt && ' – ' + workDate(attempt.finishedAt, true)}</small>
              {attempt.error && <p className="work-overdue">{attempt.error}</p>}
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
                    onClick={() => onOpenThread(item.sessionId!, item.hostId || detail.hostId || 'local', '')}><ArrowUpRight size={15} /></button>}
                </div>
                {item.note && <p className="work-detail-note">{item.note}</p>}
              </li>)}
            </ol>
          </details>}
        </section>}
        {detail.sessionId && detailHost && <TaskAgents item={detail} host={detailHost} onOpenThread={onOpenThread} />}
        <div className="work-detail-actions">
          <button className="button secondary compact" onClick={() => void change(detail, {
            subscribers: detail.subscribers.includes(myId) ? detail.subscribers.filter((id) => id !== myId) : [...detail.subscribers, myId],
          })}>{detail.subscribers.includes(myId) ? <><BellOff size={14} />取消订阅</> : <><Bell size={14} />订阅</>}</button>
          <button className="button secondary compact" onClick={() => void pocket.revealWorkItem(detail.id).catch((error) => notify(errorText(error)))}><FileText size={14} />Markdown</button>
          {detail.status !== 'done' && detail.status !== 'canceled' && <button className="button secondary compact" onClick={() => { setDetailId(undefined); onSchedule(detail.id) }}>添加唤醒</button>}
          {detail.sessionId && <button className={'button compact ' + (waitingInput(detail) ? 'primary' : 'secondary')}
            onClick={() => openTaskThread(detail)}><ArrowUpRight size={14} />打开会话</button>}
          {detail.status === 'queued' && !detailPending && <button className="button secondary compact" onClick={() => void change(detail, { status: 'claimed', assignee: detail.assignee || { kind: 'member', id: myId } })}>领取</button>}
          <button className="button secondary compact" onClick={() => { draftBase.current = detail; setEditing(detail) }}>编辑</button>
          {detailPending && <button className="button secondary compact" onClick={() => void withdraw(detail.id)}>撤回派发</button>}
          {detailRunning && <button className="button danger compact" disabled={!!launching} onClick={() => void perform(detail, () =>
            workflowRun?.status === 'running' && detail.workflowId ? pocket.stopWorkflow(detail.workflowId) : pocket.stopWorkItem(detail.id)
          )}><Square size={14} />停止执行</button>}
          {!detailRunning && !detailPending && detail.status !== 'done' && detail.status !== 'canceled' &&
            agents.some(({ id }) => detail.assignee?.kind !== 'agent' || detail.assignee.id !== id) &&
            <button className="button secondary compact" onClick={() => setHandoff({ agentId: '', note: '' })}><UserRound size={14} />交接给智能体</button>}
          {!detailRunning && !detailPending && detail.status !== 'review' &&
            <button className="button primary compact" disabled={!!launching} onClick={() => void dispatch(detail)}><Terminal size={14} />
              {detail.status === 'failed' ? '重试执行' : '交给 Codex'}
            </button>}
        </div>
      </div>
    </Dialog>}
    {detail && handoff && <Dialog title="交接给智能体" onClose={() => { if (!launching) setHandoff(undefined) }}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        const { agentId, note } = handoff
        void perform(detail, () => pocket.handoffWorkItem({ id: detail.id, agentId, note: note.trim() || undefined })).then((saved) => {
          if (saved) { setHandoff(undefined); notify('任务已交接并等待派发。') }
        })
      }}>
        <label>接手智能体<select autoFocus required value={handoff.agentId} onChange={(event) => setHandoff({ ...handoff, agentId: event.target.value })}>
          <option value="">选择智能体</option>{agents.filter(({ id }) => detail.assignee?.kind !== 'agent' || detail.assignee.id !== id)
            .map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>交接说明<textarea rows={4} maxLength={12000} value={handoff.note} onChange={(event) => setHandoff({ ...handoff, note: event.target.value })}
          placeholder="说明已有成果和下一步" /></label>
        <div className="form-actions"><button type="button" className="button secondary" disabled={!!launching} onClick={() => setHandoff(undefined)}>取消</button>
          <button type="submit" disabled={!handoff.agentId || !!launching} className="button primary">交接并派发</button></div>
      </form>
    </Dialog>}
    {detail && workflowTarget !== undefined && <Dialog title="为任务运行工作流" onClose={() => { if (!launching) setWorkflowTarget(undefined) }}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        if (!workflowTarget) return
        void perform(detail, () => pocket.runWorkflow({ id: workflowTarget, workId: detail.id })).then((started) => {
          if (started) { setWorkflowTarget(undefined); notify('任务的工作流已启动。') }
        })
      }}>
        <label>工作流<select autoFocus required value={workflowTarget} onChange={(event) => setWorkflowTarget(event.target.value)}>
          <option value="">选择工作流</option>{workflowOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <div className="form-actions"><button type="button" className="button secondary" disabled={!!launching} onClick={() => setWorkflowTarget(undefined)}>取消</button>
          <button type="submit" disabled={!workflowTarget || !!launching} className="button primary">运行工作流</button></div>
      </form>
    </Dialog>}
    {editing && <Dialog title="编辑任务" onClose={() => setEditing(undefined)}>
      <form className="form-stack work-edit-form" onSubmit={(event) => { event.preventDefault(); void saveTask() }}>
        <label>任务名称<input autoFocus required value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} /></label>
        <label>任务说明<textarea rows={5} placeholder="支持 Markdown" value={editing.description || ''} onChange={(event) => setEditing({ ...editing, description: event.target.value })} /></label>
        <div className="work-form-grid">
          <label>项目<select value={editing.projectId || ''} onChange={(event) => {
            const chosen = projectMap.get(event.target.value)
            setEditing({ ...editing, projectId: chosen?.id, ...(chosen ? { hostId: chosen.hostId, directory: chosen.directory } : {}) })
          }}>
            <option value="">无项目</option>{projects.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select></label>
          <label>执行者<select value={editing.assignee ? editing.assignee.kind + ':' + editing.assignee.id : ''} onChange={(event) => {
            const item = assigneeOptions.find((row) => row.kind + ':' + row.id === event.target.value)
            setEditing({ ...editing, assignee: item ? { kind: item.kind, id: item.id } : undefined })
          }}>
            <option value="">默认 Codex</option>
            {editing.assignee?.kind === 'member' && <option value={'member:' + editing.assignee.id}>{ownerMap.get(editing.assignee.id) || '当前成员'}</option>}
            {assigneeOptions.map((row) => <option key={row.kind + row.id} value={row.kind + ':' + row.id}>{row.name}</option>)}
          </select></label>
          <label>状态<select disabled={detailRunning} value={editing.status === 'claimed' ? 'queued' : editing.status || 'queued'} onChange={(event) => setEditing({ ...editing, status: event.target.value as WorkStatus })}>
            {editableStates.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            {editing.status === 'failed' && <option value="failed" disabled>失败</option>}
          </select></label>
          <label>优先级<select value={editing.priority || 'normal'} onChange={(event) => setEditing({ ...editing, priority: event.target.value as WorkPriority })}>
            {Object.entries(priorities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <label>执行环境<select value={editing.hostId || ''} onChange={(event) => setEditing({ ...editing, hostId: event.target.value || undefined, directory: undefined })}>
            <option value="">自动选择</option>{hosts.map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}
          </select></label>
          <label>执行目录<input value={editing.directory || ''} placeholder="沿用智能体或项目目录" onChange={(event) => setEditing({ ...editing, directory: event.target.value })} /></label>
          <label>截止日期<input type="date" value={dateInputValue(editing.dueAt)}
            onChange={(event) => setEditing({ ...editing, dueAt: taskDueAt(event.target.value) })} /></label>
          {(!!workflowOptions.length || editing.workflowId) && <label>关联工作流
            <select disabled={detailRunning} value={editing.workflowId || ''} onChange={(event) => setEditing({ ...editing, workflowId: event.target.value || undefined })}>
              <option value="">无关联</option>{workflowOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>}
        </div>
        <label>验收标准<textarea rows={3} maxLength={12000} value={editing.acceptance || ''}
          onChange={(event) => setEditing({ ...editing, acceptance: event.target.value })} /></label>
        <label className="work-toggle"><input type="checkbox" checked={!!editing.reviewRequired || !!editing.acceptance?.trim()}
          disabled={!!editing.acceptance?.trim()} onChange={(event) => setEditing({ ...editing, reviewRequired: event.target.checked })} />完成后进入待验收</label>
        <label className="work-toggle"><input type="checkbox" checked={!!editing.isolate} disabled={detailRunning}
          onChange={(event) => setEditing({ ...editing, isolate: event.target.checked })} />使用独立 Git 工作树</label>
        <label>交付摘要<textarea rows={2} maxLength={12000} value={editing.summary || ''}
          onChange={(event) => setEditing({ ...editing, summary: event.target.value })} /></label>
        {items.length > 1 && <fieldset className="work-dependency-fields" disabled={detailRunning}>
          <legend>前置任务</legend>
          {items.filter(({ id }) => id !== editing.id).map((item) => <label key={item.id} className="work-toggle">
            <input type="checkbox" checked={editing.dependencies?.includes(item.id) || false} onChange={(event) => {
              const dependencies = (editing.dependencies || []).filter((id) => id !== item.id)
              setEditing({ ...editing, dependencies: event.target.checked ? [...dependencies, item.id] : dependencies })
            }} />
            <span>{taskNumber(item)} · {item.title}</span>
          </label>)}
        </fieldset>}
        <label>标签<input value={editing.labels?.join(', ') || ''} placeholder="逗号分隔" onChange={(event) => setEditing({ ...editing, labels: event.target.value.split(/[,，]/) })} /></label>
        <div className="form-actions"><button type="button" className="button secondary" onClick={() => setEditing(undefined)}>取消</button>
          <button type="submit" className="button primary" disabled={!!launching}>保存</button></div>
      </form>
    </Dialog>}
    {projectEditor && <Dialog title={projectMap.has(projectEditor.id) ? '编辑项目' : '新建项目'} onClose={() => setProjectEditor(undefined)}>
      <form className="form-stack work-edit-form" onSubmit={(event) => {
        event.preventDefault()
        void pocket.saveTeamRecord({ kind: 'project', record: projectEditor }).then(() => {
          setSelectedView('project:' + projectEditor.id)
          setProjectEditor(undefined)
        }).catch((error) => notify(errorText(error)))
      }}>
        <label>项目名称<input autoFocus required value={projectEditor.name} onChange={(event) => setProjectEditor({ ...projectEditor, name: event.target.value })} /></label>
        <label>项目描述<textarea rows={3} value={projectEditor.description} onChange={(event) => setProjectEditor({ ...projectEditor, description: event.target.value })} /></label>
        <label>项目目标<textarea rows={2} maxLength={12000} value={projectEditor.goal || ''} onChange={(event) => setProjectEditor({ ...projectEditor, goal: event.target.value })} /></label>
        <div className="work-form-grid">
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
        <div className="form-actions"><button type="button" className="button secondary" onClick={() => setProjectEditor(undefined)}>取消</button>
          <button type="submit" className="button primary">保存项目</button></div>
      </form>
    </Dialog>}
  </div>
}
