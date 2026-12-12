const { workRunOwnsCard, workStatusLabels, handoffSource, normalizeWorkExecutionSettings } = require('./work-items.cjs')
const { realpath } = require('node:fs/promises')
const { createHash, randomUUID } = require('node:crypto')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { resolveReference } = require('./artifact-store.cjs')
const { runSshScript } = require('../runtime/codex-transport.cjs')
const { connectionFailure } = require('../runtime/codex-extras.cjs')
const { squadMemberIds, squadTurnFor, memberPlan } = require('./squad-work.cjs')
const { createWorkBriefing, publicDiscussion } = require('./work-briefing.cjs')
const { createWorkChatExecution } = require('./work-chat-execution.cjs')
const { formatWorkerReport } = require('../runtime/work-report.cjs')
const { acceptanceCriteria, acceptanceReferences, coversAcceptance, legacyReportInstructions, storeSubmittedReport, workerReportInstructions } = require('./work-acceptance.cjs')
const { remoteReportInstructions, reportSource } = require('./work-report-recovery.cjs')
const { createChatDelegation, projectAt, findDelegationPeople } = require('./chat-delegation.cjs')
const { nextHandoff, recordConsultation, recordSteering } = require('./work-collaboration.cjs')
const { currentExecutionChat } = require('../runtime/work-chat-binding.cjs')
const { planSchema, parseWorkPlan, plannedDrafts, workerResultSchema, parseWorkerResult, workPlanRules } = require('./work-planning.cjs')
const { readPlanningReply } = require('./work-plan-markdown.cjs')
const { taskCode, taskMatchesCode } = require('./task-code.cjs')
const { withWorkspaceTool } = require('./workspace-assistant.cjs')

const directoryBusy = '等待同一工作目录空闲'
const hostOffline = '等待 SSH 执行环境恢复'
const planningPending = '规划暂时失去连接。连接恢复且原轮次确认完成后会核对建卡。'
const executionFields = ['model', 'effort', 'tier']

function requiredCheckKeys(acceptance) {
  return acceptanceCriteria(acceptance).map(({ key }) => key)
}

function workExecutionProfile(override, agent, defaults) {
  const baseModel = agent?.model ?? defaults?.model
  const model = override?.model ?? baseModel
  const agentProfile = model === baseModel ? agent : undefined
  const hostProfile = model === defaults?.model ? defaults : undefined
  return {
    model,
    effort: override?.effort ?? agentProfile?.effort ?? hostProfile?.effort,
    tier: override?.tier ?? agentProfile?.tier ?? hostProfile?.tier,
  }
}

