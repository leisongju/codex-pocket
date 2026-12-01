import { useEffect, useRef, useState } from 'react'
import type { DragEvent, MouseEvent } from 'react'
import { ArrowUpRight, Bell, BellOff, ChevronRight, Circle, CircleCheck, Columns3, FileText, Folder, Inbox, List, ListChecks, LoaderCircle, Plus, Search, Terminal, UserRound, Zap } from 'lucide-react'
import { pocket } from './desktop'
import type { HostProfile, LocalProject, LocalWorkspace, TeamData, WorkData, WorkDraft, WorkItem, WorkPriority, WorkStatus } from './desktop'
import { Dialog, errorText } from './components'
import { Markdown } from './Sessions'
import './WorkHub.css'

const views = [
  { id: 'all', title: '全部任务', icon: ListChecks },
  { id: 'mine', title: '我的工作', icon: UserRound },
  { id: 'running', title: '运行中', icon: ActivityIcon },
  { id: 'subscribed', title: '已订阅', icon: Bell },
] as const

function ActivityIcon({ size }: { size?: number }) { return <LoaderCircle size={size} /> }

const columns = [
  { id: 'queued', label: '入队', icon: Inbox },
  { id: 'claimed', label: '领取', icon: UserRound },
  { id: 'running', label: '执行', icon: Terminal },
  { id: 'done', label: '完成', icon: CircleCheck },
] as const
const statuses: Record<WorkStatus, string> = {
  queued: '待领取', claimed: '已领取', running: '执行中', done: '完成', failed: '失败', canceled: '取消',
}
const priorities: Record<WorkPriority, string> = { none: '无优先级', low: '低', normal: '普通', high: '高', urgent: '紧急' }
const itemMime = 'application/x-pocket-work'

function WorkState({ item, waitingInput }: { item: WorkItem; waitingInput: boolean }) {
  if (waitingInput) return <span className="work-state state-dispatch">等待确认</span>
  const pending = item.status === 'queued' && item.dispatchRequestedAt !== undefined
  return <span className={'work-state state-' + (pending ? 'dispatch' : item.status)}>{pending ? '等待 Codex' : statuses[item.status]}</span>
}

interface Props {
  hosts: HostProfile[]
  scope: LocalWorkspace
  team: TeamData
  work: WorkData
  activeHostId: string
  approvalRunIds: Set<string>
  sidebarHidden?: boolean
  notify: (text: string) => void
  onCreateTask: (status: WorkStatus, project?: LocalProject) => void
  onOpenThread: (id: string, hostId: string, directory: string) => void
  onSchedule: (id: string) => void
}

