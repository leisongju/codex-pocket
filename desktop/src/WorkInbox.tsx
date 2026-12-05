import { useEffect, useMemo, useState } from 'react'
import { Archive, ArrowUpRight, Bell, CheckCheck, ChevronRight, CircleAlert, ClipboardCheck, Clock, Inbox } from 'lucide-react'
import type { AutomationRun, WorkItem, WorkflowRun } from './desktop'
import { loadLocalWork, saveLocalWork } from './workFeatures'
import { workDate } from './workDates'

interface Sources {
  workspaceId: string
  items: readonly WorkItem[]
  approvalRunIds: ReadonlySet<string>
  approvalIds?: ReadonlyMap<string, readonly string[]>
  workflowRuns?: readonly WorkflowRun[]
  automationRuns?: readonly AutomationRun[]
  standaloneApprovals?: readonly { id: string; sessionId: string; hostId: string; directory?: string; title?: string; at: number }[]
}

type InboxKind = 'approval' | 'review' | 'work' | 'workflow' | 'automation'
type InboxTarget = { type: 'work'; id: string } | { type: 'workflow'; id: string; runId: string } | { type: 'automation'; id: string; runId: string } |
  { type: 'chat'; id: string; hostId: string; directory?: string }
interface InboxRecord {
  id: string
  title: string
  at: number
  kind: InboxKind
  subTitle?: string
  target: InboxTarget
  read?: boolean
  archived?: boolean
  snoozedUntil?: number
}

const descriptions: Record<InboxKind, string> = {
  approval: 'Codex 等待确认', review: '任务等待验收', work: '任务执行异常', workflow: '工作流执行异常', automation: '自动化执行异常',
}

function recordsFrom({ workspaceId, items, approvalRunIds, approvalIds, workflowRuns, automationRuns, standaloneApprovals }: Sources) {
  const records: InboxRecord[] = []
  const linkedWork = new Set<string>()
  const workIds = new Set<string>()
  for (const item of items) {
    if (item.workspaceId !== workspaceId) continue
    workIds.add(item.id)
    const target: InboxTarget = { type: 'work', id: item.id }
    const at = item.updatedAt
    if (item.status === 'running' && item.runId && approvalRunIds.has(item.runId)) {
      for (const approvalId of approvalIds?.get(item.runId) || [item.runId]) {
        records.push({ id: 'approval:' + approvalId, title: item.title, at, target, kind: 'approval' })
      }
    }
    const lastAttempt = item.attempts?.at(-1)
    if (item.status === 'review') {
      const event = item.events?.slice().reverse().find((entry) => entry.toStatus === 'review')
      records.push({ id: 'review:' + (event?.id || lastAttempt?.id || item.id + ':' + at), title: item.title, at: event?.at || lastAttempt?.finishedAt || at, target, kind: 'review' })
    }
    if (item.status === 'failed' || (item.status === 'blocked' && item.error)) {
      const event = item.events?.slice().reverse().find((entry) => entry.toStatus === item.status)
      records.push({ id: 'work:' + (event?.id || lastAttempt?.id || item.id + ':' + at), title: item.title,
        at: lastAttempt?.finishedAt || event?.at || at, subTitle: item.error, target, kind: 'work' })
      linkedWork.add(item.id)
    }
  }
  const approvals = new Set(records.map(({ id }) => id))
  for (const item of standaloneApprovals || []) {
    const id = 'approval:' + item.id
    if (approvals.has(id)) continue
    records.push({ id, title: item.title || 'Codex 会话', at: item.at, kind: 'approval',
      target: { type: 'chat', id: item.sessionId, hostId: item.hostId, directory: item.directory } })
  }
  for (const run of workflowRuns || []) {
    if ((run.status !== 'failed' && run.status !== 'interrupted') || (run.workId && linkedWork.has(run.workId))) continue
    records.push({ id: 'workflow:' + run.id, title: run.title, at: run.finishedAt || run.startedAt, subTitle: run.error,
      kind: 'workflow', target: { type: 'workflow', id: run.workflowId, runId: run.id } })
  }
  for (const run of automationRuns || []) {
    if ((run.workspaceId && run.workspaceId !== workspaceId) || (!run.workspaceId && (!run.workId || !workIds.has(run.workId)))) continue
    if ((run.status !== 'failed' && run.status !== 'interrupted') || (run.workId && linkedWork.has(run.workId))) continue
    records.push({ id: 'automation:' + run.id, title: run.name || '自动化执行', at: run.finishedAt || run.startedAt, subTitle: run.error,
      kind: 'automation', target: run.workId && workIds.has(run.workId) ? { type: 'work', id: run.workId } : { type: 'automation', id: run.automationId, runId: run.id } })
  }
  return records
}

function mergeRecords(current: readonly InboxRecord[], incoming: readonly InboxRecord[]) {
  const merged = new Map(current.map((record) => [record.id, record]))
  for (const item of incoming) {
    const before = merged.get(item.id)
    merged.set(item.id, { ...item, at: before?.at ?? item.at, read: before?.read, archived: before?.archived, snoozedUntil: before?.snoozedUntil })
  }
  return [...merged.values()].sort((a, b) => b.at - a.at).slice(0, 400)
}

