import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { Background, BackgroundVariant, Controls, Handle, MarkerType, Position, ReactFlow, useNodesState } from '@xyflow/react'
import type { Connection, Edge, Node, NodeProps, Viewport } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Activity, ArrowDownRight, ArrowRight, ArrowUpRight, Circle, CircleCheck,
  CircleDashed, CircleX, Clock3, Copy, Download, FileText, Folder, GitBranch, History,
  ListChecks, LoaderCircle, LockKeyhole, Network, Pencil, Play, Plus, Save, Settings2, Square,
  Terminal, Trash2, X } from 'lucide-react'
import { basename, pocket } from './desktop'
import type { ArtifactOpenOptions, ArtifactSource, CodexEvent, TeamData, Workspace, WorkspaceWorkflow, WorkflowRetryPreview, WorkflowRun } from './desktop'
import { connectTasks, copyWorkflowFromTemplate, disconnectTasks, getTaskReadiness, resetWorkflowTask, workflowTargets, workflowUpstream } from './workflow'
import type { TaskStatus, WorkflowTask } from './workflow'
import { Dialog, errorText } from './components'
import { RequestCard } from './Sessions'
import { RunInspector } from './RunInspector'
import type { RunInspectorTarget } from './RunInspector'
import { artifactKey, artifactSources, createArtifactSource } from './sessionArtifacts'
import { artifactContextTrigger, useArtifactContextMenu } from './ArtifactContextMenu'
import './FlowScreen.css'

const stateInfo = {
  backlog: { label: '等待依赖', icon: Clock3, tone: 'waiting' },
  ready: { label: '待执行', icon: Circle, tone: 'ready' },
  queued: { label: '排队中', icon: CircleDashed, tone: 'waiting' },
  running: { label: '运行中', icon: LoaderCircle, tone: 'running' },
  blocked: { label: '已阻塞', icon: LockKeyhole, tone: 'waiting' },
  completed: { label: '已完成', icon: CircleCheck, tone: 'success' },
  failed: { label: '失败', icon: CircleX, tone: 'error' },
  cancelled: { label: '已取消', icon: CircleX, tone: 'waiting' },
} as const

const recordStatus = {
  running: '运行中', succeeded: '已完成', failed: '失败', canceled: '已取消', interrupted: '已中断',
} as const

const edgeColors = {
  dark: { selected: '#b7a8f5', completed: '#789f8f', idle: '#616169' },
  light: { selected: '#6552a8', completed: '#4d806b', idle: '#85848e' },
} as const

const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

function visualStatus(task: WorkflowTask, tasks: readonly WorkflowTask[]): TaskStatus {
  if (task.status !== 'backlog' && task.status !== 'ready') return task.status
  return getTaskReadiness(task, tasks).ready ? 'ready' : 'backlog'
}

function Status({ state }: { state: TaskStatus }) {
  const { label, icon: Icon, tone } = stateInfo[state]
  return <span className={'task-status ' + tone}><Icon size={12} />{label}</span>
}

type FlowNode = Node<{ task: WorkflowTask; status: TaskStatus; branch: boolean; marked: boolean; dim: boolean }, 'pocket-task'>

function FlowNodeCard({ data, selected, isConnectable }: NodeProps<FlowNode>) {
  const { task, status, branch, marked, dim } = data
  return <div className={'flow-node' + (selected ? ' selected' : '') + (branch ? ' branch' : '') + (marked ? ' retry-marked' : '') + (dim ? ' dim' : '')}>
    <Handle type="target" position={Position.Left} isConnectable={isConnectable} aria-label="上游连接点" />
    <div className="node-title"><Terminal size={14} /><h3 title={task.title}>{task.title}</h3></div>
    <div className="node-bottom">
      {task.awaitingApproval ? <span className="task-status waiting"><Clock3 size={12} />待验收</span> : <Status state={status} />}
      {task.dependencies.length > 0 && <span className="node-dependencies" title={task.dependencies.length + ' 个前置任务'}><GitBranch size={12} />{task.dependencies.length}</span>}
    </div>
    <Handle type="source" position={Position.Right} isConnectable={isConnectable} aria-label="下游连接点" />
  </div>
}

const nodeTypes = { 'pocket-task': FlowNodeCard }
const savedViewports = new Map<string, Viewport>()
const failedTask = (task: WorkflowTask) => ['failed', 'cancelled', 'blocked'].includes(task.status)

function position(task: WorkflowTask, index: number) {
  return task.position ?? { x: 34 + (index % 3) * 266, y: 70 + Math.floor(index / 3) * 176 }
}

function taskDefinition({ prompt, agentId, hostId, directory, model, handoff, deliverables, execution }: WorkflowTask) {
  return JSON.stringify([prompt.trim(), agentId, hostId, directory, model, handoff || 'none', deliverables || [], execution || 'codex'])
}

