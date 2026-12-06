import { AgentAvatar } from './AgentAvatar'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ArrowUpRight, Bot, Folder, LoaderCircle, MessageSquare, Server } from 'lucide-react'
import { Dialog, errorText } from './components'
import { pocket } from './desktop'
import type { HostProfile, TeamAgent, TeamData, WorkPlanRequest, WorkPlanResult, WorkPlanItem } from './desktop'
import { workStatusLabels } from './WorkViews'
import './TaskComposer.css'

const sourceMessages = {
  'different-host': '来源会话在另一个执行环境，本次仅使用输入的目标。',
  'different-project': '来源会话关联其他项目，本次仅使用输入的目标。',
  empty: '来源会话暂没有可用的聊天内容。',
  unavailable: '暂时无法读取来源会话，本次仅使用输入的目标。',
}

function planProgress(items: WorkPlanItem[]) {
  const reused = items.filter((item) => item.reused).length
  const queued = items.filter((item) => item.status === 'queued' && item.dispatchRequestedAt).length
  const waiting = items.filter((item) => item.waitingFor?.length).length
  return [
    items.length > reused && '新建 ' + (items.length - reused) + ' 张',
    reused > 0 && '复用 ' + reused + ' 张',
    queued > 0 && '已入队 ' + queued + ' 张',
    waiting > 0 && waiting + ' 张等待前置任务',
  ].filter(Boolean).join('，') + '。'
}

const planShortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ + Enter' : 'Ctrl + Enter'

export type TaskPlannerSeed = Omit<WorkPlanRequest, 'agentId' | 'prompt' | 'requestId' | 'dispatch'> & {
  agentId?: string
  prompt?: string
  preferredHostId?: string
}

export type PlanningChat = NonNullable<Awaited<ReturnType<typeof pocket.getPlanningChat>>>

interface Props {
  seed: TaskPlannerSeed
  hosts: HostProfile[]
  team: TeamData
  onClose: () => void
  onCreateAgent: (seed: TaskPlannerSeed) => void
  onOpenTask: (id: string) => void
  onOpenPlanningChat: (agent: TeamAgent, chat: PlanningChat) => void
  onReport: (message: string) => void
}