function createTeamExecution({ codex, team, work, workspace, prepareWorktree, projectMemory, workspaceAccess, readWorkReport,
  remoteOwnsHost = () => false, remoteOwnsCard = () => false, stopRemoteCard, refreshRemoteCard, onAvailable = () => {} }) {
  const workRunning = new Map()
  const stoppingForEdit = new Set()
  const plansRunning = new Map()
  const plannerTurns = new Map()
  const recoveryChecks = new Map()
  const reportReads = new Map()
  const reportRetries = new Map()
  let refreshing = false
  const chatWork = createWorkChatExecution({ codex, team, work, workspace, prerequisiteBlock, remoteOwnsHost, remoteOwnsCard,
    admissionBlock: chatAdmissionBlock, locallyRunning: id => workRunning.has(id), updateAttempt, finishWork: settleWork, onAvailable })

  function lookupAgent(agentId, squadId) {
    const data = team.load()
    const squad = squadId && data.squads.find(({ id }) => id === squadId)
    const agent = data.agents.find(({ id }) => id === (squad?.leadId || agentId))
    if (!agent || agent.archivedAt || (squadId && !squad)) throw new Error('找不到可运行的智能体。')
    return { agent, squad }
  }

  function hostById(hostId) {
    const host = workspace.load().hosts.find(({ id }) => id === hostId)
    if (!host) throw new Error('执行环境已移除。')
    return host
  }

  function agentContext(agent, { directory, projectId, hostId }, state) {
    if (!agent || agent.hostId !== hostId || !directory) return
    const host = workspace.load().hosts.find(entry => entry.id === hostId)
    if (!host) return
    const paths = host.alias ? path.posix : path
    const nearby = value => typeof value === 'string' && paths.isAbsolute(value) &&
      (paths.resolve(value) === paths.resolve(directory) || (projectId &&
        projectAt(state.projects, agent.workspaceId, host, value)?.id === projectId))
    if (agent.chat?.hostId === hostId && nearby(agent.chat.directory)) return agent.chat.sessionId
    return state.runs.filter(run => run.agentId === agent.id && run.hostId === hostId && run.projectId === projectId &&
      !run.planningScope && !run.squadId && run.status === 'succeeded' && run.sessionId && nearby(run.directory))
      .sort((left, right) => right.startedAt - left.startedAt)[0]?.sessionId
  }

  function delegationRoster({ workspaceId, hostId, projectId, directory, agentId, delegationSquadId }) {
    const state = team.load()
    const eligible = state.agents.filter((agent) => !agent.archivedAt && agent.workspaceId === workspaceId && agent.hostId === hostId
      && (!agent.projectId || agent.projectId === projectId))
    const squad = delegationSquadId && (state.squads || []).find((entry) => entry.id === delegationSquadId &&
      entry.workspaceId === workspaceId && entry.leadId === agentId)
    const agents = eligible.filter((agent) => agent.id !== agentId &&
      (!delegationSquadId || squad?.agentIds.includes(agent.id)))
      .map(agent => {
        const { id, name, role, description, skills } = agent
        return { id, name, role: squad?.memberRoles?.[id] || role, description,
          ...(agentContext(agent, { directory, projectId, hostId }, state) && { hasContext: true }),
          skills: skills?.map((skill) => skill.name).filter((name) => typeof name === 'string' && name.trim()) }
      }).sort((left, right) => Number(!!right.hasContext) - Number(!!left.hasContext))
    if (delegationSquadId) return agents
    const ids = new Set(eligible.map((agent) => agent.id))
    const squads = (state.squads || []).filter((squad) => squad.workspaceId === workspaceId && ids.has(squad.leadId)
      && squad.agentIds.some((id) => id !== squad.leadId && ids.has(id)))
    return [...agents,
      ...squads.map(({ id, name, description }) => ({ id: 'squad:' + id, kind: 'squad', squadId: id, name, description }))]
  }

  function validatePlanKey(requestId) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(requestId)) throw new Error('任务计划请求标识无效。')
  }

  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const planningScopeKey = (workspaceId, agentId, projectId, host, directory) =>
    digest([workspaceId, agentId, projectId, host.id, host.alias, directory])

  function completedPlan(workspaceId, requestId, fingerprint, legacyFingerprint) {
    const items = work.planItems(workspaceId, requestId)
    const board = work.load()
    const receipt = !items.length && [...board.items, ...(board.archived || []), ...(board.trash || [])]
      .filter((item) => item.workspaceId === workspaceId)
      .flatMap((item) => Array.isArray(item.reuseReceipts) ? item.reuseReceipts : [])
      .find((entry) => entry?.id === requestId)
    const request = items[0]?.planRequest || receipt
    if (!request) return
    if (request.fingerprint !== fingerprint && request.fingerprint !== legacyFingerprint) throw new Error('该规划请求标识已用于另一份计划。')
    if (request.count !== items.length) throw new Error('已有部分计划任务落盘，请在工作区检查已创建的任务。')
    const references = request.receipt || items.sort((a, b) => a.planRequest.index - b.planRequest.index).map(({ id }) => ({ id }))
    recordReuse(request, references)
    return planResult(request, references, { replayed: true })
  }

  function recordReuse(request, references, receiptCardId) {
    for (const reference of references) {
      if (!reference.reused) continue
      const item = work.get(reference.id)
      if (!item) continue
      const ledger = Array.isArray(item.sourceChats) ? item.sourceChats.filter((entry) => entry?.sessionId && entry.hostId) : []
      const receipts = Array.isArray(item.reuseReceipts) ? item.reuseReceipts.filter((entry) => entry?.id) : []
      for (const chat of request.reuseSources || []) {
        if (!chat.planner && item.sourceSessionId === chat.sessionId && (item.sourceHostId || item.hostId) === chat.hostId) continue
        if (chat.planner && item.planRequest?.sessionId === chat.sessionId &&
            (item.planRequest.hostId || item.hostId) === chat.hostId && item.planRequest.sessionId !== item.sourceSessionId) continue
        if (ledger.some((entry) => entry.sessionId === chat.sessionId && entry.hostId === chat.hostId && !!entry.planner === !!chat.planner)) continue
        ledger.push(chat)
      }
      const newLinks = ledger.length !== (item.sourceChats?.length || 0)
      const addReceipt = item.id === receiptCardId && !receipts.some(({ id }) => id === request.id)
      if (!newLinks && !addReceipt) continue
      work.save({ id: item.id,
        ...(newLinks && { sourceChats: ledger.slice(-16) }),
        ...(addReceipt && { reuseReceipts: [...receipts, request].slice(-8) }),
      }, true)
    }
  }

  function planResult(metadata, references, details) {
    const items = references.map(({ id, reused, dispatchError }) => {
      const item = work.get(id)
      if (!item) throw new Error('计划中的任务已移除或归档，请检查原卡片：' + id)
      const prerequisites = (item.dependencies || []).map((dependency) => work.getDependency(dependency) || { id: dependency })
      const waitingFor = item.status === 'queued' && item.dispatchRequestedAt
        ? prerequisites.filter((card) => card.status !== 'done' && !(item.allowCanceledDependencies && card.status === 'canceled'))
          .map(({ id, number, title, taskCode }) => ({ id, number, title, taskCode }))
        : []
      return { ...item, ...(reused && { reused: true }), ...(waitingFor.length && { waitingFor }),
        ...(prerequisites.length && { prerequisites: prerequisites.map(({ id, number, title, taskCode }) => ({ id, number, title, taskCode })) }),
        ...(dispatchError && { dispatchError }) }
    })
    return { requestId: metadata.id, title: metadata.title, summary: metadata.summary, hostId: metadata.hostId || items[0]?.hostId,
      directory: metadata.directory || items[0]?.directory, sessionId: metadata.sessionId, sourceContext: metadata.sourceContext,
      reusedSession: metadata.reusedSession, items, ...details }
  }

  function validateDirectory(host, directory) {
    const paths = host.alias ? path.posix : path
    if (typeof directory !== 'string' || directory.length > 3000 || directory.includes('\0') || !paths.isAbsolute(directory)) {
      throw new Error('请选择所选环境中的绝对工作目录。')
    }
    const normalized = paths.normalize(directory)
    return normalized === paths.parse(normalized).root ? normalized
      : normalized.replace(paths.sep === '/' ? /\/+$/ : /[\\/]+$/, '')
  }

  function scopedCards({ workspaceId, projectId, hostId, directory }) {
    return (work.load?.().items || []).filter((item) => item.workspaceId === workspaceId &&
      (projectId ? item.projectId === projectId : !item.projectId && item.hostId === hostId && item.directory === directory))
  }

  function sameExecutionScope(item, scope) {
    if (item.hostId !== scope.hostId || !item.directory) return false
    const host = hostById(scope.hostId)
    return validateDirectory(host, item.directory) === scope.directory
  }

  function taskReference(item, prefix) {
    return { id: item.id, number: item.number, label: taskCode(item, prefix), title: item.title, status: item.status,
      assignee: item.assignee, workerRole: item.workerRole, dependencies: item.dependencies, dispatchRequestedAt: item.dispatchRequestedAt }
  }

  function readChatPlan(output, scope) {
    const prefix = team.load().workspaces.find((entry) => entry.id === scope.workspaceId)?.taskPrefix || 'TASK'
    return readPlanningReply(output, scopedCards(scope), prefix)
  }

  function boardAction(scope, request, source, ownItem) {
    const cards = scopedCards(scope)
    if (ownItem && !cards.some((entry) => entry.id === ownItem.id)) cards.push(work.get(ownItem.id) || ownItem)
    const prefix = team.load().workspaces.find((entry) => entry.id === scope.workspaceId)?.taskPrefix || 'TASK'
    if (request.action === 'list') {
      const query = String(request.query || '').normalize('NFKC').trim().toLocaleLowerCase()
      const matches = cards.filter((card) => {
        if (!query) return true
        if (taskMatchesCode(card, query, prefix)) return true
        return [card.id, card.title, card.description].some((value) => value?.normalize('NFKC').toLocaleLowerCase().includes(query))
      }).sort((left, right) => (right.title.normalize('NFKC').toLocaleLowerCase() === query) -
        (left.title.normalize('NFKC').toLocaleLowerCase() === query) || right.updatedAt - left.updatedAt)
      return { items: matches.slice(0, 40).map((item) => taskReference(item, prefix)), total: matches.length }
    }
    const item = cards.find((entry) => entry.id === request.cardId || taskMatchesCode(entry, request.cardId, prefix))
    if (request.action === 'remember') {
      const project = team.load().projects.find((entry) => entry.id === scope.projectId && entry.workspaceId === scope.workspaceId)
      if (!project || !projectMemory) throw new Error('当前会话不属于已登记的项目。')
      projectMemory.append(project, { body: request.body, source: 'Codex ' + source.sessionId + ' / ' + source.turnId })
      return { projectId: project.id, saved: true }
    }
    if (!item) throw new Error('找不到当前项目中的活动卡片。')
    const { id, number, title } = item
    if (request.action === 'read') {
      return { id, number, label: taskCode(item, prefix), title, status: item.status, description: item.description, acceptance: item.acceptance,
        comments: (item.comments || []).slice(-12), deliverables: item.deliverables }
    }
    if (request.action === 'comment') {
      work.discuss({ id, workspaceId: scope.workspaceId, entryId: source.receiptId || randomUUID(), action: 'comment', body: request.body })
    } else if (request.action === 'deliver') {
      const deliverables = mergeReportedFiles(item, { hostId: scope.hostId, directory: scope.directory, sessionId: source.sessionId }, [request.file])
      if (deliverables === item.deliverables || !deliverables?.length) throw new Error('请输入有效的交付路径。')
      work.save({ id, deliverables }, true)
    } else throw new Error('不支持该看板动作。')
    return { id, number, title, saved: true }
  }

  function savePlan(plan, scope, metadata, dispatch, matchExisting = false) {
    const cards = scopedCards(scope)
    const drafts = plannedDrafts(plan, scope, metadata)
    const normalizeTitle = (title) => title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
    const identity = (item) => JSON.stringify([
      normalizeTitle(item.title), item.description?.trim() || '', item.acceptance?.trim() || '',
      item.assignee?.kind, item.assignee?.id, item.workerRole, !!item.reviewRequired, item.priority, !!item.continueAgentChat,
      [...(item.dependencies || [])].sort(),
    ])
    const comparable = new Map()
    const byId = new Map(cards.map((card) => [card.id, card]))
    if (matchExisting) for (const card of cards) {
      if (card.parentId === scope.parentId && !['done', 'canceled'].includes(card.status) && sameExecutionScope(card, scope)) {
        const key = identity(card)
        comparable.set(key, comparable.has(key) ? null : card)
      }
    }
    const resolved = new Map()
    const references = new Map()
    const pending = []
    for (const draft of drafts) {
      const { existingCardId, ...item } = draft
      item.dependencies = [...new Set(item.dependencies.map((id) => resolved.get(id) || id))]
      const signature = matchExisting && !existingCardId && identity(item)
      const match = existingCardId ? byId.get(existingCardId) : signature && comparable.get(signature)
      const id = match?.id || item.id
      resolved.set(item.id, id)
      if (!references.has(id)) references.set(id, { id, ...(byId.has(id) && { reused: true }) })
      if (!match) {
        pending.push(item)
        if (signature) comparable.set(signature, item)
      }
    }
    const receipt = [...references.values()]
    const reuseSources = []
    if (scope.sourceSessionId && scope.sourceHostId) reuseSources.push({
      sessionId: scope.sourceSessionId, hostId: scope.sourceHostId, directory: scope.sourceDirectory || scope.directory,
      turnId: metadata.sourceTurnId, rootTurnId: metadata.sourceRootTurnId,
    })
    if (metadata.sessionId && metadata.sessionId !== scope.sourceSessionId) reuseSources.push({
      sessionId: metadata.sessionId, hostId: metadata.hostId, directory: metadata.directory, planner: true,
    })
    const executionScope = { projectId: scope.projectId, hostId: scope.hostId, directory: scope.directory }
    const request = { ...metadata, title: plan.title, summary: plan.summary, count: pending.length, receipt, reuseSources, executionScope }
    if (pending.length) {
      work.createPlannedItems(pending.map((item, index) => ({
        ...item, planRequest: { ...item.planRequest, index, count: pending.length, ...(index === 0 && { receipt, reuseSources, executionScope }) },
      })), { dispatch })
    }
    recordReuse(request, receipt, !pending.length && receipt[0]?.id)
    if (dispatch) for (const reference of receipt) {
      if (!reference.reused) continue
      const card = work.get(reference.id)
      if (!card || !['backlog', 'queued', 'claimed'].includes(card.status) || card.dispatchRequestedAt) continue
      if (!sameExecutionScope(card, scope) || card.remoteBoard || remoteOwnsCard(card.id) || card.workflowId || card.assignee?.kind === 'member') {
        reference.dispatchError = '已有任务由其他执行范围、流程或人员负责，请核对卡片再派发。'
        continue
      }
      try {
        const target = targetFor(card)
        if (target.selected && target.selected.agent.hostId !== scope.hostId) {
          reference.dispatchError = '已有任务的负责人使用另一个执行环境。'
          continue
        }
        work.enqueue({ id: card.id })
      } catch (error) {
        reference.dispatchError = error.message
      }
    }
    return planResult(request, receipt)
  }

  function delegateFromChat({ workspaceId, projectId, parentId, hostId, directory, agentId, sourceSessionId, sourceTurnId, sourceRootTurnId, automationId, automationChain, delegationSquadId,
    requestId, plan, dispatch = true } = {}) {
    validatePlanKey(requestId)
    const state = team.load()
    if (!state.workspaces.some((entry) => entry.id === workspaceId)) throw new Error('工作区不存在。')
    const sourceAgent = agentId && state.agents.find((entry) => entry.id === agentId)
    if (agentId && (sourceAgent?.workspaceId !== workspaceId || sourceAgent?.hostId !== hostId || sourceAgent.archivedAt)) throw new Error('此 Agent 不属于当前执行环境。')
    const project = state.projects.find((entry) => entry.id === projectId && entry.workspaceId === workspaceId)
    if (projectId && !project) throw new Error('当前项目已移除。')
    const parent = parentId && work.get(parentId)
    if (parentId && (!parent || parent.workspaceId !== workspaceId || parent.projectId !== projectId)) {
      throw new Error('来源任务的项目已变化，请重新打开会话。')
    }
    const host = hostById(hostId)
    if (host.alias === 'pocket-demo') throw new Error('请选择真实 Codex 执行环境。')
    const cwd = validateDirectory(host, directory)
    if (typeof sourceSessionId !== 'string' || !/^[\w:-]{1,128}$/.test(sourceSessionId)) throw new Error('来源 Codex 会话无效。')
    if ([sourceTurnId, sourceRootTurnId].some((id) => id != null && (typeof id !== 'string' || !/^[\w:-]{1,128}$/.test(id)))) {
      throw new Error('来源 Codex 轮次无效。')
    }
    const normalized = (value) => Array.isArray(value) ? value.map(normalized) :
      value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalized(value[key])])) : value
    const fingerprintParts = [workspaceId, host.id, host.alias, projectId, cwd, agentId, sourceSessionId, sourceTurnId, sourceRootTurnId, !!dispatch]
    const fingerprint = digest([...fingerprintParts, normalized(plan), delegationSquadId, ...(parentId ? [parentId] : [])])
    const completed = completedPlan(workspaceId, requestId, fingerprint, parentId ? undefined : digest([...fingerprintParts, plan]))
    if (completed) return completed
    const scope = { workspaceId, projectId: project?.id, parentId, hostId, directory: cwd }
    const available = delegationRoster({ ...scope, agentId, delegationSquadId })
    const cards = scopedCards(scope)
    const validated = parseWorkPlan(plan, available, agentId, cards)
    if (delegationSquadId && validated.tasks.some((item) => {
      if (!item.existingCardId) return !item.agentId
      const owner = cards.find(({ id }) => id === item.existingCardId)?.assignee
      return owner?.kind !== 'agent' || !available.some((agent) => agent.id === owner.id)
    })) {
      throw new Error('已获授权的小队自动化只能派给当前执行环境中的小队成员。')
    }
    return savePlan(validated, { ...scope, sourceSessionId, sourceHostId: hostId, sourceDirectory: cwd, automationId, automationChain },
      { id: requestId, fingerprint, agentId, hostId, directory: cwd, sessionId: sourceSessionId, sourceTurnId, sourceRootTurnId }, dispatch === true, true)

  }

  function contextPrompt(workspaceId, selected, prompt) {
    const data = team.load()
    const setup = data.workspaces.find(({ id }) => id === workspaceId)?.context
    const { agent, squad } = selected ?? {}
    return [
      setup && '工作区背景\n' + setup,
      agent?.instructions && '智能体指令\n' + agent.instructions,
      squad?.instructions && '小队指令\n' + squad.instructions,
      prompt,
    ].filter(Boolean).join('\n\n')
  }

  function projectFactContext({ projectId, workspaceId }, query) {
    const project = team.load().projects.find((entry) => entry.id === projectId && entry.workspaceId === workspaceId)
    const facts = project && projectMemory?.context?.(project, query)
    return facts ? '已记录的项目事实（含来源，供核对）\n' + facts : ''
  }

  function updateAttempt(item, id, patch) {
    const attempts = item.attempts || []
    const index = attempts.findIndex((attempt) => attempt.id === id)
    return index < 0 ? [...attempts, { id, ...patch }]
      : attempts.map((attempt, at) => at === index ? { ...attempt, ...patch } : attempt)
  }

  function squadMembers(item, squad, hostId) {
    const ids = new Set(squad.agentIds)
    return delegationRoster({ workspaceId: item.workspaceId, projectId: item.projectId, hostId, agentId: squad.leadId })
      .filter((agent) => ids.has(agent.id))
      .map((agent) => ({ ...agent, role: squad.memberRoles?.[agent.id] || agent.role }))
  }

  function squadTurn(item, selected, hostId) {
    if (!selected?.squad) return
    const completed = item.squadCoordination?.replan && reusableMembers(item, hostId)
    return squadTurnFor(item, selected, squadMembers(item, selected.squad, hostId), completed && completed.map((card) => ({
      id: card.id, number: card.number, title: card.title, acceptance: card.acceptance?.slice(0, 500), summary: card.summary?.slice(0, 900),
    })))
  }

  function reusableMembers(item, hostId) {
    return squadMemberIds(item, work.getDependency).map((id) => work.get(id)).filter((card) =>
      card?.status === 'done' && !card.remoteBoard && card.hostId === hostId && card.projectId === item.projectId)
  }

  function squadPlanSubmission(item, coordination) {
    return ({ plan }, event) => {
      const current = work.get(item.id)
      const attempt = current?.attempts?.find((entry) => entry.id === current.runId)
      if (!workRunOwnsCard(current, current?.runId) || attempt?.squadPhase !== 'planning' ||
          attempt.squadId !== coordination.squadId || attempt.squadGeneration !== coordination.generation ||
          attempt.sessionId !== event.sessionId || (attempt.turnId && attempt.turnId !== event.turnId)) {
        throw new Error('本轮小队分工已结束或已替换。')
      }
      const { squad } = lookupAgent(attempt.agentId, attempt.squadId)
      const reusable = current.squadCoordination?.replan ? reusableMembers(current, attempt.hostId) : []
      const submittedPlan = memberPlan(plan, squadMembers(current, squad, attempt.hostId), attempt.agentId, reusable)
      work.save({ id: current.id, attempts: updateAttempt(current, attempt.id, { submittedPlan }) }, true)
      return { received: true, tasks: submittedPlan.tasks.length, message: '分工方案已记录，任务将在本轮成功结束后建立。请用自然语言简要说明分工。' }
    }
  }

  function acceptSquadPlan(item, attempt, result) {
    const { squadId, agentId: leadId, hostId, directory } = attempt
    const { squad } = lookupAgent(leadId, squadId)
    if (item.assignee?.kind !== 'squad' || item.assignee.id !== squadId || squad.leadId !== leadId) {
      throw new Error('规划期间小队或负责人已更换，请重新派发。')
    }
    const previous = item.squadCoordination?.squadId === squadId && item.squadCoordination
    const generation = previous?.replan?.generation || 1
    if (attempt.squadGeneration !== undefined && generation !== attempt.squadGeneration) {
      throw new Error('本轮小队分工已被替换，请按当前分工执行。')
    }
    const priorMembers = squadMemberIds(item, work.getDependency)
    const requestId = 'squad-' + digest(generation === 1 ? [item.id, squadId] : [item.id, squadId, generation])
    const fingerprint = digest([requestId, item.workspaceId])
    const sessionId = result.sessionId || item.sessionId
    let created = completedPlan(item.workspaceId, requestId, fingerprint)
    if (!created) {
      const reusable = previous?.replan ? reusableMembers(item, hostId) : []
      const prefix = team.load().workspaces.find((entry) => entry.id === item.workspaceId)?.taskPrefix || 'TASK'
      const plan = memberPlan(attempt.submittedPlan || readPlanningReply(result.output, reusable, prefix),
        squadMembers(item, squad, hostId), leadId, reusable)
      created = savePlan(plan, {
        workspaceId: item.workspaceId, projectId: item.projectId, parentId: item.id, hostId,
        directory: item.isolate ? targetFor(item).directory : directory,
        sourceSessionId: sessionId, sourceHostId: hostId, sourceDirectory: directory,
        isolate: item.isolate, automationChain: item.automationChain,
      }, { id: requestId, fingerprint, squadId, squadGeneration: generation, agentId: leadId, hostId, directory, sessionId,
        sourceTurnId: result.turnId || attempt.turnId, sourceRootTurnId: item.planRequest?.sourceRootTurnId || item.planRequest?.sourceTurnId }, true)
    }
    const members = created.items.map((card) => card.id)
    const removedIds = priorMembers.filter((id) => !members.includes(id))
    for (const id of removedIds) {
      const card = work.get(id)
      if (card?.status === 'queued' && card.dispatchRequestedAt) work.withdraw(id)
    }
    work.save({ id: item.id, status: 'queued', runId: undefined, tracking: undefined,
      retryAfter: undefined, retryAttemptId: undefined, retryNewSession: undefined, error: undefined,
      dependencies: [...new Set([...(item.dependencies || []).filter((id) => !priorMembers.includes(id)), ...members])],
      squadCoordination: { squadId, generation, memberIds: members, removedIds,
        reusedIds: created.items.filter((card) => card.reused).map((card) => card.id) }, summary: created.summary,
      queueReason: '等待小队成员交付', attempts: updateAttempt(item, attempt.id, {
        status: 'succeeded', finishedAt: Date.now(), summary: created.summary, submittedPlan: undefined,
        turnId: result.turnId || attempt.turnId, usage: result.usage || attempt.usage,
      }),
    }, true, true)
  }

  function mergeReportedFiles(item, attempt, files) {
    if (!files?.length || !attempt?.directory || !attempt.hostId) return item.deliverables
    const host = workspace.load().hosts.find((row) => row.id === attempt.hostId)
    if (!host) return item.deliverables
    const windows = !host.alias && process.platform === 'win32'
    function resolvedKey(file, directory) {
      if (!windows && /^[a-z]:[/\\]/i.test(file)) return
      try {
        const absolute = resolveReference(file, directory, host.alias)
        if (Buffer.byteLength(absolute) > 4096) return
        // Preserve ".." across symlinks. "./" and repeated separators denote the same file.
        const comparable = windows ? absolute.toLowerCase().replaceAll('\\', '/') : absolute
        return comparable.split('/').filter((part) => part && part !== '.').join('/')
      } catch { return undefined }
    }
    const merged = [...(item.deliverables || [])]
    const known = new Set(merged.filter((ref) => (ref.hostId || item.sessionHostId || item.hostId || 'local') === host.id)
      .map((ref) => resolvedKey(ref.path, ref.directory || item.directory)))
    for (const file of files) {
      if (merged.length >= 60) break
      const key = resolvedKey(file.path, attempt.directory)
      if (!key || known.has(key)) continue
      merged.push({ ...file, hostId: attempt.hostId, directory: attempt.directory, sessionId: attempt.sessionId || item.sessionId })
      known.add(key)
    }
    return merged
  }

  function workTool(item, selected, host, directory, { expectsReport, reportReceiptId, planSubmission } = {}) {
    const squadId = selected?.squad?.id || item.squadOriginId || item.planRequest?.squadId
    const own = team.load().squads.find((entry) => entry.id === squadId)
    const scope = { workspaceId: item.workspaceId, projectId: item.projectId, hostId: host.id, directory }
    return {
      fallback: false,
      description: '查看或记录当前 Pocket 任务的进展。',
      requiredToolFields: planSubmission ? ['plan'] : expectsReport ? ['report'] : [],
      schema: { type: 'object', properties: {
        action: { type: 'string', enum: ['list', 'read', 'consult', 'relay', 'comment', 'deliver', 'remember', 'submit_report',
          ...(selected?.squad ? ['create'] : [])] },
        query: { type: 'string' }, cardId: { type: 'string' }, agentId: { type: 'string' }, squadId: { type: 'string' },
        body: { type: 'string' }, file: { type: 'object', properties: { path: { type: 'string' }, label: { type: 'string' } }, required: ['path'] },
        report: workerResultSchema,
        ...(selected?.squad && { plan: planSchema }),
      }, required: ['action'], additionalProperties: false },
      instructions: [
        taskCode(item) + '。省略 cardId 可操作本卡。',
        planSubmission && '用 board 区域的 create 提交分工。',
        expectsReport && (reportReceiptId ? remoteReportInstructions(reportReceiptId) : workerReportInstructions),
        !planSubmission && own && '可按需查询同队成员并用 consult 请其复核。',
        !planSubmission && own?.directHandoff && 'relay 指定接手成员及交接说明。',
      ].filter(Boolean).join('\n\n'),
      async handle(request, event) {
        const current = work.get(item.id)
        const attempt = current?.attempts?.find((entry) => entry.id === current.runId)
        if (!current || current.status !== 'running' || attempt?.sessionId !== event.sessionId || attempt?.turnId && attempt.turnId !== event.turnId) {
          throw new Error('当前执行轮次已结束。')
        }
        if (request.action === 'create' && planSubmission) return planSubmission(request, event)
        if (request.action === 'submit_report' && expectsReport) return storeSubmittedReport(work, current, attempt, request.report)
        if (planSubmission && !['list', 'read'].includes(request.action)) throw new Error('规划轮仅允许查阅和提交分工。')
        if (request.action === 'consult') {
          if (request.agentId === selected?.agent.id || !request.squadId && !own) throw new Error('请选择另一名可用咨询方。')
          const result = await consultWork({ id: item.id, agentId: request.agentId, squadId: request.squadId, note: request.body })
          return result?.consultations?.findLast((entry) => {
            const target = request.squadId ? entry.squadId === request.squadId : entry.agentId === request.agentId
            return target && entry.note === String(request.body || '').trim()
          })
        }
        if (request.action === 'relay') {
          if (!own?.directHandoff || selected?.squad) throw new Error('当前成员不能启动直传。')
          const from = selected?.agent.id
          const { target, limited } = nextHandoff(current, own, from, request.agentId, team.load().agents)
          validateRelayTarget(current, target, host.id)
          if (target.id === from) throw new Error('已达到接力上限，当前执行方已是队长。')
          work.save({ id: item.id, nextRelay: { runId: current.runId, agentId: request.agentId, note: String(request.body || '').slice(0, 12000) } }, true)
          return { queuedAfterRun: true, agent: target.name, returnedToLead: limited }
        }
        if (!['list', 'read', 'remember'].includes(request.action) && request.cardId && request.cardId !== item.id &&
            !taskMatchesCode(current, request.cardId)) throw new Error('执行会话只能修改本卡。')
        return boardAction(scope, { ...request, cardId: request.cardId || item.id }, event, item)
      },
    }
  }

  function recoveredBoardTool({ workspaceId, host, threadId, turnId }) {
    const matches = work.load().items.flatMap(item => {
      if (item.workspaceId !== workspaceId || !workRunOwnsCard(item, item.runId)) return []
      const attempt = item.attempts?.find(entry => entry.id === item.runId)
      return attempt?.hostId === host.id && attempt.sessionId === threadId && attempt.turnId === turnId ? [{ item, attempt }] : []
    })
    if (matches.length > 1) throw new Error('有多个任务与当前会话轮次匹配，请检查任务绑定。')
    if (!matches.length) return
    const { item, attempt } = matches[0]
    const state = team.load()
    const agent = state.agents.find(entry => entry.id === attempt.agentId)
    const squad = agent && state.squads.find(entry => entry.id === attempt.squadId)
    const planSubmission = attempt.squadPhase === 'planning' ? squadPlanSubmission(item, {
      squadId: attempt.squadId, generation: attempt.squadGeneration,
    }) : undefined
    return { item, board: workTool(item, agent && { agent, squad }, host, attempt.directory || item.directory, {
      expectsReport: !!attempt.reportChannel, planSubmission,
    }) }
  }

  function successfulWorkStatus(item, attempt, report) {
    if (report && (report.outcome === 'blocked' || report.checks.some((check) => !check.passed))) return 'blocked'
    const synthesis = attempt?.squadPhase === 'synthesis'
    const planned = item.planRequest?.separateWorkers || synthesis
    const acceptanceChanged = attempt?.acceptanceAtStart !== undefined && (item.acceptance || '') !== attempt.acceptanceAtStart
    const review = synthesis && !item.planRequest?.autoAcceptSynthesis || item.reviewRequired || acceptanceChanged ||
      (planned ? !report || !coversAcceptance(report, item.acceptance) : item.acceptance)
    return review ? 'review' : 'done'
  }

  function deliveredReport(item, attempt, report) {
    return {
      outcome: report.outcome,
      checks: report.checks.map(({ criterion, criterionId, evidence, evidenceRef, passed }) => ({
        criterion: criterion.slice(0, 2000), evidence: evidence.slice(0, 3000), passed,
        ...(criterionId !== undefined && { criterionId }), ...(evidenceRef !== undefined && { evidenceRef: evidenceRef?.slice(0, 3000) || null }),
      })),
      deliverables: report.deliverables.map((file) => ({ ...file, hostId: attempt?.hostId,
        directory: attempt?.directory, sessionId: attempt?.sessionId || item.sessionId })),
    }
  }

  function finishWork(item, result, remoteStatus) {
    const attempt = item.attempts?.find((entry) => entry.id === item.runId)
    if (attempt?.squadPhase === 'planning' && result.status === 'succeeded') {
      try { acceptSquadPlan(item, attempt, result); return result }
      catch (error) {
        result = { ...result, status: 'failed', output: '', error: error.message }
      }
    }
    const synthesis = attempt?.squadPhase === 'synthesis'
    const planned = item.planRequest?.separateWorkers || synthesis
    const acceptsReport = attempt?.structuredReport ?? (planned || item.acceptance || item.reviewRequired)
    const reportChannel = result.reportChannel || attempt?.reportChannel
    const report = acceptsReport && result.status === 'succeeded' && parseWorkerResult(result.report || attempt?.submittedReport ||
      (!reportChannel ? result.output : undefined))
    const summary = (report ? formatWorkerReport(reportChannel && result.output?.trim() ? { ...report, summary: result.output } : report)
      : typeof result.output === 'string' ? result.output : '').trim().slice(0, 32000)
    const preserveSummary = attempt?.source === 'chat-follow-up' && !report && item.summary && item.attempts.some((other) =>
      other.id !== attempt.id && other.status === 'succeeded' && other.report?.outcome === 'completed')
    const status = remoteStatus && remoteStatus !== 'done' ? remoteStatus
      : result.status === 'succeeded' ? successfulWorkStatus(item, attempt, report)
        : result.status === 'canceled' ? 'canceled' : 'failed'
    const error = result.status === 'succeeded' ? result.error : result.error || 'Codex 执行未完成。'
    const relay = item.nextRelay?.runId === item.runId && item.nextRelay
    const finished = { id: item.id, status, error, tracking: undefined, queueReason: undefined, nextRelay: undefined,
      ...(remoteStatus ? { remoteBoard: undefined } : {}),
      ...(summary && !preserveSummary ? { summary } : {}),
      ...(report?.deliverables?.length ? { deliverables: mergeReportedFiles(item, attempt, report.deliverables) } : {}),
      attempts: updateAttempt(item, item.runId, { status: result.status, error, finishedAt: Date.now(), submittedReport: undefined,
        ...(report ? { report: deliveredReport(item, attempt, report) } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.turnId ? { turnId: result.turnId } : {}), ...(summary ? { summary } : {}) }),
    }
    if (!remoteStatus && result.status !== 'canceled' && (relay || result.status === 'failed' && item.handoffs?.at(-1)?.direct)) {
      const squad = team.load().squads.find((entry) => entry.id === (item.squadOriginId || item.planRequest?.squadId))
      const recipient = result.status === 'failed' ? squad?.leadId : relay?.agentId
      if (recipient && recipient !== item.assignee?.id) {
        let handoff
        try { handoff = directHandoffFields({ ...item, ...finished }, recipient, result.status === 'failed' ? error : relay?.note) }
        catch (cause) {
          finished.status = result.status === 'failed' ? 'failed' : 'blocked'
          finished.error = [error, '未能接力：' + cause.message].filter(Boolean).join(' / ')
        }
        if (handoff) {
          work.save({ ...finished, ...handoff }, true, true)
          return result
        }
      }
    }
    work.save(finished, true)
    return result
  }

  function execute({ host, prompt, directory, sessionId, model, effort, tier, skills, images, instructions, planning, agent, squadId, squadPhase, squadGeneration, workDelegation, workScope, acceptanceAtStart, reportChannel, reportReceiptId,
    workId, projectId, workspaceId, directoryKey, chat, chatScope, title, titleText, titleTaskCode, parentTurnId, rootTurnId, automationId, automationChain, dispatchRequestedAt, retryAttemptId, retryNewSession, replaceMissingWorkThread, linkedChat, planningScope, onSessionOpened, onTurnStarted, forkAgentChat, prerequisiteBriefings }) {
    let ready
    const opened = new Promise((resolve) => { ready = resolve })
    const startedAt = Date.now()
    let openedSessionId
    const record = (id, update) => {
      if (agent) team.recordRun({ id, workspaceId: agent.workspaceId, agentId: agent.id, environmentRevision: agent.environmentRevision, squadId, workId, hostId: host.id,
        directory, projectId, title: title || work.get(workId)?.title, startedAt, ...(chat ? { chat: true, chatScope } : {}),
        ...(planningScope ? { planningScope } : {}), ...update })
    }
    const priorEnvironment = agent && sessionId && team.load().runs.find((entry) => entry.agentId === agent.id && entry.hostId === host.id &&
      entry.sessionId === sessionId && (entry.sessionOpened || entry.status === 'succeeded' || entry.turnId))?.environmentRevision
    const forkEnvironment = !!(!linkedChat && agent && sessionId && priorEnvironment !== agent.environmentRevision)
    const scope = workspaceId || (workId && work.get(workId)?.workspaceId) || agent?.workspaceId
    if (scope && workspaceAccess) workDelegation = withWorkspaceTool(workDelegation, workspaceAccess({
      workspaceId: scope, home: host, location: { hostId: host.id, projectId, taskId: workId },
    }))
    const run = codex.startRun({
      host: host.alias || undefined, cwd: directory, prompt, sessionId, model, effort, tier, skills, images, instructions, planning,
      workDelegation, titleText, titleTaskCode, parentTurnId, rootTurnId, replaceMissingWorkThread, resumeColdThread: !!chat,
      environment: agent?.environment, forkEnvironment, forkAgentChat,
      trackWorkTurn: !!linkedChat || !!workId || !!onTurnStarted,
    }, (event) => {
      linkedChat?.onRun(event)
      if (!event.sessionId || (event.type !== 'thread' && (event.type !== 'status' || event.status !== 'running' || !event.turnId))) return
      if (event.type === 'status') onTurnStarted?.(event)
      if (openedSessionId !== event.sessionId) {
        openedSessionId = event.sessionId
        onSessionOpened?.(openedSessionId)
      }
      if (workId) {
        const item = work.get(workId)
        const update = (current) => {
          if (workRunOwnsCard(current, event.runId)) work.save({ id: workId, sessionId: event.sessionId, sessionHostId: host.id,
            attempts: updateAttempt(current, event.runId, { sessionId: event.sessionId,
              directory: event.thread?.cwd || event.cwd || directory, ...(event.turnId ? { turnId: event.turnId } : {}),
              ...(event.continuity ? { continuity: event.continuity } : {}) }),
          }, true)
        }
        try { update(item) }
        catch (error) {
          if (error.code !== 'POCKET_WORK_CONFLICT' || !work.refreshItem) throw error
          update(work.refreshItem(workId))
        }
      }
      record(event.runId, { status: 'running', sessionId: event.sessionId, sessionOpened: true,
        ...(event.turnId ? { turnId: event.turnId } : {}) })
      ready({ id: event.runId, sessionId: event.sessionId, hostId: host.id, directory })
    })
    try {
      if (workId) work.save({
        id: workId, status: 'running', runId: run.id, startedAt, automationId, automationChain,
        error: undefined, tracking: undefined, queueReason: undefined, retryNewSession: undefined,
        retryAttemptId: undefined,
        sessionId, sessionHostId: sessionId ? host.id : undefined,
        attempts: updateAttempt(work.get(workId), run.id, { status: 'running', agentId: agent?.id, ...(squadId ? { squadId, squadPhase, squadGeneration } : {}), startedAt, sessionId, workScope,
          hostId: host.id, directory, directoryKey, prompt, instructions, toolInstructions: workDelegation?.instructions, model, effort, tier, skills,
          acceptanceAtStart, structuredReport: !!reportChannel, reportChannel, reportReceiptId,
          ...(prerequisiteBriefings?.length && { prerequisiteBriefings }) }),
      }, true)
    } catch (error) {
      void codex.cancelRun(run.id).catch(() => {})
      throw error
    }

    const completion = run.completion.catch((error) => ({ status: 'failed', error: error.message })).then(async (result) => {
      const now = Date.now()
      const item = workId && work.get(workId)
      if (workRunOwnsCard(item, run.id)) {
        if (result.connectionLost) {
          const reconnect = (current) => {
            if (!workRunOwnsCard(current, run.id)) return
            const sessionId = result.sessionId || current.sessionId
            work.save({ id: workId, tracking: 'reconnecting', error: result.turnId ? result.error : '已失去连接，提交结果待核对。',
              ...(sessionId ? { sessionId, sessionHostId: host.id } : {}),
              attempts: updateAttempt(current, run.id, { ...(result.turnId ? { turnId: result.turnId } : {}), sessionId,
              ...(result.usage ? { usage: result.usage } : {}) }),
            }, true)
          }
          try { reconnect(item) }
          catch (error) {
            if (error.code !== 'POCKET_WORK_CONFLICT' || !work.refreshItem) throw error
            reconnect(work.refreshItem(workId))
          }
        } else if (['POCKET_SESSION_BUSY', 'POCKET_OFFLINE_BEFORE_SUBMISSION'].includes(result.code) && dispatchRequestedAt) {
          work.save({ id: workId, status: 'queued', runId: undefined, retryAttemptId, retryNewSession,
            queueReason: result.code === 'POCKET_SESSION_BUSY' ? '等待原会话空闲' : hostOffline, dispatchRequestedAt,
            retryAfter: Date.now() + 12_000,
            attempts: (item.attempts || []).filter((attempt) => attempt.id !== run.id),
          }, true)
        } else result = await settleWork(item, { ...result, ...(result.sessionId ? { hostId: host.id } : {}) })
      } else if (item?.attempts?.some((attempt) => attempt.id === run.id && attempt.status === 'running')) {
        work.saveExecutionCompletion?.(item.id, run.id, result.connectionLost ? { ...result, status: 'interrupted' } : result)
        applyWorkCompletion(item.id, run.id, result.connectionLost ? { ...result, status: 'interrupted' } : result)
      }
      const error = result.status === 'succeeded' ? undefined : result.error || 'Codex 执行未完成。'
      if (!dispatchRequestedAt || !['POCKET_OFFLINE_BEFORE_SUBMISSION', 'POCKET_SESSION_BUSY'].includes(result.code)) {
        record(run.id, { finishedAt: now, status: result.connectionLost ? 'interrupted' : result.status,
          error, sessionId: openedSessionId || ((result.status === 'succeeded' || result.turnId) ? result.sessionId || sessionId : undefined),
          ...(result.turnId ? { turnId: result.turnId } : {}),
          ...(result.usage ? { usage: result.usage } : {}) })
      }
      ready({ id: run.id, sessionId: result.sessionId, hostId: host.id, directory, error })
      return { ...result, error, workId, hostId: host.id }
    }).catch((error) => {
      ready({ id: run.id, hostId: host.id, directory, error: error.message })
      return { status: 'failed', error: error.message, workId, hostId: host.id }
    })
    return { id: run.id, opened, completion }
  }

  function launchAgent({ agentId, squadId, prompt, hostId, directory, sessionId } = {}) {
    const instruction = typeof prompt === 'string' ? prompt.trim() : ''
    if (!instruction) throw new Error('请输入要交给智能体的任务。')
    const selected = lookupAgent(agentId, squadId)
    const { agent } = selected
    const project = team.load().projects.find(({ id }) => id === agent.projectId)
    const host = hostById(hostId || agent.hostId || project?.hostId)
    const cwd = directory || agent.directory || project?.directory || host.cwd
    if (squadId) {
      const card = work.enqueue({ workspaceId: agent.workspaceId, projectId: project?.id, linkCurrentProject: true,
        hostId: host.id, directory: cwd, assignee: { kind: 'squad', id: squadId },
        title: instruction.split('\n')[0].slice(0, 180), description: instruction,
        sourceSessionId: sessionId, sourceHostId: sessionId && host.id, sourceDirectory: sessionId && cwd })
      if (!dispatchBlock(card)) return launchWork(card.id)
      const queued = { status: 'queued', workId: card.id, hostId: host.id, directory: cwd }
      return { opened: Promise.resolve(queued), completion: Promise.resolve(queued) }
    }
    return execute({
      host, directory: cwd, sessionId,
      model: agent.model, effort: agent.effort, tier: agent.tier, projectId: project?.id,
      agent, prompt: instruction, instructions: contextPrompt(agent.workspaceId, selected, ''),
    })
  }

  function launchAgentChat({ agentId, prompt, sessionId, cwd, model, effort, tier, images, skills, workDelegation } = {}, linkedChat) {
    const selected = lookupAgent(agentId)
    const { agent } = selected
    const host = hostById(agent.hostId)
    const { projects } = team.load()
    const configuredProject = projects.find(({ id }) => id === agent.projectId)
    const directory = cwd || agent.directory || configuredProject?.directory || host.cwd
    let onSessionOpened
    let chatScope
    if (directory && (host.alias ? path.posix : path).isAbsolute(directory)) {
      const normalized = validateDirectory(host, directory)
      chatScope = planningScopeKey(agent.workspaceId, agent.id, configuredProject?.id, host, normalized)
      if (sessionId) {
        const inferredProject = configuredProject || projectAt(projects, agent.workspaceId, host, normalized)
        const projectsToCheck = [...new Set([configuredProject, inferredProject])]
        const target = projectsToCheck.map((project) => ({
          workspaceId: agent.workspaceId, agent, host, directory: normalized, project,
          scope: planningScopeKey(agent.workspaceId, agent.id, project?.id, host, normalized),
        })).find((target) => planningSessions(target)[0] === sessionId)
        if (target) {
          onSessionOpened = (opened) => {
            const bound = team.readPlanningSession(agentId, target.scope)
            if (bound === sessionId || !bound) bindPlanningSession(target, opened)
          }
        }
      }
    }
    const instructions = contextPrompt(agent.workspaceId, selected, [agent.name, agent.role].filter(Boolean).join(' · '))
    linkedChat?.setInstructions(instructions)
    return execute({ host, agent, prompt, sessionId, chat: true, directory,
      projectId: configuredProject?.id, chatScope, images, skills, onSessionOpened,
      model: model ?? (!sessionId ? agent.model : undefined), effort: effort ?? (!sessionId ? agent.effort : undefined),
      tier: tier ?? (!sessionId ? agent.tier : undefined), instructions, workDelegation, linkedChat })
  }

  function planningTarget({ workspaceId, agentId, projectId, hostId, parentId, directory: requestedDirectory } = {}) {
    const { agent } = lookupAgent(agentId)
    if (agent.workspaceId !== workspaceId) throw new Error('请选择本工作区的规划 Agent。')
    const state = team.load()
    const parent = parentId ? work.get(parentId) : undefined
    if (parentId && parent?.workspaceId !== workspaceId) throw new Error('请选择本工作区的父任务。')
    const selectedProjectId = projectId || parent?.projectId || agent.projectId
    const project = state.projects.find((item) => item.id === selectedProjectId && item.workspaceId === workspaceId)
    if (selectedProjectId && !project) throw new Error('请选择本工作区的项目。')
    if (parent?.projectId && parent.projectId !== project?.id) throw new Error('父任务和任务计划必须属于同一项目。')
    const host = hostById(hostId || parent?.hostId || project?.hostId || agent.hostId)
    if (host.alias === 'pocket-demo') throw new Error('请选择真实 Codex 执行环境。')
    const projectDirectory = project?.hostId === host.id ? project.directory
      : project?.environments?.find((entry) => entry.hostId === host.id)?.directory
    const directory = validateDirectory(host, requestedDirectory || (parent?.hostId === host.id && parent.directory) || projectDirectory ||
      (agent.hostId === host.id && agent.directory) || host.cwd)
    const scope = planningScopeKey(workspaceId, agentId, project?.id, host, directory)
    return { workspaceId, agent, parent, project, host, directory, scope }
  }

  function planningSessions({ workspaceId, agent, project, host, directory, scope }) {
    const paths = host.alias ? path.posix : path
    const sameDirectory = (value) => typeof value === 'string' && paths.isAbsolute(value)
      && paths.resolve(value) === paths.resolve(directory)
    const compatible = team.load().runs.filter((run) => run.workspaceId === workspaceId && run.agentId === agent.id
      && run.projectId === project?.id && run.hostId === host.id && sameDirectory(run.directory)
      && run.sessionId && !run.workId && !run.squadId)
      .sort((left, right) => right.startedAt - left.startedAt)
    const planners = compatible.filter((run) => run.planningScope
      ? run.planningScope === scope && (run.status === 'succeeded' || run.turnId)
      : !run.chat && run.status === 'succeeded' && (run.title === '任务规划' || run.title?.startsWith('规划 · ')))
    const chats = compatible.filter((run) => run.chat && (!run.chatScope || run.chatScope === scope)
      && (run.status === 'succeeded' || run.turnId))
    const named = agent.chat?.scope === scope ? agent.chat.sessionId : undefined
    return [...new Set([team.readPlanningSession(agent.id, scope), ...planners.map((run) => run.sessionId),
      named, ...chats.map((run) => run.sessionId)].filter(Boolean))]
  }

  function getPlanningChat(options) {
    const target = planningTarget(options)
    const [sessionId] = planningSessions(target)
    return sessionId ? { sessionId, hostId: target.host.id, directory: target.directory } : null
  }

  function bindPlanningSession({ agent, host, scope }, sessionId) {
    const currentHost = workspace.load().hosts.find(({ id }) => id === host.id)
    if (sessionId && currentHost && currentHost.alias === host.alias) team.savePlanningSession(agent.id, scope, sessionId)
  }

  function commitPlanningSubmission(submission, cwd) {
    const { scope, metadata, hostAlias, dispatch } = submission
    if (hostById(scope.hostId).alias !== hostAlias) throw new Error('规划期间 SSH 执行环境已更改，请重新规划。')
    const completed = completedPlan(scope.workspaceId, metadata.id, metadata.fingerprint)
    if (completed) return completed
    const available = delegationRoster({ ...scope, agentId: metadata.agentId })
    const plan = parseWorkPlan(submission.plan, available, metadata.agentId, scopedCards(scope))
    return savePlan(plan, scope, { ...metadata, directory: cwd || scope.directory }, dispatch, true)
  }

  async function reconcilePlanningSubmission(submission) {
    const { scope, metadata, hostAlias, turnId } = submission
    const host = workspace.load().hosts.find(({ id }) => id === scope.hostId)
    if (!host || host.alias !== hostAlias || !codex.inspectExecution) return
    const result = await codex.inspectExecution({ id: metadata.sessionId, host: hostAlias || undefined, turnId,
      ...(!submission.plan && { recoverPlan: true }) })
    if (result.turnId !== turnId) return
    if (result.status === 'succeeded') {
      if (!submission.plan) {
        const prefix = team.load().workspaces.find(({ id }) => id === scope.workspaceId)?.taskPrefix || 'TASK'
        let plan = result.plan
        if (!plan) {
          try { plan = readPlanningReply(result.output, scopedCards(scope), prefix) }
          catch { work.clearPlanSubmission(submission); return }
        }
        submission = { ...submission, plan }
        work.savePlanSubmission(submission)
      }
      const saved = commitPlanningSubmission(submission, result.cwd)
      work.clearPlanSubmission(submission)
      return saved
    }
    if (result.status === 'canceled' || result.status === 'failed') work.clearPlanSubmission(submission)
  }

  async function recoverPlanningSubmissions() {
    if (!codex.inspectExecution) return
    const inactive = work.planSubmissions().filter(({ scope, metadata }) => !plansRunning.has(JSON.stringify([scope.workspaceId, metadata.id])))
    await Promise.allSettled(inactive.map(reconcilePlanningSubmission))
  }

  async function planWork(options = {}) {
    const { workspaceId, agentId, parentId, source, dispatch = false, requestId = randomUUID() } = options
    const requested = typeof options.prompt === 'string' && options.prompt.trim()
    if (!requested || requested.length > 24000) throw new Error('请输入 24,000 字符以内的任务目标。')
    validatePlanKey(requestId)
    const target = planningTarget(options)
    const { agent, parent, project, host, directory, scope } = target
    const fingerprint = digest([
      workspaceId, agentId, project?.id, host.id, host.alias, directory, parentId, requested, !!dispatch, source?.hostId, source?.sessionId,
    ])
    const key = JSON.stringify([workspaceId, requestId])
    const completed = completedPlan(workspaceId, requestId, fingerprint)
    if (completed) return completed
    const inFlight = plansRunning.get(key)
    if (inFlight) {
      if (inFlight.fingerprint !== fingerprint) throw new Error('该规划请求正在使用不同的参数。')
      return inFlight.task
    }
    const staged = work.planSubmissions().find(({ scope, metadata }) => scope.workspaceId === workspaceId && metadata.id === requestId)
    if (staged) {
      if (staged.metadata.fingerprint !== fingerprint) throw new Error('该规划请求已保存另一份方案。')
      const recovered = await reconcilePlanningSubmission(staged).catch(() => undefined)
      if (recovered) return recovered
      if (work.planSubmissions().some(({ scope, metadata }) => scope.workspaceId === workspaceId && metadata.id === requestId)) {
        throw new Error(planningPending)
      }
      throw new Error('原规划轮次没有可恢复的建卡方案，请重新规划。')
    }

    const preceding = plannerTurns.get(scope)
    const task = (async () => {
      await preceding?.catch(() => {})
      const available = delegationRoster({ workspaceId, agentId, projectId: project?.id, hostId: host.id, directory })
      const sessions = planningSessions(target)
      let sourceContext
      let excerpt
      let sourceFields = {}
      if (source?.sessionId) {
        if (source.hostId !== host.id) sourceContext = 'different-host'
        else {
          try {
            const snapshot = await codex.readThread({ id: source.sessionId, host: host.alias || undefined, limit: 20 })
            if (snapshot.thread?.id !== source.sessionId) throw new Error('来源会话不一致。')
            const projects = team.load().projects
            const origin = projectAt(projects, workspaceId, host, snapshot.thread.cwd)
            const foreign = !origin && [...new Set(projects.map((entry) => entry.workspaceId))]
              .some((id) => id !== workspaceId && projectAt(projects, id, host, snapshot.thread.cwd))
            if (foreign || origin && origin.id !== project?.id) sourceContext = 'different-project'
            else {
              excerpt = snapshot.messages.filter((message) => ['user', 'assistant'].includes(message.role) && message.text?.trim())
                .slice(-6).map((message) => (message.role === 'user' ? '用户' : 'Codex') + '\n' + message.text.trim().slice(0, 850))
                .join('\n\n').slice(0, 4800)
              sourceContext = excerpt ? 'included' : 'empty'
              sourceFields = { sourceSessionId: source.sessionId, sourceHostId: host.id, sourceDirectory: snapshot.thread.cwd }
            }
          } catch { sourceContext = 'unavailable' }
        }
      }
      const scopeFields = { workspaceId, projectId: project?.id, hostId: host.id, directory }
      const related = scopedCards(scopeFields)
      const prefix = team.load().workspaces.find((entry) => entry.id === workspaceId)?.taskPrefix || 'TASK'
      const relevance = (item) => item.id === parentId && parentId ? 3 : parentId && item.parentId === parentId ? 2 :
        ['done', 'canceled'].includes(item.status) ? 0 : 1
      const priorWork = [...related].sort((left, right) => relevance(right) - relevance(left) || right.updatedAt - left.updatedAt)
        .slice(0, 12).map((item) => [JSON.stringify(taskReference(item, prefix)), item.summary?.slice(0, 600)].filter(Boolean).join(' · ')).join('\n')
      const planningContext = [
        ...workPlanRules,
        project && ['项目', project.name, project.goal, project.description?.slice(0, 2000)].filter(Boolean).join('\n'),
        projectFactContext(scopeFields, requested),
        parent && ['父任务', parent.title, parent.description?.slice(0, 2400), parent.acceptance?.slice(0, 1000),
          parent.summary?.slice(0, 1200), publicDiscussion(parent, 1200)].filter(Boolean).join('\n'),
        priorWork && '已有任务（供复用）\n' + priorWork.slice(0, 3600),
        excerpt && '来源会话摘录（供参考）\n' + excerpt,
      ].filter(Boolean).join('\n\n')
      const instructions = contextPrompt(workspaceId, { agent }, '本轮只规划；派发由本次界面操作决定。')
      const planScope = { ...scopeFields, parentId, ...sourceFields }
      const metadata = { id: requestId, fingerprint, agentId, hostId: host.id, directory, sourceContext }
      async function start(sessionId) {
        let submittedPlan
        let submission
        function saveSubmission(event, plan) {
          if (!event?.sessionId || !event.turnId) return
          if (submission && (submission.turnId !== event.turnId || submission.metadata.sessionId !== event.sessionId)) {
            throw new Error('提交的计划与原规划轮次不一致。')
          }
          if (submission && !plan) return
          const receipt = { scope: planScope, hostAlias: host.alias, turnId: event.turnId, plan, dispatch: dispatch === true,
            metadata: { ...metadata, sessionId: event.sessionId, reusedSession: !!sessionId } }
          work.savePlanSubmission(receipt)
          submission = receipt
        }
        const workDelegation = withWorkspaceTool({
          fallback: false,
          description: '查找负责人或提交本轮任务计划。',
          requiredToolFields: ['plan'],
          schema: { type: 'object', properties: { action: { type: 'string', enum: ['create', 'people'] }, plan: planSchema, query: { type: 'string' } },
            required: ['action'], additionalProperties: false },
          instructions: '用 people 查找负责人，用 create 提交计划。\n\n' + planningContext,
          handle({ action, plan, query }, event) {
            if (action === 'people') return findDelegationPeople(delegationRoster({ ...scopeFields, agentId }), query)
            if (action !== 'create') throw new Error('此轮看板工具只接受提交规划。')
            parseWorkPlan(plan, delegationRoster({ ...scopeFields, agentId }), agentId, scopedCards(scopeFields))
            saveSubmission(event, plan)
            submittedPlan = plan
            return { received: true, tasks: plan.tasks.length, message: '方案已收到，待本轮结束后保存。' }
          },
        }, workspaceAccess?.({ workspaceId, home: host, location: { hostId: host.id, projectId: project?.id, taskId: parentId } }))
        const result = await execute({ host, directory, prompt: requested, agent, projectId: project?.id, title: '任务规划', titleText: requested,
          sessionId, instructions, planning: true, planningScope: scope, onSessionOpened: (opened) => bindPlanningSession(target, opened),
          onTurnStarted: (event) => saveSubmission(event),
          workDelegation, model: agent.model, effort: agent.effort, tier: agent.tier }).completion
        return { ...result, submittedPlan, submission }
      }
      for (const sessionId of [...sessions, undefined]) {
        const result = await start(sessionId)
        if (sessionId && result.status === 'failed' && result.code === 'POCKET_THREAD_MISSING' &&
            !result.turnId && !result.turnAccepted && !result.connectionLost) continue
        if (result.status !== 'succeeded') {
          if (result.submission && result.connectionLost) {
            const recovered = await reconcilePlanningSubmission(result.submission).catch(() => undefined)
            if (recovered) return recovered
            if (!work.planSubmissions().some(({ scope, metadata }) => scope.workspaceId === workspaceId && metadata.id === requestId)) {
              throw new Error('原规划轮次没有可恢复的建卡方案，请重新规划。')
            }
            throw new Error(planningPending)
          }
          if (result.submission) work.clearPlanSubmission(result.submission)
          throw new Error(result.error || 'Codex 未完成任务规划。')
        }
        if (hostById(host.id).alias !== host.alias) throw new Error('规划期间 SSH 执行环境已更改，请重新规划。')
        bindPlanningSession(target, result.sessionId)
        const submission = { scope: planScope, hostAlias: host.alias, dispatch: dispatch === true,
          metadata: { ...metadata, sessionId: result.sessionId, reusedSession: !!sessionId },
          ...result.submission,
          plan: result.submittedPlan || readPlanningReply(result.output, scopedCards(scopeFields), prefix) }
        const saved = commitPlanningSubmission(submission, result.cwd)
        if (result.submission) work.clearPlanSubmission(submission)
        return saved
      }
    })().finally(() => {
      plansRunning.delete(key)
      if (plannerTurns.get(scope) === task) plannerTurns.delete(scope)
    })
    plansRunning.set(key, { fingerprint, task })
    plannerTurns.set(scope, task)
    return task
  }

  function retryAttempt({ id, attemptId } = {}) {
    const item = work.get(id)
    const attempt = item?.attempts?.find((entry) => entry.id === attemptId)
    if (!attempt?.prompt || !attempt.hostId || !attempt.directory) throw new Error('该历史执行缺少原始参数，不能精确重试。')
    const coordination = item.squadCoordination
    if (attempt.squadPhase === 'planning' && coordination?.squadId === attempt.squadId &&
      coordination.replan?.generation !== (attempt.squadGeneration || 1)) throw new Error('这轮分工已建立子卡，请在对应子卡上重试或返工。')
    if (attempt.squadPhase === 'synthesis' && (coordination?.replan || (attempt.squadGeneration || 1) !== (coordination?.generation || 1))) {
      throw new Error('此执行属于之前的分工。请继续当前分工或按最新要求重新分工。')
    }
    if (attempt.squadId && (item.assignee?.id !== attempt.squadId || lookupAgent(undefined, attempt.squadId).agent.id !== attempt.agentId)) throw new Error('小队负责人已更换，请使用当前配置重新派发。')
    if (item.remoteBoard || remoteOwnsCard(id) || remoteOwnsHost(attempt.hostId)) throw new Error('任务由 SSH 常驻队列执行。')
    const prerequisite = prerequisiteBlock(item)
    if (prerequisite) throw new Error('等待前置任务完成 · ' + prerequisite)
    return work.retryAttempt(id, attemptId)
  }

  function replanSquad({ id, workspaceId, note } = {}) {
    const item = work.get(id)
    const current = item?.squadCoordination
    if (!item || item.workspaceId !== workspaceId || item.assignee?.kind !== 'squad' || current?.squadId !== item.assignee.id) {
      throw new Error('请打开当前工作区中已完成过小队分工的任务。')
    }
    if (item.status === 'running' || workRunning.has(id)) throw new Error('请先等队长当前执行结束。')
    const { selected, host } = targetFor({ ...item, retryAttemptId: undefined })
    if (item.remoteBoard || remoteOwnsCard(id) || remoteOwnsHost(host.id)) throw new Error('请先结束 SSH 常驻队列的执行。')
    if (!squadMembers(item, selected.squad, host.id).length) throw new Error('当前环境没有可派发的成员，请先调整小队配置。')
    const memberIds = squadMemberIds(item, work.getDependency)
    if (memberIds.some((memberId) => workRunning.has(memberId) || work.get(memberId)?.status === 'running' || remoteOwnsCard(memberId))) {
      throw new Error('请先等待当前成员执行结束，再重新分工。')
    }
    if (current.replan && item.dispatchRequestedAt) return item
    const request = typeof note === 'string' ? note.trim() : ''
    if (request.length > 6000) throw new Error('请将重新分工的要求限制在 6000 字以内。')
    const replan = current.replan || { generation: (current.generation || 1) + 1, note: request }
    return work.save({ id, status: 'queued', runId: undefined, error: undefined,
      queueReason: '等待队长重新分工', tracking: undefined, retryAttemptId: undefined, retryNewSession: undefined, retryAfter: undefined,
      squadCoordination: { ...current, memberIds, replan },
    }, true, true)
  }

  function hasLegacyPlannerAssignment(item) {
    return !!item.planRequest?.agentId && !item.planRequest.separateWorkers && !item.planAssigneeConfirmed
      && item.assignee?.kind === 'agent' && item.assignee.id === item.planRequest.agentId
  }

  function targetFor(item) {
    const data = team.load()
    const project = data.projects.find(({ id }) => id === item.projectId)
    const legacyPlannerAssignment = hasLegacyPlannerAssignment(item)
    const retry = !legacyPlannerAssignment && item.retryAttemptId && item.attempts?.find((attempt) => attempt.id === item.retryAttemptId)
    let assignee = item.assignee || (!item.planRequest && project?.defaultAgentId ? { kind: 'agent', id: project.defaultAgentId } : undefined)
    if (retry) assignee = retry.squadId ? { kind: 'squad', id: retry.squadId } : retry.agentId && { kind: 'agent', id: retry.agentId }
    if (legacyPlannerAssignment) assignee = undefined
    const selected = assignee?.kind === 'agent' ? lookupAgent(assignee.id)
      : assignee?.kind === 'squad' ? lookupAgent(undefined, assignee.id)
        : null
    const host = hostById(retry?.hostId || item.hostId || project?.hostId || selected?.agent.hostId || 'local')
    if (selected && (selected.agent.hostId !== host.id || selected.agent.projectId && selected.agent.projectId !== project?.id)) {
      throw new Error('负责人配置的项目或主机与任务不同。请在任务中选择正确的执行环境。')
    }
    const directory = retry?.directory || item.directory || project?.directory || selected?.agent.directory || host.cwd
    const paths = host.alias ? path.posix : path
    const normalize = (value) => typeof value === 'string' ? paths.resolve(value) : ''
    const workScope = retry?.workScope || digest([item.workspaceId, project?.id, host.id, host.alias, normalize(directory),
      !!item.isolate, selected?.agent.id, selected?.squad?.id, !selected && item.workerRole])
    const attempts = item.attempts || []
    const foreignSessions = new Set(attempts.filter((attempt) => attempt.hostId === host.id &&
      (attempt.agentId !== selected?.agent.id || attempt.workScope && attempt.workScope !== workScope)).map((attempt) => attempt.sessionId))
    const previous = attempts.findLast((attempt) => {
      if (!attempt.sessionId || attempt.hostId !== host.id || foreignSessions.has(attempt.sessionId)) return false
      if (attempt.workScope) return attempt.workScope === workScope
      // Old attempts have no scope. A named worker's TeamRun supplies the
      // project/squad identity. Never opt a different worker into a legacy thread.
      if (normalize(attempt.directory) !== normalize(directory) || item.isolate) return false
      const run = data.runs.find((entry) => entry.id === attempt.id)
      return run ? run.projectId === project?.id && run.squadId === selected?.squad?.id && run.workId === item.id
        : !selected && !item.projectId && !item.workerRole && attempt.sessionId === item.sessionId
    })
    const source = !attempts.length && !item.retryNewSession && item.reuseSourceSession && item.sourceHostId === host.id && !item.isolate &&
      !work.load().items.some((other) => other.id !== item.id && other.sessionId === item.sourceSessionId &&
        (other.sessionHostId || other.hostId || 'local') === host.id)
      ? item.sourceSessionId : undefined
    const bound = item.manualBinding?.workScope === workScope && item.sessionHostId === host.id ? item.sessionId : undefined
    const profile = retry || workExecutionProfile(item.executionSettings, selected?.agent, host.workExecutionDefaults)
    const candidate = retry ? retry.sessionId : legacyPlannerAssignment || item.retryNewSession ? undefined : bound || previous?.sessionId || source
    const formerProfile = candidate && attempts.findLast((attempt) => attempt.sessionId === candidate && attempt.hostId === host.id)
    // Omitted native settings inherit the resumed thread's values. Resetting a
    // card to the defaults requires a fresh thread when an override was applied.
    const resetProfile = formerProfile && executionFields.some((field) => formerProfile[field] && !profile[field])
    const resumeSource = resetProfile ? undefined : candidate
    const mode = !retry && item.executionSessionMode
    const sessionId = mode === 'fresh' || mode === 'fork' ? undefined : resumeSource
    const forkSource = !selected?.squad ? agentContext(selected?.agent, { directory, projectId: project?.id, hostId: host.id }, data) : undefined
    const forkAgentChat = mode === 'fork' || (!mode || mode === 'automatic') && !sessionId && !retry && !item.retryNewSession && !attempts.length && item.continueAgentChat
      ? forkSource : undefined
    const last = attempts.filter((attempt) => attempt.workScope === workScope).at(-1)
    const continuity = resetProfile ? '任务的 Codex 执行配置已恢复默认，已新建会话。请依据本卡简报延续工作。'
      : !retry && last && (!sessionId || last.id !== previous?.id || !last.turnId || last.status === 'interrupted')
      ? (sessionId && previous?.turnId ? '从轮次 ' + previous.turnId + ' 恢复。' : '新建会话。') +
        ' 上次执行 ' + (last.turnId || last.id) + ' 未确认完整继承，请从本卡简报重述目标和最新结果。'
      : undefined
    const forkDirectory = selected?.agent.chat?.sessionId === forkSource ? selected?.agent.chat?.directory
      : data.runs.findLast(run => run.hostId === host.id && run.sessionId === forkSource)?.directory
    const resumeDirectory = attempts.findLast(attempt => attempt.hostId === host.id && attempt.sessionId === resumeSource)?.directory ||
      (resumeSource === source ? item.sourceDirectory : undefined)
    return { selected, project, host, directory, sessionId, workScope, retry, profile, continuity, forkAgentChat,
      forkSource, resumeSource, forkDirectory, resumeDirectory }
  }

  function prerequisiteBlock(item) {
    const parent = item.parentId && work.get(item.parentId)
    const replanning = parent?.squadCoordination?.replan
    if (replanning && (item.planRequest?.squadGeneration === replanning.generation ||
      (parent.dispatchRequestedAt || parent.status === 'running') && squadMemberIds(parent, work.getDependency).includes(item.id))) {
      return '等待父任务 #' + parent.number + ' 完成重新分工'
    }
    const previousMembers = item.squadCoordination?.replan ? squadMemberIds(item, work.getDependency) : []
    for (const id of item.dependencies || []) {
      if (previousMembers.includes(id)) continue
      const task = work.getDependency(id)
      if (!task || task.workspaceId !== item.workspaceId) return '前置任务不可用 · ' + id
      if (stoppingForEdit.has(id)) return taskCode(task) + ' 正在停止并更新'
      if (task.status !== 'done' && !(item.allowCanceledDependencies && task.status === 'canceled')) {
        return taskCode(task) + ' ' + task.title + '（' + (workStatusLabels[task.status] || task.status) + '）'
      }
    }
  }

  function dispatchBlock(item) {
    if (stoppingForEdit.has(item.id)) return '等待任务停止并更新'
    if (item.dispatchRequestedAt && item.dispatchPlanPaused) return '整组计划已暂停'
    const { host, sessionId, selected, project } = targetFor(item)
    if (remoteOwnsCard(item.id) || item.remoteBoard) return '任务由 SSH 常驻队列执行'
    if (remoteOwnsHost(host.id)) return '等待 SSH 常驻看板队列完成'
    if (chatWork.reservations?.().some((row) => row.workId === item.id)) return '等待此卡已经发送的会话消息'
    const prerequisite = prerequisiteBlock(item)
    if (prerequisite) return (selected?.squad && item.squadCoordination?.squadId === selected.squad.id && !item.squadCoordination.replan
      ? '等待小队成员交付' : '等待前置任务完成') + ' · ' + prerequisite
    return executionCapacity(item, { host, sessionId, project })
  }

  function chatAdmissionBlock(item, { host, sessionId }) {
    if (stoppingForEdit.has(item.id)) return '任务正在停止并更新'
    if (item.tracking === 'unverified') return '请先核对这张卡上一次的 Codex 执行。'
    if (item.workflowId && item.workflowRunId === item.runId && item.workflowRunId) return '此会话属于工作流步骤，请从工作流继续任务。'
    const { project } = targetFor(item)
    return executionCapacity(item, { host, sessionId, project, continuing: true })
  }

  function handoffWork(args = {}) {
    const item = work.get(args.id)
    const agent = team.load().agents.find(({ id }) => id === args.agentId)
    if (item && (workRunning.has(item.id) || remoteOwnsCard(item.id) || remoteOwnsHost(agent?.hostId) ||
        chatWork.reservations?.().some((row) => row.workId === item.id))) {
      throw new Error('此任务或接手环境已有执行，请先撤回或等待执行结束。')
    }
    return work.handoff(args)
  }

  function enqueueWork(draft) {
    if (draft?.id && chatWork.reservations?.().some((row) => row.workId === draft.id)) {
      throw new Error('此任务已有会话消息在提交或排队，请在会话里处理。')
    }
    return work.enqueue(draft)
  }

  function workPlanBatch(workspaceId, requestId) {
    validatePlanKey(requestId)
    const state = team.load()
    const area = state.workspaces.find(({ id }) => id === workspaceId)
    if (!area) throw new Error('工作区不存在。')
    const cards = work.allItems().filter((card) => card.workspaceId === workspaceId)
    const members = cards.filter((card) => card.planRequest?.id === requestId)
      .sort((left, right) => left.planRequest.index - right.planRequest.index)
    const memberWithReceipt = members.find((card) => Array.isArray(card.planRequest.receipt))
    const reuseReceiptOwner = memberWithReceipt ? undefined
      : cards.find((card) => Array.isArray(card.reuseReceipts) && card.reuseReceipts.some((entry) => entry?.id === requestId))
    const request = memberWithReceipt?.planRequest || reuseReceiptOwner?.reuseReceipts.find((entry) => entry?.id === requestId) ||
      members[0]?.planRequest
    if (!request) throw new Error('找不到这组任务计划。')
    if (request.squadId) throw new Error('小队分工由父任务派发，请从父任务查看执行安排。')

    const references = new Map()
    for (const reference of Array.isArray(request.receipt) ? request.receipt : []) {
      if (reference?.id) references.set(reference.id, !!reference.reused)
    }
    for (const { id } of members) references.set(id, false)
    const anchor = memberWithReceipt || members[0] || reuseReceiptOwner
    const originalScope = request.executionScope || {
      projectId: anchor?.projectId, hostId: request.hostId || anchor?.hostId, directory: anchor?.directory || request.directory,
    }
    const allById = new Map(cards.map((card) => [card.id, card]))
    const reserved = new Set(chatWork.reservations().map(({ workId }) => workId))
    const rows = [...references].map(([id, reused]) => {
      const card = allById.get(id)
      const managedRemotely = !!card && (!!card.remoteBoard || remoteOwnsCard(id))
      const canQueue = !!card && !!work.get(id) && ['backlog', 'queued', 'claimed'].includes(card.status) &&
        !card.dispatchRequestedAt && !workRunning.has(id) && !managedRemotely && !card.workflowId && !reserved.has(id)
      return { id, reused, card, canQueue, managedRemotely }
    })
    return { area, request, originalScope, state, rows, reserved }
  }

  function planDispatchTarget(batch, card, reused) {
    const { area, originalScope, reserved } = batch
    if (card.workflowId || card.assignee?.kind === 'member' || reserved.has(card.id)) {
      throw new Error('已有工作流、人员或会话负责，请先处理该卡的执行安排。')
    }
    const target = targetFor({ ...card, retryAttemptId: undefined })
    if (target.host.alias === 'pocket-demo' || target.selected && target.selected.agent.workspaceId !== area.id) {
      throw new Error('请选择本工作区的 Agent 和真实执行环境。')
    }
    const directory = validateDirectory(target.host, target.directory)
    if (reused && (card.projectId !== originalScope.projectId || target.host.id !== originalScope.hostId ||
        directory !== validateDirectory(target.host, originalScope.directory))) {
      throw new Error('执行范围与原计划不同，请核对复用卡片。')
    }
    for (const id of card.dependencies || []) {
      if (work.getDependency(id)?.workspaceId !== area.id) throw new Error('有前置任务不可用，请恢复该卡或更新依赖。')
    }
    return target
  }

  function planHostId(batch, card, reused) {
    const { state, originalScope } = batch
    const project = state.projects.find(({ id }) => id === card.projectId)
    const owner = card.assignee?.kind === 'squad'
      ? state.squads.find(({ id }) => id === card.assignee.id)?.leadId : card.assignee?.id
    return card.hostId || project?.hostId || (reused && originalScope.hostId) ||
      state.agents.find(({ id }) => id === owner)?.hostId || 'local'
  }

  function planOwnerOptions(batch, card, hostId) {
    return delegationRoster({ workspaceId: batch.area.id, projectId: card.projectId, hostId }).map((entry) => entry.kind === 'squad'
      ? { id: entry.squadId, kind: 'squad', name: entry.name }
      : { id: entry.id, kind: 'agent', name: entry.name })
  }

  function describePlanTarget(target) {
    const { host, directory, sessionId, forkAgentChat, forkSource, resumeSource, forkDirectory, resumeDirectory } = target
    const session = (mode, id, cwd) => ({ mode, id, hostId: host.id, directory: cwd || directory })
    return { session: session(sessionId ? 'resume' : forkAgentChat ? 'fork' : 'fresh', sessionId || forkAgentChat,
      sessionId ? resumeDirectory : forkDirectory),
      forkSource: forkSource && session('fork', forkSource, forkDirectory), resumeSource: resumeSource && session('resume', resumeSource, resumeDirectory) }
  }

  function previewPlanBatch(batch) {
    const { area, request, rows, reserved, state } = batch
    const collections = { agent: state.agents, squad: state.squads, member: state.members || [] }
    const items = rows.map(({ id, card, reused, canQueue, managedRemotely }) => {
      if (!card) return { id, title: '任务已移除', statusLabel: '不可用', assignees: [], prerequisites: [], canQueue: false }
      const { number, title, status, workerRole, dispatchRequestedAt, taskCode: code } = card
      const assignee = hasLegacyPlannerAssignment(card) ? undefined : card.assignee
      const defaultAgentId = !card.planRequest && state.projects.find((project) => project.id === card.projectId)?.defaultAgentId
      const defaultAgent = defaultAgentId && state.agents.find((entry) => entry.id === defaultAgentId)
      const defaultAssigneeName = defaultAgent ? defaultAgent.name + '（项目默认）' : workerRole ? workerRole + ' · 默认 Codex' : '默认 Codex'
      const assigneeName = assignee
        ? collections[assignee.kind]?.find((entry) => entry.id === assignee.id)?.name || '原负责人已移除'
        : defaultAssigneeName
      const prerequisites = (card.dependencies || []).map((id) => {
        const before = work.getDependency(id)
        if (before?.workspaceId !== area.id) return { id }
        const evidence = handoffSource(before)
        return { id, number: before.number, title: before.title, taskCode: before.taskCode, status: before.status,
          ...(before.summary && { briefing: before.summary }),
          ...(before.deliverables?.length && { files: before.deliverables.map(({ snapshot, ...file }) => file) }),
          ...(evidence.sessionId && { session: { mode: 'resume', id: evidence.sessionId, hostId: evidence.hostId || before.hostId || 'local',
            directory: evidence.directory, turnId: evidence.turnId } }) }
      })
      let issue, target
      if (canQueue) {
        try { target = planDispatchTarget(batch, card, reused) } catch (error) {
          issue = error.message
          try { target = targetFor({ ...card, retryAttemptId: undefined }) } catch { /* The dispatch issue explains the missing target. */ }
        }
      } else if (card.workflowId || reserved.has(id)) issue = '由关联工作流或会话执行'
      const statusLabel = card.trashedAt ? '已移入回收站' : card.archivedAt ? '已归档'
        : managedRemotely ? '由 SSH 队列管理' : status === 'queued' && dispatchRequestedAt ? '已入队' : workStatusLabels[status]
      const hostId = target?.host.id || planHostId(batch, card, reused)
      const directory = target?.directory || card.directory
      return { id, number, taskCode: code, title, status, statusLabel, assignee, assigneeName, defaultAssigneeName, prerequisites, canQueue, issue,
        ...(card.continueAgentChat && { continueAgentChat: true }),
        ...(target && describePlanTarget(target)), sessionMode: card.executionSessionMode,
        allowCanceledDependencies: card.allowCanceledDependencies, paused: !!(dispatchRequestedAt && card.dispatchPlanPaused),
        hostId, directory, defaultAgentId: defaultAgent?.id, executionSettings: card.executionSettings,
        assignees: canQueue ? planOwnerOptions(batch, card, hostId) : [] }
    })
    const revision = digest([area.id, request.id, items, rows.map(({ card }) => card && [
      card.projectId, card.hostId, card.directory, card.stageRevision, card.description, card.acceptance, card.reviewRequired, card.isolate,
    ])])
    const waiting = planWaitingRows(batch).length
    return { title: request.title, requestId: request.id, sourceKey: request.sessionId || request.reuseSources?.[0]?.sessionId,
      taskPrefix: area.taskPrefix || 'TASK', revision, items, waiting,
      started: rows.filter(({ card }) => card?.status === 'running' || card?.dispatchPlanId === request.id && !!card.startedAt).length,
      paused: items.some((item) => item.paused) }
  }

  function planWaitingRows({ request, rows }) {
    return rows.filter(({ card, managedRemotely }) => card?.status === 'queued' && card.dispatchRequestedAt && !managedRemotely &&
      (card.dispatchPlanId === request.id || !card.dispatchPlanId && card.planRequest?.id === request.id))
  }

  function setWorkPlanPaused({ workspaceId, requestId, paused } = {}) {
    if (typeof paused !== 'boolean') throw new Error('请选择暂停或继续计划。')
    const batch = workPlanBatch(workspaceId, requestId)
    work.setPlanPaused(planWaitingRows(batch).map(({ id }) => id), paused, requestId)
    onAvailable()
    return previewWorkPlan({ workspaceId, requestId })
  }

  function previewWorkPlan({ workspaceId, requestId, targetEdits = [] } = {}) {
    const batch = workPlanBatch(workspaceId, requestId)
    const preview = previewPlanBatch(batch)
    if (!Array.isArray(targetEdits) || targetEdits.length > batch.rows.length) throw new Error('无效的执行设置。')
    const changes = new Map(targetEdits.map(edit => [edit?.id, edit]))
    for (const [index, { card }] of batch.rows.entries()) {
      if (!card) continue
      const change = changes.get(card.id)
      const item = preview.items[index]
      if (!change || !item.canQueue) continue
      const assignee = change.assignee
      if (assignee && !item.assignees.some(({ kind, id }) => kind === assignee.kind && id === assignee.id)) continue
      try {
        const target = targetFor({ ...card, retryAttemptId: undefined,
          ...(Object.hasOwn(change, 'assignee') && { assignee: assignee || undefined, planAssigneeConfirmed: true }),
          ...(Object.hasOwn(change, 'settings') && { executionSettings: normalizeWorkExecutionSettings(change.settings) }) })
        Object.assign(item, describePlanTarget(target), { hostId: target.host.id, directory: target.directory })
      } catch (error) {
        Object.assign(item, { issue: error.message, session: undefined, forkSource: undefined, resumeSource: undefined })
      }
    }
    return preview
  }

  function executeWorkPlan({ workspaceId, requestId, revision, assignments = [], executionSettings = [], dependencies = [], sessionModes = [] } = {}) {
    const edits = [assignments, executionSettings, dependencies, sessionModes]
    if (!edits.every(Array.isArray) || edits.some((list) => list.length) && typeof revision !== 'string') throw new Error('请先打开计划预览。')
    const batch = workPlanBatch(workspaceId, requestId)
    const { area, request, rows } = batch
    if (planWaitingRows(batch).some(({ card }) => card.dispatchPlanPaused)) throw new Error('请先继续整组计划的派发。')
    const changes = new Map()
    const settings = new Map()
    const links = new Map()
    const modes = new Map()
    if (revision !== undefined) {
      const preview = previewPlanBatch(batch)
      if (preview.revision !== revision) throw new Error('计划已更新，请刷新预览后再确认。')
      const byId = new Map(preview.items.map((item) => [item.id, item]))
      for (const change of assignments) {
        const item = byId.get(change?.id)
        const assignee = change?.assignee
        if (!item?.canQueue || changes.has(item.id)) throw new Error('只能为本组待执行任务选择负责人。')
        if (assignee !== null && !item.assignees.some(({ kind, id }) => kind === assignee?.kind && id === assignee?.id)) {
          throw new Error('此负责人无法在任务的项目和执行环境中运行。')
        }
        changes.set(item.id, assignee && { kind: assignee.kind, id: assignee.id })
      }
      for (const change of executionSettings) {
        const item = byId.get(change?.id)
        if (!item?.canQueue || settings.has(item.id) || !Object.hasOwn(change, 'settings')) {
          throw new Error('只能更改本组待执行任务的执行设置。')
        }
        settings.set(item.id, change.settings)
      }
      for (const change of dependencies) {
        const item = byId.get(change?.id)
        if (!item?.canQueue || links.has(item.id) || !Array.isArray(change.dependencies) || change.dependencies.length > 100) {
          throw new Error('只能为本组待执行任务更改前置卡。')
        }
        links.set(item.id, [...new Set(change.dependencies)])
      }
      for (const change of sessionModes) {
        const item = byId.get(change?.id)
        if (!item?.canQueue || modes.has(item.id) || !['automatic', 'fresh', 'fork', 'resume'].includes(change.mode)) {
          throw new Error('请为待执行任务选择可用的会话方式。')
        }
        modes.set(item.id, change.mode)
      }
    }
    const eligible = rows.filter(({ canQueue }) => canQueue)
    if (!eligible.length) return { title: request.title, queued: [], skipped: rows.length }
    for (const { id, card, reused } of eligible) {
      const choice = changes.get(id)
      const draft = { ...card, ...(changes.has(id) && { assignee: choice || undefined, planAssigneeConfirmed: true }),
        ...(settings.has(id) && { executionSettings: settings.get(id) }), ...(links.has(id) && { dependencies: links.get(id) }),
        ...(modes.has(id) && { executionSessionMode: modes.get(id) }) }
      try {
        const target = planDispatchTarget(batch, draft, reused)
        if (draft.executionSessionMode === 'fork' && !target.forkAgentChat) throw new Error('没有可分支的 Agent 会话。')
        if (draft.executionSessionMode === 'resume' && !target.sessionId) throw new Error('没有可继续的任务会话。')
      }
      catch (error) { throw new Error(taskCode(card, area.taskPrefix || 'TASK') + ' ' + card.title + '，' + error.message) }
    }
    work.enqueueBatch(eligible.map(({ id }) => id), changes, settings, { requestId, dependencies: links, sessionModes: modes })
    return {
      title: request.title,
      queued: planResult(request, eligible).items,
      skipped: rows.length - eligible.length,
    }
  }

  async function bindWorkChat({ id, hostId, sessionId } = {}) {
    const item = work.get(id)
    if (!item || typeof sessionId !== 'string' || !/^[\w:-]{1,128}$/.test(sessionId)) throw new Error('请选择要绑定的 Codex 会话。')
    if (item.status === 'running' || item.dispatchRequestedAt || item.remoteBoard || remoteOwnsCard(id) || workRunning.has(id) ||
        chatWork.reservations?.().some((row) => row.workId === id)) {
      throw new Error('请先处理此任务正在执行或排队的轮次。')
    }
    const target = targetFor(item)
    if (target.host.id !== hostId) throw new Error('此会话与任务的执行主机不一致。')
    const directory = (target.host.alias ? path.posix : path).resolve(target.directory)
    const { thread } = await codex.readThread({ id: sessionId, host: target.host.alias || undefined, limit: 1 })
    if (thread?.id !== sessionId || !thread.cwd || (target.host.alias ? path.posix : path).resolve(thread.cwd) !== directory) {
      throw new Error('请选择此主机和工作目录中的 Codex 会话。')
    }
    if (thread.status === 'active' || thread.canAcceptDirectInput === false || thread.archived) {
      throw new Error('请选择一条可继续且当前空闲的 Codex 会话。')
    }
    const current = work.get(id)
    if (item !== current || remoteOwnsHost(hostId) || chatWork.reservations?.().some((row) => row.workId === id)) {
      throw new Error('任务或执行环境已改变，请重新打开任务。')
    }
    const projects = team.load().projects
    if (work.load().items.some((card) => {
      if (card.id === id) return false
      const binding = currentExecutionChat(card, projects.find((project) => project.id === card.projectId)?.hostId)
      return binding?.id === sessionId && binding.hostId === hostId
    })) throw new Error('该会话已绑定另一张任务，请从原任务继续或先合并重复卡。')
    return work.save({ id, runId: undefined, sessionId, sessionHostId: hostId, retryNewSession: undefined,
      manualBinding: { workScope: target.workScope, directory: thread.cwd }, tracking: undefined, pendingChatTurns: undefined }, true)
  }

  async function workBindingOptions(id) {
    const item = work.get(id)
    if (!item) throw new Error('任务已移除。')
    const { host, directory } = targetFor(item)
    const { threads } = await codex.listThreads({ host: host.alias || undefined, cwd: directory, limit: 50 })
    const projects = team.load().projects
    const occupied = new Set(work.load().items.filter((card) => card.id !== id).flatMap((card) => {
      const chat = currentExecutionChat(card, projects.find((project) => project.id === card.projectId)?.hostId)
      return chat?.hostId === host.id ? [chat.id] : []
    }))
    return { hostId: host.id, directory, threads: threads.filter((thread) => thread.status !== 'active' &&
      !thread.archived && thread.canAcceptDirectInput !== false && !occupied.has(thread.id)) }
  }

  function previewWorkMoves({ workspaceId, ids, patch } = {}) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 3000 || new Set(ids).size !== ids.length || !patch || !Object.hasOwn(patch, 'projectId')) {
      throw new Error('请选择要迁移的任务和目标项目。')
    }
    const cases = work.allItems().filter(item => item.workspaceId === workspaceId)
    const byId = new Map(cases.map(item => [item.id, item]))
    const moving = new Set(ids)
    const downstream = new Map()
    for (const card of cases) for (const id of card.dependencies || []) {
      if (!downstream.has(id)) downstream.set(id, [])
      downstream.get(id).push(card)
    }
    const { projectId } = patch
    const changes = Object.fromEntries(['projectId', 'status', 'customStageId', 'hostId', 'directory', 'assignee']
      .filter(key => Object.hasOwn(patch, key)).map(key => [key, patch[key]]))
    return ids.map(id => {
      const item = work.get(id)
      if (!item || item.workspaceId !== workspaceId) return { id, error: '任务已移除、归档或不属于当前工作区。' }
      const row = { id, title: item.title, taskCode: item.taskCode, legacyTaskCode: item.legacyTaskCode, updatedAt: item.updatedAt,
        fromProject: item.projectId, toProject: projectId, fromAssignee: item.assignee, oldSession: item.sessionId,
        links: [...new Set([...(item.dependencies || []), ...(downstream.get(id) || []).map(card => card.id)])].map(key => {
          const peer = byId.get(key)
          return { id: key, taskCode: peer?.taskCode, title: peer?.title, status: peer?.status,
            crossesProject: (moving.has(key) ? projectId : peer?.projectId) !== projectId }
        }) }
      try {
        const next = work.previewEdit({ id, ...changes })
        const projects = team.load().projects
        const currentProject = projects.find(project => project.id === item.projectId)
        const destination = projects.find(project => project.id === next.projectId)
        const before = { host: { id: item.hostId || currentProject?.hostId || 'local' }, directory: item.directory || currentProject?.directory }
        try { Object.assign(before, targetFor(item)) } catch { /* A new project can repair an invalid original assignment. */ }
        const after = targetFor(next)
        const chat = currentExecutionChat(item, currentProject?.hostId)
        return { ...row, fromHost: before.host.id, fromDirectory: before.directory, toHost: after.host.id, toDirectory: after.directory,
          fromAssignee: item.assignee || before.selected && { kind: 'agent', id: before.selected.agent.id },
          toAssignee: next.assignee || after.selected && { kind: 'agent', id: after.selected.agent.id },
          oldSession: chat?.id,
          detachedSession: !!chat && !currentExecutionChat(next, destination?.hostId),
          withdrawnDispatch: !!item.dispatchRequestedAt && !next.dispatchRequestedAt }
      } catch (error) { return { ...row, error: error.message } }
    })
  }

  function executionCapacity(item, { host, sessionId, project, continuing }) {
    if (remoteOwnsCard(item.id) || item.remoteBoard || remoteOwnsHost(host.id)) return '等待 SSH 常驻看板队列完成'
    const active = (codex.activeRuns?.() || []).filter((run) => !continuing || run.sessionId !== sessionId || (run.host || '') !== (host.alias || ''))
    const items = work.load().items
    const followed = items.filter((row) => row.id !== item.id && row.status === 'running' && row.tracking && row.tracking !== 'unverified')
    const reservations = (chatWork.reservations?.() || []).filter((row) => row.workId !== item.id)
    const reservationsByCard = new Map(reservations.map((row) => [row.workId, row]))
    const followedIds = new Set(followed.map((row) => row.id))
    if (sessionId && (active.some((run) => run.sessionId === sessionId && (run.host || '') === (host.alias || '')) ||
        followed.some((row) => row.sessionId === sessionId && row.sessionHostId === host.id) ||
        reservations.some((row) => row.sessionId === sessionId && row.hostId === host.id))) {
      return '等待原会话空闲'
    }
    if (host.maxConcurrent) {
      const ids = new Set(active.filter((run) => (run.host || '') === (host.alias || '')).map((run) => run.id))
      for (const [id, running] of workRunning) {
        if (running.hostId === host.id && (!continuing || id !== item.id)) ids.add(running.nativeId || id)
      }
      for (const row of followed) if (row.sessionHostId === host.id && row.runId) ids.add(row.runId)
      for (const [id, row] of reservationsByCard) if (row.hostId === host.id && !workRunning.has(id) && !followedIds.has(id) &&
          !active.some((run) => run.sessionId === row.sessionId && (run.host || '') === (host.alias || ''))) ids.add(id)
      if (ids.size >= host.maxConcurrent) return '等待执行环境的并发名额'
    }
    if (project?.maxConcurrent) {
      const running = new Set(items.filter((row) => row.projectId === project.id && row.id !== item.id && (row.status === 'running' && row.tracking !== 'unverified' ||
        reservationsByCard.has(row.id))).map((row) => row.id))
      for (const [id, row] of workRunning) if (row.projectId === project.id && id !== item.id) running.add(id)
      if (running.size >= project.maxConcurrent) return '等待当前项目的并发名额'
    }
    if (continuing && (project?.serializeDirectory || host.serializeDirectory)) {
      const prior = item.attempts?.findLast((row) => row.sessionId === sessionId && row.hostId === host.id)
      const key = prior?.directoryKey
      const conflict = (row) => row.directoryKey === key && key !== undefined || prior?.directory && row.directory === prior.directory
      if ([...workRunning].some(([id, other]) => id !== item.id && other.hostId === host.id && conflict(other)) ||
        followed.some((row) => row.sessionHostId === host.id && row.attempts?.some((attempt) => attempt.id === row.runId && conflict(attempt))) ||
        reservations.some((row) => row.hostId === host.id && conflict(row))) return directoryBusy
    }
  }

  function briefingFor(item, selected, project, extraPrompt, continuity, report = false) {
    const teamData = team.load()
    const squad = selected?.squad || teamData.squads.find((entry) => entry.id === (item.squadOriginId || item.planRequest?.squadId))
    const role = selected ? [selected.agent.name, squad?.memberRoles?.[selected.agent.id] || selected.agent.role].filter(Boolean).join(' · ') : item.workerRole
    const squadBrief = !selected?.squad && squad?.instructions
    const related = (key) => {
      const task = key && work.getDependency(key)
      return task?.workspaceId === item.workspaceId ? task : undefined
    }
    const prerequisiteBriefings = []
    const prompt = createWorkBriefing({ item, project, memory: project && projectMemory?.context?.(project, [item.title, item.description, extraPrompt].filter(Boolean).join('\n')), parent: related(item.parentId), extraPrompt,
      prerequisites: (item.dependencies || []).map(related).filter(Boolean), hosts: workspace.load().hosts, agents: teamData.agents,
      capturePrerequisites: entry => prerequisiteBriefings.push(entry),
      criteria: report ? acceptanceReferences(acceptanceCriteria(item.acceptance), item.acceptance) : undefined })
    const workInstructions = contextPrompt(item.workspaceId, selected, [
      continuity && '续接提醒\n' + continuity,
      role && '当前执行角色\n' + role,
      squadBrief && '小队协作约定\n' + squadBrief,
    ].filter(Boolean).join('\n\n'))
    return { prompt, instructions: workInstructions, prerequisiteBriefings }
  }

  function planRemoteBoard({ workspaceId, ids }) {
    const candidates = new Map(ids.map((id) => [id, work.get(id)]))
    const cards = []
    const visiting = new Set()
    const prepared = new Set()
    const chatReservations = chatWork.reservations?.() || []
    let host
    function visit(id) {
      if (prepared.has(id)) return
      if (visiting.has(id)) throw new Error('任务依赖不能形成循环。')
      const item = candidates.get(id)
      if (!item || item.workspaceId !== workspaceId || !['backlog', 'queued', 'claimed'].includes(item.status) ||
          item.remoteBoard || remoteOwnsCard(id) || item.workflowId || item.retryAttemptId || workRunning.has(id)) {
        throw new Error('SSH 常驻队列仅接受同一工作区中尚未执行的普通任务卡。')
      }
      visiting.add(id)
      const target = targetFor(item)
      if (target.forkAgentChat) throw new Error('继承 Agent 会话的任务需要先在桌面端建立分支。')
      if (!target.host.alias || target.host.alias === 'pocket-demo' || host && host.id !== target.host.id) throw new Error('每个 SSH 队列中的任务必须使用同一 Linux SSH 环境。')
      host = target.host
      if (remoteOwnsHost(host.id) || workspace.runningOnHost?.(host.id) || (codex.activeRuns?.() || []).some((entry) => entry.host === host.alias) ||
          chatReservations.some((entry) => entry.hostId === host.id) ||
          [...workRunning.values()].some((entry) => entry.hostId === host.id) ||
          work.load().items.some((entry) => entry.status === 'running' && entry.sessionHostId === host.id)) throw new Error('请等待此 SSH 环境中的桌面运行结束。')
      if (target.selected?.squad && (item.squadCoordination?.squadId !== target.selected.squad.id || item.squadCoordination.replan)) {
        throw new Error('请先让队长生成成员卡，再交给 SSH 队列执行。')
      }
      const parent = item.parentId && work.getDependency(item.parentId)
      if (parent?.squadCoordination?.replan && squadMemberIds(parent, work.getDependency).includes(item.id)) {
        throw new Error('该小队正在重新分工，请等待队长确定新的成员卡。')
      }
      if (target.selected && target.selected.agent.hostId !== host.id) throw new Error('任务与指定智能体使用的执行环境不一致。')
      const dependencies = []
      for (const dependency of item.dependencies || []) {
        const before = work.getDependency(dependency)
        if (before?.status === 'done' || before?.status === 'canceled' && item.allowCanceledDependencies) continue
        if (!candidates.has(dependency)) throw new Error('请同时选中所有尚未完成的依赖卡。')
        visit(dependency)
        dependencies.push(dependency)
      }
      const directory = validateDirectory(host, target.directory)
      const agent = target.selected?.agent
      const previousAttempt = item.attempts?.findLast(attempt => attempt.sessionId === target.sessionId && attempt.hostId === host.id &&
        attempt.agentId === agent?.id)
      const previousRun = agent && team.load().runs.find(run => run.agentId === agent.id && run.hostId === host.id &&
        run.sessionId === target.sessionId)
      const resumeSessionId = target.sessionId && (!agent || previousRun?.environmentRevision === agent.environmentRevision)
        ? target.sessionId : undefined
      const newEnvironment = target.sessionId && !resumeSessionId && 'Agent 的执行环境设置已变更。此批次在当前环境建立新会话，并继承任务简报。'
      const coordination = target.selected?.squad && squadTurnFor(item, target.selected, [])
      const plannedWorker = item.planRequest?.separateWorkers
      const schema = coordination?.schema || (plannedWorker || item.acceptance || item.reviewRequired ? workerResultSchema : undefined)
      const context = briefingFor(item, target.selected, target.project, undefined, target.continuity, !!schema)
      cards.push({
        id, title: item.title, executionId: randomUUID(), directory, isolate: item.isolate, dependencies, prompt: context.prompt,
        instructions: [context.instructions, coordination?.directive, newEnvironment].filter(Boolean).join('\n\n'), acceptance: item.acceptance,
        environmentRevision: agent?.environmentRevision,
        schema, ...(schema && { reportChannel: 'file' }),
        requiredCheckKeys: requiredCheckKeys(item.acceptance), acceptanceCriteria: acceptanceCriteria(item.acceptance),
        ...(resumeSessionId ? { resumeSessionId, resumeDirectory: previousAttempt?.directory || item.sourceDirectory || directory } : {}),
        review: !!(coordination && !item.planRequest?.autoAcceptSynthesis || item.reviewRequired || item.acceptance && !plannedWorker), agentId: agent?.id,
        squadId: target.selected?.squad?.id, squadPhase: coordination?.phase, squadGeneration: coordination?.generation, workScope: target.workScope,
        ...target.profile,
        environment: Object.fromEntries((agent?.environment || []).map(({ name, value }) => [name, value])),
      })
      visiting.delete(id)
      prepared.add(id)
    }
    for (const id of ids) visit(id)
    return { host, cards }
  }

  function applyRemoteBoard(card, record, result) {
    const item = work.get(card.id)
    if (!item) return
    const existing = item.attempts?.find((entry) => entry.id === card.executionId)
    if (existing && existing.status !== 'running') return
    if (item.remoteBoard?.executionId !== card.executionId) throw new Error('本卡的 SSH 接管标识不一致。')
    if (result.status === 'queued') {
      const labels = (result.waitingFor || []).map(id => {
        const prerequisite = work.getDependency(id)
        return prerequisite ? '#' + prerequisite.number + ' ' + prerequisite.title : id
      })
      const wait = result.waitingReason === 'approved' ? '前置任务已验收，等待远端继续' :
        result.waitingReason === 'review' ? '等待前置任务验收' : '等待前置任务完成'
      const queueReason = labels.length ? wait + ' · ' + labels.join('、') : '已交由 SSH 常驻队列'
      if (item.queueReason !== queueReason) work.save({ id: item.id, queueReason }, true)
      return
    }
    const { directory, sessionId, turnId, startedAt, usage, continuity } = result
    const attempt = { agentId: card.agentId, squadId: card.squadId, squadPhase: card.squadPhase, squadGeneration: card.squadGeneration, directory: directory || card.directory,
      hostId: record.hostId, sessionId, turnId, continuity, startedAt: startedAt || result.finishedAt || record.createdAt,
      status: 'running', workScope: card.workScope, prompt: card.prompt, instructions: card.instructions, usage,
      ...(card.requiredCheckKeys !== undefined ? { acceptanceAtStart: card.acceptance || '', structuredReport: !!card.schema } : {}),
      ...(card.reportChannel && { reportChannel: card.reportChannel }),
      model: card.model, effort: card.effort, tier: card.tier }
    if (result.status === 'running' && existing?.sessionId === sessionId && existing?.turnId === turnId &&
        existing?.directory === attempt.directory && item.status === 'running') return
    const active = work.save({ id: item.id, status: 'running', runId: card.executionId, sessionId, sessionHostId: record.hostId,
      startedAt: attempt.startedAt, tracking: undefined, queueReason: undefined, attempts: updateAttempt(item, card.executionId, attempt) }, true)
    if (card.agentId) team.recordRun({ id: card.executionId, workspaceId: record.workspaceId, agentId: card.agentId,
      environmentRevision: card.environmentRevision, squadId: card.squadId, workId: card.id, hostId: record.hostId,
      directory: attempt.directory, sessionId, turnId, usage, title: card.title, startedAt: attempt.startedAt,
      status: result.status === 'running' ? 'running' : ['done', 'review'].includes(result.status) ? 'succeeded' : result.status === 'canceled' ? 'canceled' : 'failed',
      finishedAt: result.finishedAt, error: result.error })
    if (result.status === 'running') return
    const failed = ['failed', 'canceled'].includes(result.status)
    const unstarted = result.status === 'blocked' && !result.output
    finishWork(active, {
      status: failed ? result.status : unstarted ? 'interrupted' : 'succeeded',
      sessionId, turnId, usage, output: result.output, report: result.report, reportChannel: card.reportChannel, error: result.error,
    }, result.status)
  }

  async function manageWorktree({ id, remove } = {}) {
    const item = work.getDependency(id)
    if (!item?.isolate || !prepareWorktree?.manage || item.remoteBoard || remoteOwnsCard(id)) throw new Error('此任务没有独立 Git 工作目录。')
    if (!remove || !workRunning.has(id) && !['running', 'queued'].includes(item.status)) {
      const { host, directory } = targetFor({ ...item, retryAttemptId: undefined })
      return prepareWorktree.manage({ host, directory, id, remove })
    }
    throw new Error('运行和排队期间不能清理独立工作目录。')
  }

  function retryInstructions(attempt) {
    const previous = attempt.instructions?.replace(legacyReportInstructions, '')
      .replace('请按本卡交付，核对输入和前置成果。使用结构化报告记录结论、产物及证据。每项验收要求分别填写一条检查，逐字引用验收条目并写清可复核的证据。关键检查仍失败或无法继续时报告 blocked，说明阻塞和已尝试的恢复。', '').trim()
    const instructions = previous?.replace(/(?:按本卡的授权范围完成交付。包含实施的任务应修复可核实的问题并复验，明确只读的任务以审计证据为交付。)?直接用正常 Markdown 向用户说明结果、证据和待处理问题。若会话的看板工具支持 submit_report，把逐项验收、证据出处、交付文件和阻塞状态填入该工具。机器字段只通过工具提交。工具不可用时照常给出可读的答案。/, '').trim()
    return [instructions,
      attempt.structuredReport && !attempt.prompt?.includes('验收条目与固定 ID') && !instructions?.includes('验收条目与固定 ID') &&
        acceptanceReferences(acceptanceCriteria(attempt.acceptanceAtStart), attempt.acceptanceAtStart)].filter(Boolean).join('\n\n') || undefined
  }

  function previewWork({ id, agentId, squadId, dispatchToRunning = false, hostId } = {}) {
    const item = dispatchToRunning ? work.previewRunning(id, hostId) : work.get(id)
    if (!item) throw new Error('任务已移除。')
    const project = team.load().projects.find((entry) => entry.id === item.projectId)
    const chosen = (agentId || squadId) && lookupAgent(agentId, squadId)
    if (chosen && chosen.agent.workspaceId !== item.workspaceId) throw new Error('接收人不属于当前工作区。')
    const { selected, host, directory, sessionId, retry, continuity } = chosen ? {
      selected: chosen, host: hostById(item.hostId || chosen.agent.hostId),
      directory: item.directory || project?.directory || chosen.agent.directory,
    } : targetFor(item)
    const coordination = squadTurn(item, selected, host.id)
    const planSubmission = coordination?.phase === 'planning'
    const expectsReport = !planSubmission && !!(coordination?.phase === 'synthesis'
      || (retry?.structuredReport ?? (item.planRequest?.separateWorkers || item.acceptance || item.reviewRequired)))
    const toolInstructions = workTool(item, selected, host, directory || host.cwd, { planSubmission, expectsReport }).instructions
    if (retry) return { prompt: retry.prompt, instructions: retryInstructions(retry), toolInstructions, sessionId }
    const result = briefingFor(item, selected, project, undefined, continuity, expectsReport)
    return { ...result, toolInstructions, sessionId, instructions: [result.instructions, coordination?.directive].filter(Boolean).join('\n\n') }
  }

  function validateRelayTarget(item, target, hostId) {
    if (target.workspaceId !== item.workspaceId || target.hostId !== hostId || (target.projectId && target.projectId !== item.projectId)) {
      throw new Error('接手智能体与此任务的项目或执行环境不同。')
    }
  }

  function directHandoffFields(item, agentId, note) {
    const data = team.load()
    const squadId = item.squadOriginId || item.planRequest?.squadId
    const squad = data.squads.find((entry) => entry.id === squadId && entry.workspaceId === item.workspaceId)
    const from = item.assignee?.id
    const { target, limited } = nextHandoff(item, squad, from, agentId, data.agents)
    validateRelayTarget(item, target, targetFor({ ...item, retryAttemptId: undefined }).host.id)
    if (target.id === from) throw new Error('已达到接力上限，当前执行方已是队长。')
    const handoffNote = typeof note === 'string' ? note.trim().slice(0, 12000) : ''
    return { id: item.id, squadOriginId: squad.id, status: 'queued', assignee: { kind: 'agent', id: target.id },
      sessionId: undefined, sessionHostId: undefined, runId: undefined, retryAttemptId: undefined, reuseSourceSession: false,
      tracking: undefined, queueReason: undefined, error: undefined, retryAfter: undefined,
      handoffs: [...(item.handoffs || []), { direct: true, agentId: target.id, agentName: target.name, fromAgentId: from, at: Date.now(),
        ...handoffSource(item), note: [limited && '达到接力上限，交还队长。', handoffNote].filter(Boolean).join('\n') }],
    }
  }

  function handoffDirect({ id, agentId, note } = {}) {
    const item = work.get(id)
    if (!item || item.status === 'running' || item.remoteBoard || item.assignee?.kind !== 'agent') throw new Error('成员卡完成当前运行后才能接力。')
    return work.save(directHandoffFields(item, agentId, note), true, true)
  }

  async function consultWork({ id, agentId, squadId, note } = {}) {
    const item = work.get(id)
    const message = typeof note === 'string' && note.trim()
    if (!item || !message || message.length > 6000) throw new Error('请输入咨询问题。')
    const { agent, squad } = lookupAgent(agentId, squadId)
    const data = team.load()
    const ownSquad = item.squadOriginId || item.planRequest?.squadId || (item.assignee?.kind === 'squad' ? item.assignee.id : undefined)
    const own = data.squads.find((entry) => entry.id === ownSquad)
    if (agent.workspaceId !== item.workspaceId || squad?.id === ownSquad && squadId ||
        !squadId && !own?.agentIds.includes(agent.id)) throw new Error('请选择本队成员或另一支小队的队长。')
    if ((item.consultations || []).some((entry) => entry.agentId === agent.id && entry.squadId === squadId &&
      ['running', 'succeeded'].includes(entry.status) && entry.note === message)) {
      throw new Error('此卡已有相同接收人的会诊记录。')
    }
    const host = hostById(agent.hostId)
    const project = data.projects.find((entry) => entry.id === item.projectId)
    const directory = agent.directory || host.cwd
    const entry = { id: randomUUID(), agentId: agent.id, agentName: agent.name, squadId: squad?.id, note: message, status: 'running', at: Date.now(), hostId: host.id, directory }
    recordConsultation(work, id, entry)
    try {
      const { prompt, instructions } = briefingFor(item, { agent, squad }, project)
      const run = execute({ host, directory, agent, squadId, model: agent.model, effort: agent.effort, tier: agent.tier, projectId: project?.id, titleText: '会诊 · ' + item.title,
        titleTaskCode: item.taskCode, prompt: prompt + '\n\n咨询问题\n' + message,
        instructions: [instructions, '本轮提供咨询意见和可核对依据。'].filter(Boolean).join('\n\n'), planning: true })
      const result = await run.completion
      recordConsultation(work, id, { ...entry, sessionId: result.sessionId, status: result.status,
        output: String(result.output || '').slice(0, 12000), error: result.error })
    } catch (error) {
      recordConsultation(work, id, { ...entry, status: 'failed', error: error.message })
    }
    return work.get(id)
  }

  async function steerWork({ id, entryId, body } = {}) {
    const item = work.get(id)
    const previous = item?.steering?.find((entry) => entry.id === entryId)
    if (!item || typeof entryId !== 'string' || !/^[\w-]{1,128}$/.test(entryId) || previous && previous.status !== 'failed') {
      throw new Error('此执行引导已发送或正在发送。')
    }
    const message = previous?.body || (typeof body === 'string' && body.trim())
    const attempt = item.attempts?.find((entry) => entry.id === item.runId)
    if (!message || message.length > 12000 || item.status !== 'running' || !attempt?.sessionId || !attempt.turnId) {
      throw new Error('请等待 Codex 开始本卡的执行轮次，并填写引导内容。')
    }
    const host = hostById(attempt.hostId)
    const entry = { id: entryId, at: Date.now(), body: message, runId: item.runId, turnId: attempt.turnId, status: 'sending' }
    recordSteering(work, id, entry)
    try {
      const result = await codex.enqueueTurn({ id: attempt.sessionId, host: host.alias || undefined,
        mode: 'steer', prompt: message, expectedTurnId: attempt.turnId })
      return recordSteering(work, id, { ...entry, status: result.status === 'steered' ? 'delivered' : 'uncertain' })
    } catch (error) {
      const uncertain = /disconnect|timed out|timeout|closed|断开/i.test(error.message)
      return recordSteering(work, id, { ...entry, status: uncertain ? 'uncertain' : 'failed', error: error.message })
    }
  }

  function launchWork(id, extraPrompt, automationId, automationChain) {
    let item = work.get(id)
    if (!item) throw new Error('任务已移除。')
    if (workRunning.has(id) || (item.status === 'running' && item.runId)) throw new Error('此任务正在运行。')
    const blocked = dispatchBlock(item)
    if (blocked) throw new Error(blocked)
    if (hasLegacyPlannerAssignment(item)) item = work.save({ id, assignee: undefined, workerRole: '执行 Agent',
      sessionId: undefined, sessionHostId: undefined, reuseSourceSession: undefined, retryAttemptId: undefined }, true)
    const { selected, project, host, directory, sessionId, workScope, retry, profile, continuity, forkAgentChat } = targetFor(item)
    const execution = { hostId: host.id, agentId: selected?.agent.id, projectId: project?.id, directory }
    workRunning.set(id, execution)
    function release() {
      if (workRunning.get(id) === execution) workRunning.delete(id)
      if (work.get(id)?.pendingChatTurns?.length) void chatWork.refresh()
      onAvailable()
    }
    function start(cwd) {
      const coordination = squadTurn(item, selected, host.id)
      const acceptanceAtStart = retry?.acceptanceAtStart ?? (item.acceptance || '')
      const structuredReport = retry?.structuredReport ?? (item.planRequest?.separateWorkers || item.acceptance || item.reviewRequired)
      const planning = coordination?.phase === 'planning'
      const planSubmission = planning ? squadPlanSubmission(item, coordination) : undefined
      const expectsReport = !planning && !!(coordination?.phase === 'synthesis' || structuredReport)
      const reportReceiptId = expectsReport && host.alias ? randomUUID() : undefined
      const { prompt, instructions: workInstructions, prerequisiteBriefings } = briefingFor(item, selected, project, extraPrompt, continuity, expectsReport)
      const sourceTurnId = !sessionId && !retry && item.planRequest?.sourceTurnId || undefined
      const run = execute({ host, directory: cwd, workId: id, workScope, agent: selected?.agent, squadId: selected?.squad?.id,
        workDelegation: workTool(item, selected, host, cwd, { planSubmission, expectsReport, reportReceiptId }),
        automationId: automationId || item.automationId, automationChain: automationChain || item.automationChain,
        projectId: project?.id, directoryKey: execution.directoryKey, titleText: item.title, titleTaskCode: item.taskCode,
        sessionId, forkAgentChat, replaceMissingWorkThread: !!forkAgentChat || !!sessionId && !retry && !!item.attempts?.length,
        dispatchRequestedAt: item.dispatchRequestedAt, retryAttemptId: item.retryAttemptId, retryNewSession: item.retryNewSession,
        parentTurnId: sourceTurnId, rootTurnId: sourceTurnId && (item.planRequest.sourceRootTurnId || sourceTurnId),
        model: profile?.model, effort: profile?.effort, tier: profile?.tier, skills: retry?.skills,
        instructions: retry ? retryInstructions(retry) : [workInstructions, coordination?.directive].filter(Boolean).join('\n\n'),
        planning: !!coordination,
        squadPhase: coordination?.phase, squadGeneration: coordination?.generation,
        acceptanceAtStart,
        prerequisiteBriefings: retry ? retry.prerequisiteBriefings : prerequisiteBriefings,
        reportChannel: expectsReport ? 'tool' : undefined, reportReceiptId,
        prompt: retry?.prompt || prompt })
      execution.nativeId = run.id
      void run.completion.then(release, release)
      return run
    }
    const isolate = !retry && item.isolate && prepareWorktree
    const serialize = !isolate && (project?.serializeDirectory || host.serializeDirectory)
    if (!isolate && !serialize) {
      try { return start(directory) } catch (error) { release(); throw error }
    }
    execution.controller = new AbortController()
    const signal = execution.controller.signal
    const inspectDirectory = isolate ? prepareWorktree({ host, directory, id, signal })
      : host.alias ? runSshScript(host.alias, 'set -eu; cd -- "$1"; pwd -P', [directory], { signal, timeout: 12_000 }).then((value) => value.trim())
        : realpath(directory)
    const started = inspectDirectory.then((cwd) => {
      const current = work.get(id)
      if (signal.aborted || current?.dispatchRequestedAt !== item.dispatchRequestedAt || current?.status !== item.status) {
        throw new Error('任务已撤回。')
      }
      const currentTarget = targetFor(current)
      if (currentTarget.workScope !== workScope || executionFields.some((field) => currentTarget.profile[field] !== profile[field]) ||
          prerequisiteBlock(current) ||
          current.updatedAt !== item.updatedAt || current.events?.at(-1)?.id !== item.events?.at(-1)?.id ||
          current.comments?.length !== item.comments?.length || current.dependencies?.join() !== item.dependencies?.join()) {
        throw Object.assign(new Error('任务在准备目录期间已更新，按最新任务重新派发。'), { code: 'POCKET_WORK_CHANGED' })
      }
      if (serialize) {
        const key = JSON.stringify([host.id, host.alias || process.platform !== 'win32' ? cwd : cwd.toLowerCase()])
        const busy = [...workRunning.values()].some((other) => other !== execution && other.directoryKey === key) ||
          work.load().items.some((other) => other.id !== id && other.status === 'running' && other.tracking &&
            other.attempts?.some((attempt) => attempt.id === other.runId && attempt.directoryKey === key))
        if (busy) throw Object.assign(new Error(directoryBusy), { code: 'POCKET_DIRECTORY_BUSY' })
        execution.directoryKey = key
      }
      return start(cwd)
    })
    const errorResult = (error) => {
      const code = ['POCKET_DIRECTORY_BUSY', 'POCKET_WORK_CHANGED'].includes(error.code) ? error.code : host.alias && connectionFailure(error)
        ? 'POCKET_OFFLINE_BEFORE_SUBMISSION' : undefined
      const current = work.get(id)
      if (code && code !== 'POCKET_WORK_CHANGED' && item.dispatchRequestedAt && current?.dispatchRequestedAt === item.dispatchRequestedAt) {
        const reason = code === 'POCKET_DIRECTORY_BUSY' ? directoryBusy : hostOffline
        if (current.queueReason !== reason || code !== 'POCKET_DIRECTORY_BUSY') work.save({ id, queueReason: reason,
          ...(code === 'POCKET_OFFLINE_BEFORE_SUBMISSION' ? { retryAfter: Date.now() + 12_000 } : {}) }, true)
      }
      release()
      return { hostId: host.id, directory, status: 'failed', error: error.message, code }
    }
    return { opened: started.then((run) => run.opened, errorResult), completion: started.then((run) => run.completion, errorResult) }
  }

  async function stopWork(id) {
    const item = work.get(id)
    if (!item) return false
    if (item.remoteBoard || remoteOwnsCard(id)) {
      if (item.status !== 'running' || !item.runId || !stopRemoteCard) throw new Error('请通过 SSH 看板队列撤回任务。')
      return stopRemoteCard({ id, runId: item.runId })
    }
    if (item.workflowRunId && item.runId === item.workflowRunId && item.status === 'running') return workspace.stop(item.workflowId)
    if (item.status === 'queued') {
      workRunning.get(id)?.controller?.abort()
      work.withdraw(id)
      return true
    }
    if (item.status !== 'running' || !item.runId) return false
    if (await codex.cancelRun(item.runId)) return true
    if (!item.tracking || !item.sessionId) return false
    const host = hostById(item.sessionHostId || item.hostId || 'local')
    const turnId = item.attempts?.find((attempt) => attempt.id === item.runId)?.turnId
    if (!turnId) throw new Error('尚未确认此任务的 Codex 执行标识，请打开会话检查。')
    return codex.cancelThread({ id: item.sessionId, host: host.alias || undefined, expectedTurnId: turnId })
  }

  async function saveWorkEdit(draft) {
    if (!draft?.expectedRunId) return work.save(draft)
    const { id, expectedRunId } = draft
    const original = work.get(id)
    if (!original || original.runId !== expectedRunId || original.workspaceId !== draft.workspaceId || stoppingForEdit.has(id)) {
      throw new Error('任务执行状态已变化，请刷新后再试。')
    }
    const restart = draft.restartAfterStop === true
    const patch = { ...draft, status: !draft.status || draft.status === 'running' ? 'queued' : draft.status }
    // A running column is entered through the normal dispatcher after the previous run stops.
    if (restart) delete patch.customStageId
    work.validateEditAfterStop(patch)
    stoppingForEdit.add(id)
    try {
      if (original.status === 'running') await stopWork(id)
      const deadline = Date.now() + 12_000
      let current = work.get(id)
      while (workRunOwnsCard(current, expectedRunId) && current.status === 'running' && Date.now() < deadline) {
        if (current.remoteBoard) await refreshRemoteCard?.(id)
        else if (current.tracking && codex.inspectExecution) await verifyExecution(current, true)
        await delay(current.remoteBoard ? 850 : 200)
        current = work.get(id)
      }
      if (!current || current.runId !== expectedRunId || current.stageRevision !== original.stageRevision) {
        throw new Error('任务执行状态已变化，请刷新后再试。')
      }
      if (current.status === 'running') throw new Error('尚未确认 Codex 已停止，任务编辑未保存。')
      const saved = work.save(patch)
      return restart ? enqueueWork({ id, title: saved.title, workspaceId: saved.workspaceId,
        customStageId: draft.customStageId, dispatchToRunning: true }) : saved
    } finally {
      stoppingForEdit.delete(id)
      onAvailable()
    }
  }

  function applyWorkCompletion(id, runId, result) {
    const apply = () => {
      const item = work.get(id)
      const attempt = item?.attempts?.find((entry) => entry.id === runId && entry.status === 'running')
      if (!attempt) return result
      if (!workRunOwnsCard(item, runId)) {
        work.save({ id, attempts: updateAttempt(item, runId, { status: result.status, finishedAt: Date.now(),
          summary: result.output?.slice(0, 32000), error: result.error, usage: result.usage,
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result.turnId ? { turnId: result.turnId } : {}) }) }, true)
        return result
      }
      const bound = result.sessionId && (item.sessionId !== result.sessionId || attempt.sessionId !== result.sessionId)
        ? work.save({ id, sessionId: result.sessionId, sessionHostId: result.hostId || attempt.hostId || item.sessionHostId,
          attempts: updateAttempt(item, runId, { sessionId: result.sessionId }) }, true) : item
      return finishWork(bound, result)
    }
    let completed
    try { completed = apply() }
    catch (error) {
      if (error.code !== 'POCKET_WORK_CONFLICT' || !work.refreshItem) throw error
      work.refreshItem(id)
      completed = apply()
    }
    work.clearExecutionCompletion?.(id, runId)
    recoveryChecks.delete(runId)
    return completed
  }

  function settleWork(item, result) {
    const pending = reportReads.get(item.runId)
    if (pending) return pending
    work.saveExecutionCompletion?.(item.id, item.runId, result)
    return applyRecordedCompletion(item.id, item.runId, result)
  }

  function applyRecordedCompletion(id, runId, result) {
    const pending = reportReads.get(runId)
    if (pending) return pending
    const item = work.get(id)
    const attempt = workRunOwnsCard(item, runId) && item.attempts?.find(entry => entry.id === runId)
    const source = result.status === 'succeeded' && !result.report && attempt && !attempt.submittedReport &&
      reportSource({ ...attempt, status: result.status, turnId: result.turnId || attempt.turnId, summary: result.output })
    const host = source && workspace.load().hosts.find(({ id }) => id === attempt.hostId)
    if (!source || !host?.alias || !readWorkReport) return applyWorkCompletion(id, runId, result)
    const operation = readWorkReport(host, item, attempt, source).catch(() => undefined).then(report => {
      const received = work.get(id)?.attempts?.find(entry => entry.id === runId)?.submittedReport || report
      const completed = received ? { ...result, report: received } : result
      if (received) work.saveExecutionCompletion?.(id, runId, completed)
      return applyWorkCompletion(id, runId, completed)
    }).finally(() => reportReads.delete(runId))
    reportReads.set(runId, operation)
    return operation
  }

  async function recoverReviewReports() {
    if (!readWorkReport) return
    const hosts = new Map(workspace.load().hosts.map(host => [host.id, host]))
    const candidates = work.load().items.flatMap(item => {
      if (item.status !== 'review' || item.remoteBoard || item.dispatchRequestedAt) return []
      const attempt = item.attempts?.find(entry => entry.id === item.runId)
      if (!attempt || attempt.status !== 'succeeded' || !attempt.turnId || attempt.report) return []
      const host = hosts.get(attempt.hostId)
      const source = host?.alias && reportSource(attempt)
      return source ? [{ item, attempt, host, source }] : []
    })
    const ids = new Set(candidates.map(({ attempt }) => attempt.id))
    for (const id of reportRetries.keys()) if (!ids.has(id)) reportRetries.delete(id)
    const now = Date.now()
    await Promise.allSettled(candidates.filter(({ attempt }) => (reportRetries.get(attempt.id) || 0) <= now).slice(0, 3)
      .map(async ({ item, attempt, host, source }) => {
        reportRetries.set(attempt.id, now + 120_000)
        const report = await readWorkReport(host, item, attempt, source)
        if (!report) return
        const current = work.get(item.id)
        const verified = current?.attempts?.find(entry => entry.id === attempt.id)
        if (!current || current.status !== 'review' || current.stageRevision !== item.stageRevision || current.remoteBoard ||
            current.runId !== attempt.id || current.dispatchRequestedAt || verified?.status !== 'succeeded' ||
            verified.sessionId !== attempt.sessionId || verified.turnId !== attempt.turnId || verified.report) return
        work.save({ id: current.id, status: successfulWorkStatus(current, verified, report),
          attempts: updateAttempt(current, verified.id, { report: deliveredReport(current, verified, report) }),
          deliverables: mergeReportedFiles(current, verified, report.deliverables),
          ...(current.summary === verified.summary && { summary: formatWorkerReport(report).slice(0, 32000) }),
        }, true)
        onAvailable()
      }))
  }

  async function verifyExecution(item, force = false) {
    const attempt = item.attempts?.find((entry) => entry.id === item.runId)
    const host = workspace.load().hosts.find(({ id }) => id === (item.sessionHostId || attempt?.hostId || item.hostId || 'local'))
    let result
    if (!host || !item.sessionId) result = { status: 'missing' }
    else {
      result = await codex.inspectExecution({ id: item.sessionId, host: host.alias || undefined, turnId: attempt?.turnId, executionId: item.runId })
        .catch(() => ({ status: 'offline' }))
    }
    const current = work.get(item.id)
    if (!workRunOwnsCard(current, item.runId) || !current.tracking) return undefined
    if (['succeeded', 'canceled', 'failed'].includes(result.status)) {
      const settled = await settleWork(current, result)
      if (attempt?.agentId && team.load().runs.some((run) => run.id === item.runId)) {
        team.recordRun({ id: item.runId, status: settled.status, finishedAt: Date.now(), error: settled.error,
          ...(settled.usage ? { usage: settled.usage } : {}) })
      }
      onAvailable()
    } else if (result.status === 'running') {
      recoveryChecks.delete(item.runId)
      if (current.error || current.tracking !== 'monitoring' || attempt?.turnId !== result.turnId) {
        work.save({ id: item.id, error: undefined, tracking: 'monitoring',
          ...(result.turnId ? { attempts: updateAttempt(current, item.runId, { turnId: result.turnId }) } : {}) }, true)
      }
    } else {
      const count = (recoveryChecks.get(item.runId)?.count || 0) + (force ? 0 : 1)
      const unverified = result.status === 'missing' || count >= 3 || current.tracking === 'unverified'
      const tracking = unverified ? 'unverified' : 'reconnecting'
      recoveryChecks.set(item.runId, { count, nextAt: Date.now() + (unverified ? 60_000 : 0) })
      const error = result.status === 'missing' ? '找不到此轮的执行会话或主机。'
        : result.status === 'offline' ? '执行环境离线，暂时无法核对原轮次。' : '已连接 Codex，但未找到这次执行的确认轮次。'
      if (current.tracking !== tracking || current.error !== error) {
        work.save({ id: item.id, tracking, error }, true)
        if (unverified) onAvailable()
      }
    }
    return result.status
  }

  async function reconcileWork({ id, runId, acknowledgeInterrupted } = {}) {
    const item = work.get(id)
    if (!item || item.remoteBoard || !item.tracking || !workRunOwnsCard(item, runId)) throw new Error('此任务的执行记录已更新。')
    if (refreshing) await refreshing
    await refreshTracking(id)
    const current = work.get(id)
    if (!acknowledgeInterrupted || !workRunOwnsCard(current, runId)) return current
    if (current.tracking !== 'unverified') throw new Error('执行仍在运行或重连中。请先打开会话核对。')
    const saved = work.save({ id, status: 'blocked', runId: undefined, tracking: undefined, queueReason: undefined,
      error: undefined, attempts: updateAttempt(current, runId, { status: 'interrupted', finishedAt: Date.now(),
        error: '已人工确认停止跟踪此轮。' }) }, true)
    recoveryChecks.delete(runId)
    onAvailable()
    return saved
  }

  async function refreshTracking(id) {
    if (refreshing) return refreshing
    const candidates = work.load().items.filter((item) => item.tracking && !item.remoteBoard && item.status === 'running' &&
      (typeof id === 'string' ? item.id === id : (recoveryChecks.get(item.runId)?.nextAt || 0) <= Date.now()))
    const recovery = async () => {
      const receipts = (work.executionCompletions?.() || []).map(async receipt => {
        try { await applyRecordedCompletion(receipt.id, receipt.runId, receipt.result) }
        catch (error) { console.warn('Could not recover the Codex task result:', error.message) }
      })
      const active = new Set(work.load().items.filter((item) => item.tracking).map((item) => item.runId))
      for (const runId of recoveryChecks.keys()) if (!active.has(runId)) recoveryChecks.delete(runId)
      return Promise.allSettled([...receipts, chatWork.refresh(), recoverPlanningSubmissions(), recoverReviewReports(), ...(codex.inspectExecution ? candidates.filter((item) => active.has(item.runId))
        .map((item) => verifyExecution(item, typeof id === 'string')) : [])])
    }
    refreshing = recovery().finally(() => { refreshing = false })
    return refreshing
  }

  async function launchAutomation(action, context) {
    const rule = context.automation
    const workspaceId = rule?.workspaceId || 'personal'
    const extra = require('./automation-input.cjs').webhookContext(context.event?.webhookPayload)
    const prompt = [action.prompt, extra].filter(Boolean).join('\n\n')
    const enqueue = (draft, dispatchPrompt) => {
      const item = work.enqueueAutomation(draft, {
        automationRunId: context.id, automationId: rule.id, automationChain: context.automationChain, dispatchPrompt,
      })
      return { status: 'queued', workId: item.id, hostId: item.hostId, directory: item.directory }
    }
    function track(run) {
      void run.opened.then(({ sessionId, hostId, directory }) => context.report({ sessionId, hostId, directory }))
      return run.completion
    }
    if (action.type === 'work') {
      const item = work.get(action.workId)
      if (!item || item.workspaceId !== workspaceId) throw new Error('唤醒任务不属于当前工作区。')
      if (item.remoteBoard || remoteOwnsCard(item.id) || chatWork.reservations?.().some((entry) => entry.workId === item.id)) {
        throw new Error('此任务已有 SSH 队列或会话消息在执行。')
      }
      return enqueue({ id: item.id, workspaceId }, prompt)
    }
    if (action.type === 'workflow') {
      const target = workspace.load().workflows.find((item) => item.id === action.workflowId)
      if (!target || (target.workspaceId || 'personal') !== workspaceId) throw new Error('工作流不属于当前工作区。')
      if (context.event?.type === 'task-completion' && context.event.workflowId === action.workflowId) {
        await workspace.waitRun(context.event.sourceRunId)
      }
      const { id } = workspace.start({ id: action.workflowId, taskId: action.taskId, repeat: true,
        automationId: rule.id, automationChain: context.automationChain, triggerContext: extra })
      context.report({ workflowRunId: id })
      const result = await workspace.waitRun(id)
      return { workflowRunId: id, status: result?.status || 'failed', error: result?.status === 'succeeded' ? undefined : result?.error || '工作流未完成。' }
    }
    if (rule?.execution === 'task' && rule.kind !== 'wake') {
      return enqueue({
        id: context.id, workspaceId, title: rule.name, description: action.prompt, projectId: rule.projectId,
        hostId: action.hostId, directory: action.cwd,
        assignee: rule.squadId ? { kind: 'squad', id: rule.squadId } : rule.agentId ? { kind: 'agent', id: rule.agentId } : undefined,
      }, extra)
    }
    if (rule?.squadId) {
      const { agent, squad } = lookupAgent(undefined, rule.squadId)
      if (agent.workspaceId !== workspaceId || squad.workspaceId !== workspaceId) throw new Error('小队不属于当前工作区。')
      const host = hostById(agent.hostId)
      const directory = action.cwd || agent.directory || host.cwd
      const projectId = rule.projectId || agent.projectId
      const delegation = createChatDelegation({ options: {
        agentId: agent.id, host: host.alias, cwd: directory, workContext: { workspaceId },
        automation: { squadId: squad.id, projectId, id: rule.id, chain: context.automationChain },
      }, team, workspace, execution: { delegationRoster, delegateFromChat, boardAction },
      publish: (event) => {
        if (event.type === 'workDelegated') context.report({ workId: event.items[0]?.id })
      } })
      return track(execute({ host, directory, sessionId: action.sessionId, prompt, workDelegation: delegation,
        agent, squadId: squad.id, model: agent.model, effort: agent.effort, tier: agent.tier,
        instructions: contextPrompt(workspaceId, { agent, squad }, ''), projectId }))

    }
    if (rule?.agentId) {
      const { agent } = lookupAgent(rule.agentId)
      if (agent.workspaceId !== workspaceId) throw new Error('智能体不属于当前工作区。')
      return track(launchAgent({ agentId: agent.id, prompt, hostId: action.hostId, directory: action.cwd,
        sessionId: action.sessionId }))
    }
    const host = hostById(action.hostId)
    return track(execute({ host, directory: action.cwd || host.cwd, sessionId: action.sessionId,
      workspaceId, projectId: rule?.projectId, prompt: contextPrompt(workspaceId, null, prompt) }))
  }

  return { launchAgent, launchAgentChat, planWork, previewWorkPlan, executeWorkPlan, getPlanningChat, delegationRoster, delegateFromChat, boardAction, recoveredBoardTool, readChatPlan, projectFactContext, reconcileWork,
    enqueueWork, handoffWork, bindWorkChat, workBindingOptions, setWorkPlanPaused, previewWorkMoves,
    launchWork, launchAutomation, dispatchBlock, stopWork, saveWorkEdit, refreshTracking, retryAttempt, replanSquad, previewWork, consultWork, steerWork, handoffDirect, manageWorktree, planRemoteBoard, applyRemoteBoard, chatWork }
}

module.exports = { createTeamExecution }
