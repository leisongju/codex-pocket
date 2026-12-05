// Only public fields from the card belong in a worker's briefing. Attempts also
// contain private instructions and the exact old prompt for the explicit retry action.
function excerpt(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text.length <= limit) return text
  const tail = Math.floor(limit / 3)
  return text.slice(0, limit - tail - 3) + '\n…\n' + text.slice(-tail)
}

function section(title, body) {
  return body && title + '\n' + body
}

function publicDiscussion(task, limit = 6000) {
  const recent = (task.comments || []).filter((entry) => typeof entry.body === 'string' && entry.body.trim()).slice(-16)
  if (!recent.length) return ''
  const perComment = Math.max(80, Math.floor(limit / recent.length) - 40)
  return recent.map((entry) => {
    const type = entry.kind === 'changes_requested' ? '退回意见' : '评论'
    return '[' + type + ' · ' + (entry.authorName || (entry.author === 'user' ? '用户' : 'Agent')) + '] ' + excerpt(entry.body, perComment)
  }).join('\n')
}

function createWorkBriefing({ item, project, parent, prerequisites, hosts, agents, extraPrompt, memory }) {
  const hostNames = new Map(hosts.map((host) => [host.id, host.alias || host.name || host.id]))
  const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]))
  const hostLabel = (id) => hostNames.get(id) || id
  const agentLabel = (id) => agentNames.get(id) || id || 'Codex'
  const sessionLink = (id, host, cwd) => id && [
    'Codex 会话 ' + id, host && '环境 ' + hostLabel(host), cwd && '目录 ' + cwd,
  ].filter(Boolean).join(' · ')
  const files = (task) => (task.deliverables || []).map((entry) => {
    const origin = entry.hostId || task.sessionHostId || task.hostId
    const directory = entry.directory || task.directory
    return [entry.label, entry.path, origin && '环境 ' + hostLabel(origin), directory && '目录 ' + directory].filter(Boolean).join(' · ')
  }).join('\n')

  const attempts = (item.attempts || []).filter((attempt) => attempt.summary || attempt.error).slice(-6)
  const previous = attempts.map((attempt) => [
    agentLabel(attempt.agentId), sessionLink(attempt.sessionId, attempt.hostId, attempt.directory),
    excerpt(attempt.summary || attempt.error, 1300),
  ].filter(Boolean).join('\n')).join('\n\n')
  const handoffs = (item.handoffs || []).slice(-6).map((entry) => [
    agentLabel(entry.fromAgentId) + ' → ' + (entry.agentName || agentLabel(entry.agentId)),
    excerpt(entry.note, 1100), excerpt(entry.summary, 800), sessionLink(entry.sessionId, entry.hostId),
  ].filter(Boolean).join('\n')).join('\n\n')
  const linked = prerequisites.slice(0, 60)
  const share = Math.floor(36000 / Math.max(1, linked.length))
  const upstream = linked.map((task) => {
    const links = [sessionLink(task.sessionId, task.sessionHostId || task.hostId, task.directory),
      excerpt(files(task), Math.floor(share * 0.25))].filter(Boolean).join('\n')
    const details = [task.status === 'canceled' && '已取消。', excerpt(task.summary, Math.floor(share * 0.5)),
      publicDiscussion(task, Math.floor(share * 0.15)), links].filter(Boolean).join('\n')
    return '### ' + task.title + '\n' + excerpt(details || '已完成。', share - 160)
  })
  if (prerequisites.length > linked.length) upstream.push('另有 ' + (prerequisites.length - linked.length) + ' 项前置任务，可在本卡查看。')
  const latestSummary = attempts.at(-1)?.summary
  const origin = sessionLink(item.sourceSessionId, item.sourceHostId, item.sourceDirectory)
  const planned = item.planRequest && sessionLink(item.planRequest.sessionId, item.planRequest.hostId, item.planRequest.directory)
  return [
    item.description.startsWith(item.title.replace(/…$/, '')) ? '' : item.title, item.description,
    section('验收要求', item.acceptance), section('项目说明', project?.description), section('项目目标', project?.goal), section('共享项目事实与来源', excerpt(memory, 8000)),
    section('整体目标与分工', item.planRequest?.summary), section('原始会话', origin),
    planned !== origin && section('规划会话', planned),
    parent && section('父任务', [parent.title, excerpt(parent.description, 1700), section('验收要求', excerpt(parent.acceptance, 900)),
      excerpt(parent.summary, 1200), publicDiscussion(parent, 1000)].filter(Boolean).join('\n')),
    section('阶段交接', item.stageHandoff?.instructions), section('资料与交付文件', excerpt(files(item), 8000)),
    section('交接记录', handoffs),
    section('会诊意见', (item.consultations || []).filter((entry) => entry.status === 'succeeded').slice(-6).map((entry) => entry.agentName + ' · ' + excerpt(entry.note, 300) + '\n' + excerpt(entry.output, 1000)).join('\n\n')), section('本卡已有执行结论', previous),
    item.summary !== latestSummary && section('本卡已记录的结论', excerpt(item.summary, 3200)),
    section('前置任务交付', upstream.join('\n\n')), section('本卡讨论与退回意见', publicDiscussion(item)),
    extraPrompt || item.dispatchPrompt,
  ].filter(Boolean).join('\n\n')
}

module.exports = { createWorkBriefing, publicDiscussion }
