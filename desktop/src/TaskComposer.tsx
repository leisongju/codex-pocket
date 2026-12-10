import { KnowledgeMention } from './KnowledgeMention'
import { VoiceInput } from './VoiceInput'
import { useId, useRef, useState } from 'react'
import { Bot, ChevronRight, Folder, LoaderCircle, Server, SlidersHorizontal, Terminal } from 'lucide-react'
import { Dialog, errorText } from './components'
import { basename } from './desktop'
import type { HostProfile, LocalProject, TeamData, WorkAssignee, WorkDraft, WorkExecutionSettings, WorkItem, WorkPriority, WorkStatus } from './desktop'
import { taskDueAt } from './workDates'
import { taskCode } from './taskCodes'
import { loadLocalWork, saveLocalWork } from './workFeatures'
import { WorkExecutionSettingsFields } from './WorkExecutionSettingsFields'
import './TaskComposer.css'

export interface TaskComposerSeed {
  text?: string
  hostId?: string
  directory?: string
  projectId?: string
  status?: WorkStatus
  customStageId?: string
  parentId?: string
  sourceSessionId?: string
  sourceHostId?: string
  sourceDirectory?: string
}

interface TaskComposerProps {
  seed: TaskComposerSeed
  hosts: HostProfile[]
  team: TeamData
  workspaceId: string
  onClose: () => void
  onSubmit: (draft: WorkDraft, dispatch: boolean) => Promise<void>
  items?: WorkItem[]
  onOpenTask?: (id: string) => void
  onPlan?: (seed: { prompt: string; hostId?: string; directory?: string; projectId?: string; parentId?: string; agentId?: string }) => void
}

interface TaskLocation {
  hostId: string
  directory: string
  projectId: string
}

const priorities: Record<WorkPriority, string> = { none: '无优先级', low: '低', normal: '普通', high: '高', urgent: '紧急' }
const taskTemplates = {
  audit: { name: '审计', description: '## 范围\n\n## 审计方法\n\n## 证据位置\n', acceptance: '- 核对审计范围\n- 逐项记录发现、影响和证据' },
  implementation: { name: '实现', description: '## 目标\n\n## 改动范围\n\n## 实现与验证证据\n', acceptance: '- 按目标完成实现\n- 提供验证结果与对应证据' },
  validation: { name: '验证', description: '## 验证对象\n\n## 验证步骤\n\n## 结果与证据\n', acceptance: '- 记录验证环境和结果\n- 提供失败项及复现证据' },
}
type TaskTemplate = keyof typeof taskTemplates

function similarTitle(left: string, right: string) {
  const normalize = (title: string) => title.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  const a = normalize(left), b = normalize(right)
  if (a === b) return !!a
  if (Math.min(a.length, b.length) < 4) return false
  const pairs = (value: string) => new Set([...value].slice(1).map((_, index) => value.slice(index, index + 2)))
  const first = pairs(a), second = pairs(b)
  return 2 * [...first].filter(pair => second.has(pair)).length / (first.size + second.size) >= 0.63
}

function initialLocation(seed: TaskComposerSeed, hosts: HostProfile[], projects: LocalProject[]): TaskLocation {
  const project = projects.find(({ id }) => id === seed.projectId)
  const host = hosts.find(({ id }) => id === (seed.hostId ?? project?.hostId))
  const defaultDirectory = project?.hostId === host?.id ? project?.directory
    : project?.environments?.find(({ hostId }) => hostId === host?.id)?.directory
  return {
    hostId: host?.id ?? '',
    directory: seed.directory || defaultDirectory || host?.cwd || '',
    projectId: project?.id ?? '',
  }
}

function titleFromText(text: string) {
  const firstLine = text.trim().split(/\r?\n/, 1)[0].replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/, '').trim()
  const sentenceEnd = firstLine.search(/[。！？!?]|\.(?=\s|$)/)
  const phrase = sentenceEnd > 0 ? firstLine.slice(0, sentenceEnd).trimEnd() : firstLine
  const characters = [...(phrase || '任务')]
  return characters.length > 72 ? characters.slice(0, 72).join('') + '…' : characters.join('')
}

function assignmentKey(assignee: WorkAssignee) {
  return assignee.kind + ':' + assignee.id
}

