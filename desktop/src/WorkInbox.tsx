import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Archive, ArrowUpRight, Bell, CheckCheck, ChevronRight, CircleAlert, ClipboardCheck, Clock, Inbox, Mail, MailOpen } from 'lucide-react'
import type { AutomationRun, CodexEvent, TeamAgent, WorkItem, WorkflowRun } from './desktop'
import { loadLocalWork, saveLocalWork } from './workFeatures'
import { workDate } from './workDates'
import { AgentAvatar } from './AgentAvatar'
import './InboxRows.css'

interface Sources {
  workspaceId: string
  items: readonly WorkItem[]
  approvalRunIds: ReadonlySet<string>
  approvalIds?: ReadonlyMap<string, readonly string[]>
  workflowRuns?: readonly WorkflowRun[]
  automationRuns?: readonly AutomationRun[]
  requests?: ReadonlyMap<string, { label: string; actor?: string; agentId?: string; chat?: InboxChatTarget }>
  agents?: readonly TeamAgent[]
  standaloneApprovals?: readonly { id: string; sessionId: string; hostId: string; directory?: string; title?: string; at: number; projectId?: string; agentId?: string }[]
  projects?: readonly { id: string; name: string }[]
}

type InboxKind = 'approval' | 'review' | 'work' | 'workflow' | 'automation'
type InboxChatTarget = { type: 'chat'; id: string; hostId: string; directory?: string; workId?: string }
export type InboxTarget = { type: 'work'; id: string } | { type: 'workflow'; id: string; runId: string } | { type: 'automation'; id: string; runId: string } | InboxChatTarget
interface InboxRecord {
  id: string
  title: string
  at: number
  kind: InboxKind
  subTitle?: string
  agentId?: string
  target: InboxTarget
  read?: boolean
  archived?: boolean
  snoozedUntil?: number
  snoozedRunId?: string
  projectId?: string
  runId?: string
}

const descriptions: Record<InboxKind, string> = {
  approval: 'Codex 等待确认', review: '任务等待验收', work: '任务执行异常', workflow: '工作流执行异常', automation: '自动化执行异常',
}

export function nativeRequestLabel(request: CodexEvent) {
  if (request.method?.includes('/permissions/')) return '等待权限审批'
  if (request.method === 'mcpServer/elicitation/request' || request.method?.includes('requestUserInput') || Array.isArray(request.params?.questions)) return '等待人工输入'
  return '等待操作确认'
}

