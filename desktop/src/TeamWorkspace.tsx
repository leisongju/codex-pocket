import {
  Activity, Bot, ChevronRight, CircleAlert, Copy, FolderOpen,
  GitBranch, Layers3, LoaderCircle, Pencil, Play, Plus, RefreshCw, Search, Server, Settings2, Users,
} from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { Dialog, errorText } from './components'
import { pocket } from './desktop'
import type {
  CodexModel, CodexSkill, CodexStatus, HostProfile, LocalProject, LocalWorkspace,
  TeamAgent, TeamData, TeamMember, TeamRun, TeamSquad, Workspace,
} from './desktop'
import './TeamWorkspace.css'

type Entity = TeamAgent | TeamSquad | TeamMember | LocalWorkspace
type RecordKind = 'agent' | 'squad' | 'member' | 'workspace'
type TeamTab = 'agents' | 'people' | 'skills' | 'runtimes' | 'stats'
type SettingsTab = 'general' | 'members'
type Editor =
  | { type: 'edit'; kind: RecordKind; record?: Entity }
  | { type: 'remove'; kind: RecordKind; record: Entity }
  | { type: 'launch'; agent: TeamAgent; squad?: TeamSquad }

export interface TeamWorkspaceProps {
  team: TeamData
  workspace: Workspace
  workspaceId: string
  view: 'team' | 'workspace'
  onSelectWorkspace: (id: string) => void
  onLaunchAgent: (agent: TeamAgent, prompt: string, squadId?: string) => Promise<void>
  onOpenHosts: () => void
  onTeamChange?: (data: TeamData) => void
  notify?: (message: string) => void
}

const teamTabs = [
  ['agents', '智能体'], ['people', '小队与成员'], ['skills', 'Skills'], ['runtimes', '运行时'], ['stats', '统计'],
] as const
const settingsTabs = [['general', '常规'], ['members', '成员']] as const
const names: Record<RecordKind, string> = { agent: '智能体', squad: '小队', member: '成员', workspace: '工作区' }
const roles: Record<TeamMember['role'], string> = { owner: '所有者', admin: '管理员', member: '成员' }
const runLabels: Record<TeamRun['status'], string> = { running: '运行中', succeeded: '成功', failed: '失败', canceled: '已取消', interrupted: '已中断' }
const scopeLabels: Record<string, string> = {
  user: '用户', repo: '项目', project: '项目', system: '系统', admin: '管理配置', builtin: '内置',
}
const timeFormatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

const field = (values: FormData, key: string) => String(values.get(key) ?? '').trim()
const runtimeName = (profile?: HostProfile) => profile?.name || '执行环境已移除'

function Avatar({ name, agent = false }: { name: string; agent?: boolean }) {
  const mark = Array.from(name.trim()).slice(0, 2).join('').toUpperCase()
  return <span className={'team-avatar' + (agent ? ' agent' : '')} aria-hidden="true">{agent ? <Bot size={17} /> : mark || <Users size={15} />}</span>
}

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