export function WorkHub({ hosts, scope, team, work, activeHostId, approvalRunIds, sidebarHidden, notify, onCreateTask, onOpenThread, onSchedule }: Props) {
  const [selectedView, setSelectedView] = useState('all')
  const [format, setFormat] = useState<'board' | 'list'>('board')
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<WorkDraft>()
  const [projectEditor, setProjectEditor] = useState<LocalProject>()
  const [detailId, setDetailId] = useState<string>()
  const [movingTo, setMovingTo] = useState<string>()
  const [launching, setLaunching] = useState<string>()
  const cardClick = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(cardClick.current), [])

  const projects = team.projects.filter(({ workspaceId }) => workspaceId === scope.id)
  const activeHost = hosts.find(({ id }) => id === activeHostId)
  const myId = scope.id + '-owner'
  const myAgents = new Set(team.agents.filter(({ ownerId }) => ownerId === myId).map(({ id }) => id))
  const project = projects.find(({ id }) => selectedView === 'project:' + id)
  const projectMap = new Map(projects.map((item) => [item.id, item]))
  const ownerMap = new Map([...team.members, ...team.agents, ...team.squads].map((item) => [item.id, item.name]))
  const items = work.items.filter(({ workspaceId }) => workspaceId === scope.id)
  const detail = items.find(({ id }) => id === detailId)
  const title = project?.name || views.find(({ id }) => id === selectedView)?.title || '全部任务'
  const search = query.trim().toLowerCase()
  const rows = items.filter((item) => {
    if (selectedView === 'mine') {
      const assignee = item.assignee
      if (!assignee || (assignee.id !== myId && !myAgents.has(assignee.id))) return false
    }
    if (selectedView === 'subscribed' && !item.subscribers.includes(myId)) return false
    if (selectedView === 'running' && item.status !== 'running') return false
    if (project && item.projectId !== project.id) return false
    return !search || [item.title, taskNumber(item), ...item.labels].some((value) => value.toLowerCase().includes(search))
  })
  const detailPending = detail?.status === 'queued' && detail.dispatchRequestedAt !== undefined

  function taskNumber(item: WorkItem) { return scope.taskPrefix + '-' + item.number }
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

  function clickTask(item: WorkItem, event: MouseEvent<HTMLButtonElement>) {
    clearTimeout(cardClick.current)
    if (event.detail === 0 || item.status !== 'running' || !item.sessionId) {
      setDetailId(item.id)
    } else if (event.detail === 1) {
      cardClick.current = setTimeout(() => setDetailId(item.id), 450)
    }
  }

  function doubleClickTask(item: WorkItem) {
    clearTimeout(cardClick.current)
    openTaskThread(item)
  }

  function createProject() {
    const host = activeHost ?? hosts[0]
    setProjectEditor({ id: crypto.randomUUID(), workspaceId: scope.id, name: '', description: '',
      hostId: host.id, directory: host.cwd, color: '#887bc4' })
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
    if (launching) return
    setLaunching(item.id)
    try {
      const { id, title, workspaceId, hostId, projectId, assignee } = item
      await pocket.enqueueWorkItem(withExecutionHost({ id, title, workspaceId, hostId, projectId, assignee }))
    } catch (error) { notify(errorText(error)) }
    finally { setLaunching(undefined) }
  }

  async function withdraw(id: string) {
    try { await pocket.withdrawWorkItem(id) }
    catch (error) { notify(errorText(error)) }
  }

  function drop(event: DragEvent, status: WorkStatus) {
    const source = event.dataTransfer.getData(itemMime)
    const item = items.find(({ id }) => id === source)
    setMovingTo(undefined)
    if (!item) return
    event.preventDefault()
    if (item.status === status) return
    if (status === 'running' && item.assignee?.kind !== 'member') {
      void dispatch(item)
      return
    }
    void change(item, { status, ...(status === 'claimed' && !item.assignee ? { assignee: { kind: 'member', id: myId } } : {}) })
  }

  function showCard(item: WorkItem) {
    const projectName = item.projectId ? projectMap.get(item.projectId)?.name : undefined
    return <button key={item.id} className="work-card" title={item.status === 'running' && item.sessionId ? '双击打开会话' : undefined}
      onClick={(event) => clickTask(item, event)} onDoubleClick={() => doubleClickTask(item)} draggable={!(item.status === 'running' && item.runId)}
      onDragStart={(event) => {
        event.dataTransfer.setData(itemMime, item.id)
        event.dataTransfer.effectAllowed = 'move'
      }} onDragEnd={() => setMovingTo(undefined)}>
      <div className="work-card-meta"><span>{taskNumber(item)}</span><WorkState item={item} waitingInput={waitingInput(item)} /></div>
      <strong>{item.title}</strong>
      {(projectName || item.assignee || item.priority === 'urgent' || item.priority === 'high') &&
        <div className="work-card-footer">
          {projectName && <span><Folder size={12} />{projectName}</span>}
          {item.assignee && <span><UserRound size={12} />{ownerMap.get(item.assignee.id) || '成员'}</span>}
          {(item.priority === 'urgent' || item.priority === 'high') && <span className="work-priority"><Zap size={12} />{priorities[item.priority]}</span>}
        </div>}
    </button>
  }

  async function saveTask() {
    if (!editing || launching) return
    setLaunching(editing.id)
    try {
      const item = await pocket.saveWorkItem(editing)
      setEditing(undefined)
      setDetailId(item.id)
    } catch (error) { notify(errorText(error)) }
    finally { setLaunching(undefined) }
  }

  const assigneeOptions = [
    ...team.members.filter(({ workspaceId }) => workspaceId === scope.id).map((row) => ({ ...row, kind: 'member' as const })),
    ...team.agents.filter(({ workspaceId }) => workspaceId === scope.id).map((row) => ({ ...row, kind: 'agent' as const })),
    ...team.squads.filter(({ workspaceId }) => workspaceId === scope.id).map((row) => ({ ...row, kind: 'squad' as const })),
  ]

  return <div className="work-page">
    {!sidebarHidden && <aside className="work-sidebar">
      <header><h2>工作</h2><button className="icon-button" aria-label="新建任务" title="新建任务" onClick={() => createTask()}><Plus size={17} /></button></header>
      <nav aria-label="任务视图">
        {views.map(({ id, title, icon: Icon }) => <button key={id} className={selectedView === id ? 'selected' : ''} onClick={() => setSelectedView(id)}>
          <Icon size={16} />{title}{id === 'running' && !!items.filter((item) => item.status === 'running').length && <small>{items.filter((item) => item.status === 'running').length}</small>}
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
        <div><h1>{title}</h1>{project?.description && <p>{project.description}</p>}</div>
        <div className="work-header-actions">
          <label className="work-search"><Search size={15} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索任务…" aria-label="搜索任务" /></label>
          <div className="work-format" role="group" aria-label="任务显示">
            <button title="看板" aria-label="看板" aria-pressed={format === 'board'} onClick={() => setFormat('board')}><Columns3 size={16} /></button>
            <button title="列表" aria-label="列表" aria-pressed={format === 'list'} onClick={() => setFormat('list')}><List size={16} /></button>
          </div>
          {project && <button className="button secondary compact" onClick={() => setProjectEditor(project)}>编辑项目</button>}
          <button className="button primary compact" onClick={() => createTask()}><Plus size={15} />新建任务</button>
        </div>
      </header>
      {!!work.errors?.length && <div className="markdown-alert" role="status" title={work.errors.map(({ filename, message }) => filename + ' · ' + message).join('\n')}>
        {work.errors.length} 个 Markdown 任务文件无法读取
      </div>}
      {format === 'board' ? <div className="work-board">
        {columns.map(({ id, label, icon: Icon }) => {
          const cards = rows.filter(({ status }) => status === id || id === 'running' && status === 'failed' || id === 'done' && status === 'canceled')
          return <section key={id} className={'work-column' + (movingTo === id ? ' work-drop-target' : '')}
            onDragOver={(event) => { if (event.dataTransfer.types.includes(itemMime)) { event.preventDefault(); setMovingTo(id) } }}
            onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setMovingTo(undefined) }}
            onDrop={(event) => drop(event, id)}>
            <header><Icon size={15} /><h2>{label}</h2><span>{cards.length}</span>
              {id !== 'running' && <button className="icon-button" title={'在' + label + '创建任务'} aria-label={'在' + label + '创建任务'} onClick={() => createTask(id)}><Plus size={14} /></button>}
            </header>
            <div className="work-column-rows">{cards.map(showCard)}</div>
          </section>
        })}
      </div> : <div className="work-rows">
        {!rows.length && <div className="center-state moderate"><Circle size={22} /><h2>暂无任务</h2></div>}
        {rows.map((item) => <button className="work-list-row" key={item.id} title={item.status === 'running' && item.sessionId ? '双击打开会话' : undefined}
          onClick={(event) => clickTask(item, event)} onDoubleClick={() => doubleClickTask(item)}>
          <small>{taskNumber(item)}</small><strong>{item.title}</strong><WorkState item={item} waitingInput={waitingInput(item)} /><ChevronRight size={15} />
        </button>)}
      </div>}
    </section>
    {detail && !editing && <Dialog title={taskNumber(detail)} onClose={() => setDetailId(undefined)}>
      <div className="work-detail">
        <div className="work-detail-title"><h2>{detail.title}</h2><WorkState item={detail} waitingInput={waitingInput(detail)} /></div>
        {detail.description && <div className="session-message-body"><Markdown text={detail.description} /></div>}
        <div className="work-detail-meta">
          {detail.projectId && <span><Folder size={14} />{projectMap.get(detail.projectId)?.name || '项目'}</span>}
          {detail.assignee && <span><UserRound size={14} />{ownerMap.get(detail.assignee.id)}</span>}
          {detail.labels.map((label) => <span key={label}>{label}</span>)}
        </div>
        {detail.error && <p role="alert" className="check-error">{detail.error}</p>}
        <div className="work-detail-actions">
          <button className="button secondary compact" onClick={() => void change(detail, {
            subscribers: detail.subscribers.includes(myId) ? detail.subscribers.filter((id) => id !== myId) : [...detail.subscribers, myId],
          })}>{detail.subscribers.includes(myId) ? <><BellOff size={14} />取消订阅</> : <><Bell size={14} />订阅</>}</button>
          <button className="button secondary compact" onClick={() => void pocket.revealWorkItem(detail.id).catch((error) => notify(errorText(error)))}><FileText size={14} />Markdown</button>
          {detail.status !== 'done' && detail.status !== 'canceled' && <button className="button secondary compact" onClick={() => { setDetailId(undefined); onSchedule(detail.id) }}>添加唤醒</button>}
          {detail.sessionId && <button className={'button compact ' + (waitingInput(detail) ? 'primary' : 'secondary')}
            onClick={() => openTaskThread(detail)}><ArrowUpRight size={14} />打开会话</button>}
          {detail.status === 'queued' && !detailPending && <button className="button secondary compact" onClick={() => void change(detail, { status: 'claimed', assignee: detail.assignee || { kind: 'member', id: myId } })}>领取</button>}
          <button className="button secondary compact" onClick={() => setEditing(detail)}>编辑</button>
          {detailPending
            ? <button className="button secondary compact" onClick={() => void withdraw(detail.id)}>撤回派发</button>
            : !(detail.status === 'running' && detail.runId) &&
              <button className="button primary compact" disabled={launching === detail.id} onClick={() => void dispatch(detail)}><Terminal size={14} />交给 Codex</button>}
        </div>
      </div>
    </Dialog>}
    {editing && <Dialog title="编辑任务" onClose={() => setEditing(undefined)}>
      <form className="form-stack" onSubmit={(event) => { event.preventDefault(); void saveTask() }}>
        <label>任务名称<input autoFocus required value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} /></label>
        <label>任务说明<textarea rows={5} placeholder="支持 Markdown" value={editing.description || ''} onChange={(event) => setEditing({ ...editing, description: event.target.value })} /></label>
        <div className="work-form-grid">
          <label>项目<select value={editing.projectId || ''} onChange={(event) => setEditing({ ...editing, projectId: event.target.value || '' })}>
            <option value="">无项目</option>{projects.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select></label>
          <label>负责人<select value={editing.assignee ? editing.assignee.kind + ':' + editing.assignee.id : ''} onChange={(event) => {
            const item = assigneeOptions.find((row) => row.kind + ':' + row.id === event.target.value)
            setEditing({ ...editing, assignee: item ? { kind: item.kind, id: item.id } : undefined })
          }}>
            <option value="">默认 Codex</option>{assigneeOptions.map((row) => <option key={row.kind + row.id} value={row.kind + ':' + row.id}>{row.name}</option>)}
          </select></label>
          <label>状态<select value={editing.status || 'queued'} onChange={(event) => setEditing({ ...editing, status: event.target.value as WorkStatus })}>
            {Object.entries(statuses).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <label>优先级<select value={editing.priority || 'normal'} onChange={(event) => setEditing({ ...editing, priority: event.target.value as WorkPriority })}>
            {Object.entries(priorities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <label>执行环境<select value={editing.hostId || ''} onChange={(event) => setEditing({ ...editing, hostId: event.target.value || undefined, directory: undefined })}>
            <option value="">自动选择</option>{hosts.map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}
          </select></label>
          <label>执行目录<input value={editing.directory || ''} placeholder="沿用智能体或项目目录" onChange={(event) => setEditing({ ...editing, directory: event.target.value })} /></label>
        </div>
        <label>标签<input value={editing.labels?.join(', ') || ''} placeholder="逗号分隔" onChange={(event) => setEditing({ ...editing, labels: event.target.value.split(/[,，]/) })} /></label>
        <div className="form-actions"><button type="button" className="button secondary" onClick={() => setEditing(undefined)}>取消</button>
          <button type="submit" className="button primary" disabled={!!launching}>保存</button></div>
      </form>
    </Dialog>}
    {projectEditor && <Dialog title={projectMap.has(projectEditor.id) ? '编辑项目' : '新建项目'} onClose={() => setProjectEditor(undefined)}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        void pocket.saveTeamRecord({ kind: 'project', record: projectEditor }).then(() => {
          setSelectedView('project:' + projectEditor.id)
          setProjectEditor(undefined)
        }).catch((error) => notify(errorText(error)))
      }}>
        <label>项目名称<input autoFocus required value={projectEditor.name} onChange={(event) => setProjectEditor({ ...projectEditor, name: event.target.value })} /></label>
        <label>项目描述<textarea rows={3} value={projectEditor.description} onChange={(event) => setProjectEditor({ ...projectEditor, description: event.target.value })} /></label>
        <label>执行环境<select value={projectEditor.hostId} onChange={(event) => setProjectEditor({ ...projectEditor, hostId: event.target.value, directory: hosts.find((host) => host.id === event.target.value)?.cwd || '' })}>
          {hosts.map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}
        </select></label>
        <label>项目目录<div className="input-row"><input value={projectEditor.directory} placeholder="/path/to/project" onChange={(event) => setProjectEditor({ ...projectEditor, directory: event.target.value })} />
          {projectEditor.hostId === 'local' && <button className="button secondary" type="button" onClick={() => {
            void pocket.chooseDirectory().then((directory) => { if (directory) setProjectEditor({ ...projectEditor, directory }) }).catch((error) => notify(errorText(error)))
          }}><Folder size={15} />选择</button>}</div></label>
        <div className="form-actions"><button type="button" className="button secondary" onClick={() => setProjectEditor(undefined)}>取消</button>
          <button type="submit" className="button primary">保存项目</button></div>
      </form>
    </Dialog>}
  </div>
}
