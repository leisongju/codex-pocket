import { AgentAvatar } from './AgentAvatar'
import { AgentAvatarPicker } from './AgentAvatarPicker'
import { CodexConnectionPanel } from './CodexConnectionPanel'
import {
  Activity, ArrowUpRight, Bot, ChevronRight, CircleAlert, Copy, FolderOpen,
  GitBranch, Layers3, ListTodo, LoaderCircle, MessageSquare, Pencil, Play, Plus, RefreshCw, Search, Server, Settings2,
} from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { Dialog, errorText } from './components'
import { pocket } from './desktop'
import type {
  CodexModel, CodexSkill, CodexStatus, HostProfile, LocalProject, LocalWorkspace,
  CodexRateWindow, SkillReference, TeamAgent, TeamData, TeamRun, TeamSquad, WorkData, WorkItem, Workspace,
} from './desktop'
import { SshBoardQueue } from './SshBoardQueue'
import { TeamOperations } from './TeamOperations'
import { nativeAgentStatus, useNativeAgents } from './nativeAgents'
import { RunInspector, type RunInspectorTarget } from './RunInspector'
import { Markdown } from './Sessions'
import './TeamWorkspace.css'

type Entity = TeamAgent | TeamSquad | LocalWorkspace
type RecordKind = 'agent' | 'squad' | 'workspace'
type TeamTab = 'agents' | 'squads' | 'skills' | 'runtimes' | 'stats' | 'operations' | 'ssh-board'
type SessionLink = { hostId: string; sessionId: string; directory?: string; title?: string }
type RunLink = SessionLink & RunInspectorTarget & { id: string; running: boolean; workId?: string; workNumber?: number }
type Editor =
  | { type: 'edit'; kind: RecordKind; record?: Entity; draft?: boolean; projectId?: string }
  | { type: 'remove'; kind: RecordKind; record: Entity }
  | { type: 'launch'; agent: TeamAgent; squad?: TeamSquad }

export interface TeamWorkspaceProps {
  team: TeamData
  workspace: Workspace
  work: WorkData
  workspaceId: string
  view: 'team' | 'workspace'
  onSelectWorkspace: (id: string) => void
  onLaunchAgent: (agent: TeamAgent, prompt: string, squadId?: string) => Promise<void>
  onPlanWork: (agent: TeamAgent) => void
  onOpenAgentChat: (agent: TeamAgent) => void
  onOpenSession: (run: SessionLink) => void
  onOpenWork: (id: string) => void
  onOpenHosts: () => void
  onTeamChange?: (data: TeamData) => void
  notify?: (message: string) => void
  preferredHostId?: string
  setupAgent?: { hostId?: string; projectId?: string; draft?: Partial<TeamAgent> }
  onAgentSetupOpened: () => void
  onPlannerAgentSaved: (agent: TeamAgent) => void
}

const teamTabs = [
  ['agents', '总览'], ['squads', '小队'], ['skills', 'Skills'], ['runtimes', '运行时'], ['stats', '运行记录'], ['operations', '目录与错误'], ['ssh-board', 'SSH 队列'],
] as const
const names: Record<RecordKind, string> = { agent: '智能体', squad: '小队', workspace: '工作区' }
const runLabels: Record<TeamRun['status'], string> = { running: '运行中', succeeded: '成功', failed: '失败', canceled: '已取消', interrupted: '已中断' }
const scopeLabels: Record<string, string> = {
  user: '用户', repo: '项目', project: '项目', system: '系统', admin: '管理配置', builtin: '内置',
}
const timeFormatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

const field = (values: FormData, key: string) => String(values.get(key) ?? '').trim()
const runtimeName = (profile?: HostProfile) => profile?.name || '执行环境已移除'

function Empty({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return <div className="team-empty"><span>{icon}</span><p>{children}</p></div>
}

function SearchField({ name, value, onChange }: { name: string; value: string; onChange: (value: string) => void }) {
  return <label className="team-search"><Search size={15} /><input type="search" aria-label={name} placeholder={name} value={value}
    onChange={(event) => onChange(event.target.value)} /></label>
}

function EditButton({ label, onClick }: { label: string; onClick: () => void }) {
  return <button type="button" className="icon-button" aria-label={label} title={label} onClick={onClick}><Pencil size={14} /></button>
}

function agentProject(agent: TeamAgent, projects: LocalProject[], host?: HostProfile) {
  const normalize = (value: string) => value.replaceAll('\\', '/').replace(/\/$/, '')
  const directory = normalize(agent.directory || host?.cwd || '')
  return projects.filter((project) => project.hostId === agent.hostId &&
    (directory === normalize(project.directory) || directory.startsWith(normalize(project.directory) + '/')))
    .sort((a, b) => b.directory.length - a.directory.length)[0]
}

function workAgent(item: WorkItem, squads: TeamSquad[]) {
  if (item.assignee?.kind === 'agent') return item.assignee.id
  if (item.assignee?.kind === 'squad') return squads.find((squad) => squad.id === item.assignee?.id)?.leadId
  return undefined
}

function runLink(run: TeamRun, agents: TeamAgent[], items: WorkItem[]): RunLink | null {
  const task = items.find((item) => item.id === run.workId || item.runId === run.id)
  if (!run.sessionId) return null
  const agent = agents.find((item) => item.id === run.agentId)
  const attempt = task?.attempts?.find((item) => item.id === run.id)
  return { id: run.id, workId: task?.id, workNumber: task?.number, hostId: run.hostId, sessionId: run.sessionId,
    title: task?.title || run.title || agent?.name, directory: run.directory || task?.directory || agent?.directory,
    agentId: run.agentId, agentName: agent?.name, agentIcon: agent?.icon,
    running: run.status === 'running', turnId: attempt?.turnId || run.turnId, summary: attempt?.summary,
    usage: attempt?.usage || run.usage, error: attempt?.error || run.error }
}

function AgentList({ agents, projects, squads, runs, items, workspace, onEdit, onCopy, onArchive, launch, onAdd, onInspect, onOpenSession, onOpenWork, onOpenAgentChat, onPlanWork }: {
  agents: TeamAgent[]
  projects: LocalProject[]
  squads: TeamSquad[]
  runs: TeamRun[]
  items: WorkItem[]
  workspace: Workspace
  onEdit: (agent: TeamAgent) => void
  onCopy: (agent: TeamAgent) => void
  onArchive: (agent: TeamAgent) => void
  launch: (agent: TeamAgent) => void
  onAdd: (projectId?: string) => void
  onInspect: (link: RunLink) => void
  onOpenSession: (link: SessionLink) => void
  onOpenWork: (id: string) => void
  onOpenAgentChat: (agent: TeamAgent) => void
  onPlanWork: (agent: TeamAgent) => void
}) {
  const [projectId, setProjectId] = useState('')
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const q = query.trim().toLocaleLowerCase()
  const filtered = agents.map((agent) => {
    const host = workspace.hosts.find((profile) => profile.id === agent.hostId)
    return { agent, host, project: agentProject(agent, projects, host) }
  }).filter(({ agent, host, project }) => (!!agent.archivedAt === showArchived && (!projectId || project?.id === projectId))
    && (!q || [agent.name, agent.role, agent.description, host?.name, project?.name].some((value) => value?.toLocaleLowerCase().includes(q))))
  const orderedRuns = [...runs].sort((a, b) => b.startedAt - a.startedAt)
  const pending = items.filter((item) => item.status === 'queued' || item.status === 'claimed')
  return <section className="team-workbench">
    <div className="team-toolbar">
      <label className="team-inline-field">项目<select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
        <option value="">所有项目</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      <div className="team-toolbar-actions">
        <label><input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} /> 已归档</label>
        <SearchField name="搜索智能体" value={query} onChange={setQuery} />
        <button className="button primary" type="button" onClick={() => onAdd(projectId || undefined)}><Plus size={15} /> 新建智能体</button>
      </div>
    </div>
    <div className="team-workbench-layout">
      <section aria-label="智能体配置">
        {filtered.length ? <div className="team-agent-grid">
          {filtered.map(({ agent, host, project }) => {
            const agentRuns = orderedRuns.filter((run) => run.agentId === agent.id)
            const activeCount = agentRuns.filter((run) => run.status === 'running').length
            const pendingCount = pending.filter((item) => workAgent(item, squads) === agent.id).length
            const recent = agentRuns.find((run) => run.sessionId)
            const link = recent ? runLink(recent, agents, items) : null
            const location = agent.directory || host?.cwd
            return <article className="team-agent-card" key={agent.id}>
              <header><AgentAvatar identity={agent.id} icon={agent.icon} size={32} /><div><h2>{agent.name}</h2>{agent.role && <p>{agent.role}</p>}</div>
                <EditButton label={'编辑 ' + agent.name} onClick={() => onEdit(agent)} />
              </header>
              {agent.description && <p className="team-agent-description">{agent.description}</p>}
              <div className="team-agent-details">
                <span title={location}><Server size={13} /> {runtimeName(host)}</span>
                {(project || location) && <span title={location}><FolderOpen size={13} /> {project?.name || location?.split(/[\\/]/).filter(Boolean).at(-1) || location}</span>}
                {agent.model && <span title="模型"><Layers3 size={13} /> {agent.model}</span>}
              </div>
              <div className="team-agent-state">
                <span className={'team-badge' + (activeCount ? ' active' : '')}>
                  <i aria-hidden="true" /> {agent.archivedAt ? '已归档' : activeCount ? activeCount + ' 正在运行' : '空闲'}
                </span>
                {!!pendingCount && <span className="team-badge pending">{pendingCount} 待处理</span>}
              </div>
              <footer>
                <button type="button" className="button secondary compact" onClick={() => onCopy(agent)}>以此创建</button>
                <button type="button" className="button secondary compact" onClick={() => onArchive(agent)}>{agent.archivedAt ? '恢复' : '归档'}</button>
                {link && <button className="button secondary compact" type="button" onClick={() => onInspect(link)}><Activity size={13} /> 最近运行</button>}
                <button className="button secondary compact" type="button" disabled={!host || !!agent.archivedAt} onClick={() => onOpenAgentChat(agent)}><MessageSquare size={13} /> 会话</button>
                <button className="button secondary compact" type="button" disabled={!host || !!agent.archivedAt} onClick={() => onPlanWork(agent)}><ListTodo size={13} /> 规划</button>
                <button className="button secondary compact" type="button" disabled={!host || !!agent.archivedAt} onClick={() => launch(agent)}><Play size={13} /> 启动</button>
              </footer>
            </article>
          })}
        </div> : <Empty icon={<Bot size={24} />}>{q || projectId ? '没有匹配的智能体' : '还没有智能体'}</Empty>}
      </section>
      <AgentQueue agents={agents} squads={squads} runs={orderedRuns} items={items}
        onOpenSession={onOpenSession} onOpenWork={onOpenWork} onInspect={onInspect} />
    </div>
  </section>
}