function recordsFrom({ workspaceId, items, approvalRunIds, approvalIds, workflowRuns, automationRuns, standaloneApprovals, requests }: Sources) {
  const records: InboxRecord[] = []
  const linkedWork = new Set<string>()
  const projectsByWork = new Map<string, string | undefined>()
  const workIds = new Set<string>()
  for (const item of items) {
    if (item.workspaceId !== workspaceId) continue
    workIds.add(item.id)
    projectsByWork.set(item.id, item.projectId)
    const lastAttempt = item.runId ? item.attempts?.find(({ id }) => id === item.runId) : item.attempts?.at(-1)
    const sessionId = lastAttempt?.sessionId || item.sessionId
    const itemHostId = item.sessionHostId || item.hostId
    const hostId = lastAttempt?.sessionId && lastAttempt.sessionId !== item.sessionId
      ? lastAttempt.hostId : lastAttempt?.sessionId && lastAttempt.hostId || itemHostId
    const directory = (lastAttempt?.hostId === hostId ? lastAttempt?.directory : undefined) || (itemHostId === hostId ? item.directory : undefined)
    const target: InboxTarget = sessionId && hostId
      ? { type: 'chat', id: sessionId, hostId, directory, workId: item.id }
      : { type: 'work', id: item.id }
    const at = item.updatedAt
    const agentId = lastAttempt?.agentId || (item.assignee?.kind === 'agent' ? item.assignee.id : undefined)
    const metadata = { projectId: item.projectId, runId: item.runId, agentId }
    if (item.status === 'running' && item.runId && approvalRunIds.has(item.runId)) {
      for (const approvalId of approvalIds?.get(item.runId) || [item.runId]) {
        const request = requests?.get(approvalId)
        records.push({ id: 'approval:' + approvalId, title: item.title, at, ...metadata, kind: 'approval', target: request?.chat ? { ...request.chat, workId: item.id } : target, agentId: request?.agentId || metadata.agentId,
          subTitle: request && [request.actor, request.label].filter(Boolean).join(' · ') })
      }
    }
    if (item.status === 'review') {
      const event = item.events?.slice().reverse().find((entry) => entry.toStatus === 'review')
      records.push({ id: 'review:' + (event?.id || lastAttempt?.id || item.id + ':' + at), title: item.title, at: event?.at || lastAttempt?.finishedAt || at, target, ...metadata, kind: 'review' })
    }
    if (item.status === 'failed' || (item.status === 'blocked' && item.error)) {
      const event = item.events?.slice().reverse().find((entry) => entry.toStatus === item.status)
      records.push({ id: 'work:' + (event?.id || lastAttempt?.id || item.id + ':' + at), title: item.title,
        at: lastAttempt?.finishedAt || event?.at || at, subTitle: item.error, target, ...metadata, kind: 'work' })
      linkedWork.add(item.id)
    }
  }
  const approvals = new Set(records.map(({ id }) => id))
  for (const item of standaloneApprovals || []) {
    const id = 'approval:' + item.id
    if (approvals.has(id)) continue
    records.push({ id, title: item.title || 'Codex 会话', at: item.at, kind: 'approval', projectId: item.projectId, agentId: item.agentId, subTitle: requests?.get(item.id)?.label,
      target: { type: 'chat', id: item.sessionId, hostId: item.hostId, directory: item.directory } })
  }
  for (const run of workflowRuns || []) {
    if ((run.status !== 'failed' && run.status !== 'interrupted') || (run.workId && linkedWork.has(run.workId))) continue
    const taskId = run.taskId
    const failed = run.tasks.filter((task) => task.status === 'failed' && task.sessionId)
    const task = (taskId ? run.tasks.find(({ id }) => id === taskId) : undefined) || (failed.length === 1 ? failed[0] : undefined)
    const target: InboxTarget = task?.sessionId
      ? { type: 'chat', id: task.sessionId, hostId: task.executionHostId || task.hostId || run.hostId,
          directory: task.executionDirectory || task.directory || run.directory, workId: run.workId }
      : run.workId && workIds.has(run.workId) ? { type: 'work', id: run.workId } : { type: 'workflow', id: run.workflowId, runId: run.id }
    records.push({ id: 'workflow:' + run.id, title: run.title, at: run.finishedAt || run.startedAt, subTitle: run.error,
      kind: 'workflow', projectId: run.workId ? projectsByWork.get(run.workId) : undefined, target, agentId: task?.agentId })
  }
  for (const run of automationRuns || []) {
    if ((run.workspaceId && run.workspaceId !== workspaceId) || (!run.workspaceId && (!run.workId || !workIds.has(run.workId)))) continue
    if ((run.status !== 'failed' && run.status !== 'interrupted') || (run.workId && linkedWork.has(run.workId))) continue
    const target: InboxTarget = run.sessionId && run.hostId
      ? { type: 'chat', id: run.sessionId, hostId: run.hostId, directory: run.directory, workId: run.workId }
      : run.workId && workIds.has(run.workId) ? { type: 'work', id: run.workId } : { type: 'automation', id: run.automationId, runId: run.id }
    records.push({ id: 'automation:' + run.id, title: run.name || '自动化执行', at: run.finishedAt || run.startedAt, subTitle: run.error,
      kind: 'automation', projectId: run.workId ? projectsByWork.get(run.workId) : undefined, target })
  }
  return records
}

function mergeRecords(current: readonly InboxRecord[], incoming: readonly InboxRecord[]) {
  const merged = new Map(current.map((record) => [record.id, record]))
  for (const item of incoming) {
    const before = merged.get(item.id)
    merged.set(item.id, { ...item, at: before?.at ?? item.at, read: before?.read, archived: before?.archived, snoozedUntil: before?.snoozedUntil, snoozedRunId: before?.snoozedRunId })
  }
  return [...merged.values()].sort((a, b) => b.at - a.at).slice(0, 400)
}