interface FlowProps {
  flow: WorkspaceWorkflow
  workspace: Workspace
  team?: TeamData
  initialTask?: string
  initialRunId?: string
  theme?: 'light' | 'dark'
  notify: (message: string) => void
  onOpenThread: (id: string, hostId: string, directory: string) => void
  onOpenArtifact?: (source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => void
  nativeRequests: CodexEvent[]
  onRemove: () => void
}

export function FlowScreen({ flow, workspace, team, initialTask, initialRunId, theme = 'dark', notify, onOpenThread, onOpenArtifact, nativeRequests, onRemove }: FlowProps) {
  const [tab, setTab] = useState<'canvas' | 'tasks' | 'runs'>(initialRunId ? 'runs' : 'canvas')
  const [taskId, setTaskId] = useState<string | null | undefined>(initialTask || flow.tasks[0]?.id)
  const [selectedRunId, setSelectedRunId] = useState(initialRunId)
  const [dialog, setDialog] = useState<'task' | 'settings' | 'delete-task' | 'delete-workflow' | 'reset' | 'template' | null>(null)
  const [onlyBranch, setOnlyBranch] = useState(false)
  const [selectRetry, setSelectRetry] = useState(false)
  const [retryIds, setRetryIds] = useState<string[]>([])
  const [retryPreview, setRetryPreview] = useState<{ ids: string[]; preview: WorkflowRetryPreview }>()
  const [draft, setDraft] = useState<WorkflowTask>()
  const [busy, setBusy] = useState(false)
  const runs = workspace.runs.filter((run) => run.workflowId === flow.id)
  const running = runs.find((run) => run.status === 'running' && run.runner !== 'ssh')
  const selectedRun = runs.find((run) => run.id === selectedRunId) ?? runs[0]
  const host = workspace.hosts.find((item) => item.id === flow.hostId) ?? workspace.hosts[0]
  const task = taskId === null ? undefined : flow.tasks.find((item) => item.id === taskId) ?? flow.tasks[0]
  const activeRequest = nativeRequests.find((event) => event.runId && event.runId === task?.runId)
  const canEdit = !running && !busy
  const isComplete = flow.tasks.length > 0 && flow.tasks.every((item) => item.status === 'completed')
  const agents = team?.agents.filter((agent) => agent.workspaceId === (flow.workspaceId || 'personal')) ?? []
  const projects = team?.projects.filter((project) => project.workspaceId === (flow.workspaceId || 'personal')) ?? []
  const project = projects.find((entry) => entry.id === flow.projectId)
  const taskAgent = agents.find((agent) => agent.id === task?.agentId)
  const savedTask = draft && flow.tasks.find(({ id }) => id === draft.id)
  const availableAgents = agents.filter((agent) => !agent.archivedAt || savedTask?.agentId === agent.id)
  const definitionChanged = Boolean(savedTask && draft && taskDefinition(savedTask) !== taskDefinition(draft))
  const draftChanged = Boolean(draft && (!savedTask || draft.title.trim() !== savedTask.title.trim() || definitionChanged))
  const resetByEdit = definitionChanged && savedTask ? workflowTargets(flow.tasks, savedTask.id, true) : []
  const canSaveTask = Boolean(canEdit && draftChanged && draft?.title.trim() && draft.prompt.trim())

  useEffect(() => { if (initialTask) { setTaskId(initialTask); setTab('canvas') } }, [initialTask])
  useEffect(() => { if (initialRunId) { setSelectedRunId(initialRunId); setTab('runs') } }, [initialRunId])

  const branch = useMemo(() => {
    if (!task?.id) return undefined
    const upstream = workflowUpstream(flow.tasks, task.id)
    const downstream = new Set(workflowTargets(flow.tasks, task.id, true).map(item => item.id))
    return { upstream, downstream, ids: new Set([...upstream, ...downstream]) }
  }, [flow.tasks, task?.id])
  const nodesForFlow = useMemo(() => flow.tasks.map((item, index): FlowNode => ({
    id: item.id,
    type: 'pocket-task',
    position: position(item, index),
    hidden: onlyBranch && Boolean(branch && !branch.ids.has(item.id)),
    data: { task: item, status: visualStatus(item, flow.tasks), branch: Boolean(branch?.ids.has(item.id)), marked: retryIds.includes(item.id),
      dim: Boolean(branch && !branch.ids.has(item.id)) },
    selected: item.id === task?.id,
  })), [flow.tasks, task?.id, branch, onlyBranch, retryIds])
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(nodesForFlow)
  useEffect(() => setNodes(nodesForFlow), [nodesForFlow, setNodes])

  const edges = useMemo(() => flow.tasks.flatMap((target) => target.dependencies.map((source): Edge => {
    const upstream = flow.tasks.find((node) => node.id === source)
    const highlighted = Boolean(branch && (
      (branch.upstream.has(source) && (branch.upstream.has(target.id) || target.id === task?.id)) ||
      (branch.downstream.has(source) && branch.downstream.has(target.id))
    ))
    const palette = edgeColors[theme]
    const color = highlighted ? palette.selected : upstream?.status === 'completed' ? palette.completed : palette.idle
    return {
      id: source + '→' + target.id,
      source,
      target: target.id,
      type: 'smoothstep',
      hidden: onlyBranch && !highlighted,
      animated: upstream?.status === 'running',
      style: { stroke: color, strokeWidth: highlighted ? 2 : 1.25, opacity: branch && !highlighted ? .32 : 1 },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 12, height: 12 },
    }
  })), [flow.tasks, task?.id, theme, branch, onlyBranch])

  async function update(next: WorkspaceWorkflow) {
    setBusy(true)
    try { await pocket.saveWorkflow(next); return true }
    catch (error) { notify(errorText(error)); return false }
    finally { setBusy(false) }
  }

  function addTask() {
    setDraft({ id: crypto.randomUUID(), title: '', prompt: '', dependencies: [], status: 'ready', handoff: 'outputs' })
    setDialog('task')
  }

  function duplicateTask(source: WorkflowTask) {
    setDraft(resetWorkflowTask({
      ...source,
      id: crypto.randomUUID(),
      title: source.title.slice(0, 77) + ' 副本',
      position: undefined,
      agentId: agents.some((agent) => agent.id === source.agentId && !agent.archivedAt) ? source.agentId : undefined,
    }))
    setDialog('task')
  }