function AgentQueue({ agents, squads, runs, items, onOpenSession, onOpenWork, onInspect }: {
  agents: TeamAgent[]
  squads: TeamSquad[]
  runs: TeamRun[]
  items: WorkItem[]
  onOpenSession: (link: SessionLink) => void
  onOpenWork: (id: string) => void
  onInspect: (link: RunLink) => void
}) {
  const visible = items.filter((item) => item.assignee?.kind !== 'member' &&
    (item.status === 'running' || item.status === 'claimed' || item.status === 'queued' && (!!item.dispatchRequestedAt || !!item.assignee)))
  const active = visible.filter((item) => item.status === 'running')
  const pending = visible.filter((item) => item.status !== 'running')
    .sort((a, b) => (a.dispatchRequestedAt || a.createdAt) - (b.dispatchRequestedAt || b.createdAt))
  const standalone = runs.filter((run) => run.status === 'running' &&
    !active.some((item) => item.id === run.workId || item.runId === run.id))
  const agentName = (id?: string) => agents.find((agent) => agent.id === id)?.name || 'Codex'

  function taskRow(item: WorkItem) {
    const agentId = workAgent(item, squads)
    const hostId = item.sessionHostId || item.hostId || agents.find((agent) => agent.id === agentId)?.hostId
    const link = item.sessionId && hostId ? {
      id: item.id, workId: item.id, workNumber: item.number, hostId, sessionId: item.sessionId, title: item.title, directory: item.directory, running: item.status === 'running',
      turnId: item.attempts?.find((attempt) => attempt.id === item.runId)?.turnId,
    } : null
    const status = item.status === 'running' ? '运行中' : item.status === 'claimed' ? '已领取'
      : item.dispatchRequestedAt ? '等待启动' : '待领取'
    return <li key={item.id}>
      <button type="button" className="team-queue-title" onClick={() => onOpenWork(item.id)} title={item.title}>
        <strong>{item.title}</strong><small>{agentName(agentId)} · {status}</small>
      </button>
      {link && <button type="button" className="icon-button" title="查看运行" aria-label={'查看运行 ' + item.title}
        onClick={() => onInspect(link)}><Activity size={15} /></button>}
    </li>
  }

  return <aside className="team-queue" aria-label="智能体任务队列">
    <header><ListTodo size={17} /><h2>任务队列</h2></header>
    <section>
      <h3><i className="team-queue-dot active" aria-hidden="true" /> 运行中 <b>{active.length + standalone.length}</b></h3>
      {active.length + standalone.length > 0 ? <ul>
        {active.map(taskRow)}
        {standalone.map((run) => {
          const link = runLink(run, agents, items)
          const title = run.title || agentName(run.agentId)
          return <li key={run.id}>
            <button type="button" className="team-queue-title" disabled={!link} onClick={() => link && onInspect(link)} title={title}>
              <strong>{title}</strong><small>{run.sessionId ? agentName(run.agentId) : '正在建立 Codex 会话'}</small>
            </button>
            {link && <button type="button" className="icon-button" title="打开 Codex 会话" aria-label={'打开会话 ' + title}
              onClick={() => onOpenSession(link)}><ArrowUpRight size={15} /></button>}
          </li>
        })}
      </ul> : <p>当前没有运行</p>}
    </section>
    <section>
      <h3><i className="team-queue-dot pending" aria-hidden="true" /> 待处理 <b>{pending.length}</b></h3>
      {pending.length ? <ul>{pending.map(taskRow)}</ul> : <p>队列为空</p>}
    </section>
  </aside>
}

