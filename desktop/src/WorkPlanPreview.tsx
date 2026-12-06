import { taskCode } from './taskCodes'
import { Fragment, useEffect, useRef, useState } from 'react'
import { LoaderCircle, SlidersHorizontal } from 'lucide-react'
import { Dialog, errorText } from './components'
import { pocket } from './desktop'
import type { HostProfile, TeamAgent, TeamSquad, WorkAssignee, WorkExecutionSettings, WorkPlanDispatchResult, WorkPlanOwner, WorkPlanPreviewData, WorkPlanPreviewItem } from './desktop'
import { WorkExecutionSettingsFields, WorkExecutionSettingsSummary } from './WorkExecutionSettingsFields'
import { workStatusLabels } from './WorkViews'
import './WorkPlanPreview.css'

interface Props {
  workspaceId: string
  requestId: string
  hosts: HostProfile[]
  agents: TeamAgent[]
  squads: TeamSquad[]
  onClose: () => void
  onExecuted: (result: WorkPlanDispatchResult) => void
}

const assigneeKey = (assignee?: WorkAssignee | null) => assignee ? assignee.kind + ':' + assignee.id : ''

function PlanOwner({ item, number, value, onChange, disabled }: {
  item: WorkPlanPreviewItem
  number: string
  value?: WorkAssignee | null
  onChange: (assignee: WorkPlanOwner | null) => void
  disabled: boolean
}) {
  const selected = assigneeKey(value)
  const missing = selected && !item.assignees.some((agent) => assigneeKey(agent) === selected)
  const defaultName = item.defaultAssigneeName || '默认 Codex'
  if (!item.canQueue) return <span>{item.assigneeName || item.assignee?.id || defaultName}</span>

  return <select aria-label={number + ' 负责人'} value={selected} disabled={disabled} onChange={(event) => {
    const agent = item.assignees.find((entry) => assigneeKey(entry) === event.target.value)
    onChange(agent ? { kind: agent.kind, id: agent.id } : null)
  }}>
    <option value="">{defaultName}</option>
    {missing && <option value={selected} disabled>{item.assigneeName || value?.id}</option>}
    {item.assignees.map((agent) => <option key={assigneeKey(agent)} value={assigneeKey(agent)}>
      {agent.kind === 'squad' ? agent.name + '（小队）' : agent.name}
    </option>)}
  </select>
}