  async function saveTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft || !canSaveTask) return
    const edited = { ...draft, title: draft.title.trim(), prompt: draft.prompt.trim() }
    const tasks = savedTask ? flow.tasks.map((item) => item.id === draft.id ? edited : item) : [...flow.tasks, edited]
    if (await update({ ...flow, tasks: definitionChanged ? resetDownstream(tasks, draft.id) : tasks })) {
      setTaskId(draft.id)
      setDialog(null)
    }
  }

  function addDependency(source: string, target: string) {
    if (!canEdit) return
    if (flow.tasks.find(({ id }) => id === target)?.dependencies.includes(source)) return
    try {
      const next = connectTasks(flow.tasks, source, target)
      void update({ ...flow, tasks: resetDownstream(next, target) })
    } catch (error) { notify(errorText(error)) }
  }

  function onConnect(connection: Connection) {
    addDependency(connection.source, connection.target)
  }

  async function start(target?: string, retry?: 'fresh', resumeDownstream?: boolean) {
    setBusy(true)
    try {
      const prior = selectedRun?.workId ? selectedRun : runs[0]
      const resumable = prior && ['failed', 'canceled', 'interrupted'].includes(prior.status) &&
        flow.tasks.some((item) => item.attempts || item.status === 'completed' || item.status === 'cancelled')
      const workId = target || resumable ? prior?.workId : undefined
      const run = await pocket.runWorkflow({ id: flow.id, taskId: target, retry, workId, resumeDownstream: resumeDownstream || Boolean(workId && resumable) })
      setSelectedRunId(run.id)
    } catch (error) { notify(errorText(error)) }
    finally { setBusy(false) }
  }

  async function previewRetry(ids: string[]) {
    if (!ids.length || busy) return
    setBusy(true)
    try { setRetryPreview({ ids, preview: await pocket.previewWorkflowRetry({ id: flow.id, ids }) }) }
    catch (error) { notify(errorText(error)) }
    finally { setBusy(false) }
  }

  async function confirmRetry() {
    if (!retryPreview || busy) return
    setBusy(true)
    try {
      const run = await pocket.runWorkflow({ id: flow.id, retryBranch: { ids: retryPreview.ids, token: retryPreview.preview.token } })
      setSelectedRunId(run.id)
      setRetryPreview(undefined)
      setSelectRetry(false)
      setRetryIds([])
    } catch (error) { notify(errorText(error)); setRetryPreview(undefined) }
    finally { setBusy(false) }
  }

  function reset() {
    void update({ ...flow, tasks: flow.tasks.map(resetWorkflowTask) }).then((success) => { if (success) setDialog(null) })
  }

  async function saveTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = String(new FormData(event.currentTarget).get('name') || '').trim()
    if (!name) return
    if (await update(copyWorkflowFromTemplate(flow, { id: crypto.randomUUID(), name, createdAt: Date.now(), template: true }))) {
      setDialog(null)
    }
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const nextHost = String(fields.get('host'))
    const directory = String(fields.get('directory')).trim() || (workspace.hosts.find(({ id }) => id === nextHost)?.cwd ?? '')
    const next = {
      ...flow,
      name: String(fields.get('name')).trim(),
      description: String(fields.get('description')).trim(),
      projectId: String(fields.get('projectId') || '') || undefined,
      hostId: nextHost,
      directory,
      concurrency: Number(fields.get('concurrency')),
      tasks: nextHost !== flow.hostId || directory !== flow.directory ? flow.tasks.map(resetWorkflowTask) : flow.tasks,
    }
    if (await update(next)) setDialog(null)
  }

  const closeDialog = () => setDialog(null)
  const statusComplete = flow.tasks.filter((item) => item.status === 'completed').length
  const failed = flow.tasks.filter((item) => item.status === 'failed' || item.status === 'blocked').length
  const taskDirectory = flow.directory || host.cwd
  const viewport = savedViewports.get(flow.id)
  const retrySelection = retryIds.filter(id => flow.tasks.some(item => item.id === id && failedTask(item)))

  return <div className="flow-page">
    <header className="workflow-header">
      <div className="workflow-heading">
        <div className="workflow-title">
          <h1 title={flow.name}>{flow.name}</h1>
          {flow.description && <p title={flow.description}>{flow.description}</p>}
        </div>
        <div className="workflow-actions">
          {!flow.template && <button className="icon-button" disabled={!canEdit || !flow.tasks.length} onClick={() => setDialog('template')}
            title="保存为模板" aria-label="保存为模板"><Save size={16} /></button>}
          <button className="icon-button" onClick={() => void pocket.exportWorkflowMarkdown(flow.id).catch((error) => notify(errorText(error)))} title="导出进度 Markdown" aria-label="导出进度 Markdown"><Download size={16} /></button>
          <button className="icon-button" onClick={() => setDialog('settings')} disabled={!canEdit} title="工作流设置" aria-label="工作流设置"><Settings2 size={16} /></button>
          {flow.template ? null : running ? <button className="button danger" onClick={() => void pocket.stopWorkflow(flow.id).catch((error) => notify(errorText(error)))}><Square size={14} />停止</button>
            : isComplete ? <button className="button secondary" onClick={() => setDialog('reset')}><History size={15} />重置任务</button>
              : <button className="button primary" disabled={!flow.tasks.length || busy} onClick={() => void start()}><Play size={15} fill="currentColor" />运行工作流</button>}
        </div>
      </div>
      <div className="workflow-meta">
        <span className="workflow-host" title={host.name}><Terminal size={13} /><span>{host.name}</span></span>
        <span className="workflow-directory" title={taskDirectory}><Folder size={13} /><span>{basename(taskDirectory) || '未指定目录'}</span></span>
        <span><GitBranch size={13} />并行上限 {flow.concurrency}</span>
        {project && <span title={'关联项目 ' + project.name}><Folder size={13} />{project.name}</span>}
        {flow.source?.sessionId && <button type="button" className="button secondary compact" onClick={() => {
          if (flow.source?.sessionId) onOpenThread(flow.source.sessionId, flow.source.hostId, flow.source.directory)
        }}>来源会话<ArrowUpRight size={12} /></button>}
        <span className="workflow-progress">
          <span className="workflow-progress-track" aria-hidden="true"><span style={{ width: (flow.tasks.length ? statusComplete / flow.tasks.length * 100 : 0) + '%' }} /></span>
          {statusComplete} / {flow.tasks.length} 完成
        </span>
      </div>
    </header>

    <div className="flow-frame">
      <div className="flow-toolbar">
        <div className="flow-tabs" role="tablist" aria-label="工作流视图">
          <button className={tab === 'canvas' ? 'active' : ''} role="tab" aria-selected={tab === 'canvas'} onClick={() => setTab('canvas')}><Network size={15} />画布</button>
          <button className={tab === 'tasks' ? 'active' : ''} role="tab" aria-selected={tab === 'tasks'} onClick={() => setTab('tasks')}><ListChecks size={15} />任务</button>
          <button className={tab === 'runs' ? 'active' : ''} role="tab" aria-selected={tab === 'runs'} onClick={() => setTab('runs')}><History size={15} />运行记录</button>
        </div>
        <div className="flow-toolbar-actions">
          {failed > 0 && <span className="flow-error-count" title={failed + ' 个任务需要处理'}>{failed} 个任务需要处理</span>}
          {tab === 'canvas' && task && <button className="button secondary compact" aria-pressed={onlyBranch} onClick={() => setOnlyBranch(value => !value)}>
            <GitBranch size={14} />{onlyBranch ? '查看全部节点' : '只看当前分支'}
          </button>}
          {tab === 'canvas' && !flow.template && flow.tasks.some(failedTask) && <>
            <button className="button secondary compact" aria-pressed={selectRetry} disabled={!canEdit} onClick={() => {
              setSelectRetry(value => !value); setRetryIds([])
            }}>{selectRetry ? '取消选择' : '选择失败分支'}</button>
            {selectRetry && <button className="button primary compact" disabled={!canEdit || !retrySelection.length}
              onClick={() => void previewRetry(retrySelection)}>预览重试（{retrySelection.length}）</button>}
          </>}
          <button className="button secondary compact" disabled={!canEdit} onClick={addTask}><Plus size={15} />添加任务</button>
        </div>
      </div>
      {tab === 'canvas' && <div className="flow-workbench">
        <div className="flow-canvas">
          {flow.tasks.length ? <ReactFlow<FlowNode>
            nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
            onNodeClick={(_event, node) => {
              setTaskId(node.id)
              if (selectRetry && failedTask(node.data.task)) {
                setRetryIds(ids => ids.includes(node.id) ? ids.filter(id => id !== node.id) : [...ids, node.id])
              }
            }}
            onNodeDragStop={(_event, node) => { void update({ ...flow, tasks: flow.tasks.map((item) => item.id === node.id ? { ...item, position: node.position } : item) }) }}
            onConnect={onConnect} minZoom={0.25} maxZoom={1.65} fitView={!viewport} defaultViewport={viewport}
            fitViewOptions={{ padding: 0.2, maxZoom: 1.12 }} onMoveEnd={(_event, next) => savedViewports.set(flow.id, next)}
            connectionLineStyle={{ stroke: 'var(--teal)', strokeWidth: 1.55 }}
            nodesDraggable={canEdit} nodesConnectable={canEdit} deleteKeyCode={null} proOptions={{ hideAttribution: true }} forceColorMode={theme}
          >
            <Background variant={BackgroundVariant.Dots} color="var(--flow-grid)" gap={22} size={1} />
            <Controls showInteractive={false} position="bottom-left" orientation="horizontal" aria-label="画布缩放" />
          </ReactFlow> : <div className="center-state canvas-empty"><Network size={22} /><h2>暂无任务</h2><p>添加任务后，可拖动连接点安排执行顺序。</p><button className="button secondary" onClick={addTask}><Plus size={15} />添加任务</button></div>}
        </div>
        {task && <TaskInspector key={task.id} task={task} flow={flow} run={selectedRun} canEdit={canEdit} workspace={workspace}
          agent={taskAgent?.name} host={workspace.hosts.find(({ id }) => id === (task.hostId || taskAgent?.hostId || flow.hostId))?.name}
          request={activeRequest} notify={notify} onSelect={setTaskId}
          onOpenArtifact={onOpenArtifact}
          onEdit={() => { setDraft(task); setDialog('task') }} onDuplicate={() => duplicateTask(task)}
          onDelete={() => setDialog('delete-task')} onStart={() => void start(task.id)}
          onStartFresh={() => void start(task.id, 'fresh')}
          onResume={() => void previewRetry([task.id])}
          onClose={() => { setTaskId(null); setOnlyBranch(false) }}
          onApprove={() => void pocket.approveWorkflowStep({ id: flow.id, taskId: task.id }).catch((error) => notify(errorText(error)))}
          onOpenThread={() => { if (task.sessionId) onOpenThread(task.sessionId, task.executionHostId || flow.hostId, task.executionDirectory || taskDirectory) }}
          onConnect={(source) => addDependency(source, task.id)}
          onDisconnect={(source) => { void update({ ...flow, tasks: resetDownstream(disconnectTasks(flow.tasks, source, task.id), task.id) }) }} />}
      </div>}
      {tab === 'tasks' && <div className="flow-table-contain"><TasksTable tasks={flow.tasks.map((item) => ({ task: item, flow }))} onOpen={(_flowId, selected) => { setTaskId(selected); setTab('canvas') }} /></div>}
      {tab === 'runs' && <RunHistory runs={runs} selected={selectedRun} initialTask={initialRunId === selectedRun?.id ? initialTask : undefined} directory={taskDirectory} workspace={workspace}
        onSelect={setSelectedRunId} onOpenThread={onOpenThread} onOpenArtifact={onOpenArtifact} />}
    </div>

    {retryPreview && <Dialog title="确认重试分支" onClose={() => setRetryPreview(undefined)}>
      <div className="form-stack">
        <section className="form-stack"><strong>将执行 {retryPreview.preview.inputs.length} 个节点</strong>
          {retryPreview.preview.inputs.map(input => <details key={input.id} className="flow-retry-input">
            <summary>{input.title}{retryPreview.ids.includes(input.id) && ' · 已选节点'}</summary>
            <p>{[input.host, input.directory, input.model, input.environmentRevision].filter(Boolean).join(' · ')}</p>
            <p>{input.execution === 'manual' ? '人工验收' : input.sessionId ? '续用会话 ' + input.sessionId : '创建会话'}</p>
            <div className="activity-preview">{input.prompt}</div>
            {!!input.dependencies.length && <ul>{input.dependencies.map(id => {
              const reused = retryPreview.preview.reused.find(task => task.id === id)
              const rerun = retryPreview.preview.inputs.find(task => task.id === id)
              return <li key={id}>{reused?.title || rerun?.title || id} · {input.handoff === 'outputs' || input.execution === 'manual'
                ? reused ? '复用现有交付' : '使用本次新结果' : '等待前置完成'}</li>
            })}</ul>}
          </details>)}
        </section>
        <section className="form-stack"><strong>将保留 {retryPreview.preview.reused.length} 个成功结果</strong>
          {retryPreview.preview.reused.map(task => <details key={task.id} className="flow-retry-input">
            <summary>{task.title}{task.finishedAt && ' · ' + shortDate.format(task.finishedAt)}</summary>
            {task.workflowRunId && <p>工作流运行 {task.workflowRunId}</p>}
            {task.turnId && <p>输入版本 {task.turnId}</p>}
            {task.resultSummary && <div className="activity-preview">{task.resultSummary}</div>}
            <Deliverables task={task} hostId={flow.hostId} directory={taskDirectory} workspace={workspace} onOpen={onOpenArtifact} />
          </details>)}
        </section>
        {!!retryPreview.preview.deferred.length && <section className="form-stack">
          <strong>仍在等待未选前置的节点</strong>
          <ul>{retryPreview.preview.deferred.map(task => <li key={task.id}>{task.title}</li>)}</ul>
        </section>}
        <div className="form-actions">
          <button className="button secondary" type="button" onClick={() => setRetryPreview(undefined)}>取消</button>
          <button className="button primary" type="button" disabled={busy || !retryPreview.preview.inputs.length} onClick={() => void confirmRetry()}>确认重试</button>
        </div>
      </div>
    </Dialog>}

    {dialog === 'task' && draft && <Dialog title={savedTask ? '编辑任务' : '添加 Codex 任务'} onClose={closeDialog}>
      <form className="form-stack" onSubmit={saveTask}>
        <label>任务名称<input autoFocus required maxLength={80} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder="例：核对评估脚本" /></label>
        <label>节点类型<select value={draft.execution || 'codex'} onChange={(event) => setDraft({ ...draft, execution: event.target.value === 'manual' ? 'manual' : 'codex' })}>
          <option value="codex">Codex 任务</option><option value="manual">人工验收</option>
        </select></label>
        <label>{draft.execution === 'manual' ? '验收条件' : 'Codex 指令'}<textarea rows={6} required value={draft.prompt} onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} placeholder="描述目标、需要检查的文件和验收条件…" /></label>
        {draft.execution !== 'manual' && <details className="flow-task-settings">
          <summary>执行环境与交接</summary>
          <div className="form-stack">
            <label>智能体<select value={draft.agentId || ''} onChange={(event) => setDraft({ ...draft, agentId: event.target.value || undefined })}>
              <option value="">默认 Codex</option>
              {availableAgents.map((agent) => <option key={agent.id} value={agent.id} disabled={!!agent.archivedAt}>{agent.name}{agent.archivedAt ? '（已归档）' : ''}</option>)}
            </select></label>
            <label>执行环境<select value={draft.hostId || ''} onChange={(event) => setDraft({ ...draft, hostId: event.target.value || undefined })}>
              <option value="">跟随智能体或工作流</option>
              {workspace.hosts.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select></label>
            <label>执行目录<input defaultValue={draft.directory} onChange={(event) => setDraft({ ...draft, directory: event.target.value.trim() || undefined })} placeholder="跟随执行环境" /></label>
            <label>模型<input defaultValue={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value.trim() || undefined })} placeholder="跟随智能体或 Codex 设置" /></label>
            <label>前置任务交接<select value={draft.handoff || 'none'} onChange={(event) => setDraft({ ...draft, handoff: event.target.value === 'outputs' ? 'outputs' : 'none' })}>
              <option value="outputs">带上结果摘要及交付路径</option>
              <option value="none">仅等待前置任务完成</option>
            </select></label>
            <label>本任务交付路径<textarea rows={2} defaultValue={draft.deliverables?.join('\n')} placeholder={'每行一条路径，例如 reports/summary.md'}
              onChange={(event) => setDraft({ ...draft, deliverables: event.target.value.split('\n').map((line) => line.trim()).filter(Boolean) })} /></label>
          </div>
        </details>}
        {!!resetByEdit.length && <p role="status">保存后将重置这些节点的运行状态：{resetByEdit.map(({ title }) => title).join('、')}。</p>}
        <div className="form-actions">
          {savedTask && draftChanged && <span className="quiet" role="status">有未保存的更改</span>}
          <button className="button secondary" type="button" onClick={closeDialog}>取消</button>
          <button disabled={!canSaveTask} aria-busy={busy} className="button primary" type="submit">保存任务</button>
        </div>
      </form>
    </Dialog>}
    {dialog === 'template' && <Dialog title="保存为模板" onClose={closeDialog}>
      <form className="form-stack" onSubmit={saveTemplate}>
        <label>模板名称<input name="name" defaultValue={flow.name} autoFocus maxLength={100} required /></label>
        <div className="form-actions"><button className="button secondary" type="button" onClick={closeDialog}>取消</button>
          <button className="button primary" type="submit" disabled={busy}>保存模板</button></div>
      </form>
    </Dialog>}
    {dialog === 'settings' && <Dialog title="工作流设置" onClose={closeDialog}>
      <WorkflowSettings flow={flow} workspace={workspace} projects={projects} notify={notify} onSave={saveSettings} busy={busy} onRemove={() => setDialog('delete-workflow')} />
    </Dialog>}
    {dialog === 'delete-task' && task && <Dialog title="移除此任务？" onClose={closeDialog}>
      <div className="form-stack"><p>将移除「{task.title}」和关联依赖，既有执行记录仍可查看。</p>
        {workflowTargets(flow.tasks, task.id, true).filter(({ id }) => id !== task.id).map(({ id, title }) => <div key={id}>重置运行状态 · {title}</div>)}
        <div className="form-actions">
        <button className="button secondary" onClick={closeDialog}>取消</button>
        <button className="button danger" onClick={() => {
          const next = resetDownstream(flow.tasks, task.id).filter(({ id }) => id !== task.id)
            .map((item) => ({ ...item, dependencies: item.dependencies.filter((id) => id !== task.id) }))
          void update({ ...flow, tasks: next }).then((success) => { if (success) setDialog(null) })
        }}>移除任务</button>
      </div></div>
    </Dialog>}
    {dialog === 'delete-workflow' && <Dialog title="移除此工作流？" onClose={closeDialog}>
      <div className="form-stack"><p>将移除「{flow.name}」及其中的任务。</p><div className="form-actions">
        <button className="button secondary" onClick={closeDialog}>取消</button>
        <button className="button danger" onClick={() => void pocket.removeWorkflow(flow.id).then(() => { setDialog(null); onRemove() }).catch((error) => notify(errorText(error)))}>移除工作流</button>
      </div></div>
    </Dialog>}
    {dialog === 'reset' && <Dialog title="重置任务状态？" onClose={closeDialog}>
      <div className="form-stack"><p>下一次运行会为每个任务创建新会话。你仍可查看以前的运行记录。</p><div className="form-actions">
        <button className="button secondary" onClick={closeDialog}>取消</button><button disabled={busy} className="button primary" onClick={reset}>重置状态</button>
      </div></div>
    </Dialog>}
  </div>
}