function RunMonitor({ link, hosts, close, onOpenSession, onOpenWork }: {
  link: RunLink
  hosts: HostProfile[]
  close: () => void
  onOpenSession: (link: SessionLink) => void
  onOpenWork: (id: string) => void
}) {
  const host = hosts.find((item) => item.id === link.hostId)
  const [showLog, setShowLog] = useState(false)
  const { agents, error, loading, refresh } = useNativeAgents(host && !showLog ? link.sessionId : undefined, host?.alias || undefined, link.running)
  if (showLog) return <RunInspector target={link} hosts={hosts} onClose={close}
    onOpenSession={(sessionId, hostId, directory) => onOpenSession({ sessionId, hostId, directory })} />
  return <Dialog title={link.title || 'Codex 运行'} onClose={close}>
    <div className="team-run-monitor">
      <div className="team-run-monitor-top">
        <span><Server size={14} /> {runtimeName(host)}</span>
        <button type="button" className="button secondary compact" onClick={() => setShowLog(true)}><Activity size={14} /> 本轮日志</button>
        <button type="button" className="button secondary compact" disabled={!host} onClick={() => onOpenSession(link)}>
          <MessageSquare size={14} /> 打开会话
        </button>
      </div>
      <header className="team-section-header">
        <h2>Codex 子代理</h2>
        {link.workId && <button type="button" className="button secondary compact" onClick={() => { close(); onOpenWork(link.workId!) }}>
          所属看板卡片 #{link.workNumber}
        </button>}
        <button type="button" className="icon-button" disabled={loading || !host} aria-label="刷新子代理" title="刷新子代理" onClick={refresh}>
          <RefreshCw size={14} className={loading ? 'team-spin' : undefined} />
        </button>
      </header>
      {error && <p className="team-error" role="alert"><CircleAlert size={15} /> {error}</p>}
      {agents.length ? <div className="team-list">
        {agents.map((agent) => <div className="team-native-agent" key={agent.id}>
          <div className="team-row">
            <AgentAvatar identity={agent.id} size={30} /><div className="team-row-title">
              <strong>{agent.name || '子代理 ' + agent.id.slice(0, 8)}</strong>{agent.model && <span>{agent.model}</span>}
            </div>
            <span className={'team-badge' + (agent.status === 'running' ? ' active' : agent.status === 'errored' ? ' error'
              : agent.status === 'completed' ? ' ok' : '')}>{nativeAgentStatus(agent.status)}</span>
            <button type="button" className="icon-button" title="打开子代理会话" aria-label={'打开子代理会话 ' + (agent.name || agent.id)}
              onClick={() => onOpenSession({ hostId: link.hostId, sessionId: agent.id, directory: link.directory, title: agent.name })}>
              <ArrowUpRight size={15} />
            </button>
          </div>
          {agent.output && <details className="team-native-output"><summary>查看输出</summary><pre>{agent.output}</pre></details>}
        </div>)}
      </div> : !error && <Empty icon={loading ? <LoaderCircle className="team-spin" size={22} /> : <Bot size={22} />}>
        {loading ? '正在读取 Codex 运行' : host ? '尚未观察到此会话启动子代理' : '执行环境已移除'}
      </Empty>}
    </div>
  </Dialog>
}

function SquadList({ squads, agents, items, onOpenWork, onEdit, onAdd, launch }: {
  squads: TeamSquad[]
  agents: TeamAgent[]
  items: WorkItem[]
  onOpenWork: TeamWorkspaceProps['onOpenWork']
  onEdit: (squad: TeamSquad) => void
  onAdd: () => void
  launch: (agent: TeamAgent, squad: TeamSquad) => void
}) {
  return <section className="team-section">
    <header className="team-section-header"><h2>小队</h2><button type="button" className="button secondary compact" onClick={onAdd}><Plus size={14} /> 新建小队</button></header>
    {squads.length ? <div className="team-list">
      {squads.map((squad) => {
        const lead = agents.find((agent) => agent.id === squad.leadId)
        const configured = squad.agentIds.map((id) => agents.find((agent) => agent.id === id)).filter((agent) => !!agent)
        const canDispatch = Boolean(lead && !lead.archivedAt && configured.some((agent) => !agent.archivedAt && agent.id !== lead.id && agent.hostId === lead.hostId))
        const assigned = items.filter((item) => item.assignee?.kind === 'squad' && item.assignee.id === squad.id &&
          item.status !== 'done' && item.status !== 'canceled')
        return <div className="team-row" key={squad.id}>
          <span className="team-avatar agent" aria-hidden="true"><GitBranch size={16} /></span>
          <div className="team-row-title"><strong>{squad.name}</strong>
            {squad.description && <span>{squad.description}</span>}
            <div className="team-squad-roles">
              {configured.map((agent) => <span className="team-badge" key={agent.id}><AgentAvatar identity={agent.id} icon={agent.icon} size={16} />{agent.id === squad.leadId ? '队长 · ' : ''}{agent.name}{agent.archivedAt ? '（已归档）' : ''}</span>)}
            </div>
            <details className="team-squad-preview"><summary>预览交接上下文</summary>
              {squad.instructions && <p>{squad.instructions}</p>}
              {configured.map((agent) => <p key={agent.id}>{[agent.name, squad.memberRoles?.[agent.id] || agent.role, agent.description].filter(Boolean).join(' · ')}</p>)}
            </details>
            {assigned.length > 0 && <details className="team-squad-preview"><summary>跟进任务（{assigned.length}）</summary>
              {assigned.map((item) => <button key={item.id} type="button" className="button secondary compact"
                onClick={() => onOpenWork(item.id)}>{item.title}<ArrowUpRight size={13} /></button>)}
            </details>}
            {!canDispatch && <small>{!lead || lead.archivedAt ? '请选择可用的队长。' : '添加与队长执行环境相同的活跃成员即可派工。'}</small>}
          </div>
          {lead && <button type="button" className="button secondary compact" disabled={!canDispatch} onClick={() => launch(lead, squad)}><Play size={13} /> 由队长启动</button>}
          <EditButton label={'编辑 ' + squad.name} onClick={() => onEdit(squad)} />
        </div>
      })}
    </div> : <Empty icon={<GitBranch size={22} />}>还没有小队</Empty>}
  </section>
}