function AgentList({ agents, members, workspace, viewerId, onEdit, launch, onAdd }: {
  agents: TeamAgent[]
  members: TeamMember[]
  workspace: Workspace
  viewerId?: string
  onEdit: (agent: TeamAgent) => void
  launch: (agent: TeamAgent) => void
  onAdd: () => void
}) {
  const [filter, setFilter] = useState<'all' | 'mine'>('all')
  const [query, setQuery] = useState('')
  const q = query.trim().toLocaleLowerCase()
  const filtered = agents.filter((agent) => (filter === 'all' || (agent.ownerId || viewerId) === viewerId)
    && (!q || [agent.name, agent.role, agent.description].some((value) => value.toLocaleLowerCase().includes(q))))
  return <>
    <div className="team-toolbar">
      <div className="team-segmented" aria-label="智能体筛选">
        <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部</button>
        <button type="button" aria-pressed={filter === 'mine'} onClick={() => setFilter('mine')}>我的智能体</button>
      </div>
      <div className="team-toolbar-actions">
        <SearchField name="搜索智能体" value={query} onChange={setQuery} />
        <button className="button primary" type="button" onClick={onAdd}><Plus size={15} /> 新建智能体</button>
      </div>
    </div>
    {filtered.length ? <div className="team-agent-grid">
      {filtered.map((agent) => {
        const host = workspace.hosts.find((profile) => profile.id === agent.hostId)
        const owner = members.find((member) => member.id === (agent.ownerId || viewerId))
        return <article className="team-agent-card" key={agent.id}>
          <header><Avatar name={agent.name} agent /><div><h2>{agent.name}</h2>{agent.role && <p>{agent.role}</p>}</div>
            <EditButton label={'编辑 ' + agent.name} onClick={() => onEdit(agent)} />
          </header>
          {agent.description && <p className="team-agent-description">{agent.description}</p>}
          <div className="team-agent-details">
            <span title={agent.directory || host?.cwd}><Server size={13} /> {runtimeName(host)}</span>
            {owner && <span title="负责人"><Users size={13} /> {owner.name}</span>}
            {agent.model && <span title="模型"><Layers3 size={13} /> {agent.model}</span>}
          </div>
          <footer><button className="button secondary compact" type="button" disabled={!host} onClick={() => launch(agent)}>
            <Play size={13} /> 启动
          </button></footer>
        </article>
      })}
    </div> : <Empty icon={<Bot size={24} />}>{q ? '没有匹配的智能体' : filter === 'mine' ? '还没有分配给你的智能体' : '还没有智能体'}</Empty>}
  </>
}

function MemberList({ members, onEdit, onAdd }: {
  members: TeamMember[]
  onEdit: (member: TeamMember) => void
  onAdd: () => void
}) {
  return <section className="team-section">
    <header className="team-section-header"><h2>成员</h2><button type="button" className="button secondary compact" onClick={onAdd}><Plus size={14} /> 添加成员</button></header>
    {members.length ? <div className="team-list">
      {members.map((member) => <div className="team-row" key={member.id}>
        <Avatar name={member.name} />
        <div className="team-row-title"><strong>{member.name}</strong>{member.email && <span>{member.email}</span>}</div>
        <span className={'team-badge' + (member.role === 'owner' ? ' emphasis' : '')}>{roles[member.role]}</span>
        <EditButton label={'编辑 ' + member.name} onClick={() => onEdit(member)} />
      </div>)}
    </div> : <Empty icon={<Users size={22} />}>还没有成员</Empty>}
  </section>
}

function SquadList({ squads, agents, onEdit, onAdd, launch }: {
  squads: TeamSquad[]
  agents: TeamAgent[]
  onEdit: (squad: TeamSquad) => void
  onAdd: () => void
  launch: (agent: TeamAgent, squad: TeamSquad) => void
}) {
  return <section className="team-section">
    <header className="team-section-header"><h2>小队</h2><button type="button" className="button secondary compact" onClick={onAdd}><Plus size={14} /> 新建小队</button></header>
    {squads.length ? <div className="team-list">
      {squads.map((squad) => {
        const lead = agents.find((agent) => agent.id === squad.leadId)
        const members = squad.agentIds.filter((id) => agents.some((agent) => agent.id === id))
        return <div className="team-row" key={squad.id}>
          <span className="team-avatar agent" aria-hidden="true"><GitBranch size={16} /></span>
          <div className="team-row-title"><strong>{squad.name}</strong><span>{[lead?.name ? '队长 ' + lead.name : '', squad.description].filter(Boolean).join(' · ')}</span></div>
          <span className="team-badge">{members.length} 位智能体</span>
          {lead && <button type="button" className="button secondary compact" onClick={() => launch(lead, squad)}><Play size={13} /> 由队长启动</button>}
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
  const host = hosts.find((item) => item.id === hostId) || hosts[0]
  const scopeProjects = projects.filter((project) => project.hostId === host?.id)
  const cwd = scopeProjects.find((project) => project.id === projectId)?.directory || host?.cwd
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
    try { await navigator.clipboard.writeText(path); notify?.('技能路径已复制。') }
    catch (failure) { setError(errorText(failure)) }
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
              <button className="icon-button" aria-label={'复制 ' + skill.name + ' 路径'} title="复制路径" type="button" onClick={() => void copy(skill.path)}><Copy size={14} /></button>
            </div>}
          </div>
        </details>)}
      </div> : !error && <Empty icon={<Layers3 size={23} />}>{match ? '没有匹配的 Skill' : host ? 'Codex 未返回可用的 Skills' : '请先添加执行环境'}</Empty>}
  </>
}