export function WorkPlanPreview({ workspaceId, requestId, hosts, agents, squads, onClose, onExecuted }: Props) {
  const [preview, setPreview] = useState<{ workspaceId: string; data: WorkPlanPreviewData }>()
  const [assignments, setAssignments] = useState<Record<string, WorkPlanOwner | null>>({})
  const [settings, setSettings] = useState<Record<string, WorkExecutionSettings | null>>({})
  const [editingSettings, setEditingSettings] = useState<string>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [executing, setExecuting] = useState(false)
  const submitting = useRef(false)

  useEffect(() => {
    let active = true
    void pocket.previewWorkPlan({ workspaceId, requestId }).then((result) => {
      if (!active) return
      setAssignments({})
      setSettings({})
      setEditingSettings(undefined)
      setError('')
      setPreview({ workspaceId, data: result })
    }).catch((failure: unknown) => {
      if (active) setError(errorText(failure))
    })
    return () => { active = false }
  }, [workspaceId, requestId, reload])

  const current = preview?.workspaceId === workspaceId && preview.data.requestId === requestId ? preview.data : undefined
  const queueable = current?.items.filter((item) => item.canQueue).length || 0
  const taskNumber = (item: { number?: number; taskCode?: string }) => taskCode(item, current?.taskPrefix || 'CP')

  function changeAssignee(item: WorkPlanPreviewItem, assignee: WorkPlanOwner | null) {
    setAssignments((previous) => {
      const next = { ...previous }
      if (assigneeKey(item.assignee) === assigneeKey(assignee)) delete next[item.id]
      else next[item.id] = assignee
      return next
    })
  }

  function refreshPreview() {
    setPreview(undefined)
    setAssignments({})
    setSettings({})
    setError('')
    setReload((number) => number + 1)
  }

  async function execute() {
    if (!current || !queueable || submitting.current) return
    submitting.current = true
    setExecuting(true)
    setError('')
    try {
      const result = await pocket.executeWorkPlan({
        workspaceId, requestId, revision: current.revision,
        assignments: Object.entries(assignments).map(([id, assignee]) => ({ id, assignee })),
        executionSettings: Object.entries(settings).map(([id, settings]) => ({ id, settings })),
      })
      onExecuted(result)
    } catch (failure: unknown) {
      setError(errorText(failure))
    } finally {
      submitting.current = false
      setExecuting(false)
    }
  }

  return <Dialog title="整组计划预览" onClose={() => { if (!submitting.current) onClose() }}>
    <div className="form-stack work-plan-preview">
      {current ? <>
        <strong className="work-plan-preview-title">{current.title}</strong>
        <div className="work-plan-preview-scroll" role="region" aria-label="计划任务列表" tabIndex={0}>
          <table className="work-plan-preview-table">
            <colgroup><col /><col /><col /><col /></colgroup>
            <thead><tr>
              <th scope="col">任务</th>
              <th scope="col">负责人</th>
              <th scope="col">前置依赖</th>
              <th scope="col">状态</th>
            </tr></thead>
            <tbody>{current.items.map((item) => {
              const number = taskNumber(item)
              const selected = Object.hasOwn(assignments, item.id) ? assignments[item.id] : item.assignee
              const selectedAgent = selected?.kind === 'agent' ? selected.id : selected?.kind === 'squad'
                ? squads.find(({ id }) => id === selected.id)?.leadId : item.defaultAgentId
              const profile = {
                host: hosts.find(({ id }) => id === item.hostId), cwd: item.directory,
                agent: agents.find(({ id }) => id === selectedAgent),
                value: Object.hasOwn(settings, item.id) ? settings[item.id] || undefined : item.executionSettings,
              }
              const expanded = editingSettings === item.id
              return <Fragment key={item.id}><tr>
                <th scope="row"><small>{number}</small><span>{item.title}</span></th>
                <td><PlanOwner item={item} number={number || item.title} value={selected} disabled={executing}
                  onChange={(assignee) => changeAssignee(item, assignee)} />
                  {item.continueAgentChat && !Object.hasOwn(assignments, item.id) && <small>从 Agent 会话分支</small>}
                  {item.canQueue && <button type="button" className="work-plan-execution-toggle" aria-expanded={expanded}
                    aria-label={(number || item.title) + ' 执行设置'} disabled={executing}
                    onClick={() => setEditingSettings(expanded ? undefined : item.id)}>
                    <SlidersHorizontal size={13} /><WorkExecutionSettingsSummary {...profile} />
                  </button>}
                </td>
                <td>{item.prerequisites.length ? <ul>{item.prerequisites.map((dependency) => {
                  const name = [taskNumber(dependency), dependency.title].filter(Boolean).join(' ')
                  return <li key={dependency.id}>
                    <span title={name ? undefined : dependency.id}>{name || '前置卡不可用'}</span>
                    {dependency.status && <small> · {workStatusLabels[dependency.status]}</small>}
                  </li>
                })}</ul> : <span className="quiet" aria-label="无前置依赖">—</span>}</td>
                <td>
                  <span className={'work-state state-' + (item.status || 'unavailable')}>
                    {item.statusLabel || (item.status ? workStatusLabels[item.status] : '不可用')}
                  </span>
                  {item.issue && <small className="work-plan-preview-issue">{item.issue}</small>}
                </td>
              </tr>{item.canQueue && expanded && <tr className="work-plan-settings-row"><td colSpan={4}>
                <WorkExecutionSettingsFields {...profile} label={(number || item.title) + ' 执行设置'} disabled={executing}
                  onChange={(value) => setSettings((previous) => ({ ...previous, [item.id]: value ?? null }))} />
              </td></tr>}</Fragment>
            })}{!current.items.length && <tr><td colSpan={4}>这组计划暂无任务。</td></tr>}</tbody>
          </table>
        </div>
      </> : !error && <p role="status">正在读取计划…</p>}
      {error && <div className="work-plan-preview-error">
        <p className="check-error" role="alert">{error}</p>
        <button className="button secondary compact" type="button" onClick={refreshPreview}
          title={Object.keys(assignments).length || Object.keys(settings).length ? '舍弃尚未确认的修改' : undefined}>重新加载</button>
      </div>}
      <div className="form-actions work-plan-preview-actions">
        {current && <span className="quiet" role="status">{current.items.length} 张卡 · {queueable} 张待入队</span>}
        <button className="button secondary" type="button" disabled={executing} onClick={onClose}>取消</button>
        <button className="button primary" type="button" disabled={!queueable || executing} onClick={() => void execute()}>
          {executing && <LoaderCircle size={15} className="task-composer-spinner" />}确认并执行
        </button>
      </div>
    </div>
  </Dialog>
}