function resetDownstream(tasks: WorkflowTask[], id: string) {
  const reset = new Set(workflowTargets(tasks, id, true).map((task) => task.id))
  return tasks.map((task) => reset.has(task.id) ? resetWorkflowTask(task) : task)
}

function WorkflowSettings({ flow, workspace, projects, busy, onSave, onRemove, notify }: {
  flow: WorkspaceWorkflow; workspace: Workspace; projects: TeamData['projects']; busy: boolean; onSave: (event: FormEvent<HTMLFormElement>) => void; onRemove: () => void; notify: (message: string) => void
}) {
  const [hostId, setHostId] = useState(flow.hostId)
  const [directory, setDirectory] = useState(flow.directory)
  const host = workspace.hosts.find(({ id }) => id === hostId)
  return <form className="form-stack" onSubmit={onSave}>
    <label>名称<input name="name" defaultValue={flow.name} autoFocus required maxLength={100} /></label>
    <label>说明<textarea name="description" defaultValue={flow.description} rows={2} maxLength={400} /></label>
    {projects.length > 0 && <label>关联项目<select name="projectId" defaultValue={flow.projectId || ''}><option value="">无</option>
      {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>}
    <label>执行环境<select name="host" value={hostId} onChange={(event) => { setHostId(event.target.value); setDirectory(workspace.hosts.find(({ id }) => id === event.target.value)?.cwd ?? '') }}>{workspace.hosts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    <label>项目目录<div className="input-row"><input name="directory" value={directory} onChange={(event) => setDirectory(event.target.value)} placeholder={host?.cwd} />
      {!host?.alias && <button className="button secondary" type="button" onClick={() => void pocket.chooseDirectory().then((value) => { if (value) setDirectory(value) }).catch((error) => notify(errorText(error)))}><Folder size={15} />选择</button>}</div></label>
    <label>最大并行数<input name="concurrency" type="number" min={1} max={8} defaultValue={flow.concurrency} required /></label>
    <button className="button secondary" onClick={() => void pocket.showWorkflowMarkdown(flow.id).catch((error) => notify(errorText(error)))} type="button"><FileText size={14} />在 Finder 中显示 Markdown</button>
    <div className="form-actions"><button className="button danger text-button push-left" onClick={onRemove} type="button"><Trash2 size={14} />移除工作流</button><button className="button primary" disabled={busy} type="submit">保存设置</button></div>
  </form>
}

function TaskInspector({ task, flow, run, workspace, canEdit, agent, host, request, notify, onSelect, onEdit, onDuplicate, onDelete, onStart, onStartFresh, onResume,
  onApprove, onOpenThread, onOpenArtifact, onConnect, onDisconnect, onClose }: {
  task: WorkflowTask; flow: WorkspaceWorkflow; run?: WorkflowRun; canEdit: boolean; request?: CodexEvent; notify: (message: string) => void;
  workspace: Workspace; onOpenArtifact?: FlowProps['onOpenArtifact'];
  agent?: string; host?: string;
  onSelect: (id: string) => void; onEdit: () => void; onDuplicate: () => void; onDelete: () => void; onStart: () => void; onOpenThread: () => void;
  onStartFresh: () => void; onResume: () => void; onApprove: () => void;
  onConnect: (id: string) => void; onDisconnect: (id: string) => void
  onClose: () => void
}) {
  const [adding, setAdding] = useState(false)
  const [addingId, setAddingId] = useState('')
  const activity = run?.activity[task.id] ?? []
  const ready = visualStatus(task, flow.tasks)
  const manual = task.execution === 'manual'
  const mayRetry = ['failed', 'cancelled', 'blocked'].includes(task.status)
  const downstream = new Set(workflowTargets(flow.tasks, task.id, true).map(({ id }) => id))
  const choices = flow.tasks.filter((item) => !downstream.has(item.id) && !task.dependencies.includes(item.id))
  const upstream = flow.tasks.filter((input) => task.dependencies.includes(input.id))
  return <aside className="task-inspector" aria-label="任务详情">
    <header className="inspector-heading">
      <div><h2>{task.title}</h2>{task.awaitingApproval ? <span className="task-status waiting"><Clock3 size={12} />待人工验收</span> : <Status state={ready} />}</div>
      <div className="flow-toolbar-actions">
        <button className="icon-button" title="复制任务" aria-label="复制任务" disabled={!canEdit} onClick={onDuplicate}><Copy size={14} /></button>
        <button className="icon-button" title="编辑任务" aria-label="编辑任务" disabled={!canEdit} onClick={onEdit}><Pencil size={14} /></button>
        <button className="icon-button" title="关闭详情" aria-label="关闭详情" onClick={onClose}><X size={14} /></button>
      </div>
    </header>
    <div className="inspector-scroll">
      <div className="inspector-section"><h3>{manual ? '验收条件' : 'Codex 指令'}</h3><p className="task-prompt">{task.prompt}</p></div>
      {!manual && <div className="inspector-section"><h3>执行</h3><p className="quiet">{[agent || 'Codex', host, task.model].filter(Boolean).join(' · ')}</p>
        {(task.executionDirectory || task.directory) && <p className="task-prompt">{task.executionDirectory || task.directory}</p>}
        {canEdit && task.sessionId && ['failed', 'cancelled'].includes(task.status) &&
          <button className="button secondary compact" onClick={onStartFresh}>用新会话重试</button>}
      </div>}
      {Boolean(task.deliverables?.length || task.resultSummary) && <div className="inspector-section"><h3>交付</h3>
        <Deliverables task={task} hostId={flow.hostId} directory={flow.directory} workspace={workspace} onOpen={onOpenArtifact} />
        {task.resultSummary && <details><summary>结果摘要</summary><div className="activity-preview">{task.resultSummary}</div></details>}
      </div>}
      {(!manual || task.awaitingApproval) && upstream.length > 0 && <div className="inspector-section">
        <h3>{manual ? '验收材料' : '上游交接'}</h3>
        {!manual && <p className="quiet">{task.handoff === 'outputs' ? '带上结果摘要及交付路径' : '仅等待前置任务完成'}</p>}
        {(manual || task.handoff === 'outputs') && upstream.map((input) => <details key={input.id}>
          <summary>{input.title}</summary>
          {input.resultSummary && <div className="activity-preview">{input.resultSummary}</div>}
          {!input.resultSummary && !input.deliverables?.length && <p className="quiet">暂无摘要或交付文件</p>}
          <Deliverables task={input} hostId={flow.hostId} directory={flow.directory} workspace={workspace} onOpen={onOpenArtifact} />
        </details>)}
      </div>}
      <div className="inspector-section">
        <h3>前置任务{canEdit && choices.length > 0 && <button className="icon-button" onClick={() => setAdding(!adding)} aria-label="添加前置任务" title="添加前置任务"><Plus size={14} /></button>}</h3>
        {task.dependencies.length === 0 && <p className="quiet">无</p>}
        {canEdit && !choices.length && flow.tasks.length > 1 && <p className="quiet">没有可添加的前置任务。</p>}
        {task.dependencies.map((id) => {
          const upstream = flow.tasks.find((item) => item.id === id)
          return <div key={id} className="dependency-row"><button onClick={() => onSelect(id)}><GitBranch size={13} />{upstream?.title ?? '未知任务'}</button>
            {canEdit && <button className="icon-button" onClick={() => onDisconnect(id)} aria-label={'移除依赖 ' + upstream?.title}><X size={13} /></button>}</div>
        })}
        {adding && <div className="input-row compact-row"><select aria-label="选择前置任务" value={addingId} onChange={(event) => setAddingId(event.target.value)}><option value="">选择任务</option>{choices.map((item) => <option value={item.id} key={item.id}>{item.title}</option>)}</select>
          <button className="button secondary compact" disabled={!addingId} onClick={() => { onConnect(addingId); setAddingId(''); setAdding(false) }}>连接</button></div>}
      </div>
      {task.error && <p className="inspector-error">{task.error}</p>}
      {request && <NativeRequest request={request} notify={notify} />}
      {activity.length > 0 && <div className="inspector-section"><h3>最新活动</h3><div className="activity-preview">{activity.at(-1)?.text}</div></div>}
    </div>
    <div className="inspector-footer">
      {task.sessionId && <button className="button secondary" onClick={onOpenThread}>打开会话<ArrowUpRight size={14} /></button>}
      {task.awaitingApproval && <button className="button primary" onClick={onApprove}><CircleCheck size={14} />通过验收</button>}
      {canEdit && !flow.template && task.status !== 'completed' && <button className="button primary" onClick={mayRetry ? onResume : onStart}>
        <Play size={14} />{mayRetry ? '预览分支重试' : '运行任务'}
      </button>}
      {canEdit && <button className="icon-button delete-icon" onClick={onDelete} title="移除任务" aria-label="移除任务"><Trash2 size={14} /></button>}
    </div>
  </aside>
}

function NativeRequest({ request, notify }: { request: CodexEvent; notify: (message: string) => void }) {
  if (request.id === undefined || !request.method) return null
  const id = request.id
  return <RequestCard key={String(id)} request={{ id: String(id), method: request.method, params: request.params ?? {} }}
    reply={async (response) => {
      try { await pocket.respondToRequest({ host: request.host, id, response }) }
      catch (error) { notify(errorText(error)); throw error }
    }} />
}

export function TaskList({ workspace, onOpen }: { workspace: Workspace; onOpen: (flowId: string, taskId: string) => void }) {
  return <div className="page-scroll task-page">
    <header className="task-page-heading"><h1>全部任务</h1></header>
    <div className="task-list-frame">
      <TasksTable tasks={workspace.workflows.flatMap((flow) => flow.tasks.map((task) => ({ flow, task })))} onOpen={onOpen} />
    </div>
  </div>
}

function TasksTable({ tasks, onOpen }: { tasks: { task: WorkflowTask; flow: WorkspaceWorkflow }[]; onOpen: (flowId: string, taskId: string) => void }) {
  const [filter, setFilter] = useState('all')
  const visible = tasks.filter(({ flow, task }) => filter === 'all' || (filter === 'approval' ? task.awaitingApproval : !task.awaitingApproval && visualStatus(task, flow.tasks) === filter))
  return <>
    {!!tasks.length && <div className="task-list-top"><strong>{visible.length} 个任务</strong>
      <label>状态<select value={filter} onChange={(event) => setFilter(event.target.value)}>
        <option value="all">全部</option><option value="approval">待人工验收</option>
        {Object.entries(stateInfo).map(([value, state]) => <option key={value} value={value}>{state.label}</option>)}
      </select></label>
    </div>}
    {visible.length ? <div className="task-table" role="table" aria-label="任务">
    <div className="task-table-row table-header" role="row"><span role="columnheader">任务</span><span role="columnheader">工作流</span><span role="columnheader">状态</span><span role="columnheader">前置任务</span><span /></div>
    {visible.map(({ task, flow }) => <button className="task-table-row" key={flow.id + task.id} onClick={() => onOpen(flow.id, task.id)}>
      <span><Terminal size={15} /><strong title={task.title}>{task.title}</strong></span><span title={flow.name}>{flow.name}</span><span>{task.awaitingApproval ? <span className="task-status waiting"><Clock3 size={12} />待人工验收</span> : <Status state={visualStatus(task, flow.tasks)} />}</span><span>{task.dependencies.length}</span><ArrowDownRight size={15} />
    </button>)}
    </div> : <div className="center-state moderate"><ListChecks size={24} /><h2>{tasks.length ? '没有匹配状态的任务' : '暂无任务'}</h2></div>}
  </>
}

function Deliverables({ task, hostId, directory, workspace, onOpen }: {
  task: WorkflowTask; hostId: string; directory: string; workspace: Workspace; onOpen?: FlowProps['onOpenArtifact']
}) {
  const target = workspace.hosts.find((entry) => entry.id === (task.executionHostId || task.hostId || hostId))
  const scope = { host: target?.alias, cacheHost: target?.id || hostId,
    cwd: task.executionDirectory || task.directory || directory || target?.cwd || '', id: task.sessionId }
  const configured = [...new Set(task.deliverables || [])].map((label) => ({ label, source: createArtifactSource(label, scope) }))
  const discovered = task.resultSummary && task.execution !== 'manual'
    ? artifactSources(task.resultSummary, scope).map((source) => ({ label: source.path, source })) : []
  const results = [...new Map([...configured, ...discovered].map((entry) => [entry.source ? artifactKey(entry.source) : entry.label, entry])).values()]
  const gallery = results.flatMap(({ source }) => source?.kind === 'image' ? [source] : [])
  const [artifactError, setArtifactError] = useState('')
  const context = useArtifactContextMenu({
    resolve: (label) => results.find(entry => entry.label === label)?.source,
    open: (source, options) => onOpen?.(source, source.kind === 'image' ? gallery : [], options),
    onError: setArtifactError,
  })
  return <>{results.map(({ label, source }) => source && onOpen && target && task.status === 'completed'
    ? <button type="button" key={label} className="button secondary compact flow-artifact-link"
      {...artifactContextTrigger(event => context.showMenu(label, event))}
      onClick={() => onOpen(source, gallery)}><FileText size={13} /><span title={label}>{label}</span><ArrowUpRight size={13} /></button>
    : <p key={label} className="task-prompt">{label}</p>)}
    {artifactError && <p role="alert">{artifactError}</p>}
    {context.menu}
  </>
}

function RunHistory({ runs, selected, initialTask, directory, workspace, onSelect, onOpenThread, onOpenArtifact }: {
  runs: WorkflowRun[]; selected?: WorkflowRun; initialTask?: string; directory: string; workspace: Workspace;
  onSelect: (id: string) => void; onOpenThread: FlowProps['onOpenThread']; onOpenArtifact?: FlowProps['onOpenArtifact'];
}) {
  const [inspection, setInspection] = useState<{ runId: string; taskId: string }>()
  if (!selected) return <div className="center-state moderate"><History size={25} /><h2>尚无运行记录</h2><p>启动工作流后，任务结果和 Codex 会话会显示在这里。</p></div>
  const inspectionRun = runs.find(({ id }) => id === inspection?.runId)
  const inspectionTask = inspectionRun?.tasks.find(({ id }) => id === inspection?.taskId)
  const target: RunInspectorTarget | undefined = inspectionRun && inspectionTask?.sessionId ? {
    hostId: inspectionTask.executionHostId || inspectionRun.hostId,
    directory: inspectionTask.executionDirectory || inspectionRun.directory || directory,
    title: inspectionTask.title, sessionId: inspectionTask.sessionId, turnId: inspectionTask.turnId,
    running: inspectionTask.status === 'running', summary: inspectionTask.resultSummary,
    error: inspectionTask.error, usage: inspectionTask.usage,
  } : undefined
  return <div className="run-layout">
    <div className="run-list" aria-label="历史运行">
      {runs.map((run) => <button key={run.id} className={selected.id === run.id ? 'run-entry selected' : 'run-entry'} onClick={() => onSelect(run.id)}>
        <Activity size={16} /><span><strong>{shortDate.format(run.startedAt)}</strong><small>{recordStatus[run.status]}{run.runner === 'ssh' && ' · SSH'}</small></span><ArrowRight size={13} />
      </button>)}
    </div>
    <div className="run-details">
      <div className="run-heading"><strong>{selected.title}</strong><span>{recordStatus[selected.status]} · {shortDate.format(selected.startedAt)}</span></div>
      {selected.error && <p className="inspector-error">{selected.error}</p>}
      {selected.tasks.map((task) => <details className="run-task" key={selected.id + task.id}
        ref={task.id === initialTask ? node => { if (node) { node.open = true; node.scrollIntoView({ block: 'nearest' }) } } : undefined}>
        <summary><FileText size={15} /><strong>{task.title}</strong><Status state={visualStatus(task, selected.tasks)} /></summary>
        <div className="run-task-details">
          {task.error && <p className="inspector-error">{task.error}</p>}
          {task.sessionId && <button className="button secondary compact" onClick={() => setInspection({ runId: selected.id, taskId: task.id })}>
            <Activity size={14} />查看本次执行
          </button>}
          <Deliverables task={task} hostId={selected.hostId} directory={selected.directory || directory} workspace={workspace} onOpen={onOpenArtifact} />
          {(selected.activity[task.id] || []).map((entry, index) => <div className="run-log" key={index}><time>{clock.format(entry.time)}</time><p>{entry.text}</p></div>)}
          {!task.sessionId && !selected.activity[task.id]?.length && <p className="quiet">暂无活动</p>}
        </div>
      </details>)}
    </div>
    {target && <RunInspector target={target} hosts={workspace.hosts} onOpenSession={onOpenThread} onClose={() => setInspection(undefined)} />}
  </div>
}