function Skills({ hosts, projects, notify }: { hosts: HostProfile[]; projects: LocalProject[]; notify?: (message: string) => void }) {
  const [hostId, setHostId] = useState(hosts[0]?.id || '')
  const [projectId, setProjectId] = useState('')
  const [query, setQuery] = useState('')
  const [skills, setSkills] = useState<CodexSkill[]>([])
  const [recheck, setRecheck] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [preview, setPreview] = useState<{ name: string; path: string; text?: string; error?: string }>()
  const host = hosts.find((item) => item.id === hostId) || hosts[0]
  const scopeProjects = projects.filter((project) => project.hostId === host?.id)
  const cwd = scopeProjects.find((project) => project.id === projectId)?.directory || host?.cwd
  useEffect(() => { setPreview(undefined) }, [host?.id, cwd])
  useEffect(() => {
    if (!host) return
    let current = true
    setLoading(true)
    setError('')
    setSkills([])
    void pocket.listSkills({ host: host.alias || undefined, cwd }).then((items) => {
      if (current) setSkills(items)
    }, (failure) => {
      if (current) setError(errorText(failure))
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [host?.id, host?.alias, cwd, recheck])

  const match = query.trim().toLocaleLowerCase()
  const filtered = skills.filter((skill) => [skill.name, skill.description, skill.path]
    .some((value) => value?.toLocaleLowerCase().includes(match)))
  async function copy(path: string) {
    try { await pocket.copyText(path); notify?.('技能路径已复制。') }
    catch (failure) { setError(errorText(failure)) }
  }
  async function previewSkill(skill: CodexSkill) {
    const selected = { name: skill.name, path: skill.path }
    setPreview(selected)
    try {
      const result = await pocket.previewFile({ path: skill.path, cwd: cwd || '', host: host?.alias || undefined })
      setPreview((current) => current === selected ? { ...selected, text: result.text || '' } : current)
    } catch (failure) {
      setPreview((current) => current === selected ? { ...selected, error: errorText(failure) } : current)
    }
  }
  return <>
    <div className="team-toolbar">
      <div className="team-toolbar-actions team-field-pair">
        <label>执行环境<select value={host?.id || ''} onChange={(event) => { setHostId(event.target.value); setProjectId('') }}>
          {hosts.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
        </select></label>
        <label>项目<select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
          <option value="">执行环境默认目录</option>
          {scopeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
      </div>
      <div className="team-toolbar-actions">
        <SearchField name="搜索 Skills" value={query} onChange={setQuery} />
        <button className="button secondary" type="button" disabled={!host || loading} onClick={() => setRecheck((value) => value + 1)}><RefreshCw size={14} /> 刷新</button>
      </div>
    </div>
    {cwd && <p className="team-directory"><FolderOpen size={14} /> {cwd}</p>}
    {error && <p className="team-error" role="alert"><CircleAlert size={15} /> {error}</p>}
    {loading ? <p className="team-state" role="status"><LoaderCircle className="team-spin" size={16} /> 正在读取 Codex Skills</p> :
      filtered.length ? <div className="team-list">
        {filtered.map((skill, index) => <details className="team-skill" key={skill.path || skill.name + index}>
          <summary><ChevronRight size={14} /><span>{skill.name}</span>
            {skill.scope && <span className="team-badge">{scopeLabels[skill.scope] || skill.scope}</span>}
            {skill.enabled === false && <span className="team-badge">未启用</span>}
          </summary>
          <div>{skill.description && <p>{skill.description}</p>}
            {skill.path && <div className="team-skill-path"><code>{skill.path}</code>
              <button className="button secondary compact" type="button" onClick={() => void previewSkill(skill)}>预览</button>
              <button className="icon-button" aria-label={'复制 ' + skill.name + ' 路径'} title="复制路径" type="button" onClick={() => void copy(skill.path)}><Copy size={14} /></button>
            </div>}
          </div>
        </details>)}
      </div> : !error && <Empty icon={<Layers3 size={23} />}>{match ? '没有匹配的 Skill' : host ? 'Codex 未返回可用的 Skills' : '请先添加执行环境'}</Empty>}
    {preview && <Dialog title={preview.name} onClose={() => setPreview(undefined)}>
      <div className="team-skill-preview"><small>{preview.path}</small>
        {preview.error ? <p className="team-error" role="alert">{preview.error}</p> : preview.text === undefined
          ? <p role="status"><LoaderCircle size={15} className="team-spin" /> 正在读取 Skill</p> : <Markdown text={preview.text} />}
      </div>
    </Dialog>}
  </>
}

function Runtimes({ hosts, agents, onOpenHosts }: { hosts: HostProfile[]; agents: TeamAgent[]; onOpenHosts: () => void }) {
  const [checks, setChecks] = useState<Record<string, CodexStatus | 'running'>>({})
  const [lastOnline, setLastOnline] = useState<Record<string, number>>({})
  const [limits, setLimits] = useState<RuntimesQuota>()
  async function check(host: HostProfile) {
    setChecks((previous) => ({ ...previous, [host.id]: 'running' }))
    let result: CodexStatus
    try { result = await pocket.status({ host: host.alias || undefined }) }
    catch (failure) { result = { available: false, error: errorText(failure) } }
    if (result.available) setLastOnline((old) => ({ ...old, [host.id]: Date.now() }))
    setChecks((previous) => ({ ...previous, [host.id]: result }))
  }
  async function quota(host: HostProfile) {
    const loading = { name: host.name, loading: true }
    setLimits(loading)
    try {
      const result = await pocket.readRateLimits({ host: host.alias || undefined })
      setLimits((current) => current === loading ? { name: host.name, limits: result.limits } : current)
    } catch (error) {
      setLimits((current) => current === loading ? { name: host.name, error: errorText(error) } : current)
    }
  }
  return <section className="team-section">
    <header className="team-section-header">
      <h2>Codex 执行环境</h2>
      <div className="team-toolbar-actions">
        <button className="button secondary compact" type="button" disabled={!hosts.length || Object.values(checks).includes('running')}
          onClick={() => void Promise.all(hosts.map(check))}><RefreshCw size={14} /> 检查全部</button>
        <button className="button primary compact" type="button" onClick={onOpenHosts}><Settings2 size={14} /> 管理执行环境</button>
      </div>
    </header>
    {hosts.length ? <div className="team-list">
      {hosts.map((host) => {
        const result = checks[host.id]
        const attached = agents.filter((agent) => agent.hostId === host.id).length
        return <div className="team-runtime" key={host.id}>
          <div className="team-row">
            <span className="team-avatar agent" aria-hidden="true"><Server size={16} /></span>
            <div className="team-row-title"><strong>{host.name}</strong><span title={host.cwd}>{[host.alias ? 'SSH · ' + host.alias : '本机', host.cwd].filter(Boolean).join(' · ')}</span></div>
            <span className="team-badge">{attached} 位智能体</span>
            {result === 'running' ? <span className="team-badge"><LoaderCircle size={13} className="team-spin" /> 检查中</span> :
              <span className={'team-badge' + (result ? result.available ? ' ok' : ' error' : '')}>{result ? result.available ? '在线' : '离线或不可用' : '未检测'}</span>}
            <button type="button" className="button secondary compact" disabled={result === 'running'} onClick={() => void check(host)}>检测</button>
            <button type="button" className="button secondary compact" onClick={() => void quota(host)}>账户限额</button>
          </div>
          {result && result !== 'running' && (result.error || result.version || result.path) &&
            <div className={result.error ? 'team-runtime-note team-error' : 'team-runtime-note'} role={result.error ? 'alert' : 'status'}>
              {result.error || [result.version, result.mode === 'shared' ? '共享 Codex' : result.mode === 'isolated' ? '隔离执行' : result.mode, result.path].filter(Boolean).join(' · ')}
              {lastOnline[host.id] && <small> · 最近在线 {timeFormatter.format(lastOnline[host.id])}</small>}
            </div>}
        </div>
      })}
    </div> : <Empty icon={<Server size={23} />}>还没有执行环境</Empty>}
    {limits && <Dialog title={limits.name + ' · Codex 账户限额'} onClose={() => setLimits(undefined)}>
      <div className="team-skill-preview">{limits.loading ? <p role="status">正在读取限额…</p> : limits.error
        ? <p role="alert" className="team-error">{limits.error}</p> : limits.limits?.length
          ? limits.limits.map((entry) => <section className="team-quota" key={entry.id}><strong>{entry.name || entry.id}</strong>
            {[entry.primary, entry.secondary].map((window, index) => window && <RateWindow key={index} window={window} />)}
          </section>) : <p>此账户未返回限额数据。</p>}</div>
    </Dialog>}
  </section>
}

type RuntimesQuota = { name: string; loading?: boolean; error?: string; limits?: Awaited<ReturnType<typeof pocket.readRateLimits>>['limits'] }
function RateWindow({ window }: { window: CodexRateWindow }) {
  const minutes = window.windowDurationMins
  const reset = window.resetsAt ? timeFormatter.format(window.resetsAt < 1e12 ? window.resetsAt * 1000 : window.resetsAt) : ''
  return <div className="team-quota-window"><span>{minutes ? minutes >= 60 ? `${minutes / 60} 小时` : `${minutes} 分钟` : '时间窗口'}</span>
    <progress max={100} value={Math.min(100, Math.max(0, window.usedPercent))} aria-label="已用额度" />
    <span>{window.usedPercent.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%{reset && ' · ' + reset + ' 重置'}</span></div>
}

function duration(run: TeamRun) {
  if (!run.finishedAt || run.finishedAt < run.startedAt) return '—'
  const seconds = Math.round((run.finishedAt - run.startedAt) / 1000)
  return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒'
}

function Statistics({ runs, agents, hosts, projects, items, onInspect }: {
  runs: TeamRun[]; agents: TeamAgent[]; hosts: HostProfile[]; projects: LocalProject[]; items: WorkItem[]; onInspect: (link: RunLink) => void
}) {
  const [agentId, setAgentId] = useState('')
  const [projectId, setProjectId] = useState('')
  const indexed = new Map(runs.map((run) => [run.id, run]))
  for (const item of items) for (const attempt of item.attempts || []) {
    const existing = indexed.get(attempt.id)
    indexed.set(attempt.id, { id: attempt.id, agentId: attempt.agentId || existing?.agentId || '',
      workspaceId: item.workspaceId, hostId: attempt.hostId || existing?.hostId || item.hostId || '',
      ...existing, workId: item.id, projectId: existing?.projectId || item.projectId,
      title: item.title, sessionId: attempt.sessionId || existing?.sessionId, directory: attempt.directory || existing?.directory,
      turnId: attempt.turnId || existing?.turnId, status: attempt.status, usage: attempt.usage || existing?.usage,
      startedAt: attempt.startedAt, finishedAt: attempt.finishedAt || existing?.finishedAt, error: attempt.error || existing?.error })
  }
  const filtered = [...indexed.values()].filter((run) => (!agentId || run.agentId === agentId) &&
    (!projectId || run.projectId === projectId)).sort((a, b) => b.startedAt - a.startedAt)
  const measured = filtered.filter((run) => !!run.usage)
  const total = measured.reduce((sum, run) => sum + (run.usage?.totalTokens || 0), 0)
  const metrics = [
    ['总运行次数', filtered.length], ['运行中', filtered.filter((run) => run.status === 'running').length],
    ['成功', filtered.filter((run) => run.status === 'succeeded').length], ['已记录 Tokens', measured.length ? total : '—'],
  ] as const
  return <section className="team-section team-statistics">
    <header className="team-section-header"><h2>运行统计</h2><div className="team-toolbar-actions"><label className="team-inline-field">智能体
      <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
        <option value="">全部</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select>
    </label><label className="team-inline-field">项目<select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
      <option value="">全部</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
    </select></label></div></header>
    <div className="team-metrics">{metrics.map(([label, count]) => <div key={label}><span>{label}</span><strong>{count.toLocaleString('zh-CN')}</strong></div>)}</div>
    <header className="team-section-header"><h2>运行记录</h2>{filtered.length > 0 &&
      <small className="quiet">{measured.length} / {filtered.length} 次有原生用量</small>}</header>
    {filtered.length ? <div className="team-list team-runs">
      {filtered.map((run) => {
        const link = runLink(run, agents, items)
        const agent = agents.find((entry) => entry.id === run.agentId)
        return <details className="team-skill team-run" key={run.id}>
        <summary><ChevronRight size={14} /><span className="team-run-title"><AgentAvatar identity={run.agentId} icon={agent?.icon} size={17} />{link?.title || run.title || agent?.name || '已移除的智能体'}</span>
          <time dateTime={new Date(run.startedAt).toISOString()}>{timeFormatter.format(run.startedAt)}</time>
          <span className={'team-badge ' + (run.status === 'succeeded' ? 'ok' : run.status === 'failed' || run.status === 'interrupted' ? 'error' : '')}>{runLabels[run.status]}</span>
        </summary>
        <div><p>{runtimeName(hosts.find((host) => host.id === run.hostId))} · {duration(run)}</p>
          {run.usage && <p>{run.usage.totalTokens.toLocaleString('zh-CN')} tokens</p>}
          {link && <button className="button secondary compact" type="button" onClick={() => onInspect(link)}><Activity size={14} /> 查看运行</button>}
          {run.error && <p className="team-error"><CircleAlert size={14} /> {run.error}</p>}
        </div>
      </details>})}
    </div> : <Empty icon={<Activity size={23} />}>还没有运行记录</Empty>}
  </section>
}

function WorkspaceFields({ record }: { record?: LocalWorkspace }) {
  return <>
    <label>工作区名称<input name="name" defaultValue={record?.name} required maxLength={100} placeholder="例如：研究与开发" /></label>
    <label>描述<textarea name="description" defaultValue={record?.description} rows={2} /></label>
    <label>智能体上下文<textarea name="context" defaultValue={record?.context} rows={5} placeholder="提供给工作区智能体的项目背景和通用工作约定" /></label>
    <div className="team-form-grid">
      <label>标识（Slug）<input name="slug" defaultValue={record?.slug} readOnly={!!record} maxLength={80} placeholder="research" /></label>
      <label>任务编号前缀<input name="taskPrefix" defaultValue={record?.taskPrefix} maxLength={8} placeholder="RES" /></label>
    </div>
  </>
}

function AgentFields({ record, draft, hosts, projects, preferredHostId, preferredProjectId, fail }: {
  record?: TeamAgent
  draft: boolean
  hosts: HostProfile[]
  projects: LocalProject[]
  preferredHostId?: string
  preferredProjectId?: string
  fail: (message: string) => void
}) {
  const preferredProject = projects.find(({ id }) => id === preferredProjectId)
  const initialHost = hosts.find(({ id }) => id === (record?.hostId || preferredHostId || preferredProject?.hostId)) || hosts[0]
  const projectForHost = preferredProject?.hostId === initialHost?.id ? preferredProject : undefined
  const [identity] = useState(() => (!draft && record?.id) || crypto.randomUUID())
  const [hostId, setHostId] = useState(record?.hostId || initialHost?.id || '')
  const [directory, setDirectory] = useState(record?.directory || projectForHost?.directory || initialHost?.cwd || '')
  const [model, setModel] = useState(record?.model || '')
  const [effort, setEffort] = useState(record?.effort || '')
  const [tier, setTier] = useState(record?.tier || '')
  const [projectId, setProjectId] = useState(record ? record.projectId || '' : projectForHost?.id || '')
  const [models, setModels] = useState<CodexModel[]>([])
  const [modelError, setModelError] = useState('')
  const [modelRetry, setModelRetry] = useState(0)
  const [skills, setSkills] = useState<SkillReference[]>(record?.skills || [])
  const [skillCatalog, setSkillCatalog] = useState<CodexSkill[]>([])
  const host = hosts.find((profile) => profile.id === hostId)
  const hostProjects = projects.filter((project) => project.hostId === hostId)
  const selectedModel = models.find((item) => (item.model || item.id) === model) || models.find((item) => !model && item.isDefault)
  const efforts = [...new Set([effort, ...(selectedModel?.supportedReasoningEfforts || []).map((entry) => entry.reasoningEffort)].filter(Boolean))]
  const tiers = [...new Set([tier, ...(selectedModel?.serviceTiers || selectedModel?.supportedServiceTiers || [])
    .map((entry) => typeof entry === 'string' ? entry : entry.id)].filter(Boolean))]
  useEffect(() => {
    if (!host) return
    let current = true
    setModels([])
    setModelError('')
    void pocket.listModels({ host: host.alias || undefined }).then((result) => { if (current) setModels(result) }, (error) => { if (current) setModelError(errorText(error) || '模型列表暂不可用') })
    return () => { current = false }
  }, [host?.id, host?.alias, modelRetry])
  useEffect(() => {
    if (!host) return
    let current = true
    const timer = window.setTimeout(() => {
      void pocket.listSkills({ host: host.alias || undefined, cwd: directory || host.cwd })
        .then((result) => { if (current) setSkillCatalog(result) }, () => { if (current) setSkillCatalog([]) })
    }, 250)
    return () => { current = false; window.clearTimeout(timer) }
  }, [host?.id, host?.alias, directory])

  async function pickDirectory() {
    try { const path = await pocket.chooseDirectory(); if (path) setDirectory(path) }
    catch (failure) { fail(errorText(failure)) }
  }
  return <>
    <div className="team-form-grid">
      <label>名称<input name="name" defaultValue={record?.name} required maxLength={100} /></label>
      <label>角色<input name="role" defaultValue={record?.role} maxLength={100} placeholder="例如：研究工程师" /></label>
    </div>
    <input name="agentId" type="hidden" value={identity} />
    <AgentAvatarPicker identity={identity} initialIcon={record?.icon} randomizeInitial={draft || !record} />
    <label>说明<textarea name="description" defaultValue={record?.description} rows={2} /></label>
    <label>固定 Prompt<textarea name="instructions" defaultValue={record?.instructions} rows={5} maxLength={64000}
      placeholder="这个 Agent 长期负责什么，工作时要遵循哪些原则，完成后应交付什么？" />
      <small className="quiet">用于该 Agent 的会话、任务规划和执行。</small>
    </label>
    <div className="team-form-grid">
      <label>执行环境<select name="hostId" required value={hostId} onChange={(event) => {
        const id = event.target.value
        setHostId(id); setDirectory(hosts.find((profile) => profile.id === id)?.cwd || ''); setModel('')
        setProjectId(''); setEffort(''); setTier(''); setSkills([]); setSkillCatalog([])
      }}>
        {!host && <option value="">选择执行环境</option>}
        {hosts.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
      </select></label>
      <label>项目<select name="projectId" value={projectId}
        onChange={(event) => { setProjectId(event.target.value); setDirectory(hostProjects.find((project) => project.id === event.target.value)?.directory || host?.cwd || '') }}>
        <option value="">自选工作目录</option>
        {hostProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
    </div>
    <div className="team-path-field"><label>工作目录<input name="directory" list="team-agent-projects"
      value={directory} onChange={(event) => setDirectory(event.target.value)} placeholder={host?.cwd || '/path/to/project'} /></label>
      {host && !host.alias && <button type="button" className="button secondary compact" onClick={() => void pickDirectory()}><FolderOpen size={14} /> 选择</button>}
      <datalist id="team-agent-projects">{hostProjects.map((project) => <option key={project.id} value={project.directory}>{project.name}</option>)}</datalist>
    </div>
    <label>模型<select name="model" value={model} onChange={(event) => { setModel(event.target.value); setEffort(''); setTier('') }}>
      <option value="">Codex 默认模型</option>
      {model && !models.some((item) => (item.model || item.id) === model) && <option value={model}>{model}</option>}
      {models.map((item) => <option key={item.id} value={item.model || item.id}>{item.displayName || item.model || item.id}</option>)}
    </select></label>
    {modelError && <div className="team-form-grid"><p className="team-error" role="alert">无法获取模型列表。{modelError}</p>
      <button type="button" className="button secondary compact" onClick={() => setModelRetry((attempt) => attempt + 1)}>重试获取模型</button></div>}
    <div className="team-form-grid">
      <label>推理强度<select name="effort" value={effort} onChange={(event) => setEffort(event.target.value)}>
        <option value="">Codex 默认</option>{efforts.map((option) => <option key={option}>{option}</option>)}
      </select></label>
      <label>服务档位<select name="tier" value={tier} onChange={(event) => setTier(event.target.value)}>
        <option value="">Codex 默认</option>{tiers.map((option) => <option key={option}>{option}</option>)}
      </select></label>
    </div>
    <AgentEnvironment record={record} fail={fail} />
    <details className="team-agent-options"><summary>开场提示和常用 Skills</summary>
      {[1, 2, 3].map((slot) => <div key={slot} className="team-form-grid">
        <label>快捷名称<input name={'starter-label-' + slot} defaultValue={record?.starters?.[slot - 1]?.label} maxLength={80} /></label>
        <label>提示内容<input name={'starter-prompt-' + slot} defaultValue={record?.starters?.[slot - 1]?.prompt} maxLength={4000} /></label>
      </div>)}
      <fieldset className="team-checks"><legend>常用 Skills</legend>
        {[...new Map([...skillCatalog.filter((item) => item.enabled !== false), ...skills].map((item) => [item.path, item])).values()].map((item) => {
          const selected = skills.some((skill) => skill.path === item.path)
          return <label key={item.path}><input type="checkbox" checked={selected} disabled={!selected && skills.length >= 12}
            onChange={() => setSkills((old) => selected ? old.filter((skill) => skill.path !== item.path)
              : [...old, { name: item.name, path: item.path }])} /> {item.name}</label>
        })}
        {!skillCatalog.length && !skills.length && <p>此目录没有可用的 Skills。</p>}
        {skills.map((item) => <input key={item.path} type="hidden" name="agentSkill" value={JSON.stringify(item)} />)}
      </fieldset>
    </details>
  </>
}

function AgentEnvironment({ record, fail }: { record?: TeamAgent; fail: (message: string) => void }) {
  const [loaded, setLoaded] = useState(!record?.environmentNames?.length)
  const [revision, setRevision] = useState(record?.environmentRevision)
  const [entries, setEntries] = useState<{ id: string; name: string; value: string }[]>([])
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  async function unlock() {
    if (!record) return
    setBusy(true)
    try {
      const result = await pocket.readAgentEnvironment({ id: record.id, workspaceId: record.workspaceId })
      setEntries(result.entries.map((entry) => ({ ...entry, id: crypto.randomUUID() })))
      setRevision(result.revision)
      setLoaded(true)
    } catch (error) { fail(errorText(error)) }
    finally { setBusy(false) }
  }
  return <details className="team-agent-options"><summary>环境变量</summary>
    <p className="quiet">这些变量用于此智能体的 Codex 命令环境。</p>
    {!loaded ? <>
      <ul>{record?.environmentNames?.map((name) => <li key={name}>{name} · ••••••••</li>)}</ul>
      <button type="button" className="button secondary compact" disabled={busy} onClick={() => void unlock()}>读取变量值以编辑</button>
    </> : <>
      <input type="hidden" name="envRevision" value={revision || ''} />
      {entries.map((entry) => <div className="team-form-grid" key={entry.id}>
        <label>变量名<input name="envName" defaultValue={entry.name} required pattern="[A-Za-z_][A-Za-z0-9_]*" /></label>
        <label>值<input name="envValue" defaultValue={entry.value} type={visible ? 'text' : 'password'} autoComplete="off" />
          <button type="button" className="button text-button" onClick={() => setEntries((old) => old.filter(({ id }) => id !== entry.id))}>移除</button>
        </label>
      </div>)}
      <div className="team-toolbar-actions">
        <button type="button" className="button secondary compact" disabled={entries.length >= 32}
          onClick={() => setEntries((old) => [...old, { id: crypto.randomUUID(), name: '', value: '' }])}>添加变量</button>
        {!!entries.length && <button type="button" className="button secondary compact" onClick={() => setVisible(!visible)}>{visible ? '遮盖值' : '显示值'}</button>}
      </div>
    </>}
  </details>
}

function SquadFields({ record, agents }: { record?: TeamSquad; agents: TeamAgent[] }) {
  const [leadId, setLeadId] = useState(record?.leadId || '')
  const [memberIds, setMemberIds] = useState(() => record?.agentIds || [])
  return <>
    <label>小队名称<input name="name" defaultValue={record?.name} required maxLength={100} /></label>
    <label>说明<textarea name="description" defaultValue={record?.description} rows={2} /></label>
    <label>小队指令<textarea name="instructions" defaultValue={record?.instructions} rows={4}
      placeholder="小队共同使用的工作约定和交接要求" /></label>
    <label>队长<select name="leadId" value={leadId} required onChange={(event) => {
      setLeadId(event.target.value)
      setMemberIds((ids) => [...new Set([...ids, event.target.value].filter(Boolean))])
    }}>
      <option value="">选择智能体</option>{agents.filter((agent) => !agent.archivedAt || agent.id === leadId).map((agent) => <option key={agent.id} value={agent.id}>{agent.name}{agent.archivedAt ? '（已归档）' : ''}</option>)}
    </select></label>
    <label><input type="checkbox" name="directHandoff" defaultChecked={record?.directHandoff} /> 允许成员直接接力</label>
    <fieldset className="team-checks"><legend>小队智能体</legend>
      {agents.length ? agents.map((agent) => <div key={agent.id}><label><input type="checkbox" name="agentIds" value={agent.id}
        checked={agent.id === leadId || memberIds.includes(agent.id)} disabled={agent.id === leadId || (!!agent.archivedAt && !memberIds.includes(agent.id))}
        onChange={(event) => setMemberIds((ids) => event.target.checked ? [...ids, agent.id] : ids.filter((id) => id !== agent.id))} />
        {' '}{agent.name}{agent.id === leadId ? '（队长）' : agent.archivedAt ? '（已归档）' : ''}</label><input name={'role-' + agent.id} placeholder="小队职责" aria-label={agent.name + '的小队职责'} defaultValue={record?.memberRoles?.[agent.id]} /></div>) : <p>先在智能体页面创建配置。</p>}
    </fieldset>
  </>
}

export function TeamWorkspace({
  team, workspace, work, workspaceId, view, onSelectWorkspace, onLaunchAgent, onOpenSession, onOpenWork,
  onOpenAgentChat, onOpenHosts, onTeamChange, notify, onPlanWork, preferredHostId, setupAgent, onAgentSetupOpened, onPlannerAgentSaved,
}: TeamWorkspaceProps) {
  const active = team.workspaces.find((item) => item.id === workspaceId) ?? team.workspaces[0]
  const id = active?.id || workspaceId
  const lists = useMemo(() => ({
    agents: team.agents.filter((agent) => agent.workspaceId === id),
    squads: team.squads.filter((squad) => squad.workspaceId === id),
    projects: team.projects.filter((project) => project.workspaceId === id),
    runs: team.runs.filter((run) => run.workspaceId === id),
    items: work.items.filter((item) => item.workspaceId === id),
  }), [team, work, id])
  const [tab, setTab] = useState<TeamTab>('agents')
  const [editor, setEditor] = useState<Editor>()
  const [showCodexConnector, setShowCodexConnector] = useState(false)
  const [agentDefaults, setAgentDefaults] = useState<TeamWorkspaceProps['setupAgent']>()
  const [inspected, setInspected] = useState<RunLink>()
  const [saving, setSaving] = useState(false)
  const [launchPrompt, setLaunchPrompt] = useState('')
  const [failure, setFailure] = useState('')
  const [generalError, setGeneralError] = useState('')

  useEffect(() => { setEditor(undefined); setInspected(undefined); setFailure(''); setGeneralError('') }, [id, view])
  useEffect(() => {
    if (!setupAgent || view !== 'team') return
    setTab('agents')
    setAgentDefaults(setupAgent)
    setEditor({ type: 'edit', kind: 'agent', draft: !!setupAgent.draft, record: setupAgent.draft as TeamAgent | undefined })
    onAgentSetupOpened()
  }, [setupAgent, view, onAgentSetupOpened])

  function begin(next: Editor) { setAgentDefaults(undefined); setFailure(''); setEditor(next) }
  function close() { if (!saving) setEditor(undefined) }
  function launch(agent: TeamAgent, squad?: TeamSquad) { setLaunchPrompt(''); begin({ type: 'launch', agent, squad }) }

  async function save(kind: RecordKind, values: FormData, record?: Entity) {
    const nextId = record?.id || (kind === 'agent' ? field(values, 'agentId') : crypto.randomUUID())
    const common = { id: nextId, name: field(values, 'name') }
    const description = field(values, 'description')
    let next: Entity & { environment?: { name: string; value: string }[] }
    if (kind === 'workspace') {
      const generatedSlug = common.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      next = { ...common, description, context: field(values, 'context'),
        slug: field(values, 'slug') || generatedSlug || 'workspace-' + nextId.slice(0, 7),
        taskPrefix: field(values, 'taskPrefix') || 'TASK' }
    } else if (kind === 'agent') {
      const hostId = field(values, 'hostId')
      const host = workspace.hosts.find((profile) => profile.id === hostId)
      if (!host) throw new Error('请选择 Codex 执行环境。')
      const starters = [1, 2, 3].map((slot) => ({ label: field(values, 'starter-label-' + slot), prompt: field(values, 'starter-prompt-' + slot) }))
      const incomplete = starters.findIndex(({ label, prompt }) => Boolean(label) !== Boolean(prompt))
      if (incomplete !== -1) throw new Error('请补全第 ' + (incomplete + 1) + ' 条开场提示的' + (starters[incomplete].label ? '提示内容' : '快捷名称') + '。')
      next = { ...common, workspaceId: id, description, icon: field(values, 'icon'), role: field(values, 'role'), instructions: field(values, 'instructions'), hostId,
        directory: field(values, 'directory') || host.cwd,
        projectId: field(values, 'projectId') || undefined, ownerId: (record as TeamAgent | undefined)?.ownerId, model: field(values, 'model') || undefined,
        effort: field(values, 'effort') || undefined, tier: field(values, 'tier') || undefined,
        starters: starters.filter((entry) => entry.label),
        ...(values.has('envRevision') ? { environmentRevision: field(values, 'envRevision') || undefined,
          environment: values.getAll('envName').flatMap((name, index) => String(name).trim()
            ? [{ name: String(name).trim(), value: String(values.getAll('envValue')[index] || '') }] : []) } : {}),
        skills: values.getAll('agentSkill').map((entry) => JSON.parse(String(entry)) as SkillReference) }
    } else {
      const leadId = field(values, 'leadId')
      next = { ...common, workspaceId: id, description, leadId, instructions: field(values, 'instructions'),
        agentIds: [...new Set([leadId, ...values.getAll('agentIds').map(String)].filter(Boolean))],
        directHandoff: values.has('directHandoff'),
        memberRoles: Object.fromEntries(lists.agents.map((agent) => [agent.id, field(values, 'role-' + agent.id)])) }
    }
    const data = await pocket.saveTeamRecord({ kind, record: next })
    onTeamChange?.(data)
    if (kind === 'workspace' && !record) onSelectWorkspace(nextId)
    if (kind === 'agent' && !record && agentDefaults) {
      const savedAgent = data.agents.find((agent) => agent.id === nextId)
      if (savedAgent) onPlannerAgentSaved(savedAgent)
    }
    notify?.(names[kind] + '已保存。')
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!active || saving) return
    setSaving(true); setGeneralError('')
    try { await save('workspace', new FormData(event.currentTarget), active) }
    catch (error) { setGeneralError(errorText(error)) }
    finally { setSaving(false) }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editor || saving) return
    const values = new FormData(event.currentTarget)
    setSaving(true); setFailure('')
    try {
      if (editor.type === 'launch') {
        const prompt = field(values, 'prompt')
        if (!prompt) { setFailure('请输入要执行的任务。'); return }
        await onLaunchAgent(editor.agent, prompt, editor.squad?.id)
      } else if (editor.type === 'remove') {
        const data = await pocket.removeTeamRecord({ kind: editor.kind, id: editor.record.id })
        onTeamChange?.(data)
        notify?.(names[editor.kind] + '已删除。')
      } else {
        await save(editor.kind, values, editor.draft ? undefined : editor.record)
      }
      setEditor(undefined)
    } catch (error) { setFailure(errorText(error)) }
    finally { setSaving(false) }
  }

  const editorTitle = editor?.type === 'launch' ? '启动 ' + (editor.squad?.name || editor.agent.name)
    : editor?.type === 'remove' ? '删除' + names[editor.kind] : editor ? (editor.record && !editor.draft ? '编辑' : '新建') + names[editor.kind] : ''
  const editable = editor?.type === 'edit'
  const remove = editable && !editor.draft && editor.record
  const inspectedRun = inspected && lists.runs.find((run) => run.id === inspected.id)
  const inspectedWork = inspected && lists.items.find((item) => item.id === inspected.id)
  const inspectedAttempt = inspectedWork?.attempts?.find((entry) => entry.id === inspectedWork.runId)
  const observed = inspected && { ...inspected,
    running: inspectedRun ? inspectedRun.status === 'running' : inspectedWork ? inspectedWork.status === 'running' : inspected.running,
    turnId: inspectedRun?.turnId || inspectedAttempt?.turnId || inspected.turnId,
    summary: inspectedAttempt?.summary || inspected.summary, usage: inspectedRun?.usage || inspectedAttempt?.usage || inspected.usage }

  return <section className="team-workspace" aria-label={view === 'team' ? '智能体工作台' : '工作区设置'}>
    <header className="team-header">
      <div><h1>{view === 'team' ? '智能体工作台' : '工作区设置'}</h1>{active && <p>{active.name}</p>}</div>
      {view === 'workspace' && <div className="team-header-actions">
        <button className="button secondary" type="button" onClick={() => setShowCodexConnector(true)}>Codex CLI 接入</button>
        <button className="button secondary" type="button" onClick={() => begin({ type: 'edit', kind: 'workspace' })}><Plus size={15} /> 新建工作区</button>
      </div>}
    </header>
    {view === 'workspace' && showCodexConnector && <CodexConnectionPanel key={id} workspaceId={id} hosts={workspace.hosts} close={() => setShowCodexConnector(false)} />}
    {view === 'team' && <nav className="team-tabs" aria-label="工作台页面">
      {teamTabs.map(([value, label]) => <button type="button" key={value} aria-current={tab === value ? 'page' : undefined}
        onClick={() => setTab(value)}>{label}</button>)}
    </nav>}
    <div className="team-content" key={id}>
      {view === 'team' && tab === 'agents' && <AgentList {...lists} workspace={workspace}
        onEdit={(record) => begin({ type: 'edit', kind: 'agent', record })}
        onCopy={(agent) => begin({ type: 'edit', kind: 'agent', draft: true, record: { ...agent, name: agent.name + ' 副本', environmentNames: undefined, environmentRevision: undefined } })}
        onArchive={(agent) => void pocket.archiveAgent({ id: agent.id, archived: !agent.archivedAt })
          .then((data) => onTeamChange?.(data)).catch((error) => notify?.(errorText(error)))}
        launch={launch} onAdd={(projectId) => begin({ type: 'edit', kind: 'agent', projectId })}
        onInspect={setInspected} onOpenSession={onOpenSession} onOpenWork={onOpenWork} onOpenAgentChat={onOpenAgentChat} onPlanWork={onPlanWork} />}
      {view === 'team' && tab === 'squads' && <SquadList {...lists} onOpenWork={onOpenWork}
        onEdit={(record) => begin({ type: 'edit', kind: 'squad', record })} launch={launch} onAdd={() => begin({ type: 'edit', kind: 'squad' })} />}
      {view === 'team' && tab === 'skills' && <Skills hosts={workspace.hosts} projects={lists.projects} notify={notify} />}
      {view === 'team' && tab === 'runtimes' && <Runtimes hosts={workspace.hosts} agents={lists.agents} onOpenHosts={onOpenHosts} />}
      {view === 'team' && tab === 'ssh-board' && <SshBoardQueue workspaceId={id} items={lists.items} hosts={workspace.hosts} onWork={onOpenWork} />}
      {view === 'team' && tab === 'operations' && <TeamOperations {...lists} hosts={workspace.hosts} onWork={onOpenWork} onSession={onOpenSession} />}
      {view === 'team' && tab === 'stats' && <Statistics hosts={workspace.hosts} {...lists} onInspect={setInspected} />}
      {view === 'workspace' && (active ? <form className="form-stack team-general" onSubmit={(event) => void saveSettings(event)}>
        <WorkspaceFields key={JSON.stringify(active)} record={active} />
        {generalError && <p className="team-error" role="alert"><CircleAlert size={15} /> {generalError}</p>}
        <div className="team-form-footer">
          <button type="submit" className="button primary" disabled={saving}>{saving ? '正在保存' : '保存设置'}</button>
        </div>
      </form> : <Empty icon={<Settings2 size={23} />}>请新建一个工作区</Empty>)}
    </div>
    {observed && <RunMonitor link={observed} hosts={workspace.hosts} close={() => setInspected(undefined)} onOpenSession={onOpenSession} onOpenWork={onOpenWork} />}
    {editor && <Dialog title={editorTitle} onClose={close}>
      <form className="form-stack team-editor" onSubmit={(event) => void submit(event)}>
        {editor.type === 'launch' && <>
          <p>{[editor.squad ? '队长 ' + editor.agent.name : editor.agent.role, runtimeName(workspace.hosts.find((host) => host.id === editor.agent.hostId)), editor.agent.directory].filter(Boolean).join(' · ')}</p>
          <label>任务<textarea name="prompt" value={launchPrompt} onChange={(event) => setLaunchPrompt(event.target.value)}
            autoFocus required rows={6} placeholder="描述要交给 Codex 的任务" /></label>
          {!!editor.agent.starters?.length && <div className="team-toolbar-actions" role="group" aria-label="开场提示">
            {editor.agent.starters.map(({ label, prompt }, index) => <button key={index} type="button" className="button secondary compact"
              onClick={() => setLaunchPrompt((text) => [text, prompt].filter(Boolean).join('\n\n'))}>{label}</button>)}
          </div>}
        </>}
        {editor.type === 'remove' && <p>确定删除「{editor.record.name}」{names[editor.kind]}？</p>}
        {editable && editor.kind === 'workspace' && <WorkspaceFields record={editor.record as LocalWorkspace | undefined} />}
        {editable && editor.kind === 'agent' && <AgentFields record={editor.record as TeamAgent | undefined} draft={!!editor.draft}
          hosts={workspace.hosts} projects={lists.projects} preferredHostId={agentDefaults?.hostId || (!editor.projectId ? preferredHostId : undefined)}
          preferredProjectId={agentDefaults?.projectId || editor.projectId} fail={setFailure} />}
        {editable && editor.kind === 'squad' && <SquadFields record={editor.record as TeamSquad | undefined} agents={lists.agents} />}
        {failure && <p className="team-error" role="alert"><CircleAlert size={15} /> {failure}</p>}
        <div className="team-form-footer">
          {remove && <button type="button" className="button text-button push-left" disabled={saving}
            onClick={() => { if (editor.record) begin({ type: 'remove', kind: editor.kind, record: editor.record }) }}>删除</button>}
          <button type="button" className="button secondary" disabled={saving} onClick={close}>取消</button>
          <button type="submit" className={'button ' + (editor.type === 'remove' ? 'danger' : 'primary')} disabled={saving}>
            {saving && <LoaderCircle size={14} className="team-spin" />}
            {editor.type === 'launch' ? '启动 Codex' : editor.type === 'remove' ? '删除' : '保存'}
          </button>
        </div>
      </form>
    </Dialog>}
  </section>
}

export default TeamWorkspace