export function TaskPlanner({ seed, hosts, team, onClose, onCreateAgent, onOpenTask, onOpenPlanningChat, onReport }: Props) {
  const preferredAgent = team.agents.find(({ id }) => id === seed.agentId)
  const projectId = seed.projectId || preferredAgent?.projectId
  const project = team.projects.find(({ id }) => id === projectId)
  const workspace = team.workspaces.find(({ id }) => id === seed.workspaceId)
  const planningHostId = seed.hostId || project?.hostId
  const agents = team.agents.filter((agent) => !agent.archivedAt && agent.workspaceId === seed.workspaceId
    && (!projectId || !agent.projectId || agent.projectId === projectId)
    && hosts.some(({ id }) => id === agent.hostId) && (!planningHostId || agent.hostId === planningHostId))
  const initial = agents.find(({ id }) => id === seed.agentId)
    || agents.find(({ id }) => id === project?.defaultAgentId)
    || agents.find(({ hostId }) => hostId === seed.preferredHostId)
    || agents[0]
  const [agentId, setAgentId] = useState(initial?.id || '')
  const [prompt, setPrompt] = useState(seed.prompt || '')
  const [pendingAction, setPendingAction] = useState<'draft' | 'dispatch'>()
  const [error, setError] = useState('')
  const [result, setResult] = useState<WorkPlanResult>()
  const [dispatchingPlan, setDispatchingPlan] = useState(false)
  const [dispatchSummary, setDispatchSummary] = useState('')
  const request = useRef<{ key: string; id: string } | undefined>(undefined)
  const pending = useRef(false)
  const closed = useRef(false)
  const agent = agents.find(({ id }) => id === agentId)
  const executionProject = project || team.projects.find(({ id }) => id === agent?.projectId)
  const host = hosts.find(({ id }) => id === (planningHostId || executionProject?.hostId || agent?.hostId))
  const projectDirectory = executionProject?.hostId === host?.id ? executionProject?.directory
    : executionProject?.environments?.find(({ hostId }) => hostId === host?.id)?.directory
  const directory = seed.directory || projectDirectory || agent?.directory || host?.cwd || ''
  const selectedAgentId = agent?.id
  const executionProjectId = executionProject?.id
  const executionHostId = host?.id
  const { workspaceId, parentId, source } = seed
  const scope = useMemo(() => ({
    workspaceId, agentId: selectedAgentId || '', projectId: executionProjectId,
    hostId: executionHostId, directory, parentId, source,
  }), [workspaceId, selectedAgentId, executionProjectId, executionHostId, directory, parentId, source])
  const [lookup, setLookup] = useState<{ scope: typeof scope; chat: PlanningChat | null }>()
  const currentLookup = lookup?.scope === scope ? lookup : undefined
  const existingChat = currentLookup?.chat
  const completedChat = result?.sessionId ? { sessionId: result.sessionId, hostId: result.hostId, directory: result.directory } : undefined
  const promptTooLong = prompt.trim().length > 24000
  const planning = pendingAction !== undefined
  const canSubmit = !planning && !!agent && !!prompt.trim() && !promptTooLong
  const canExecutePlan = result?.items.some((item) => !item.dispatchRequestedAt && !item.remoteBoard
    && ['backlog', 'queued', 'claimed'].includes(item.status))

  useEffect(() => {
    if (!scope.agentId) return
    let active = true
    void pocket.getPlanningChat(scope).then((chat) => {
      if (active) setLookup({ scope, chat })
    }).catch(() => {
      if (active) setLookup(undefined)
    })
    return () => { active = false }
  }, [scope])

  function close() {
    closed.current = true
    onClose()
  }

  function openChat(chat: PlanningChat) {
    if (!agent) return
    close()
    onOpenPlanningChat(agent, chat)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending.current || !canSubmit) return
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    const dispatch = submitter instanceof HTMLButtonElement && submitter.value === 'dispatch'
    const key = JSON.stringify([scope, prompt.trim(), dispatch])
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() }
    pending.current = true
    setPendingAction(dispatch ? 'dispatch' : 'draft')
    setError('')
    try {
      const next = await pocket.planWork({
        ...scope, prompt: prompt.trim(), requestId: request.current.id, dispatch,
      })
      if (closed.current) onReport(planProgress(next.items))
      else setResult(next)
    } catch (failure) {
      const message = errorText(failure)
      if (closed.current) onReport(message)
      else setError(message)
    } finally {
      pending.current = false
      if (!closed.current) setPendingAction(undefined)
    }
  }

  async function executePlan() {
    if (!result || pending.current || !canExecutePlan) return
    pending.current = true
    setDispatchingPlan(true)
    setDispatchSummary('')
    setError('')
    try {
      const { queued } = await pocket.executeWorkPlan({ workspaceId, requestId: result.requestId })
      const message = queued.length ? '已将 ' + queued.length + ' 张卡加入执行队列。' : '这组计划没有待入队的任务。'
      if (closed.current) {
        if (queued.length) onReport(message)
        return
      }
      const updated = new Map(queued.map((item) => [item.id, item]))
      setResult({ ...result, items: result.items.map((item) => updated.has(item.id)
        ? { ...item, ...updated.get(item.id), dispatchError: undefined } : item) })
      setDispatchSummary(message)
    } catch (failure) {
      const message = errorText(failure)
      if (closed.current) onReport(message)
      else setError(message)
    } finally {
      pending.current = false
      if (!closed.current) setDispatchingPlan(false)
    }
  }

  return <Dialog title={seed.parentId ? '让 Agent 规划子任务' : '让 Agent 规划任务'} onClose={close}>
    {result ? <section className="form-stack task-composer">
      <strong>{result.title}</strong>
      <p className="quiet" role="status">{dispatchSummary || planProgress(result.items)}</p>
      {result.sessionId && result.reusedSession !== undefined && <p className="quiet">
        {result.reusedSession ? '已继续原会话' : '已绑定规划会话'}
      </p>}
      {result.summary && <p>{result.summary}</p>}
      {result.sourceContext && result.sourceContext !== 'included' && <p className="quiet">{sourceMessages[result.sourceContext]}</p>}
      <div className="task-planner-items" aria-label="计划中的任务">
        {result.items.map((item) => {
          const collection = item.assignee?.kind === 'agent' ? team.agents : item.assignee?.kind === 'squad' ? team.squads : team.members
          const assignee = collection.find(({ id }) => id === item.assignee?.id)?.name || item.workerRole
          const prerequisites = item.prerequisites?.map((card) => card.number
            ? (workspace?.taskPrefix || 'TASK') + '-' + card.number : card.id)
          const status = item.waitingFor?.length ? '等待前置' : item.dispatchRequestedAt ? '已入队' : workStatusLabels[item.status]
          return <div className="task-planner-result" key={item.id}>
            <button className="button secondary" onClick={() => { close(); onOpenTask(item.id) }}>
              <span>{workspace?.taskPrefix || 'TASK'}-{item.number} · {item.title}</span>
              <small className="quiet">{item.reused ? '已复用 · ' : ''}{status}</small><ArrowUpRight size={14} />
            </button>
            {(assignee || prerequisites?.length || item.reviewRequired) && <small className="quiet">{[
              assignee, prerequisites?.length && '前置 ' + prerequisites.join('、'), item.reviewRequired && '需人工验收',
            ].filter(Boolean).join(' · ')}</small>}
            {item.dispatchError && <small className="task-composer-error">{item.dispatchError}</small>}
          </div>
        })}
      </div>
      {canExecutePlan && !dispatchSummary && <p className="quiet">可以先打开任务卡调整负责人和依赖，再到任务详情执行整组计划。</p>}
      {error && <div className="task-composer-error" role="alert">{error}</div>}
      <div className="form-actions">
        {completedChat && agent && <button className="button secondary" onClick={() => openChat(completedChat)}>打开规划会话</button>}
        <button className={'button ' + (canExecutePlan ? 'secondary' : 'primary')} onClick={close}>完成</button>
        {canExecutePlan && <button className="button primary" type="button" disabled={dispatchingPlan} onClick={() => void executePlan()}>
          {dispatchingPlan && <LoaderCircle size={15} className="task-composer-spinner" />}执行整组计划
        </button>}
      </div>
    </section> : <form className="form-stack task-composer" onSubmit={(event) => void submit(event)}>
      <label><span className="task-planner-agent-label">{agent && <AgentAvatar identity={agent.id} icon={agent.icon} size={20} />}规划 Agent</span><select value={agentId} disabled={planning || agents.length === 0} onChange={(event) => setAgentId(event.target.value)}>
        {!agent && <option value="">暂无可用 Agent</option>}
        {agents.map((entry) => <option key={entry.id} value={entry.id}>{[entry.name, entry.role].filter(Boolean).join(' · ')}</option>)}
      </select></label>
      <label>目标<textarea autoFocus rows={5} value={prompt} disabled={planning} required maxLength={24000}
        placeholder="描述最终要交付的结果，并注明范围、约束和需要人工验收的环节。"
        onChange={(event) => setPrompt(event.target.value)} onKeyDown={(event) => {
          if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing || event.repeat) return
          event.preventDefault()
          event.currentTarget.form?.requestSubmit()
        }} /></label>
      {(host || executionProject || directory) && <div className="task-composer-context">
        {host && <span><Server size={13} /><span>{host.name}</span></span>}
        {(executionProject || directory) && <span title={directory}><Folder size={13} /><span>{executionProject?.name || directory}</span></span>}
      </div>}
      {agent && currentLookup && <div className="task-planner-chat">
        <small className="quiet" role="status">{existingChat ? '将继续已有规划会话' : '首次规划将绑定会话'}</small>
        {existingChat && <button className="button secondary compact" type="button" onClick={() => openChat(existingChat)}>
          <MessageSquare size={13} />打开规划会话
        </button>}
      </div>}
      {seed.source && <p className="quiet">{seed.source.hostId === host?.id
        ? '规划会参考来源会话最近的讨论。' : '来源会话在另一个执行环境。'}</p>}
      {agent && <p className="quiet">选「只建卡」可以先调整分工。执行整组计划后，依赖卡会等前置通过验收再启动。</p>}
      {promptTooLong && <div className="task-composer-error" role="alert">目标含验收标准最多可输入 24,000 字符，请缩短后规划。</div>}
      {error && <div className="task-composer-error" role="alert">{error}</div>}
      <div className="form-actions">
        <button className="button secondary" type="button" onClick={close}>{planning ? '转到后台' : '取消'}</button>
        {!agents.length ? <button className="button primary" type="button" onClick={() => { close(); onCreateAgent({ ...seed, prompt }) }}><Bot size={15} />新建 Agent</button>
          : <>
            <button className="button secondary" type="submit" value="draft" title={'只建卡 · ' + planShortcut}
              aria-keyshortcuts="Meta+Enter Control+Enter" disabled={!canSubmit}>
              {pendingAction === 'draft' ? <><LoaderCircle size={15} className="task-composer-spinner" />正在规划…</> : <>只建卡 <kbd>{planShortcut}</kbd></>}
            </button>
            <button className="button primary" type="submit" value="dispatch" disabled={!canSubmit}>
              {pendingAction === 'dispatch' ? <><LoaderCircle size={15} className="task-composer-spinner" />正在规划…</> : '建卡并执行'}
            </button>
          </>}
      </div>
    </form>}
  </Dialog>
}