function Runtimes({ hosts, agents, onOpenHosts }: { hosts: HostProfile[]; agents: TeamAgent[]; onOpenHosts: () => void }) {
  const [checks, setChecks] = useState<Record<string, CodexStatus | 'running'>>({})
  async function check(host: HostProfile) {
    setChecks((previous) => ({ ...previous, [host.id]: 'running' }))
    let result: CodexStatus
    try { result = await pocket.status({ host: host.alias || undefined }) }
    catch (failure) { result = { available: false, error: errorText(failure) } }
    setChecks((previous) => ({ ...previous, [host.id]: result }))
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
              <span className={'team-badge' + (result ? result.available ? ' ok' : ' error' : '')}>{result ? result.available ? '可用' : '无法连接' : '未检测'}</span>}
            <button type="button" className="button secondary compact" disabled={result === 'running'} onClick={() => void check(host)}>检测</button>
          </div>
          {result && result !== 'running' && (result.error || result.version || result.path) &&
            <div className={result.error ? 'team-runtime-note team-error' : 'team-runtime-note'} role={result.error ? 'alert' : 'status'}>
              {result.error || [result.version, result.mode, result.path].filter(Boolean).join(' · ')}
            </div>}
        </div>
      })}
    </div> : <Empty icon={<Server size={23} />}>还没有执行环境</Empty>}
  </section>
}

function duration(run: TeamRun) {
  if (!run.finishedAt || run.finishedAt < run.startedAt) return '—'
  const seconds = Math.round((run.finishedAt - run.startedAt) / 1000)
  return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒'
}

