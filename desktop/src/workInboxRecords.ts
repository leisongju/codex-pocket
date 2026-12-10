import type { AutomationRun, TeamAgent, WorkItem, WorkflowRun } from './desktop'

export interface Sources {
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

export type InboxKind = 'approval' | 'review' | 'work' | 'workflow' | 'automation'
type InboxChatTarget = { type: 'chat'; id: string; hostId: string; directory?: string; workId?: string }
export type InboxTarget = { type: 'work'; id: string } | { type: 'review'; id: string } | { type: 'workflow'; id: string; runId: string } | { type: 'automation'; id: string; runId: string } | InboxChatTarget
export interface InboxRecord {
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
  reviewOccurrence?: string
}

export function recordsFrom({ workspaceId, items, approvalRunIds, approvalIds, workflowRuns, automationRuns, standaloneApprovals, requests }: Sources) {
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
      const event = item.events?.slice().reverse().find((entry) => entry.kind === 'status' && entry.toStatus === 'review')
      records.push({ id: 'review:' + item.id, title: item.title, at: event?.at || lastAttempt?.finishedAt || at,
        target: { type: 'review', id: item.id }, reviewOccurrence: 'review:' + (event?.id || lastAttempt?.id || item.id),
        ...metadata, kind: 'review' })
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

function normalizeReview(record: InboxRecord): InboxRecord {
  if (record.kind !== 'review') return record
  const target = record.target
  const workId = target.type === 'chat' ? target.workId
    : target.type === 'work' || target.type === 'review' ? target.id : undefined
  if (!workId) return record
  const id = 'review:' + workId
  if (record.id === id && target.type === 'review') return record
  const occurrence = record.reviewOccurrence || (record.id.startsWith(id + ':') ? id : record.id)
  return { ...record, id, reviewOccurrence: occurrence, target: { type: 'review', id: workId } }
}

export function mergeRecords(current: readonly InboxRecord[], incoming: readonly InboxRecord[]) {
  const merged = new Map<string, InboxRecord>()
  for (const saved of current) {
    const record = normalizeReview(saved)
    const before = merged.get(record.id)
    if (!before || record.at > before.at) merged.set(record.id, record)
  }
  for (const item of incoming) {
    const before = merged.get(item.id)
    const sameOccurrence = before && (item.kind !== 'review' || item.reviewOccurrence === before.reviewOccurrence)
    merged.set(item.id, sameOccurrence ? { ...item, at: before.at, read: before.read, archived: before.archived,
      snoozedUntil: before.snoozedUntil, snoozedRunId: before.snoozedRunId } : item)
  }
  return [...merged.values()].sort((a, b) => b.at - a.at).slice(0, 400)
}

export function groupTaskInboxRecords(records: readonly InboxRecord[]) {
  const related = new Map<string, InboxRecord[]>()
  for (const item of records) {
    const target = item.target
    const id = target.type === 'chat' ? target.workId : target.type === 'work' || target.type === 'review' ? target.id : undefined
    // Approvals can require different user responses, even in a single task.
    const key = id && item.kind !== 'approval' ? 'task:' + id : item.id
    const group = related.get(key)
    if (group) group.push(item)
    else related.set(key, [item])
  }
  return [...related.values()].map(([item, ...events]) => ({ item, events }))
}