export function useWorkInbox(sources: Sources) {
  const key = 'pocket.work.inbox.' + sources.workspaceId
  const [snapshot, setSnapshot] = useState(() => ({ key, records: loadLocalWork<InboxRecord[]>(key, []) }))
  const [now, setNow] = useState(Date.now)
  const { workspaceId, items, approvalRunIds, approvalIds, workflowRuns, automationRuns, standaloneApprovals } = sources
  const incoming = useMemo(() => recordsFrom({ workspaceId, items, approvalRunIds, approvalIds, workflowRuns, automationRuns, standaloneApprovals }),
    [workspaceId, items, approvalRunIds, approvalIds, workflowRuns, automationRuns, standaloneApprovals])
  const records = snapshot.key === key ? snapshot.records : loadLocalWork<InboxRecord[]>(key, [])
  const visible = mergeRecords(records, incoming)
  const active = new Set(incoming.map(({ id }) => id))
  const unreadCount = visible.filter((item) => !item.read && !item.archived && (item.snoozedUntil || 0) <= now &&
    ((item.kind !== 'approval' && item.kind !== 'review') || active.has(item.id))).length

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
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, wakeAt - Date.now()))
    return () => clearTimeout(timer)
  }, [wakeAt])

  function update(id: string | undefined, patch: Pick<InboxRecord, 'read' | 'archived' | 'snoozedUntil'>) {
    setSnapshot((previous) => ({ key, records: mergeRecords(previous.key === key ? previous.records : records, incoming).map((item) =>
      (id ? item.id === id : !item.archived && (item.snoozedUntil || 0) <= now) ? { ...item, ...patch } : item) }))
  }

  return { records: visible, active, unreadCount, now, markRead: (id?: string) => update(id, { read: true }),
    archive: (id: string, archived = true) => update(id, { read: true, archived, snoozedUntil: undefined }),
    snooze: (id: string, snoozed = true) => update(id, { read: false, snoozedUntil: snoozed ? Date.now() + 3600000 : undefined }) }
}

export type WorkInboxModel = ReturnType<typeof useWorkInbox>

export function WorkInbox({ inbox, onOpen }: { inbox: WorkInboxModel; onOpen: (target: InboxTarget) => void }) {
  const [tab, setTab] = useState<'unread' | 'all' | 'later' | 'archived'>('unread')
  const records = inbox.records.filter((item) => {
    if (tab === 'archived') return item.archived
    const snoozed = (item.snoozedUntil || 0) > inbox.now
    if (tab === 'later') return !item.archived && snoozed
    return !item.archived && !snoozed && (tab === 'all' || (!item.read &&
      ((item.kind !== 'approval' && item.kind !== 'review') || inbox.active.has(item.id))))
  })
  return <div className="work-inbox">
    <div className="work-inbox-toolbar">
      <div className="work-format" role="group" aria-label="待处理筛选">
        {([['unread', '未读'], ['all', '全部'], ['later', '稍后处理'], ['archived', '已归档']] as const).map(([id, label]) =>
          <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label}{id === 'unread' && !!inbox.unreadCount && ` ${inbox.unreadCount}`}</button>)}
      </div>
      <button className="button secondary compact" disabled={!inbox.unreadCount} onClick={() => inbox.markRead()}><CheckCheck size={14} />全部标为已读</button>
    </div>
    {records.length ? <ul>{records.map((item) => {
      const Icon = item.kind === 'approval' ? Bell : item.kind === 'review' ? ClipboardCheck : CircleAlert
      const pending = (item.kind !== 'approval' && item.kind !== 'review') || inbox.active.has(item.id)
      return <li key={item.id} data-unread={!item.read && pending}>
        <button className="work-inbox-open" onClick={() => { inbox.markRead(item.id); onOpen(item.target) }}>
          <span className={'work-inbox-icon kind-' + item.kind}><Icon size={17} /></span>
          <span><small>{descriptions[item.kind]}{!pending && ' · 已处理'}</small><strong>{item.title}</strong>{item.subTitle && <small title={item.subTitle}>{item.subTitle}</small>}</span>
          <time dateTime={new Date(item.at).toISOString()}>{tab === 'later' && item.snoozedUntil ? workDate(item.snoozedUntil, true) : workDate(item.at, true)}</time><ChevronRight size={15} />
        </button>
        {!item.archived && <button className="icon-button" title={tab === 'later' ? '移出稍后处理' : '一小时后提醒'} aria-label={(tab === 'later' ? '移出稍后处理 ' : '稍后处理 ') + item.title}
          onClick={() => inbox.snooze(item.id, tab !== 'later')}><Clock size={15} /></button>}
        <button className="icon-button" title={item.archived ? '移出归档' : '归档'} aria-label={(item.archived ? '移出归档 ' : '归档 ') + item.title}
          onClick={() => inbox.archive(item.id, !item.archived)}>{item.archived ? <ArrowUpRight size={15} /> : <Archive size={15} />}</button>
      </li>
    })}</ul> : <div className="center-state moderate"><Inbox size={24} /><h2>{tab === 'unread' ? '没有未读事项' : tab === 'later' ? '没有稍后处理的事项' : tab === 'archived' ? '没有归档事项' : '没有待处理事项'}</h2></div>}
  </div>
}
