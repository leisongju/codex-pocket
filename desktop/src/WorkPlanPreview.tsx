import { taskCode } from './taskCodes'
import { Fragment, useEffect, useRef, useState } from 'react'
import { LoaderCircle, SlidersHorizontal } from 'lucide-react'
import { Dialog, errorText } from './components'
import { pocket } from './desktop'
import type { CodexMessage, HostProfile, LocalProject, TeamAgent, TeamSquad, WorkAssignee, WorkExecutionSettings, WorkItem, WorkPlanDispatchResult, WorkPlanOwner, WorkPlanPrerequisite, WorkPlanPreviewData, WorkPlanPreviewItem, WorkPlanSession, WorkPlanSessionMode } from './desktop'
import { WorkExecutionSettingsFields, WorkExecutionSettingsSummary } from './WorkExecutionSettingsFields'
import { workStatusLabels } from './WorkViews'
import { loadLocalWork, saveLocalWork } from './workFeatures'
import { currentExecutionChat } from './collaborationLinks'
import './WorkPlanPreview.css'

interface Props {
  workspaceId: string
  requestId: string
  hosts: HostProfile[]
  agents: TeamAgent[]
  squads: TeamSquad[]
  relatedItems: WorkItem[]
  projects: LocalProject[]
  onOpenTask: (id: string) => void
  onOpenThread: (id: string, hostId: string, directory: string, focus?: { turnId?: string; messageId?: string }) => void
  onClose: () => void
  onExecuted: (result: WorkPlanDispatchResult) => void
}

const assigneeKey = (assignee?: WorkAssignee | null) => assignee ? assignee.kind + ':' + assignee.id : ''
const results = { ready: '立即入队', waiting: '等待依赖', skipped: '跳过' } as const
type Result = keyof typeof results
type PreviousItem = Pick<WorkPlanPreviewItem, 'id' | 'number' | 'taskCode' | 'title' | 'assigneeName'> & { links: string[] }
type SourceSession = WorkPlanSession & { turnId?: string; messageId?: string }
const sessionLabels = { fresh: '新建执行会话', fork: '从 Agent 会话分支', resume: '续用关联会话' }
const itemSnapshot = ({ id, number, taskCode, title, assigneeName, prerequisites }: WorkPlanPreviewItem): PreviousItem =>
  ({ id, number, taskCode, title, assigneeName, links: prerequisites.map(related => related.id).sort() })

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

