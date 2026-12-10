// Only public fields from the card belong in a worker's briefing. Attempts also
// contain private instructions and the exact old prompt for the explicit retry action.
const { workStatusLabels, deliveryAttempt } = require('./work-items.cjs')
const { taskCode } = require('./task-code.cjs')

function excerpt(value, limit) {
  if (typeof value !== 'string' || limit < 4) return ''
  const text = value.trim()
  if (text.length <= limit) return text
  const tail = Math.floor(limit / 3)
  return text.slice(0, limit - tail - 3) + '\n…\n' + text.slice(-tail)
}

function section(title, body) {
  return body && title + '\n' + body
}

function publicDiscussion(task, limit = 2600, excluded) {
  const recent = (task.comments || []).filter((entry) => entry !== excluded && typeof entry.body === 'string' && entry.body.trim()).slice(-8)
  if (!recent.length) return ''
  const perComment = Math.max(80, Math.floor(limit / recent.length) - 40)
  return recent.map((entry) => {
    const type = entry.kind === 'changes_requested' ? '退回意见' : '评论'
    const quote = excerpt(entry.quote, Math.floor(perComment / 3))
    return '[' + type + ' · ' + (entry.authorName || (entry.author === 'user' ? '用户' : 'Agent')) + '] ' +
      (quote ? '引用「' + quote + '」\n' : '') + excerpt(entry.body, perComment - quote.length)
  }).join('\n')
}