function Statistics({ runs, agents, hosts }: { runs: TeamRun[]; agents: TeamAgent[]; hosts: HostProfile[] }) {
  const [agentId, setAgentId] = useState('')
  const filtered = runs.filter((run) => !agentId || run.agentId === agentId).sort((a, b) => b.startedAt - a.startedAt)
  const metrics = [
    ['总运行次数', filtered.length], ['运行中', filtered.filter((run) => run.status === 'running').length],
    ['成功', filtered.filter((run) => run.status === 'succeeded').length], ['失败', filtered.filter((run) => run.status === 'failed').length],
  ] as const
  return <section className="team-section team-statistics">
    <header className="team-section-header"><h2>运行统计</h2><label className="team-inline-field">智能体
      <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
        <option value="">全部</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select>
    </label></header>
    <div className="team-metrics">{metrics.map(([label, count]) => <div key={label}><span>{label}</span><strong>{count.toLocaleString('zh-CN')}</strong></div>)}</div>
    <header className="team-section-header"><h2>运行记录</h2></header>
    {filtered.length ? <div className="team-list team-runs">
      {filtered.map((run) => <details className="team-skill team-run" key={run.id}>
        <summary><ChevronRight size={14} /><span>{agents.find((agent) => agent.id === run.agentId)?.name || '已移除的智能体'}</span>
          <time dateTime={new Date(run.startedAt).toISOString()}>{timeFormatter.format(run.startedAt)}</time>
          <span className={'team-badge ' + (run.status === 'succeeded' ? 'ok' : run.status === 'failed' || run.status === 'interrupted' ? 'error' : '')}>{runLabels[run.status]}</span>
        </summary>
        <div><p>{runtimeName(hosts.find((host) => host.id === run.hostId))} · {duration(run)}</p>
          {run.sessionId && <div className="team-skill-path"><code>{run.sessionId}</code></div>}
          {run.error && <p className="team-error"><CircleAlert size={14} /> {run.error}</p>}
        </div>
      </details>)}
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

function AgentFields({ record, hosts, members, projects, viewerId, fail }: {
  record?: TeamAgent
  hosts: HostProfile[]
  members: TeamMember[]
  projects: LocalProject[]
  viewerId?: string
  fail: (message: string) => void
}) {
  const [hostId, setHostId] = useState(record?.hostId || hosts[0]?.id || '')
  const [directory, setDirectory] = useState(record?.directory || hosts.find((host) => host.id === (record?.hostId || hosts[0]?.id))?.cwd || '')
  const [model, setModel] = useState(record?.model || '')
  const [models, setModels] = useState<CodexModel[]>([])
  const host = hosts.find((profile) => profile.id === hostId)
  const otherProjects = projects.filter((project) => project.hostId === hostId && project.directory !== directory)
  useEffect(() => {
    if (!host) return
    let current = true
    setModels([])
    void pocket.listModels({ host: host.alias || undefined }).then((result) => { if (current) setModels(result) }, () => {})
    return () => { current = false }
  }, [host?.id, host?.alias])

  async function pickDirectory() {
    try { const path = await pocket.chooseDirectory(); if (path) setDirectory(path) }
    catch (failure) { fail(errorText(failure)) }
  }
  return <>
    <div className="team-form-grid">
      <label>名称<input name="name" defaultValue={record?.name} required maxLength={100} /></label>
      <label>角色<input name="role" defaultValue={record?.role} maxLength={100} placeholder="例如：研究工程师" /></label>
    </div>
    <label>说明<textarea name="description" defaultValue={record?.description} rows={2} /></label>
    <label>工作指令<textarea name="instructions" defaultValue={record?.instructions} rows={4} placeholder="Codex 在执行这个角色的任务时应遵循的要求" /></label>
    <div className="team-form-grid">
      <label>执行环境<select name="hostId" required value={hostId} onChange={(event) => {
        const id = event.target.value
        setHostId(id); setDirectory(hosts.find((profile) => profile.id === id)?.cwd || ''); setModel('')
      }}>
        {!host && <option value="">选择执行环境</option>}
        {hosts.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
      </select></label>
      <label>负责人<select name="ownerId" defaultValue={record?.ownerId || viewerId || ''}>
        {!viewerId && <option value="">未指定</option>}
        {members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
      </select></label>
    </div>
    <div className="team-path-field"><label>工作目录<input name="directory" list="team-agent-projects"
      value={directory} onChange={(event) => setDirectory(event.target.value)} placeholder={host?.cwd || '/path/to/project'} /></label>
      {host && !host.alias && <button type="button" className="button secondary compact" onClick={() => void pickDirectory()}><FolderOpen size={14} /> 选择</button>}
      <datalist id="team-agent-projects">{otherProjects.map((project) => <option key={project.id} value={project.directory}>{project.name}</option>)}</datalist>
    </div>
    <label>模型<select name="model" value={model} onChange={(event) => setModel(event.target.value)}>
      <option value="">Codex 默认模型</option>
      {model && !models.some((item) => (item.model || item.id) === model) && <option value={model}>{model}</option>}
      {models.map((item) => <option key={item.id} value={item.model || item.id}>{item.displayName || item.model || item.id}</option>)}
    </select></label>
  </>
}

function SquadFields({ record, agents }: { record?: TeamSquad; agents: TeamAgent[] }) {
  return <>
    <label>小队名称<input name="name" defaultValue={record?.name} required maxLength={100} /></label>
    <label>说明<textarea name="description" defaultValue={record?.description} rows={2} /></label>
    <label>队长<select name="leadId" defaultValue={record?.leadId || ''} required>
      <option value="">选择智能体</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
    </select></label>
    <fieldset className="team-checks"><legend>小队智能体</legend>
      {agents.length ? agents.map((agent) => <label key={agent.id}><input type="checkbox" name="agentIds" value={agent.id}
        defaultChecked={record?.agentIds.includes(agent.id)} /> {agent.name}</label>) : <p>先在智能体页面创建配置。</p>}
    </fieldset>
  </>
}

function MemberFields({ record, fixedOwner }: { record?: TeamMember; fixedOwner: boolean }) {
  return <>
    <label>姓名<input name="name" defaultValue={record?.name} required maxLength={100} /></label>
    <label>邮箱<input name="email" type="email" defaultValue={record?.email} maxLength={250} /></label>
    <label>角色<select name="role" defaultValue={record?.role || 'member'} disabled={fixedOwner}>
      {Object.entries(roles).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
    </select></label>
    {fixedOwner && <input type="hidden" name="role" value="owner" />}
  </>
}

export function TeamWorkspace({
  team, workspace, workspaceId, view, onSelectWorkspace, onLaunchAgent, onOpenHosts, onTeamChange, notify,
}: TeamWorkspaceProps) {
  const active = team.workspaces.find((item) => item.id === workspaceId) ?? team.workspaces[0]
  const id = active?.id || workspaceId
  const lists = useMemo(() => ({
    agents: team.agents.filter((agent) => agent.workspaceId === id),
    members: team.members.filter((member) => member.workspaceId === id),
    squads: team.squads.filter((squad) => squad.workspaceId === id),
    projects: team.projects.filter((project) => project.workspaceId === id),
    runs: team.runs.filter((run) => run.workspaceId === id),
  }), [team, id])
  const viewerId = lists.members.find((member) => member.id === id + '-owner')?.id ??
    lists.members.find((member) => member.role === 'owner')?.id
  const [tab, setTab] = useState<TeamTab>('agents')
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general')
  const [editor, setEditor] = useState<Editor>()
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const [generalError, setGeneralError] = useState('')

  useEffect(() => { setEditor(undefined); setFailure(''); setGeneralError('') }, [id, view])

  function begin(next: Editor) { setFailure(''); setEditor(next) }
  function close() { if (!saving) setEditor(undefined) }
  function launch(agent: TeamAgent, squad?: TeamSquad) { begin({ type: 'launch', agent, squad }) }

  async function save(kind: RecordKind, values: FormData, record?: Entity) {
    const nextId = record?.id || crypto.randomUUID()
    const common = { id: nextId, name: field(values, 'name') }
    const description = field(values, 'description')
    let next: Entity
    if (kind === 'workspace') {
      const generatedSlug = common.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      next = { ...common, description, context: field(values, 'context'),
        slug: field(values, 'slug') || generatedSlug || 'workspace-' + nextId.slice(0, 7),
        taskPrefix: field(values, 'taskPrefix') || 'TASK' }
    } else if (kind === 'agent') {
      const hostId = field(values, 'hostId')
      const host = workspace.hosts.find((profile) => profile.id === hostId)
      if (!host) throw new Error('请选择 Codex 执行环境。')
      next = { ...common, workspaceId: id, description, role: field(values, 'role'), instructions: field(values, 'instructions'), hostId,
        directory: field(values, 'directory') || host.cwd, ownerId: field(values, 'ownerId') || undefined, model: field(values, 'model') || undefined }
    } else if (kind === 'squad') {
      const leadId = field(values, 'leadId')
      next = { ...common, workspaceId: id, description, leadId, agentIds: [...new Set([leadId, ...values.getAll('agentIds').map(String)].filter(Boolean))] }
    } else {
      next = { ...common, workspaceId: id, email: field(values, 'email') || undefined, role: field(values, 'role') as TeamMember['role'] }
    }
    const data = await pocket.saveTeamRecord({ kind, record: next })
    onTeamChange?.(data)
    if (kind === 'workspace' && !record) onSelectWorkspace(nextId)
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
        await save(editor.kind, values, editor.record)
      }
      setEditor(undefined)
    } catch (error) { setFailure(errorText(error)) }
    finally { setSaving(false) }
  }

  const editorTitle = editor?.type === 'launch' ? '启动 ' + (editor.squad?.name || editor.agent.name)
    : editor?.type === 'remove' ? '删除' + names[editor.kind] : editor ? (editor.record ? '编辑' : '新建') + names[editor.kind] : ''
  const editable = editor?.type === 'edit'
  const remove = editable && editor.record && !(editor.kind === 'member' && editor.record.id === id + '-owner')

  return <section className="team-workspace" aria-label={view === 'team' ? '团队' : '工作区设置'}>
    <header className="team-header">
      <div><h1>{view === 'team' ? '团队' : '工作区设置'}</h1>{active && <p>{active.name}</p>}</div>
      {view === 'workspace' && <button className="button secondary" type="button" onClick={() => begin({ type: 'edit', kind: 'workspace' })}>
        <Plus size={15} /> 新建工作区
      </button>}
    </header>
    <nav className="team-tabs" aria-label={view === 'team' ? '团队页面' : '工作区设置页面'}>
      {view === 'team' ? teamTabs.map(([value, label]) =>
        <button type="button" key={value} aria-current={tab === value ? 'page' : undefined} onClick={() => setTab(value)}>{label}</button>)
        : settingsTabs.map(([value, label]) =>
          <button type="button" key={value} aria-current={settingsTab === value ? 'page' : undefined} onClick={() => setSettingsTab(value)}>{label}</button>)}
    </nav>
    <div className="team-content" key={id}>
      {view === 'team' && tab === 'agents' && <AgentList {...lists} workspace={workspace} viewerId={viewerId}
        onEdit={(record) => begin({ type: 'edit', kind: 'agent', record })} launch={launch} onAdd={() => begin({ type: 'edit', kind: 'agent' })} />}
      {view === 'team' && tab === 'people' && <SquadList {...lists}
        onEdit={(record) => begin({ type: 'edit', kind: 'squad', record })} launch={launch} onAdd={() => begin({ type: 'edit', kind: 'squad' })} />}
      {(view === 'team' && tab === 'people' || view === 'workspace' && settingsTab === 'members') && <MemberList members={lists.members}
        onEdit={(record) => begin({ type: 'edit', kind: 'member', record })} onAdd={() => begin({ type: 'edit', kind: 'member' })} />}
      {view === 'team' && tab === 'skills' && <Skills hosts={workspace.hosts} projects={lists.projects} notify={notify} />}
      {view === 'team' && tab === 'runtimes' && <Runtimes hosts={workspace.hosts} agents={lists.agents} onOpenHosts={onOpenHosts} />}
      {view === 'team' && tab === 'stats' && <Statistics hosts={workspace.hosts} runs={lists.runs} agents={lists.agents} />}
      {view === 'workspace' && settingsTab === 'general' && (active ? <form className="form-stack team-general" onSubmit={(event) => void saveSettings(event)}>
        <WorkspaceFields key={JSON.stringify(active)} record={active} />
        {generalError && <p className="team-error" role="alert"><CircleAlert size={15} /> {generalError}</p>}
        <div className="team-form-footer">
          <button type="submit" className="button primary" disabled={saving}>{saving ? '正在保存' : '保存设置'}</button>
        </div>
      </form> : <Empty icon={<Settings2 size={23} />}>请新建一个工作区</Empty>)}
    </div>
    {editor && <Dialog title={editorTitle} onClose={close}>
      <form className="form-stack team-editor" onSubmit={(event) => void submit(event)}>
        {editor.type === 'launch' && <>
          <p>{[editor.squad ? '队长 ' + editor.agent.name : editor.agent.role, runtimeName(workspace.hosts.find((host) => host.id === editor.agent.hostId)), editor.agent.directory].filter(Boolean).join(' · ')}</p>
          <label>任务<textarea name="prompt" autoFocus required rows={6} placeholder="描述要交给 Codex 的任务" /></label>
        </>}
        {editor.type === 'remove' && <p>确定删除「{editor.record.name}」{names[editor.kind]}？</p>}
        {editable && editor.kind === 'workspace' && <WorkspaceFields record={editor.record as LocalWorkspace | undefined} />}
        {editable && editor.kind === 'agent' && <AgentFields record={editor.record as TeamAgent | undefined}
          hosts={workspace.hosts} {...lists} viewerId={viewerId} fail={setFailure} />}
        {editable && editor.kind === 'squad' && <SquadFields record={editor.record as TeamSquad | undefined} agents={lists.agents} />}
        {editable && editor.kind === 'member' && <MemberFields record={editor.record as TeamMember | undefined} fixedOwner={editor.record?.id === id + '-owner'} />}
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