type InboxPreferences = Record<string, InboxKind[]>
const defaultKinds: InboxKind[] = ['approval', 'review']
type InboxPatch = Pick<InboxRecord, 'read' | 'archived' | 'snoozedUntil' | 'snoozedRunId'>
const isAction = (item: InboxRecord, active: ReadonlySet<string>) => !defaultKinds.includes(item.kind) || active.has(item.id) || !!item.snoozedUntil || !!item.snoozedRunId
const snoozed = (item: InboxRecord, now: number, activeRuns: ReadonlySet<string>) =>
  (item.snoozedUntil || 0) > now || (!!item.snoozedRunId && activeRuns.has(item.snoozedRunId))

export function useWorkInbox(sources: Sources) {
  const key = 'pocket.work.inbox.' + sources.workspaceId
  const [snapshot, setSnapshot] = useState(() => ({ key, records: loadLocalWork<InboxRecord[]>(key, []) }))
  const preferencesKey = key + '.subscriptions'
  const [preferenceState, setPreferenceState] = useState(() => ({ key: preferencesKey, values: loadLocalWork<InboxPreferences>(preferencesKey, {}) }))
  const preferences = preferenceState.key === preferencesKey ? preferenceState.values : loadLocalWork<InboxPreferences>(preferencesKey, {})
  const [now, setNow] = useState(Date.now)
  const { workspaceId, items, approvalRunIds, approvalIds, workflowRuns, automationRuns, standaloneApprovals, requests } = sources
  const incoming = useMemo(() => recordsFrom({ workspaceId, items, approvalRunIds, approvalIds, workflowRuns, automationRuns, standaloneApprovals, requests }),
    [workspaceId, items, approvalRunIds, approvalIds, workflowRuns, automationRuns, standaloneApprovals, requests])
  const records = snapshot.key === key ? snapshot.records : loadLocalWork<InboxRecord[]>(key, [])
  const visible = mergeRecords(records, incoming)
  const active = new Set(incoming.map(({ id }) => id))
  const activeRuns = new Set(items.filter(({ status, runId }) => status === 'running' && runId).map(({ runId }) => runId!))
  const eligible = (item: InboxRecord) => (preferences[item.projectId || ''] ?? preferences['*'] ?? defaultKinds).includes(item.kind)
  const unread = (item: InboxRecord) => !item.read && !item.archived && !snoozed(item, now, activeRuns) && eligible(item) && isAction(item, active)
  const unreadRecords = visible.filter(unread)
  const unreadCount = unreadRecords.length

  useEffect(() => {
    setSnapshot((previous) => {
      const before = previous.key === key ? previous.records : loadLocalWork<InboxRecord[]>(key, [])
      const next = mergeRecords(before, incoming)
      return previous.key === key && JSON.stringify(next) === JSON.stringify(before) ? previous : { key, records: next }
    })
  }, [incoming, key])

  useEffect(() => {
    if (snapshot.key === key && sources.workspaceId) saveLocalWork(key, snapshot.records)
  }, [key, snapshot, sources.workspaceId])

  const wakeAt = Math.min(...visible.filter(({ snoozedUntil }) => (snoozedUntil || 0) > now).map(({ snoozedUntil }) => snoozedUntil!))
  useEffect(() => {
    if (!Number.isFinite(wakeAt)) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2 ** 31 - 1, Math.max(0, wakeAt - Date.now())))
    return () => clearTimeout(timer)
  }, [wakeAt, now])

  function update(ids: readonly string[] | undefined, patch: InboxPatch) {
    const selected = ids ? new Set(ids) : undefined
    setSnapshot((previous) => ({ key, records: mergeRecords(previous.key === key ? previous.records : records, incoming).map((item) =>
      (selected ? selected.has(item.id) : unread(item)) ? { ...item, ...patch } : item) }))
  }

  function setSubscription(projectId: string, kind: InboxKind, checked: boolean) {
    const current = preferences[projectId] ?? preferences['*'] ?? defaultKinds
    const values = { ...preferences, [projectId]: checked ? [...new Set([...current, kind])] : current.filter((entry) => entry !== kind) }
    setPreferenceState({ key: preferencesKey, values })
    saveLocalWork(preferencesKey, values)
  }

  function archive(ids: string[], archived = true) {
    const selected = new Set(ids)
    const before = visible.filter(({ id }) => selected.has(id))
    update(ids, { read: true, archived, snoozedUntil: undefined, snoozedRunId: undefined })
    return () => setSnapshot((previous) => {
      const originals = new Map(before.map((record) => [record.id, record]))
      return { key, records: mergeRecords(previous.key === key ? previous.records : records, incoming).map((record) => {
        const original = originals.get(record.id)
        return original && record.archived === archived ? { ...record, archived: original.archived, read: original.read,
          snoozedUntil: original.snoozedUntil, snoozedRunId: original.snoozedRunId } : record
      }) }
    })
  }

  return { records: visible, active, activeRuns, unreadCount, unreadRecords, isUnread: unread, agents: sources.agents || [], now, markRead: (id?: string) => update(id ? [id] : undefined, { read: true }),
    markVisibleRead: (ids: string[]) => update(ids, { read: true }),
    toggleRead: (id: string, read: boolean) => update([id], { read }),
    archive, projects: sources.projects || [], preferences, setSubscription, eligible,
    snooze: (id: string, until?: number, runId?: string) => {
      setNow(Date.now())
      update([id], { read: false, snoozedUntil: until, snoozedRunId: runId })
    } }
}