function createWorkBriefing({ item, project, parent, prerequisites, hosts, agents, extraPrompt, memory, criteria = '', capturePrerequisites }) {
  const hostNames = new Map(hosts.map((host) => [host.id, host.alias || host.name || host.id]))
  const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]))
  const hostLabel = (id) => hostNames.get(id) || id
  const agentLabel = (id) => agentNames.get(id) || id || 'Codex'
  const sessionLink = (id, host, cwd, turn) => [
    id && 'Codex 会话 ' + id, turn && '轮次 ' + turn, (id || turn) && host && '环境 ' + hostLabel(host),
    (id || turn) && cwd && '目录 ' + cwd,
  ].filter(Boolean).join(' · ')
  const resultLink = (task) => {
    const attempt = deliveryAttempt(task)
    return sessionLink(attempt?.sessionId || task.sessionId, attempt?.hostId || task.sessionHostId || task.hostId,
      attempt?.directory || task.directory, attempt?.turnId)
  }
  const identity = (task) => [task.number && (task.taskCode ? taskCode(task) : '#' + task.number), task.id && '卡片 ID ' + task.id].filter(Boolean).join(' · ')
  const files = (task) => (task.deliverables || []).map((entry) => {
    const origin = entry.hostId || task.sessionHostId || task.hostId
    const directory = entry.directory || task.directory
    return [entry.label, entry.path, origin && '环境 ' + hostLabel(origin), directory && '目录 ' + directory].filter(Boolean).join(' · ')
  }).join('\n')

  const attempts = (item.attempts || []).filter((attempt) => attempt.status !== 'running' || attempt.summary || attempt.error).slice(-2)
  const previous = attempts.map((attempt) => [
    agentLabel(attempt.agentId) + (attempt.status ? ' · ' + ({
      succeeded: '执行完成', failed: '执行失败', canceled: '已取消', interrupted: '执行中断', running: '执行中',
    }[attempt.status] || attempt.status) : ''),
    sessionLink(attempt.sessionId, attempt.hostId, attempt.directory, attempt.turnId),
    excerpt(attempt.summary, 1300), section('执行错误', excerpt(attempt.error, 600)),
  ].filter(Boolean).join('\n')).join('\n\n')
  const handoffs = (item.handoffs || []).slice(-2).map((entry) => [
    agentLabel(entry.fromAgentId) + ' → ' + (entry.agentName || agentLabel(entry.agentId)),
    excerpt(entry.note, 1100), excerpt(entry.summary, 800), sessionLink(entry.sessionId, entry.hostId, entry.directory, entry.turnId),
  ].filter(Boolean).join('\n')).join('\n\n')
  const linked = prerequisites.slice(0, 16)
  const share = Math.min(2400, Math.floor(10000 / Math.max(1, linked.length)))
  const upstream = linked.map((task) => {
    const links = [resultLink(task),
      excerpt(files(task), Math.floor(share * 0.25))].filter(Boolean).join('\n')
    const details = [identity(task), '状态 · ' + (workStatusLabels[task.status] || task.status || '未知'),
      excerpt(task.summary, Math.floor(share * 0.5)),
      publicDiscussion(task, Math.floor(share * 0.15)), links].filter(Boolean).join('\n')
    return '### ' + task.title + '\n' + excerpt(details, share - 160)
  })
  if (capturePrerequisites) for (const [index, task] of linked.entries()) {
    const attempt = deliveryAttempt(task)
    const id = attempt?.sessionId || task.sessionId
    capturePrerequisites({ id: task.id, briefing: upstream[index],
      ...(id && { session: { mode: 'resume', id, hostId: attempt?.hostId || task.sessionHostId || task.hostId || 'local',
        directory: attempt?.directory || task.directory, turnId: attempt?.turnId } }),
      ...(task.deliverables?.length && { files: task.deliverables.map(({ snapshot, ...file }) => file) }) })
  }
  if (prerequisites.length > linked.length) upstream.push('另有 ' + (prerequisites.length - linked.length) + ' 项前置任务，可在本卡查看。')
  const latestSummary = attempts.at(-1)?.summary
  const origin = sessionLink(item.sourceSessionId, item.sourceHostId, item.sourceDirectory, item.planRequest?.sourceTurnId)
  const planned = item.planRequest && sessionLink(item.planRequest.sessionId, item.planRequest.hostId, item.planRequest.directory,
    item.planRequest.sessionId === item.sourceSessionId ? item.planRequest.sourceTurnId : undefined)
  const stage = item.stageHandoff
  const changeRequest = (item.comments || []).findLast(({ kind }) => kind === 'changes_requested')
  const description = typeof item.description === 'string' ? item.description : ''
  const title = item.title || ''
  return [
    description.startsWith(title.replace(/…$/, '')) ? '' : title, identity(item), description,
    criteria || section('验收要求', item.acceptance), section('项目说明', excerpt(project?.description, 1600)),
    section('项目目标', excerpt(project?.goal, 1800)), section('共享项目事实与来源', excerpt(memory, 2200)),
    section('整体目标与分工', item.planRequest?.summary), section('原始会话', origin),
    planned !== origin && section('规划会话', planned),
    parent && section('父任务', [parent.title, identity(parent), excerpt(parent.description, 1700), section('验收要求', excerpt(parent.acceptance, 900)),
      resultLink(parent), excerpt(files(parent), 2200), excerpt(parent.summary, 1200), publicDiscussion(parent, 1000)].filter(Boolean).join('\n')),
    stage && section('阶段交接', [stage.instructions, stage.next && '建议后续阶段 · ' + (workStatusLabels[stage.next] || stage.next),
      stage.returnTo && '退回阶段 · ' + (workStatusLabels[stage.returnTo] || stage.returnTo)].filter(Boolean).join('\n')),
    section('资料与交付文件', excerpt(files(item), 3000)),
    section('交接记录', handoffs),
    section('会诊意见', (item.consultations || []).filter((entry) => entry.status === 'succeeded').slice(-2).map((entry) => entry.agentName + ' · ' + excerpt(entry.note, 150) + '\n' + excerpt(entry.output, 650)).join('\n\n')), section('本卡已有执行结论', previous),
    item.summary !== latestSummary && section('本卡已记录的结论', excerpt(item.summary, 3200)),
    section('前置任务交付', upstream.join('\n\n')),
    changeRequest && section('最新退回意见', [changeRequest.reviewRunId && '复核执行 ' + changeRequest.reviewRunId,
      changeRequest.reviewTurnId && '复核轮次 ' + changeRequest.reviewTurnId, excerpt(changeRequest.body, 2400),
      ...((changeRequest.checks || []).slice(0, 20).map(({ criterion, evidence, session }) => '- ' + criterion +
        (evidence ? ' · 证据 ' + excerpt(evidence, 380) : '') + (session ? ' · ' + sessionLink(session.id, session.hostId, session.directory, session.turnId) : '')))
    ].filter(Boolean).join('\n')),
    section('近期讨论', publicDiscussion(item, 1800, changeRequest)),
    extraPrompt || item.dispatchPrompt,
  ].filter(Boolean).join('\n\n')
}

module.exports = { createWorkBriefing, publicDiscussion }