export function TaskComposer({ seed, hosts, team, workspaceId, onClose, onSubmit, onPlan, items = [], onOpenTask }: TaskComposerProps) {
  const projects = team.projects.filter((project) => project.workspaceId === workspaceId)
  const agents = team.agents.filter((agent) => !agent.archivedAt && agent.workspaceId === workspaceId)
  const squads = team.squads.filter((squad) => squad.workspaceId === workspaceId)
  const groups = [
    { label: '智能体', kind: 'agent', entries: agents },
    { label: '小队', kind: 'squad', entries: squads },
  ] as const

  const [text, setText] = useState(seed.text ?? '')
  const [title, setTitle] = useState('')
  const [location, setLocation] = useState(() => initialLocation(seed, hosts, projects))
  const [assignment, setAssignment] = useState<string>()
  const [executionSettings, setExecutionSettings] = useState<WorkExecutionSettings>()
  const [priority, setPriority] = useState<WorkPriority>('normal')
  const dateErrorId = useId()
  const [plannedStart, setPlannedStart] = useState('')
  const [customStageId, setCustomStageId] = useState(seed.customStageId || '')
  const [due, setDue] = useState('')
  const [acceptance, setAcceptance] = useState('')
  const [template, setTemplate] = useState<TaskTemplate>()
  const [templateNotice, setTemplateNotice] = useState('')
  const [reviewRequired, setReviewRequired] = useState(false)
  const [isolate, setIsolate] = useState(false)
  const [reuseSource, setReuseSource] = useState(false)
  const [busy, setBusy] = useState<'dispatch' | 'save'>()
  const [error, setError] = useState('')
  const submitting = useRef(false)
  const host = hosts.find(({ id }) => id === location.hostId)
  const project = projects.find(({ id }) => id === location.projectId)
  const directory = location.directory.trim() || host?.cwd || ''
  const inferredTitle = text.trim() ? titleFromText(text) : ''
  const customStage = project?.customStages?.find(({ id }) => id === customStageId)
  const status = customStage?.status ?? seed.status ?? 'queued'
  const inheritedAssignment = project?.defaultAgentId ? 'agent:' + project.defaultAgentId : ''
  const assignee = groups.flatMap(({ kind, entries }) => entries.map(({ id }) => ({ kind, id })))
    .find((candidate) => assignmentKey(candidate) === (assignment ?? inheritedAssignment))
  const assigneeName = assignee?.kind === 'agent' ? agents.find(({ id }) => id === assignee.id)?.name
    : assignee?.kind === 'squad' ? squads.find(({ id }) => id === assignee.id)?.name : undefined
  const executionAgentId = assignee?.kind === 'squad' ? squads.find(({ id }) => id === assignee.id)?.leadId : assignee?.id || project?.defaultAgentId
  const executionAgent = agents.find(({ id }) => id === executionAgentId)
  const invalidDates = !!(plannedStart && due && plannedStart > due)
  const acceptanceText = acceptance.trim()
  const canDispatch = status === 'queued' || status === 'running'
  const sourceCompatible = !!seed.sourceSessionId && !!host && seed.sourceHostId === host.id && !isolate
  const sourceReuseReason = !host || seed.sourceHostId !== host.id
    ? '选择与来源会话相同的执行环境后可续跑。'
    : '使用独立 Git 工作树时会新建执行会话。'
  const taskPrefix = team.workspaces.find(({ id }) => id === workspaceId)?.taskPrefix || 'CP'
  const templateKey = ['pocket.work.templates', workspaceId, project?.id || 'unassigned'].join('.')
  const projectTemplates = loadLocalWork<Partial<Record<TaskTemplate, { description: string; acceptance: string }>>>(templateKey, {})
  const duplicates = items.filter(item => {
    if (item.workspaceId !== workspaceId || item.projectId !== project?.id) return false
    const sessionIds = [item.sourceSessionId, item.sessionId, item.planRequest?.sessionId, ...(item.sourceChats || []).map(chat => chat.sessionId)]
    return similarTitle(title.trim() || inferredTitle, item.title) || sessionIds.some(id => id && (id === seed.sourceSessionId || id.length >= 8 && text.includes(id)))
  }).slice(0, 5)

  function chooseProject(id: string) {
    const selected = projects.find((entry) => entry.id === id)
    setAssignment(undefined)
    setTemplate(undefined)
    setTemplateNotice('')
    setCustomStageId('')
    setLocation((previous) => {
      if (!selected) return { ...previous, projectId: '' }
      const nextHost = hosts.find((entry) => entry.id === selected.hostId)
      return {
        projectId: selected.id,
        hostId: selected.hostId,
        directory: selected.directory || nextHost?.cwd || '',
      }
    })
  }

  function chooseHost(id: string) {
    const next = hosts.find((entry) => entry.id === id)
    setLocation((previous) => {
      if (previous.hostId === id) return previous
      const configured = project?.hostId === id ? project?.directory
        : project?.environments?.find(({ hostId }) => hostId === id)?.directory
      return { ...previous, hostId: id, directory: configured || next?.cwd || '' }
    })
  }

  function chooseAssignment(value: string) {
    setAssignment(value)
    if (host) return
    const selectedAgent = agents.find((agent) => value === 'agent:' + agent.id ||
      squads.some((squad) => value === 'squad:' + squad.id && squad.leadId === agent.id))
    const targetHost = selectedAgent && hosts.find(({ id }) => id === selectedAgent.hostId)
    if (targetHost) setLocation({ projectId: '', hostId: targetHost.id, directory: selectedAgent.directory || targetHost.cwd || '' })
  }

  async function submit(dispatch: boolean) {
    if (!inferredTitle || invalidDates || submitting.current) return
    if (dispatch && !host) {
      setError('请在高级设置中选择可用的执行环境。')
      return
    }
    setError('')
    submitting.current = true
    setBusy(dispatch ? 'dispatch' : 'save')
    try {
      await onSubmit({
        workspaceId,
        title: title.trim() || inferredTitle,
        description: text,
        status: status === 'running' ? 'queued' : status,
        priority,
        projectId: project?.id,
        hostId: host?.id,
        directory: directory || undefined,
        assignee,
        executionSettings,
        parentId: seed.parentId,
        plannedStartAt: plannedStart ? new Date(plannedStart + 'T00:00:00').getTime() : undefined,
        dueAt: taskDueAt(due),
        customStageId: customStage?.id,
        acceptance: acceptanceText || undefined,
        reviewRequired: reviewRequired || undefined,
        isolate: isolate || undefined,
        sourceSessionId: seed.sourceSessionId,
        sourceHostId: seed.sourceHostId,
        sourceDirectory: seed.sourceDirectory,
        reuseSourceSession: (sourceCompatible && reuseSource) || undefined,
      }, dispatch)
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      submitting.current = false
      setBusy(undefined)
    }
  }

  const folder = basename(directory) || directory
  const locationLabel = project && folder && project.name !== folder
    ? project.name + ' · ' + folder
    : project?.name || folder || '未指定目录'
  const manualLabel = canDispatch ? '保存为待办' : status === 'backlog' ? '保存为待规划' : '保存任务'

  return <Dialog title={seed.parentId ? '新建子任务' : '新建任务'} onClose={() => { if (!submitting.current) onClose() }}>
    <form className="form-stack task-composer" onSubmit={(event) => {
      event.preventDefault()
      void submit(canDispatch)
    }}>
      <textarea
        rows={4}
        autoFocus
        disabled={!!busy}
        aria-label="任务描述"
        placeholder="描述你想完成的任务…"
        value={text}
        maxLength={120000}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return
          event.preventDefault()
          void submit(canDispatch)
        }}
      />
      <KnowledgeMention value={text} change={setText} projectId={project?.id} workspaceId={workspaceId} hostId={host?.id} directory={directory} />
      <VoiceInput label="听写任务描述" onAppend={(value) => setText((previous) => [previous, value].filter(Boolean).join(' ').slice(0, 120000))} />
      <label>任务模板<select value={template || ''} disabled={!!busy} onChange={event => {
        const kind = event.target.value as TaskTemplate | ''
        setTemplate(kind || undefined)
        setTemplateNotice('')
        if (!kind) return
        const fields = projectTemplates[kind] || taskTemplates[kind]
        setText(previous => [previous.trim(), fields.description].filter(Boolean).join('\n\n'))
        setAcceptance(previous => [previous.trim(), fields.acceptance].filter(Boolean).join('\n'))
      }}><option value="">选择模板</option>{Object.entries(taskTemplates).map(([key, { name }]) => <option key={key} value={key}>{name}</option>)}</select></label>
      {template && project && <button type="button" className="button secondary compact" disabled={!!busy} onClick={() => {
        saveLocalWork(templateKey, { ...projectTemplates, [template]: { description: text, acceptance } })
        setTemplateNotice('已保存为 ' + project.name + ' 的' + taskTemplates[template].name + '模板。')
      }}>保存当前字段为项目模板</button>}
      {templateNotice && <small role="status">{templateNotice}</small>}
      {onOpenTask && duplicates.length > 0 && <div className="task-composer-source">
        <small>可能已存在的任务</small>{duplicates.map(item => <button key={item.id} type="button" className="button secondary compact"
          onClick={() => { onClose(); onOpenTask(item.id) }}>
          {taskCode(item, taskPrefix)} · {item.title}{(item.sourceSessionId || item.sessionId) && ' · 会话 ' + (item.sourceSessionId || item.sessionId)?.slice(0, 8)}
        </button>)}
      </div>}
      <div className="task-composer-context" aria-label="执行环境和目录">
        <span title={host?.name || '未选择执行环境'}><Server size={13} /><span>{host?.name || '未选择执行环境'}</span></span>
        <span title={directory || project?.name || '未指定目录'}><Folder size={13} /><span>{locationLabel}</span></span>
        <label className="task-composer-assignment" title={'负责人 · ' + (assigneeName || '默认 Codex')}>
          <Bot size={13} />
          <select aria-label="负责人" disabled={!!busy} value={assignee ? assignmentKey(assignee) : ''} onChange={(event) => chooseAssignment(event.target.value)}>
            <option value="">默认 Codex</option>
            {groups.filter(({ entries }) => entries.length > 0).map(({ label, kind, entries }) =>
              <optgroup key={kind} label={label}>
                {entries.map((entry) => <option key={entry.id} value={assignmentKey({ kind, id: entry.id })}>
                  {entry.name}{'hostId' in entry && ' · ' + (hosts.find(({ id }) => id === entry.hostId)?.name || '执行环境已移除')}
                </option>)}
              </optgroup>
            )}
          </select>
        </label>
      </div>
      {executionAgent && <small className="quiet">{[
        executionAgent.role || executionAgent.description,
        projects.find(({ id }) => id === executionAgent.projectId)?.name || '跨项目 Agent',
        hosts.find(({ id }) => id === executionAgent.hostId)?.name || executionAgent.hostId,
        team.runs.some(run => run.agentId === executionAgent.id && run.status === 'running') ? '有会话运行中' : executionAgent.chat ? '已有关联会话' : '尚无关联会话',
        '执行目录 ' + (directory || executionAgent.directory),
      ].filter(Boolean).join(' · ')}</small>}
      {!assignee || assignee.kind === 'agent' ? <WorkExecutionSettingsFields host={host} cwd={directory}
        agent={executionAgent} value={executionSettings} onChange={setExecutionSettings} disabled={!!busy} /> : null}
      {seed.sourceSessionId && <div className="task-composer-source">
        <label className="task-composer-toggle">
          <input type="checkbox" checked={sourceCompatible && reuseSource} disabled={!sourceCompatible || !!busy}
            onChange={(event) => setReuseSource(event.target.checked)} />
          在来源会话继续执行
        </label>
        <small className="quiet">{sourceCompatible ? reuseSource
          ? '将在来源会话续跑' + (seed.sourceDirectory ? ' · ' + seed.sourceDirectory : '') : '将新建执行会话。'
          : sourceReuseReason}</small>
      </div>}
      <label className="task-composer-toggle">
        <input type="checkbox" checked={reviewRequired || !!acceptanceText} disabled={!!busy || !!acceptanceText}
          onChange={(event) => setReviewRequired(event.target.checked)} />
        完成后进入待验收
      </label>
      <details className="task-composer-advanced">
        <summary>
          <SlidersHorizontal size={14} />
          <span>高级设置</span>
          <ChevronRight size={13} />
        </summary>
        <fieldset className="task-composer-fields" disabled={!!busy}>
          <label className="task-composer-wide">任务名称
            <input value={title} maxLength={180} placeholder={inferredTitle || '根据任务描述生成'}
              onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label>项目
            <select value={project?.id || ''} onChange={(event) => chooseProject(event.target.value)}>
              <option value="">{directory ? '当前目录' : '无项目'}</option>
              {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <label>执行环境
            <select value={host?.id || ''} onChange={(event) => chooseHost(event.target.value)}>
              {!host && <option value="">请选择执行环境</option>}
              {hosts.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <label className="task-composer-wide">执行目录
            <input value={location.directory} placeholder="沿用执行环境目录" maxLength={3000}
              onChange={(event) => setLocation((previous) => ({ ...previous, directory: event.target.value }))} />
          </label>
          {!!project?.environments?.length && <label className="task-composer-wide">项目环境
            <select value={project.environments.findIndex(({ hostId, directory }) => hostId === host?.id && directory === location.directory)}
              onChange={(event) => {
                const environment = project.environments?.[Number(event.target.value)]
                if (environment) setLocation((previous) => ({ ...previous, ...environment }))
              }}>
              <option value={-1}>使用当前执行目录</option>
              {project.environments.map(({ hostId, directory }, index) => <option key={index} value={index}>
                {hosts.find((item) => item.id === hostId)?.name || hostId} · {directory}
              </option>)}
            </select>
          </label>}
          <label>优先级
            <select value={priority} onChange={(event) => setPriority(event.target.value as WorkPriority)}>
              {Object.entries(priorities).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {!!project?.customStages?.length && <label>自定义阶段<select value={customStageId} onChange={(event) => setCustomStageId(event.target.value)}>
            <option value="">使用内置状态</option>{project.customStages.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
          </select></label>}
          <label>计划开始<input type="date" value={plannedStart} onChange={(event) => setPlannedStart(event.target.value)} /></label>
          <label>截止日期<input type="date" value={due} aria-invalid={invalidDates}
            aria-describedby={invalidDates ? dateErrorId : undefined} onChange={(event) => setDue(event.target.value)} /></label>
          {invalidDates && <div className="task-composer-wide task-composer-error" id={dateErrorId} role="alert">截止日期须为计划开始当天或之后。</div>}
          <label className="task-composer-wide">验收标准
            <textarea rows={2} value={acceptance} maxLength={12000} placeholder="完成后要核对什么"
              onChange={(event) => setAcceptance(event.target.value)} />
          </label>
          <label className="task-composer-toggle task-composer-wide">
            <input type="checkbox" checked={isolate} onChange={(event) => setIsolate(event.target.checked)} />
            使用独立 Git 工作树
          </label>
        </fieldset>
      </details>
      {error && <div className="task-composer-error" role="alert">{error}</div>}
      <div className="task-composer-actions">
        {onPlan && <button className="button secondary" type="button" disabled={!!busy} onClick={() => onPlan({
          prompt: [text.trim(), acceptanceText && '验收标准\n' + acceptanceText].filter(Boolean).join('\n\n'), hostId: host?.id, directory, projectId: project?.id, parentId: seed.parentId,
          agentId: assignee?.kind === 'agent' ? assignee.id : undefined,
        })}><Bot size={15} />让 Agent 规划</button>}
        {canDispatch && <button className="button secondary" type="button" disabled={!!busy || !inferredTitle || invalidDates} onClick={() => void submit(false)}>
          {busy === 'save' && <LoaderCircle className="task-composer-spinner" size={15} />}
          保存待领取
        </button>}
        <button className="button primary" type="submit" disabled={!!busy || !inferredTitle || invalidDates || (canDispatch && !host)}>
          {busy === (canDispatch ? 'dispatch' : 'save') ? <LoaderCircle className="task-composer-spinner" size={15} /> :
            canDispatch && <Terminal size={15} />}
          {canDispatch ? '交给 ' + (assigneeName || 'Codex') : manualLabel}
        </button>
      </div>
    </form>
  </Dialog>
}