export type WorkInboxModel = ReturnType<typeof useWorkInbox>

export function MiniWorkInbox({ inbox, selected, expanded, onExpanded, onShow, onOpen }: {
  inbox: WorkInboxModel
  selected: boolean
  expanded: boolean
  onExpanded: (expanded: boolean) => void
  onShow: (all?: boolean) => void
  onOpen: (target: InboxTarget) => void
}) {
  const previewId = useId()
  const recent = inbox.records.filter((item) => !item.archived && !snoozed(item, inbox.now, inbox.activeRuns))
    .sort((a, b) => Number(inbox.isUnread(b)) - Number(inbox.isUnread(a)) || b.at - a.at)
  return <nav className="work-mini-inbox" aria-label="待处理箱">
    <div className="work-mini-inbox-heading">
      <button type="button" className={selected ? 'selected' : ''} aria-current={selected ? 'page' : undefined} onClick={() => onShow()}>
        <Inbox size={16} /><span>待处理箱</span>{inbox.unreadCount > 0 && <small>{inbox.unreadCount}</small>}
      </button>
      <button type="button" className="icon-button work-mini-inbox-toggle" aria-controls={previewId}
        aria-expanded={expanded} aria-label={expanded ? '折叠最近待处理事项' : '展开最近待处理事项'}
        onClick={() => onExpanded(!expanded)}><ChevronRight size={14} /></button>
    </div>
    <div className="work-mini-inbox-preview" id={previewId} hidden={!expanded}>
      {recent.slice(0, 3).map((item) => {
        const agent = inbox.agents.find(({ id }) => id === item.agentId)
        const destination = item.target.type === 'chat' ? '打开关联会话' : '打开关联事项'
        return <button type="button" className="work-mini-inbox-entry" key={item.id} title={destination + ' · ' + item.title} onClick={() => {
          inbox.markRead(item.id)
          onOpen(item.target)
        }}>
          <AgentAvatar identity={item.agentId || 'Codex'} icon={agent?.icon} size={20} />
          <span className="inbox-row-copy"><strong>{item.title}</strong><small>{item.subTitle || descriptions[item.kind]}</small></span>
          {inbox.isUnread(item) && <span className="inbox-unread-dot" aria-label="未读" />}
        </button>
      })}
      {!recent.length && <p className="work-mini-inbox-empty">暂无最近事项</p>}
      {recent.length > 3 && <button type="button" className="work-mini-inbox-more" onClick={() => onShow(true)}>更多待处理事项<ChevronRight size={13} /></button>}
    </div>
  </nav>
}

