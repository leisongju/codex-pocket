'use strict'

const { createHash } = require('node:crypto')
const path = require('node:path')
const { planSchema, workerResultSchema, workPlanRules, rosterText } = require('./work-planning.cjs')
const { readablePlanInstructions } = require('./work-plan-markdown.cjs')
const boardPlanHeading = '## 看板任务计划'

function directBoardIntent(prompt) {
  const firstLine = String(prompt || '').trim().split(/\r?\n/, 1)[0]
  if (/^(?:>|`|["“「])|(?:先讨论|只讨论|仅讨论|举例|怎么|如何|能不能|不要(?:建卡|派发)|不用(?:建卡|派发))/.test(firstLine)) return
  const direct = firstLine.replace(/^(?:(?:请|帮我|麻烦)\s*)+/, '')
  if (/^(?:把|将).{1,140}(?:拆给|(?:拆分|拆一下|拆开).{0,20}(?:分给|交给|派给))|^(?:交给|分给|派给|让).{1,80}(?:Agent|智能体|小队)/i.test(direct)) {
    return !/(?:先别跑|先不执行|先别执行|只建卡)/.test(direct)
  }
  if (/^(?:建(?:立|一|几)?|新建|创建|保存|记成).{0,20}(?:任务卡|看板卡|待办)/.test(direct)) {
    return /(?:立即|现在|并)\s*(?:执行|派发|启动)/.test(direct) && !/(?:先别跑|先不执行|先别执行|只建卡)/.test(direct)
  }
}

const schema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['create', 'list', 'read', 'people', 'comment', 'deliver', 'remember', 'propose', 'submit_report'] },
    query: { type: 'string' },
    cardId: { type: 'string' },
    body: { type: 'string' },
    file: { type: 'object', properties: { path: { type: 'string' }, label: { type: 'string' } }, required: ['path'], additionalProperties: false },
    proposal: { type: 'object', properties: {
      kind: { type: 'string', enum: ['agent', 'squad', 'automation'] },
      name: { type: 'string' }, instructions: { type: 'string' }, role: { type: 'string' },
      leadId: { type: 'string' }, agentIds: { type: 'array', items: { type: 'string' } },
    }, required: ['kind', 'name', 'instructions'], additionalProperties: false },
    plan: planSchema,
    report: workerResultSchema,
    dispatch: { type: 'boolean', description: 'True when the user asked the agents to do the work now. False when they asked only to plan or create cards.' },
  },
  required: [],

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

function createChatDelegation({ options, team, workspace, execution, publish, bindingScope, submitReport }) {
  const state = team.load()
  const hostId = bindingScope?.hostId || options?.workContext?.hostId
  const host = workspace.load().hosts.find((item) => (!hostId || item.id === hostId) && (item.alias || null) === (options?.host || null))
  const planner = state.agents.find(agent => agent.id === (bindingScope ? bindingScope.agentId : options?.agentId) &&
    (!bindingScope || !agent.archivedAt && agent.hostId === host?.id && agent.workspaceId === bindingScope.workspaceId))
  const workspaceId = bindingScope?.workspaceId || planner?.workspaceId || options?.workContext?.workspaceId
  if (!host || !state.workspaces.some(({ id }) => id === workspaceId) || (planner && planner.hostId !== host.id)) return undefined

  const automation = options.automation
  const scopeFor = (cwd) => ({
    workspaceId,
    hostId: host.id,
    projectId: bindingScope ? bindingScope.projectId : automation?.projectId || projectAt(team.load().projects, workspaceId, host, cwd)?.id,
    parentId: bindingScope?.parentId,
    agentId: planner?.id,
    directory: cwd,
  })
  const scope = scopeFor(options.cwd || planner?.directory || host.cwd)
  const squad = automation?.squadId && state.squads?.find((entry) => entry.id === automation.squadId)
  const roster = execution.delegationRoster({ ...scope, delegationSquadId: squad?.id })
  const alternateDispatch = directBoardIntent(options.prompt)
  const instructions = [
    '用户用自然语言交办即使用看板工具，无需斜杠、@ 或先打开看板。例如「让前端 Agent 修复按钮」「这部分交给 QA」「把这两项分给团队做」。独立目标可以只建一张卡。',
    '「讨论怎么做」「先列方案」只回复；「记成待办」「存任务卡，先别跑」用 create + dispatch=false；「现在做」「让某 Agent 接手」用 create + dispatch=true。',
    '「按刚才的方案」「把第二项交出去」先从当前会话找准对象，保留文件位置、已有决定和验收约定；仍有多个可能对象或同名负责人时，先询问一个具体问题。',
    '有重叠任务或前置卡时先用 action=list 搜索卡号或标题，需要内容再用 read；可用 people 按姓名、职责或技能查找负责人。只在用户授权时用 comment 写讨论、deliver 登记交付、remember 记录已确认事实。',
    '创建长期角色、小队或自动化的建议使用 propose，作为待用户审阅的草稿。',
    squad && '你是已获授权执行此自动化的小队队长。需要派工时必须从本小队名单里选择执行人并设置 dispatch=true。',
    ...workPlanRules,
    '成功后报告工具返回的卡片编号及实际状态，说明已有卡片复用、是否入队和仍在等待的前置。',
    alternateDispatch !== undefined && '只有在看板工具不可用时，才以「' + boardPlanHeading +
      '」为首行，给出可读的建卡方案，写清拟做的事。Pocket 会在本轮完成后读取。' + readablePlanInstructions,
    execution.projectFactContext?.(scope, options.prompt),
    roster.length && '可用执行 Agent 和小队（ID、职责、技能）\n' + rosterText(roster),
  ].filter(Boolean).join('\n\n')
  return {
    schema,
    fallback: false,
    ...(alternateDispatch !== undefined && execution.readChatPlan && { readReply(output, cwd) {
      if (typeof output !== 'string' || !output.trimStart().startsWith(boardPlanHeading + '\n')) return
      return { action: 'create', plan: execution.readChatPlan(output, scopeFor(cwd)), dispatch: alternateDispatch }
    } }),
    instructions,
    async handle(request = {}, event = {}) {
      const { plan, dispatch, action = 'create' } = request
      const { host: alias, cwd, sessionId, turnId, rootTurnId } = event
      if ((alias || null) !== (host.alias || null) || !sessionId || !turnId ||
          !workspace.load().hosts.some((item) =>
            item.id === host.id && (item.alias || null) === (host.alias || null))) {
        throw new Error('无法确认会话的任务分派范围。')
      }
      const scoped = scopeFor(cwd)
      if (action === 'submit_report') {
        if (!submitReport) throw new Error('当前轮次没有待提交的验收报告。')
        return submitReport(request.report, event)
      }
      if (action === 'people') {
        const query = String(request.query || '').normalize('NFKC').toLowerCase().trim()
        const matches = execution.delegationRoster({ ...scoped, delegationSquadId: squad?.id })
          .filter((entry) => !query || [entry.id, entry.name, entry.role, entry.description, ...(entry.skills || [])]
            .some((text) => text?.normalize('NFKC').toLowerCase().includes(query)))
        return { people: matches.slice(0, 20), total: matches.length }
      }
      if (action === 'propose') {
        const value = request.proposal
        if (!value || !['agent', 'squad', 'automation'].includes(value.kind) || typeof value.name !== 'string' || !value.name.trim() ||
            typeof value.instructions !== 'string' || !value.instructions.trim()) throw new Error('请完整填写建议草稿。')
        const proposal = { kind: value.kind, name: value.name.trim().slice(0, 100), instructions: value.instructions.trim().slice(0, 12000),
          role: String(value.role || '').slice(0, 100), projectId: scoped.projectId, hostId: host.id, directory: cwd,
          leadId: typeof value.leadId === 'string' ? value.leadId : undefined,
          agentIds: Array.isArray(value.agentIds) ? value.agentIds.filter((id) => typeof id === 'string').slice(0, 20) : [] }
        publish({ type: 'resourceProposed', workspaceId, sessionId, host: alias, proposal })
        return { proposal, awaitingUserConfirmation: true }
      }
      if (action !== 'create') return execution.boardAction(scoped, request, event)
      if (typeof dispatch !== 'boolean' || !plan) throw new Error('建卡需要任务计划和是否派发。')
      const requestId = 'chat-' + createHash('sha256').update(JSON.stringify([host.id, sessionId, turnId])).digest('hex')
      const result = await execution.delegateFromChat({
        ...scopeFor(cwd), sourceSessionId: sessionId, sourceTurnId: turnId, sourceRootTurnId: rootTurnId,
        requestId, plan, dispatch, automationId: automation?.id, automationChain: automation?.chain, delegationSquadId: squad?.id,
      })
      const prefix = team.load().workspaces.find((item) => item.id === workspaceId)?.taskPrefix || 'TASK'
      const items = result.items.map(({ id, number, title, status, assignee, workerRole, reused, dependencies, dispatchRequestedAt, waitingFor, dispatchError }) =>
        ({ id, number, label: prefix + '-' + number, title, status, reused: !!reused, dependencies, dispatchRequestedAt, waitingFor, dispatchError,
          agentId: assignee?.kind === 'squad' ? undefined : assignee?.id,
          squadId: assignee?.kind === 'squad' ? assignee.id : undefined, workerRole }))
      if (!result.replayed) publish({ type: 'workDelegated', sessionId, host: alias, workspaceId, items, dispatch })
      return { title: result.title, items }

    },
  }
}

module.exports = { createChatDelegation, projectAt }