export function WorkPlanPreview({ workspaceId, requestId, hosts, agents, squads, projects, relatedItems, onOpenTask, onOpenThread, onClose, onExecuted }: Props) {
  const [preview, setPreview] = useState<{ workspaceId: string; data: WorkPlanPreviewData }>()
  const [assignments, setAssignments] = useState<Record<string, WorkPlanOwner | null>>({})
  const [settings, setSettings] = useState<Record<string, WorkExecutionSettings | null>>({})
  const [links, setLinks] = useState<Record<string, string[]>>({})
  const [modes, setModes] = useState<Record<string, WorkPlanSessionMode>>({})
  const [resultFilter, setResultFilter] = useState<Result>()
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [bulkOwner, setBulkOwner] = useState('unchanged')
  const [bulkSettings, setBulkSettings] = useState<WorkExecutionSettings>()
  const [focused, setFocused] = useState<string>()
  const [batchView, setBatchView] = useState(false)
  const [editingLinks, setEditingLinks] = useState<string>()
  const [linkQuery, setLinkQuery] = useState('')
  const [baseline, setBaseline] = useState<PreviousItem[]>()
  const [changingPause, setChangingPause] = useState(false)
  const [targetPreview, setTargetPreview] = useState<{ assignments: typeof assignments; settings: typeof settings; rows: WorkPlanPreviewItem[] }>()
  const [directoryChecks, setDirectoryChecks] = useState<Record<string, { status: string; issue?: string }>>({})
  const [sourcePreview, setSourcePreview] = useState<{ session: SourceSession; label: string; messages?: CodexMessage[]; error?: string }>()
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
      setLinks({})
      setModes({})
      setSelectedIds([])
      const key = ['pocket.work.plan.preview', workspaceId, result.sourceKey || requestId, result.title].join('.')
      const previous = loadLocalWork<{ revision: string; items: PreviousItem[]; baseline?: PreviousItem[] } | null>(key, null)
      const before = previous?.revision === result.revision ? previous.baseline : previous?.items
      setBaseline(before)
      saveLocalWork(key, { revision: result.revision, items: result.items.map(itemSnapshot), baseline: before })
      setEditingSettings(undefined)
      setError('')
      setPreview({ workspaceId, data: result })
    }).catch((failure: unknown) => {
      if (active) setError(errorText(failure))
    })
    return () => { active = false }
  }, [workspaceId, requestId, reload])

  const current = preview?.workspaceId === workspaceId && preview.data.requestId === requestId ? preview.data : undefined
  const hasTargetEdits = !!(Object.keys(assignments).length || Object.keys(settings).length)
  const targetsReady = !hasTargetEdits || targetPreview?.assignments === assignments && targetPreview.settings === settings
  const projectedTargets = new Map((targetsReady ? targetPreview?.rows || [] : []).map(item => [item.id, item]))
  useEffect(() => {
    if (!hasTargetEdits) return
    let active = true
    const targetEdits = [...new Set([...Object.keys(assignments), ...Object.keys(settings)])].map(id => ({ id,
      ...(Object.hasOwn(assignments, id) && { assignee: assignments[id] }), ...(Object.hasOwn(settings, id) && { settings: settings[id] }) }))
    void pocket.previewWorkPlan({ workspaceId, requestId, targetEdits }).then(result => {
      if (active) setTargetPreview({ assignments, settings, rows: result.items })
    }).catch(failure => { if (active) setError(errorText(failure)) })
    return () => { active = false }
  }, [workspaceId, requestId, assignments, settings, hasTargetEdits])
  const taskNumber = (item: { number?: number; taskCode?: string }) => taskCode(item, current?.taskPrefix || 'CP')
  const rows = current?.items || []
  const byId = new Map(rows.map(row => [row.id, row]))
  const candidateById = new Map(relatedItems.map(item => [item.id, item]))
  const allLinks = new Map(relatedItems.map(item => [item.id, item.dependencies || []]))
  for (const row of rows) allLinks.set(row.id, links[row.id] || row.prerequisites.map(dep => dep.id))
  function reaches(source: string, destination: string, seen = new Set<string>()): boolean {
    if (source === destination) return true
    if (seen.has(source)) return false
    seen.add(source)
    return (allLinks.get(source) || []).some(id => reaches(id, destination, seen))
  }
  function prerequisites(item: WorkPlanPreviewItem): WorkPlanPrerequisite[] {
    const prior = new Map(item.prerequisites.map(dependency => [dependency.id, dependency]))
    return (allLinks.get(item.id) || []).map(id => {
      const existing = prior.get(id)
      if (existing) return existing
      const card = candidateById.get(id)
      if (!card) return { id }
      const chat = currentExecutionChat(card, projects.find(project => project.id === card.projectId)?.hostId)
      return { id, number: card.number, taskCode: card.taskCode, title: card.title, status: card.status, briefing: card.summary,
        files: card.deliverables, session: chat && { ...chat, mode: 'resume', turnId: card.attempts?.filter(attempt => attempt.sessionId === chat.id).at(-1)?.turnId } }
    })
  }
  function isWaiting(item: WorkPlanPreviewItem, dependency: WorkPlanPrerequisite) {
    return dependency.status !== 'done' && !(dependency.status === 'canceled' && item.allowCanceledDependencies)
  }
  const dependencyErrors = new Map(rows.filter(item => item.canQueue).flatMap(item => {
    const deps = prerequisites(item)
    const text = deps.some(dep => !dep.status) ? '有前置任务已删除或不可用' : deps.some(dep => reaches(dep.id, item.id)) ? '前置任务形成循环' : undefined
    return text ? [[item.id, text] as const] : []
  }))
  const outcomes = new Map<string, Result>(rows.map(item => [item.id, !item.canQueue ? 'skipped' :
    prerequisites(item).some(dep => isWaiting(item, dep)) ? 'waiting' : 'ready']))
  const counts = { ready: 0, waiting: 0, skipped: 0 }
  for (const value of outcomes.values()) counts[value]++
  const queueable = counts.ready + counts.waiting
  const unavailableModes = new Set(rows.filter(item => {
    if (!item.canQueue) return false
    const mode = modes[item.id] || item.sessionMode
    const target = projectedTargets.get(item.id) || item
    return mode === 'fork' && !target.forkSource || mode === 'resume' && !target.resumeSource
  }).map(item => item.id))
  const batches = new Map<string, number>()
  function batchNumber(item: WorkPlanPreviewItem, seen = new Set<string>()): number {
    const cached = batches.get(item.id)
    if (cached !== undefined) return cached
    if (seen.has(item.id) || !item.canQueue || dependencyErrors.has(item.id)) return 0
    const next = new Set(seen).add(item.id)
    let batch = 1
    for (const dep of prerequisites(item).filter(dep => isWaiting(item, dep))) {
      const related = byId.get(dep.id)
      const previous = related ? batchNumber(related, next) : 0
      if (!previous) { batch = 0; break }
      batch = Math.max(batch, previous + 1)
    }
    batches.set(item.id, batch)
    return batch
  }
  const displayed = rows.filter(item => !resultFilter || outcomes.get(item.id) === resultFilter)
  if (batchView) displayed.sort((left, right) => (batchNumber(left) || Infinity) - (batchNumber(right) || Infinity))
  const selectedRows = rows.filter(item => item.canQueue && selectedIds.includes(item.id))
  const commonOwners = selectedRows[0]?.assignees.filter(owner => selectedRows.every(item => item.assignees.some(option => assigneeKey(option) === assigneeKey(owner)))) || []
  const previousById = new Map(baseline?.map(item => [item.id, item]))
  const removedItems = baseline?.filter(item => !byId.get(item.id)?.status) || []
  const edited = !!(Object.keys(assignments).length || Object.keys(settings).length || Object.keys(links).length || Object.keys(modes).length)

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

  function openTask(id: string) {
    onClose()
    onOpenTask(id)
  }

  function sessionLink(session: SourceSession, label: string) {
    return session.id && session.hostId ? <button type="button" className="button text-button compact work-plan-source"
      title={session.directory || session.id} onClick={() => {
        const host = hosts.find(({ id }) => id === session.hostId)
        if (!host) { setSourcePreview({ session, label, error: '执行环境已移除。' }); return }
        setSourcePreview({ session, label })
        void pocket.readThread({ id: session.id!, host: host.alias || undefined, limit: 12 }).then(result => {
          setSourcePreview(previous => previous?.session === session ? { ...previous, messages: result.messages.filter(message => message.role !== 'activity') } : previous)
        }).catch(failure => setSourcePreview(previous => previous?.session === session ? { ...previous, error: errorText(failure) } : previous))
      }}>{label}</button> : <small>{label}</small>
  }

  async function pausePlan() {
    if (!current || changingPause) return
    setChangingPause(true)
    setError('')
    try { setPreview({ workspaceId, data: await pocket.setWorkPlanPaused({ workspaceId, requestId, paused: !current.paused }) }) }
    catch (failure) { setError(errorText(failure)) }
    finally { setChangingPause(false) }
  }

  async function checkDirectory(host: HostProfile, directory: string) {
    const key = JSON.stringify([host.id, directory])
    setDirectoryChecks(previous => ({ ...previous, [key]: { status: '正在检查…' } }))
    try {
      const diagnosis = await pocket.diagnoseCodex({ host: host.alias || undefined, cwd: directory })
      const result = diagnosis.checks.find(check => check.id === 'directory')
      const status = result?.status === 'ok' ? '目录可用' : result?.status === 'failed' ? '目录无法访问' : '连接尚未就绪'
      setDirectoryChecks(previous => ({ ...previous, [key]: { status, issue: result?.error } }))
    } catch (failure) { setDirectoryChecks(previous => ({ ...previous, [key]: { status: '检查失败', issue: errorText(failure) } })) }
  }

  async function execute() {
    if (!current || !queueable || submitting.current || dependencyErrors.size || unavailableModes.size || current.paused || !targetsReady) return
    submitting.current = true
    setExecuting(true)
    setError('')
    try {
      const result = await pocket.executeWorkPlan({
        workspaceId, requestId, revision: current.revision,
        assignments: Object.entries(assignments).map(([id, assignee]) => ({ id, assignee })),
        executionSettings: Object.entries(settings).map(([id, settings]) => ({ id, settings })),
        dependencies: Object.entries(links).map(([id, dependencies]) => ({ id, dependencies })),
        sessionModes: Object.entries(modes).map(([id, mode]) => ({ id, mode })),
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
        <div className="work-plan-filters" role="group" aria-label="派发预览筛选">
          <button className="button secondary compact" type="button" aria-pressed={!resultFilter} onClick={() => setResultFilter(undefined)}>全部 {rows.length}</button>
          {(Object.entries(results) as [Result, string][]).map(([key, label]) => <button className="button secondary compact" type="button" key={key}
            aria-pressed={resultFilter === key} onClick={() => setResultFilter(resultFilter === key ? undefined : key)}>{label} {counts[key]}</button>)}
          <button className="button secondary compact" type="button" aria-pressed={batchView} onClick={() => setBatchView(!batchView)}>并行批次</button>
          {focused && <button className="button text-button compact" onClick={() => setFocused(undefined)}>清除分支高亮</button>}
        </div>
        {sourcePreview && <section className="work-plan-source-preview" aria-label={sourcePreview.label}>
          <header><strong>{sourcePreview.label}</strong>
            <button className="button text-button compact" type="button" onClick={() => {
              const { session } = sourcePreview
              onClose()
              onOpenThread(session.id!, session.hostId!, session.directory || '', { turnId: session.turnId, messageId: session.messageId })
            }}>打开完整会话</button>
            <button className="button text-button compact" type="button" onClick={() => setSourcePreview(undefined)}>关闭预览</button></header>
          {sourcePreview.error ? <p className="check-error" role="alert">{sourcePreview.error}</p> : !sourcePreview.messages ? <small role="status">正在读取会话…</small>
            : sourcePreview.messages.length ? sourcePreview.messages.map(message => <p key={message.id}>
              <strong>{message.role === 'user' ? '用户' : 'Codex'}</strong> · {message.text.slice(0, 800)}{message.text.length > 800 && '…'}
            </p>) : <small>没有可预览的消息。</small>}
        </section>}
        {selectedRows.length > 0 && <fieldset className="work-plan-bulk" disabled={executing}>
          <legend>已选 {selectedRows.length} 张卡</legend>
          <label>统一负责人<select value={bulkOwner} onChange={event => setBulkOwner(event.target.value)}>
            <option value="unchanged">沿用现有负责人</option><option value="">默认 Codex</option>
            {commonOwners.map(owner => <option key={assigneeKey(owner)} value={assigneeKey(owner)}>{owner.name}</option>)}
          </select></label>
          <WorkExecutionSettingsFields host={hosts.find(({ id }) => id === selectedRows[0].hostId)} cwd={selectedRows[0].directory}
            value={bulkSettings} onChange={setBulkSettings} label="所选任务执行设置" />
          <button type="button" className="button secondary compact" disabled={bulkOwner === 'unchanged' && !bulkSettings} onClick={() => {
            if (bulkOwner !== 'unchanged') {
              const common = commonOwners.find(owner => assigneeKey(owner) === bulkOwner)
              const value = common ? { id: common.id, kind: common.kind } : null
              setAssignments(previous => ({ ...previous, ...Object.fromEntries(selectedRows.map(({ id }) => [id, value])) }))
            }
            if (bulkSettings) setSettings(previous => ({ ...previous, ...Object.fromEntries(selectedRows.map(({ id, executionSettings }) =>
              [id, { ...(Object.hasOwn(previous, id) ? previous[id] : executionSettings), ...bulkSettings }])) }))
          }}>应用到所选任务</button>
        </fieldset>}
        <div className="work-plan-preview-scroll" role="region" aria-label="计划任务列表" tabIndex={0}>
          <table className="work-plan-preview-table">
            <colgroup><col /><col /><col /><col /></colgroup>
            <thead><tr>
              <th scope="col">任务</th>
              <th scope="col">负责人</th>
              <th scope="col">前置依赖</th>
              <th scope="col">状态</th>
            </tr></thead>
            <tbody>{displayed.map((item) => {
              const number = taskNumber(item)
              const target = projectedTargets.get(item.id) || item
              const selected = Object.hasOwn(assignments, item.id) ? assignments[item.id] : item.assignee
              const selectedAgent = selected?.kind === 'agent' ? selected.id : selected?.kind === 'squad'
                ? squads.find(({ id }) => id === selected.id)?.leadId : item.defaultAgentId
              const profile = {
                host: hosts.find(({ id }) => id === target.hostId), cwd: target.directory,
                agent: agents.find(({ id }) => id === selectedAgent),
                value: Object.hasOwn(settings, item.id) ? settings[item.id] || undefined : item.executionSettings,
              }
              const expanded = editingSettings === item.id
              const dependencyEditor = editingLinks === item.id
              const deps = prerequisites(item)
              const selectedMode = modes[item.id] || item.sessionMode || 'automatic'
              const session = selectedMode === 'fresh' ? { mode: 'fresh' as const } : selectedMode === 'fork' ? target.forkSource
                : selectedMode === 'resume' ? target.resumeSource : target.session
              const checked = directoryChecks[JSON.stringify([profile.host?.id, target.directory])]
              const original = previousById.get(item.id)
              const snapshot = itemSnapshot(item)
              const differences = original ? [original.title !== item.title && '标题已更新',
                original.assigneeName !== item.assigneeName && ((original.assigneeName || '默认 Codex') + ' → ' + item.assigneeName),
                original.links.join('\0') !== snapshot.links.join('\0') && '前置依赖已更新'].filter(Boolean) : []
              const batch = batchNumber(item)
              return <Fragment key={item.id}><tr data-branch={focused && (focused === item.id || reaches(item.id, focused)) ? 'true' : undefined}>
                <th scope="row"><small>{item.canQueue && <input type="checkbox" aria-label={'选择任务 ' + (number || item.title)}
                  checked={selectedIds.includes(item.id)} onChange={event => {
                    setSelectedIds(previous => event.target.checked ? [...previous, item.id] : previous.filter(id => id !== item.id))
                    setBulkOwner('unchanged')
                  }} />} {number}</small><span>{item.title}</span>
                  {batchView && <small>{batch ? '第 ' + batch + ' 批' : item.canQueue ? '等待其他前置' : '跳过'}</small>}
                  {baseline && item.status && !original && <small className="work-plan-change">新增</small>}
                  {!item.status && <small className="work-plan-change">已移除</small>}
                  {item.status && differences.map(change => <small className="work-plan-change" key={String(change)}>{change}</small>)}
                  {!item.canQueue && item.status === 'running' && <small>执行中 · 只读</small>}
                </th>
                <td><PlanOwner item={item} number={number || item.title} value={selected} disabled={executing}
                  onChange={(assignee) => changeAssignee(item, assignee)} />
                  {profile.agent && <small title={profile.agent.description}>{[profile.agent.role,
                    profile.agent.projectId ? projects.find(project => project.id === profile.agent?.projectId)?.name : '跨项目 Agent',
                    profile.agent.chat ? '有关联会话' : '未绑定会话'].filter(Boolean).join(' · ')}</small>}
                  {profile.host && target.directory && <small>{profile.host.name} · {target.directory}
                    <button type="button" className="button text-button compact work-plan-source" disabled={checked?.status === '正在检查…'}
                      onClick={() => void checkDirectory(profile.host!, target.directory!)}>检查执行目录</button>
                    {checked && <span role="status" title={checked.issue}>{checked.status}</span>}
                    {checked?.status === '目录无法访问' && <button type="button" className="button text-button compact work-plan-source"
                      onClick={() => openTask(item.id)}>打开任务以更新目录</button>}
                  </small>}
                  {item.canQueue && <label className="work-plan-mode">执行会话<select value={selectedMode} disabled={executing} onChange={event =>
                    setModes(previous => ({ ...previous, [item.id]: event.target.value as WorkPlanSessionMode }))}>
                    <option value="automatic">自动选择</option><option value="fresh">{sessionLabels.fresh}</option>
                    <option value="fork" disabled={!target.forkSource}>{sessionLabels.fork}</option>
                    <option value="resume" disabled={!target.resumeSource}>{sessionLabels.resume}</option>
                  </select></label>}
                  {!targetsReady ? <small>正在核对执行会话…</small> : session && sessionLink(session, sessionLabels[session.mode])}
                  {targetsReady && unavailableModes.has(item.id) && <small className="work-plan-preview-issue">所选会话已不可用，请重新选择。</small>}
                  {item.canQueue && <button type="button" className="work-plan-execution-toggle" aria-expanded={expanded}
                    aria-label={(number || item.title) + ' 执行设置'} disabled={executing}
                    onClick={() => setEditingSettings(expanded ? undefined : item.id)}>
                    <SlidersHorizontal size={13} /><WorkExecutionSettingsSummary {...profile} />
                  </button>}
                </td>
                <td>{deps.length ? <ul>{deps.map((dependency) => {
                  const name = [taskNumber(dependency), dependency.title].filter(Boolean).join(' ')
                  return <li key={dependency.id}>
                    <button className="button text-button compact work-plan-source" type="button" disabled={!dependency.status} aria-pressed={focused === dependency.id}
                      onClick={() => setFocused(focused === dependency.id ? undefined : dependency.id)}>{name || '前置卡不可用'}</button>
                    {dependency.status && <small> · {workStatusLabels[dependency.status]}</small>}
                    {dependency.status && <details className="work-plan-evidence"><summary>交接与证据</summary>
                      <button className="button text-button compact" type="button" onClick={() => openTask(dependency.id)}>打开前置卡</button>
                      {dependency.briefing && <p>{dependency.briefing}</p>}
                      {dependency.session && sessionLink(dependency.session, '打开交付会话')}
                      {dependency.files?.map((file, index) => <div key={file.path + index}>{file.label || file.path}
                        {file.sessionId && sessionLink({ mode: 'resume', id: file.sessionId, hostId: file.hostId || dependency.session?.hostId,
                          directory: file.directory, messageId: file.messageId }, '打开证据消息')}</div>)}
                    </details>}
                  </li>
                })}</ul> : <span className="quiet" aria-label="无前置依赖">—</span>}
                {item.canQueue && <button className="button text-button compact" type="button" aria-expanded={dependencyEditor} onClick={() => {
                  setEditingLinks(dependencyEditor ? undefined : item.id); setLinkQuery('')
                }}>编辑依赖</button>}
                </td>
                <td>
                  <span className={'work-state state-' + (item.status || 'unavailable')}>
                    {item.statusLabel || (item.status ? workStatusLabels[item.status] : '不可用')}
                  </span>
                  {item.paused && <small>已暂停派发</small>}
                  {item.canQueue && !dependencyErrors.has(item.id) && <small>{results[outcomes.get(item.id) || 'skipped']}</small>}
                  {(dependencyErrors.get(item.id) || target.issue && !/前置任务不可用/.test(target.issue)) && <small className="work-plan-preview-issue" role="status">
                    {dependencyErrors.get(item.id) || target.issue}
                  </small>}
                </td>
              </tr>{item.canQueue && expanded && <tr className="work-plan-settings-row"><td colSpan={4}>
                <WorkExecutionSettingsFields {...profile} label={(number || item.title) + ' 执行设置'} disabled={executing}
                  onChange={(value) => setSettings((previous) => ({ ...previous, [item.id]: value ?? null }))} />
              </td></tr>}{dependencyEditor && <tr className="work-plan-settings-row"><td colSpan={4}>
                <fieldset className="work-dependency-fields" disabled={executing}>
                  <legend>{number || item.title} 前置依赖</legend>
                  <input aria-label="搜索前置任务" type="search" value={linkQuery} onChange={event => setLinkQuery(event.target.value)} />
                  {[...new Map([...deps, ...relatedItems].map(entry => [entry.id, entry])).values()].filter(candidate =>
                    candidate.id !== item.id && (deps.some(dep => dep.id === candidate.id) ||
                    (taskNumber(candidate) + ' ' + (candidate.title || '')).toLowerCase().includes(linkQuery.trim().toLowerCase()))).map(candidate => {
                    const checked = deps.some(dep => dep.id === candidate.id)
                    return <label className="work-toggle" key={candidate.id}><input type="checkbox" checked={checked} onChange={event => {
                      const old = deps.map(dep => dep.id)
                      const next = event.target.checked ? [...old, candidate.id] : old.filter(id => id !== candidate.id)
                      setLinks(previous => ({ ...previous, [item.id]: next }))
                      setBatchView(true)
                    }} />{taskNumber(candidate)} {candidate.title || '前置卡不可用'}</label>
                  })}
                </fieldset>
              </td></tr>}</Fragment>
            })}{!displayed.length && <tr><td colSpan={4}>{rows.length ? '没有匹配的任务。' : '这组计划暂无任务。'}</td></tr>}</tbody>
          </table>
        </div>
        {removedItems.length > 0 && <details><summary>移除 {removedItems.length} 张卡</summary><ul>{removedItems.map(item =>
          <li className="work-plan-change" key={item.id}>{taskNumber(item)} · {item.title}</li>)}</ul></details>}
        {!!current.waiting && <div className="work-plan-filters">
          <span className="quiet">已启动 {current.started || 0} · 待派发 {current.waiting}</span>
          <button className="button secondary compact" type="button" disabled={changingPause || executing || edited} onClick={() => void pausePlan()}>
            {current.paused ? '继续后续派发' : '暂停后续派发'}</button>
        </div>}
      </> : !error && <p role="status">正在读取计划…</p>}
      {error && <div className="work-plan-preview-error">
        <p className="check-error" role="alert">{error}</p>
        <button className="button secondary compact" type="button" onClick={refreshPreview}
          title={edited ? '舍弃尚未确认的修改' : undefined}>重新加载</button>
      </div>}
      <div className="form-actions work-plan-preview-actions">
        {current && <span className="quiet" role="status">立即入队 {counts.ready} · 等待依赖 {counts.waiting} · 跳过 {counts.skipped}</span>}
        <button className="button secondary" type="button" disabled={executing || changingPause} onClick={onClose}>关闭</button>
        <button className="button primary" type="button" disabled={!queueable || executing || changingPause || !targetsReady || !!dependencyErrors.size || !!unavailableModes.size || current?.paused} onClick={() => void execute()}>
          {executing && <LoaderCircle size={15} className="task-composer-spinner" />}确认并执行
        </button>
      </div>
    </div>
  </Dialog>
}