export function WorkInbox({ inbox, onOpen, all = false }: { inbox: WorkInboxModel; onOpen: (target: InboxTarget) => void; all?: boolean }) {
  const [tab, setTab] = useState<'unread' | 'pending' | 'all' | 'later' | 'archived'>(all ? 'all' : 'unread')
  const [projectFilter, setProjectFilter] = useState('*')
  const [kindFilter, setKindFilter] = useState<InboxKind | ''>('')
  const [cursor, setCursor] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [undo, setUndo] = useState<{ run: () => void; count: number }>()
  const [subscription, setSubscription] = useState('*')
  const [settingReminder, setSettingReminder] = useState('')
  const [customTime, setCustomTime] = useState('')
  const pending = (item: InboxRecord) => !item.archived && !snoozed(item, inbox.now, inbox.activeRuns)
    && defaultKinds.includes(item.kind) && inbox.active.has(item.id)
  const pendingCount = inbox.records.filter(pending).length
  const matching = inbox.records.filter((item) => (projectFilter === '*' || (item.projectId || '') === projectFilter) && (!kindFilter || item.kind === kindFilter))
  const records = matching.filter((item) => {
    if (tab === 'pending') return pending(item)
    if (tab === 'archived') return item.archived
    const waiting = snoozed(item, inbox.now, inbox.activeRuns)
    if (tab === 'later') return !item.archived && waiting
    return !item.archived && !waiting && (tab === 'all' || inbox.isUnread(item))
  })
  const projectNames = new Map(inbox.projects.map(({ id, name }) => [id, name]))
  for (const { projectId } of inbox.records) {
    if (projectId && !projectNames.has(projectId)) projectNames.set(projectId, '已移除项目 · ' + projectId)
  }
  function resetFocus() {
    setSelected(new Set())
    setCursor('')
  }
  const selection = records.filter(({ id }) => selected.has(id))
  const filtered = projectFilter !== '*' || !!kindFilter
  const visibleUnread = records.filter(inbox.isUnread)
  const list = useRef<HTMLDivElement>(null)
  function focusAfterRemoval(ids: string[]) {
    if (!list.current?.contains(document.activeElement)) return
    const removed = new Set(ids)
    const index = records.findIndex(({ id }) => removed.has(id))
    if (index === -1) return
    list.current.focus({ preventScroll: true })
    setCursor(records.slice(index + 1).find(({ id }) => !removed.has(id))?.id ||
      records.slice(0, index).reverse().find(({ id }) => !removed.has(id))?.id || '')
  }
  function open(item: InboxRecord) {
    const index = records.findIndex(({ id }) => id === item.id)
    setCursor(tab === 'unread' ? records[index + 1]?.id || records[index - 1]?.id || '' : item.id)
    inbox.markRead(item.id)
    onOpen(item.target)
  }
  function archive(ids: string[], value = true) {
    focusAfterRemoval(ids)
    setUndo({ run: inbox.archive(ids, value), count: ids.length })
    setSelected(new Set())
  }
  function snooze(item: InboxRecord, kind: string) {
    if (kind === 'custom') { setSettingReminder(item.id); setCustomTime(''); return }
    let until: number | undefined
    if (kind === 'hour') until = Date.now() + 3600000
    if (kind === 'tomorrow') {
      const tomorrow = new Date()
      tomorrow.setDate(tomorrow.getDate() + 1)
      tomorrow.setHours(9, 0, 0, 0)
      until = tomorrow.getTime()
    }
    focusAfterRemoval([item.id])
    inbox.snooze(item.id, until, kind === 'run' ? item.runId : undefined)
    setSettingReminder('')
  }
  return <div ref={list} className="work-inbox" tabIndex={0} aria-label="待处理箱，可使用 J、K、回车连续处理"
    onFocus={(event) => {
      if (event.target === event.currentTarget) setCursor((previous) => records.some(({ id }) => id === previous) ? previous : records[0]?.id || '')
    }}
    onKeyDown={(event) => {
      if (event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented || !(event.target instanceof HTMLElement) ||
          event.target.closest('input, select, textarea, [contenteditable]')) return
      const index = records.findIndex(({ id }) => id === cursor)
      if (['j', 'k'].includes(event.key)) {
        const next = records[Math.min(records.length - 1, Math.max(0, index + (event.key === 'j' ? 1 : -1)))]
        if (next) {
          event.preventDefault()
          setCursor(next.id)
          document.getElementById('work-inbox-' + next.id)?.scrollIntoView({ block: 'nearest' })
          event.currentTarget.focus({ preventScroll: true })
        }
      }
      if (event.key === 'Enter' && event.target === event.currentTarget && records.length) {
        event.preventDefault()
        open(records[Math.max(0, index)])
      }
    }}>
    <div className="work-inbox-toolbar">
      <div className="work-format" role="group" aria-label="待处理筛选">
        {([['unread', '未读', inbox.unreadCount], ['pending', '待处理', pendingCount], ['all', '全部', 0], ['later', '稍后处理', 0], ['archived', '已归档', 0]] as const).map(([id, label, count]) =>
          <button type="button" key={id} aria-pressed={tab === id} onClick={() => { setTab(id); resetFocus() }}>{label}{count > 0 && ` ${count}`}</button>)}
      </div>
      <select aria-label="按项目筛选待处理事项" value={projectFilter} onChange={(event) => { setProjectFilter(event.target.value); resetFocus() }}>
        <option value="*">所有项目</option><option value="">无项目事项</option>{[...projectNames].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      <select aria-label="按类型筛选待处理事项" value={kindFilter} onChange={(event) => { setKindFilter(event.target.value as InboxKind | ''); resetFocus() }}>
        <option value="">所有类型</option>{Object.entries(descriptions).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
      </select>
      <button className="button secondary compact" disabled={filtered ? !visibleUnread.length : !inbox.unreadCount}
        onClick={() => filtered ? inbox.markVisibleRead(visibleUnread.map(({ id }) => id)) : inbox.markRead()}>
        <CheckCheck size={14} />{filtered ? '标读可见事项（' + visibleUnread.length + '）' : '全部标为已读'}
      </button>
      {tab !== 'archived' && !!selection.length && <button className="button secondary compact" onClick={() => archive(selection.map(({ id }) => id))}>归档所选 · {selection.length}</button>}
      <details><summary>通知订阅</summary>
        <select aria-label="通知订阅项目" value={subscription} onChange={(event) => setSubscription(event.target.value)}>
          <option value="*">工作区默认</option><option value="">无项目事项</option>{inbox.projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
        <fieldset><legend>计入未读和角标的事件</legend>{Object.entries(descriptions).map(([key, label]) => {
          const kind = key as InboxKind
          return <label key={kind} className="work-toggle"><input type="checkbox" checked={(inbox.preferences[subscription] ?? inbox.preferences['*'] ?? defaultKinds).includes(kind)}
            onChange={(event) => inbox.setSubscription(subscription, kind, event.target.checked)} />{label}</label>
        })}</fieldset>
      </details>
    </div>
    {undo && <div className="work-inbox-undo" role="status">已更新 {undo.count} 条事项 <button className="button secondary compact" onClick={() => { undo.run(); setUndo(undefined) }}>撤销</button></div>}
    {records.length ? <ul>{records.map((item) => {
      const Icon = item.kind === 'approval' ? Bell : item.kind === 'review' ? ClipboardCheck : CircleAlert
      const agent = inbox.agents.find(({ id }) => id === item.agentId)
      const actionable = isAction(item, inbox.active)
      const taskId = item.target.type === 'chat' ? item.target.workId : undefined
      const taskLabel = item.kind === 'review' ? '打开验收任务' : '打开关联任务'
      const context = [item.projectId ? projectNames.get(item.projectId) : '无项目', agent?.name || (item.agentId ? 'Agent 已移除' : '')].filter(Boolean).join(' · ')
      return <li key={item.id} id={'work-inbox-' + item.id} data-unread={!item.read && actionable} data-cursor={cursor === item.id}>
        {!item.archived && <input type="checkbox" aria-label={'选择 ' + item.title} checked={selected.has(item.id)} onChange={(event) => {
          const checked = event.target.checked
          setSelected((before) => new Set(checked ? [...before, item.id] : [...before].filter((id) => id !== item.id)))
        }} />}
        <button className="work-inbox-open" onClick={() => open(item)}>
          <span className={'work-inbox-icon kind-' + item.kind}>{item.agentId ? <AgentAvatar identity={item.agentId} icon={agent?.icon} size={27} /> : <Icon size={17} />}</span>
          <span><small>{descriptions[item.kind]}{!actionable && ' · 已处理'}</small><strong>{item.title}</strong>
            {context && <small title={context}>{context}</small>}{item.subTitle && <small title={item.subTitle}>{item.subTitle}</small>}</span>
          <time dateTime={new Date(item.at).toISOString()}>{tab === 'later' ? item.snoozedUntil ? workDate(item.snoozedUntil, true) : '本轮结束后' : workDate(item.at, true)}</time><ChevronRight size={15} />
        </button>
        {taskId && <button type="button" className="icon-button" aria-label={taskLabel + ' ' + item.title} title={taskLabel} onClick={() => {
          inbox.markRead(item.id)
          onOpen({ type: 'work', id: taskId })
        }}><ClipboardCheck size={15} /></button>}
        {!item.archived && actionable && inbox.eligible(item) && <button type="button" className="icon-button"
          title={item.read ? '标为未读' : '标为已读'} aria-label={(item.read ? '标为未读 ' : '标为已读 ') + item.title}
          onClick={(event) => {
            if (tab === 'unread') {
              const index = records.indexOf(item)
              setCursor(records[index + 1]?.id || records[index - 1]?.id || '')
              event.currentTarget.closest<HTMLElement>('.work-inbox')?.focus({ preventScroll: true })
            }
            inbox.toggleRead(item.id, !item.read)
          }}>{item.read ? <Mail size={15} /> : <MailOpen size={15} />}</button>}
        {!item.archived && (tab === 'later' ? <button className="icon-button" title="移出稍后处理" aria-label={'移出稍后处理 ' + item.title}
          onClick={() => snooze(item, '')}><Clock size={15} /></button> : <select aria-label={'稍后提醒 ' + item.title} value="" onChange={(event) => snooze(item, event.target.value)}>
          <option value="" disabled>稍后提醒</option><option value="hour">一小时后</option><option value="tomorrow">明早 9 点</option>
          {item.runId && inbox.activeRuns.has(item.runId) && <option value="run">本轮执行结束后</option>}<option value="custom">选择日期时间…</option>
        </select>)}
        {settingReminder === item.id && <form className="work-reminder-form" onSubmit={(event) => {
          event.preventDefault()
          const stamp = new Date(customTime).getTime()
          if (Number.isFinite(stamp) && stamp > Date.now()) {
            focusAfterRemoval([item.id])
            inbox.snooze(item.id, stamp)
            setSettingReminder('')
          }
        }}>
          <input autoFocus required type="datetime-local" aria-label="提醒日期与时间" value={customTime} onChange={(event) => setCustomTime(event.target.value)} />
          <button className="button secondary compact" disabled={!customTime || new Date(customTime).getTime() <= Date.now()}>设置</button>
          <button className="button secondary compact" type="button" onClick={() => setSettingReminder('')}>取消</button>
        </form>}
        <button className="icon-button" title={item.archived ? '移出归档' : '归档'} aria-label={(item.archived ? '移出归档 ' : '归档 ') + item.title}
          onClick={() => archive([item.id], !item.archived)}>{item.archived ? <ArrowUpRight size={15} /> : <Archive size={15} />}</button>
      </li>
    })}</ul> : <div className="center-state moderate"><Inbox size={24} /><h2>{projectFilter !== '*' || kindFilter ? '没有符合筛选条件的事项' : tab === 'unread' ? '没有未读事项' : tab === 'later' ? '没有稍后处理的事项' : tab === 'archived' ? '没有归档事项' : '没有待处理事项'}</h2></div>}
  </div>
}
