import { useRef, useState } from 'react'
import { ChevronRight, Folder, LoaderCircle, Server, SlidersHorizontal, Terminal } from 'lucide-react'
import { Dialog, errorText } from './components'
import { basename } from './desktop'
import type { HostProfile, LocalProject, TeamData, WorkAssignee, WorkDraft, WorkPriority, WorkStatus } from './desktop'
import './TaskComposer.css'

export interface TaskComposerSeed {
  text?: string
  hostId?: string
  directory?: string
  projectId?: string
  status?: WorkStatus
}

interface TaskComposerProps {
  seed: TaskComposerSeed
  hosts: HostProfile[]
  team: TeamData
  workspaceId: string
  onClose: () => void
  onSubmit: (draft: WorkDraft, dispatch: boolean) => Promise<void>
}

interface TaskLocation {
  hostId: string
  directory: string
  projectId: string
}

const priorities: Record<WorkPriority, string> = { none: '无优先级', low: '低', normal: '普通', high: '高', urgent: '紧急' }

function initialLocation(seed: TaskComposerSeed, hosts: HostProfile[], projects: LocalProject[]): TaskLocation {
  const project = projects.find(({ id }) => id === seed.projectId)
  const host = hosts.find(({ id }) => id === (seed.hostId ?? project?.hostId))
  const matchedProject = project?.hostId === host?.id ? project : undefined
  return {
    hostId: host?.id ?? '',
    directory: seed.directory || matchedProject?.directory || host?.cwd || '',
    projectId: matchedProject?.id ?? '',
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

export function TaskComposer({ seed, hosts, team, workspaceId, onClose, onSubmit }: TaskComposerProps) {
  const projects = team.projects.filter((project) => project.workspaceId === workspaceId)
  const members = team.members.filter((member) => member.workspaceId === workspaceId)
  const agents = team.agents.filter((agent) => agent.workspaceId === workspaceId)
  const squads = team.squads.filter((squad) => squad.workspaceId === workspaceId)
  const groups = [
    { label: '智能体', kind: 'agent', entries: agents },
    { label: '小队', kind: 'squad', entries: squads },
    { label: '成员', kind: 'member', entries: members },
  ] as const

  const [text, setText] = useState(seed.text ?? '')
  const [title, setTitle] = useState('')
  const [location, setLocation] = useState(() => initialLocation(seed, hosts, projects))
  const [assignment, setAssignment] = useState('')
  const [priority, setPriority] = useState<WorkPriority>('normal')
  const [busy, setBusy] = useState<'dispatch' | 'save'>()
  const [error, setError] = useState('')
  const submitting = useRef(false)
  const host = hosts.find(({ id }) => id === location.hostId)
  const project = projects.find(({ id }) => id === location.projectId)
  const directory = location.directory.trim() || project?.directory || host?.cwd || ''
  const inferredTitle = text.trim() ? titleFromText(text) : ''
  const status = seed.status ?? 'queued'
  const assignee = groups.flatMap(({ kind, entries }) => entries.map(({ id }) => ({ kind, id })))
    .find((candidate) => assignmentKey(candidate) === assignment)
  const canDispatch = status === 'queued' && assignee?.kind !== 'member'

  function chooseProject(id: string) {
    const selected = projects.find((entry) => entry.id === id)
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
      const matching = projects.find((entry) => entry.id === previous.projectId && entry.hostId === id)
      return { hostId: id, projectId: matching?.id ?? '', directory: matching?.directory || next?.cwd || '' }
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
    if (!inferredTitle || submitting.current) return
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
        status,
        priority,
        projectId: project?.id,
        hostId: host?.id,
        directory: directory || undefined,
        assignee,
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
  const manualLabel = status === 'queued' ? '保存待领取' : '保存任务'

  return <Dialog title="新建任务" onClose={() => { if (!submitting.current) onClose() }}>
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
      <div className="task-composer-context" aria-label="执行环境和目录">
        <span title={host?.name || '未选择执行环境'}><Server size={13} /><span>{host?.name || '未选择执行环境'}</span></span>
        <span title={directory || project?.name || '未指定目录'}><Folder size={13} /><span>{locationLabel}</span></span>
      </div>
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
          <label>负责人
            <select value={assignee ? assignmentKey(assignee) : ''} onChange={(event) => chooseAssignment(event.target.value)}>
              <option value="">默认 Codex</option>
              {groups.filter(({ entries }) => entries.length > 0).map(({ label, kind, entries }) =>
                <optgroup key={kind} label={label}>
                  {entries.map(({ id, name }) => <option key={id} value={assignmentKey({ kind, id })}>{name}</option>)}
                </optgroup>
              )}
            </select>
          </label>
          <label>优先级
            <select value={priority} onChange={(event) => setPriority(event.target.value as WorkPriority)}>
              {Object.entries(priorities).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        </fieldset>
      </details>
      {error && <div className="task-composer-error" role="alert">{error}</div>}
      <div className="task-composer-actions">
        {canDispatch && <button className="button secondary" type="button" disabled={!!busy || !inferredTitle} onClick={() => void submit(false)}>
          {busy === 'save' && <LoaderCircle className="task-composer-spinner" size={15} />}
          保存待领取
        </button>}
        <button className="button primary" type="submit" disabled={!!busy || !inferredTitle || (canDispatch && !host)}>
          {busy === (canDispatch ? 'dispatch' : 'save') ? <LoaderCircle className="task-composer-spinner" size={15} /> :
            canDispatch && <Terminal size={15} />}
          {canDispatch ? '交给 Codex' : manualLabel}
        </button>
      </div>
    </form>
  </Dialog>
}
