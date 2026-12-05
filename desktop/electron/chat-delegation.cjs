'use strict'

const { createHash } = require('node:crypto')
const path = require('node:path')
const { planSchema } = require('./work-planning.cjs')

const schema = {
  type: 'object',
  properties: {
    plan: planSchema,
    dispatch: { type: 'boolean', description: 'True when the user asked the agents to do the work now. False when they asked only to plan or create cards.' },
  },
  required: ['plan', 'dispatch'],
  additionalProperties: false,
}

function projectAt(projects, workspaceId, host, cwd) {
  const paths = host.alias ? path.posix : path
  if (typeof cwd !== 'string' || !paths.isAbsolute(cwd)) return undefined
  const candidates = []
  for (const project of projects) {
    if (project.workspaceId !== workspaceId) continue
    for (const location of [project, ...(project.environments || [])]) {
      if (location.hostId !== host.id || !location.directory || !paths.isAbsolute(location.directory)) continue
      const relative = paths.relative(location.directory, cwd)
      if (relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative)) {
        candidates.push({ project, length: paths.normalize(location.directory).length })
      }
    }
  }
  return candidates.sort((left, right) => right.length - left.length)[0]?.project
}

function createChatDelegation({ options, team, workspace, execution, publish }) {
  const state = team.load()
  const planner = state.agents.find(({ id }) => id === options?.agentId)
  const workspaceId = planner?.workspaceId || options?.workContext?.workspaceId
  const host = workspace.load().hosts.find((item) => (item.alias || null) === (options?.host || null))
  if (!host || !state.workspaces.some(({ id }) => id === workspaceId) || (planner && planner.hostId !== host.id)) return undefined

  const scopeFor = (cwd) => ({
    workspaceId,
    hostId: host.id,
    projectId: projectAt(team.load().projects, workspaceId, host, cwd)?.id,
    agentId: planner?.id,
    directory: cwd,
  })
  const scope = scopeFor(options.cwd || planner?.directory || host.cwd)
  const roster = execution.delegationRoster(scope)
  const instructions = [
    '当本轮用户明确要求拆分工作并交给 Agent，直接建立任务卡并安排负责人和依赖。普通问答、建议或只要求列草案时照常聊天。',
    '先使用会话中的目标、现有决策和证据。每张卡写清工作边界、交付物、可验证的验收标准和必要的执行提醒。只为真实阻塞关系设依赖。',
    '从可用执行 Agent 中按职责选人。找不到合适 Agent 时为该任务指定独立的执行角色。规划者的身份和固定指令只属于规划者，请勿把它们写入任务描述或转给执行者。',
    '用户点名某支小队负责时，把完整目标交给名单中这支小队的 squad: 标识，写入 agentId。队长会负责成员分工和最终复核。',
    '用户要求执行时将 dispatch 设为 true。明确只要求保存任务卡时设为 false。成功后按工具返回的编号报告结果。',
    roster.length && '可用执行 Agent（仅供选择角色）\n' + JSON.stringify(roster).slice(0, 13000),
  ].filter(Boolean).join('\n\n')
  return {
    schema,
    instructions,
    async handle({ plan, dispatch } = {}, event = {}) {
      const { host: alias, cwd, sessionId, turnId, rootTurnId } = event
      if ((alias || null) !== (host.alias || null) || !sessionId || !turnId ||
          typeof dispatch !== 'boolean' || !plan || !workspace.load().hosts.some((item) =>
            item.id === host.id && (item.alias || null) === (host.alias || null))) {
        throw new Error('无法确认会话的任务分派范围。')
      }
      const requestId = 'chat-' + createHash('sha256').update(JSON.stringify([host.id, sessionId, turnId])).digest('hex')
      const result = await execution.delegateFromChat({
        ...scopeFor(cwd), sourceSessionId: sessionId, sourceTurnId: turnId, sourceRootTurnId: rootTurnId,
        requestId, plan, dispatch,
      })
      const items = result.items.map(({ id, number, title, status, assignee, workerRole }) =>
        ({ id, number, title, status, agentId: assignee?.kind === 'squad' ? undefined : assignee?.id,
          squadId: assignee?.kind === 'squad' ? assignee.id : undefined, workerRole }))
      publish({ type: 'workDelegated', sessionId, host: alias, workspaceId, items, dispatch })
      return { title: result.title, items }
    },
  }
}

module.exports = { createChatDelegation }
