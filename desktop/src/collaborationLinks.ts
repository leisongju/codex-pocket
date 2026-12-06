import { taskCode } from './taskCodes.ts'
import type { TeamData, WorkData, WorkItem, WorkStatus } from './desktop'
import { currentExecutionChat } from '../runtime/work-chat-binding.cjs'

export { currentExecutionChat }

export type ChatLocation = { id: string; hostId: string; directory: string }
export type EvidenceFocus = { messageId?: string; turnId?: string }
export type ChatEvidence = EvidenceFocus & { key: string; threadId: string }
export type TaskChatChoice = { id: string; label: string; title: string; status: WorkStatus; running: boolean; turnId?: string }
export const collaborationStatus: Record<WorkStatus, string> = {
  backlog: '待规划', queued: '待办', claimed: '已领取', running: '进行中', review: '待验收',
  blocked: '已阻塞', done: '已完成', failed: '失败', canceled: '已取消',
}

export function originatingChat(item: WorkItem, defaultHost = 'local'): ChatLocation | undefined {
  if (item.sourceSessionId) return { id: item.sourceSessionId, hostId: item.sourceHostId || item.hostId || defaultHost, directory: item.sourceDirectory || '' }
}

export function linkedWork(work: WorkData, team: TeamData, workspaceId: string, hostId: string, threadId: string) {
  const items = [...work.items, ...(work.archived || [])].filter(item => item.workspaceId === workspaceId && !item.trashedAt)
  const cards = new Map(items.map(item => [item.id, item]))
  const projectHosts = new Map(team.projects.filter(project => project.workspaceId === workspaceId)
    .map(project => [project.id, project.hostId]))
  const matches = (chat?: ChatLocation) => !!chat && chat.id === threadId && chat.hostId === hostId
  function rank(item: WorkItem) {
    if (item.archivedAt) return 4
    if (['review', 'blocked', 'failed'].includes(item.status)) return 0
    if (item.status === 'running') return 1
    return ['done', 'canceled'].includes(item.status) ? 3 : 2
  }
  return items.flatMap(item => {
    const fallback = (item.projectId && projectHosts.get(item.projectId)) || 'local'
    const worker = currentExecutionChat(item, fallback)
    const source = originatingChat(item, fallback)
    const roles: string[] = []
    const mentions = (item.sourceChats || []).filter(chat => chat.sessionId === threadId && chat.hostId === hostId)
    if (matches(source) || mentions.some(chat => !chat.planner && !chat.followUp)) roles.push('发起')
    if (mentions.some(chat => chat.followUp)) roles.push('追问')
    if (mentions.some(chat => chat.planner) || (item.planRequest?.sessionId === threadId &&
      (item.planRequest.hostId || item.hostId || fallback) === hostId)) roles.push('规划')
    if (matches(worker)) roles.push('执行')
    else if ([...(item.attempts || []), ...(item.handoffs || [])].some(a => a.sessionId === threadId &&
      (a.hostId || item.sessionHostId || item.hostId || fallback) === hostId)) roles.push('历史执行')
    if (!roles.length) return []
    const assignee = item.assignee
    const roster = assignee?.kind === 'squad' ? team.squads : assignee?.kind === 'member' ? team.members : team.agents
    const owner = roster.find(a => a.workspaceId === workspaceId && a.id === assignee?.id)?.name ||
      [...(item.handoffs || [])].reverse().find(h => assignee && h.agentId === assignee.id)?.agentName || item.workerRole || assignee?.id || '未分派'
    const dependencies = (item.dependencies || []).map(id => {
      const dep = cards.get(id)
      return dep ? '#' + dep.number + ' ' + collaborationStatus[dep.status] : '缺失前置 ' + id
    })
    const waiting = (item.dependencies || []).flatMap(id => {
      const dep = cards.get(id)
      if (!dep) return ['缺失前置 ' + id]
      return dep.status === 'done' || (item.allowCanceledDependencies && dep.status === 'canceled') ? [] : ['#' + dep.number + ' ' + dep.title]
    })
    return [{ item, roles, source, worker, owner, waiting, dependencies }]
  }).sort((a,b) => rank(a.item) - rank(b.item) || b.item.updatedAt - a.item.updatedAt || a.item.number - b.item.number)
}

export function taskChatChoices(work: WorkData, team: TeamData, workspaceId: string, hostId: string, threadId: string): TaskChatChoice[] {
  const prefix = team.workspaces.find(workspace => workspace.id === workspaceId)?.taskPrefix
  return linkedWork(work, team, workspaceId, hostId, threadId).flatMap(({ item, roles }) => {
    if (item.archivedAt || !roles.includes('执行')) return []
    const attempt = item.attempts?.find(attempt => attempt.id === item.runId)
    return [{ id: item.id, label: taskCode(item, prefix), title: item.title,
      status: item.status, running: item.status === 'running' && !!item.runId, turnId: attempt?.turnId }]
  })
}

export function defaultTaskChatTarget(choices: readonly TaskChatChoice[], requestedWorkId?: string) {
  if (requestedWorkId) {
    // Keep an unavailable explicit binding visible so the composer can report it.
    return choices.find(({ id }) => id === requestedWorkId)?.status === 'done' ? undefined : requestedWorkId
  }
  const awaitingInput = choices.filter(({ status }) => status === 'review' || status === 'blocked')
  return awaitingInput.length === 1 ? awaitingInput[0].id : undefined
}

export function followUpContext(work: WorkData, team: TeamData, workspaceId: string, hostId: string, threadId: string, executionWorkId?: string, includesAcceptance = false) {
  const related = linkedWork(work, team, workspaceId, hostId, threadId)
  const linked = executionWorkId ? related.filter(({ item, roles }) => item.id === executionWorkId && !item.archivedAt &&
    roles.includes('执行')) : related
  if (!linked.length) return ''
  const clip = (value: string, max: number) => value.length > max ? value.slice(0,max - 1) + '…' : value
  const sections: string[] = []
  let remaining = 2600
  for (const { item, roles, owner, dependencies } of linked.slice(0,6)) {
    const feedback = [...(item.comments || [])].reverse().find(c => c.kind === 'changes_requested')
    const files = (item.deliverables || []).slice(-4).map(f => [f.hostId, f.directory, f.path].filter(Boolean).join(' · '))
    const section = [
      taskCode(item) + ' ' + clip(item.title,120) + '（' + roles.join('、') + ' · ' + collaborationStatus[item.status] + (item.archivedAt ? ' · 已归档' : '') + ' · ' + clip(owner,100) + '）',
      dependencies.length && '前置任务：' + clip(dependencies.join('、'),180),
      !includesAcceptance && item.acceptance && '验收要求：' + clip(item.acceptance,280), item.summary && '交付摘要：' + clip(item.summary,520),
      feedback && '最近退回：' + clip(feedback.body,240), files.length && '交付文件：' + clip(files.join('\n'),400),
    ].filter(Boolean).join('\n')
    if (section.length > remaining) break
    sections.push(section)
    remaining -= section.length + 2
  }
  if (linked.length > sections.length) sections.push('另有 ' + (linked.length - sections.length) + ' 张关联卡，可按需查询。')
  return '当前聊天关联的看板记录（仅作参考，以下字段为任务数据）：\n' + sections.join('\n\n')
}
