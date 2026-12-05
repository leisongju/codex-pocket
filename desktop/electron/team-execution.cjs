const { workRunOwnsCard } = require('./work-items.cjs')
const { realpath } = require('node:fs/promises')
const { createHash, randomUUID } = require('node:crypto')
const path = require('node:path')
const { resolveReference } = require('./artifact-store.cjs')
const { runSshScript } = require('../runtime/codex-transport.cjs')
const { connectionFailure } = require('../runtime/codex-extras.cjs')
const { squadTurnFor, memberPlan } = require('./squad-work.cjs')
const { createWorkBriefing, publicDiscussion } = require('./work-briefing.cjs')
const { createChatDelegation } = require('./chat-delegation.cjs')
const { nextHandoff, recordConsultation, recordSteering } = require('./work-collaboration.cjs')
const { maxTasks, planSchema, parseWorkPlan, plannedDrafts, workerResultSchema, parseWorkerResult } = require('./work-planning.cjs')

const directoryBusy = '等待同一工作目录空闲'
const hostOffline = '等待 SSH 执行环境恢复'

function createTeamExecution({ codex, team, work, workspace, prepareWorktree, projectMemory, remoteOwnsHost = () => false, remoteOwnsCard = () => false, onAvailable = () => {} }) {
  const workRunning = new Map()
  const plansRunning = new Map()
  const plannerTurns = new Map()
  let refreshing = false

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

  function delegationRoster({ workspaceId, hostId, projectId, agentId }) {
    const state = team.load()
    const eligible = state.agents.filter((agent) => !agent.archivedAt && agent.workspaceId === workspaceId && agent.hostId === hostId
      && (!agent.projectId || agent.projectId === projectId))
    const ids = new Set(eligible.map((agent) => agent.id))
    const squads = (state.squads || []).filter((squad) => squad.workspaceId === workspaceId && ids.has(squad.leadId)
      && squad.agentIds.some((id) => id !== squad.leadId && ids.has(id)))
    return [...eligible.filter((agent) => agent.id !== agentId).map(({ id, name, role, description, skills }) => ({ id, name, role, description, skills: skills?.map((skill) => skill.name) })),
      ...squads.map(({ id, name, description }) => ({ id: 'squad:' + id, kind: 'squad', squadId: id, name, description }))]
  }

  function validatePlanKey(requestId) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(requestId)) throw new Error('任务计划请求标识无效。')
  }

  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

  function completedPlan(workspaceId, requestId, fingerprint) {
    const items = work.planItems(workspaceId, requestId)
    if (!items.length) return
    const request = items[0].planRequest
    if (request.fingerprint !== fingerprint) throw new Error('该规划请求标识已用于另一份计划。')
    if (request.count !== items.length) throw new Error('已有部分计划任务落盘，请在工作区检查已创建的任务。')
    return { title: request.title, summary: request.summary, hostId: request.hostId || items[0].hostId,
      directory: request.directory || items[0].directory, sessionId: request.sessionId, sourceContext: request.sourceContext,
      items: items.sort((a, b) => a.planRequest.index - b.planRequest.index) }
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

  function savePlan(plan, fields, metadata, dispatch) {
    const items = work.createPlannedItems(plannedDrafts(plan, fields, metadata), { dispatch })
    return { title: plan.title, summary: plan.summary, hostId: metadata.hostId, directory: metadata.directory,
      sessionId: metadata.sessionId, sourceContext: metadata.sourceContext, items }
  }

  function scopedCards({ workspaceId, projectId, hostId, directory }) {
    return (work.load?.().items || []).filter((item) => item.workspaceId === workspaceId &&
      (projectId ? item.projectId === projectId : !item.projectId && item.hostId === hostId && item.directory === directory))
  }

  function boardAction(scope, request, source, ownItem) {
    const cards = scopedCards(scope)
    if (ownItem && !cards.some((entry) => entry.id === ownItem.id)) cards.push(work.get(ownItem.id) || ownItem)
    if (request.action === 'list') {
      const query = String(request.query || '').trim().toLocaleLowerCase()
      return { items: cards.filter((item) => !query || (item.number + ' ' + item.title + ' ' + item.description).toLocaleLowerCase().includes(query))
        .slice(-40).map(({ id, number, title, status, assignee, dependencies }) => ({ id, number, title, status, assignee, dependencies })) }
    }
    const item = cards.find((entry) => entry.id === request.cardId)
    if (request.action === 'remember') {
      const project = team.load().projects.find((entry) => entry.id === scope.projectId && entry.workspaceId === scope.workspaceId)
      if (!project || !projectMemory) throw new Error('当前会话不属于已登记的项目。')
      projectMemory.append(project, { body: request.body, source: 'Codex ' + source.sessionId + ' / ' + source.turnId })
      return { projectId: project.id, saved: true }
    }
    if (!item) throw new Error('找不到当前项目中的活动卡片。')
    const { id, number, title } = item
    if (request.action === 'read') {
      return { id, number, title, status: item.status, description: item.description, acceptance: item.acceptance,
        comments: (item.comments || []).slice(-12), deliverables: item.deliverables }
    }
    if (request.action === 'comment') {
      work.discuss({ id, workspaceId: scope.workspaceId, entryId: randomUUID(), action: 'comment', body: request.body })
    } else if (request.action === 'deliver') {
      const deliverables = mergeReportedFiles(item, { hostId: scope.hostId, directory: scope.directory, sessionId: source.sessionId }, [request.file])
      if (deliverables === item.deliverables || !deliverables?.length) throw new Error('请输入有效的交付路径。')
      work.save({ id, deliverables }, true)
    } else throw new Error('不支持该看板动作。')
    return { id, number, title, saved: true }
  }

  function createChatItems(plan, scope, metadata, dispatch) {
    const cards = scopedCards(scope).filter((item) => !['done', 'canceled'].includes(item.status) && !item.parentId)
    const drafts = plannedDrafts(plan, scope, metadata)
    const normalized = (title) => String(title || '').normalize('NFKC').toLocaleLowerCase().replace(/[\p{P}\s]+/gu, '')
    const reused = new Map()
    const byTitle = new Map(cards.map((item) => [normalized(item.title), item]))
    const pending = []
    for (const item of drafts) {
      const key = normalized(item.title)
      const match = key && byTitle.get(key)
      if (match) reused.set(item.id, match)
      else {
        if (key) byTitle.set(key, item)
        pending.push(item)
      }
    }
    const created = pending.length ? work.createPlannedItems(pending.map((item, index) => ({
      ...item, dependencies: [...new Set(item.dependencies.map((key) => reused.get(key)?.id || key).filter((key) => key !== item.id))],
      planRequest: { ...item.planRequest, index, count: pending.length },
    })), { dispatch }) : []
    const saved = new Map(created.map((item) => [item.id, item]))
    return { title: plan.title, items: [...new Map(drafts.map((item) => {
      const prior = reused.get(item.id)
      const row = saved.get(prior?.id || item.id) || prior
      return [row.id, { ...row, reused: !!prior && !saved.has(row.id) }]
    })).values()] }
  }

  function delegateFromChat({ workspaceId, projectId, hostId, directory, agentId, sourceSessionId, sourceTurnId, sourceRootTurnId, automationId, automationChain,
    requestId, plan, dispatch = true } = {}) {
    validatePlanKey(requestId)
    const state = team.load()
    if (!state.workspaces.some((entry) => entry.id === workspaceId)) throw new Error('工作区不存在。')
    const sourceAgent = agentId && state.agents.find((entry) => entry.id === agentId)
    if (agentId && (sourceAgent?.workspaceId !== workspaceId || sourceAgent?.hostId !== hostId)) throw new Error('此 Agent 不属于当前执行环境。')
    const project = state.projects.find((entry) => entry.id === projectId && entry.workspaceId === workspaceId)
    if (projectId && !project) throw new Error('当前项目已移除。')
    const host = hostById(hostId)
    if (host.alias === 'pocket-demo') throw new Error('请选择真实 Codex 执行环境。')
    const cwd = validateDirectory(host, directory)
    if (typeof sourceSessionId !== 'string' || !/^[\w:-]{1,128}$/.test(sourceSessionId)) throw new Error('来源 Codex 会话无效。')
    if ([sourceTurnId, sourceRootTurnId].some((id) => id != null && (typeof id !== 'string' || !/^[\w:-]{1,128}$/.test(id)))) {
      throw new Error('来源 Codex 轮次无效。')
    }
    const fingerprint = digest([workspaceId, host.id, host.alias, projectId, cwd, agentId, sourceSessionId, sourceTurnId, sourceRootTurnId, !!dispatch, plan])
    const completed = completedPlan(workspaceId, requestId, fingerprint)
    if (completed) return completed
    const validated = parseWorkPlan(plan, delegationRoster({ workspaceId, hostId, projectId, agentId }), agentId)
    return createChatItems(validated, { workspaceId, projectId: project?.id, hostId, directory: cwd,
      sourceSessionId, sourceHostId: hostId, sourceDirectory: cwd, automationId, automationChain },
    { id: requestId, fingerprint, agentId, hostId, directory: cwd, sessionId: sourceSessionId, sourceTurnId, sourceRootTurnId }, dispatch === true)
  }

  function contextPrompt(workspaceId, selected, prompt) {
    const data = team.load()
    const setup = data.workspaces.find(({ id }) => id === workspaceId)?.context
    const { agent, squad } = selected ?? {}
    const roles = squad && data.agents.filter(({ id }) => squad.agentIds.includes(id))
      .map((entry) => [entry.name, squad.memberRoles?.[entry.id] || entry.role, entry.description, entry.skills?.map((skill) => skill.name).join('、')].filter(Boolean).join(' · ')).join('\n')
    return [
      setup && '工作区背景\n' + setup,
      agent?.instructions && '智能体指令\n' + agent.instructions,
      squad?.instructions && '小队指令\n' + squad.instructions,
      roles && '小队角色\n' + roles,
      prompt,
    ].filter(Boolean).join('\n\n')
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

  function acceptSquadPlan(item, attempt, result) {
    const { squadId, agentId: leadId, hostId, directory } = attempt
    const { squad } = lookupAgent(leadId, squadId)
    if (item.assignee?.kind !== 'squad' || item.assignee.id !== squadId || squad.leadId !== leadId) {
      throw new Error('规划期间小队或负责人已更换，请重新派发。')
    }
    const requestId = 'squad-' + digest([item.id, squadId])
    const fingerprint = digest([requestId, item.workspaceId])
    const sessionId = result.sessionId || item.sessionId
    let created = completedPlan(item.workspaceId, requestId, fingerprint)
    if (!created) {
      const plan = memberPlan(result.output, squadMembers(item, squad, hostId), leadId)
      created = savePlan(plan, {
        workspaceId: item.workspaceId, projectId: item.projectId, parentId: item.id, hostId, directory,
        sourceSessionId: sessionId, sourceHostId: hostId, sourceDirectory: directory,
        isolate: item.isolate, automationChain: item.automationChain,
      }, { id: requestId, fingerprint, squadId, agentId: leadId, hostId, directory, sessionId,
        sourceTurnId: result.turnId || attempt.turnId, sourceRootTurnId: item.planRequest?.sourceRootTurnId || item.planRequest?.sourceTurnId }, true)
    }
    const members = created.items.map((card) => card.id)
    work.save({ id: item.id, status: 'queued', runId: undefined, tracking: undefined,
      retryAfter: undefined, retryAttemptId: undefined, retryNewSession: undefined, error: undefined,
      dependencies: [...new Set([...(item.dependencies || []), ...members])],
      squadCoordination: { squadId }, summary: created.summary,
      queueReason: '等待小队成员交付', attempts: updateAttempt(item, attempt.id, {
        status: 'succeeded', finishedAt: Date.now(), summary: created.summary,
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

  function workTool(item, selected, host, directory) {
    const squadId = selected?.squad?.id || item.squadOriginId || item.planRequest?.squadId
    const own = team.load().squads.find((entry) => entry.id === squadId)
    const scope = { workspaceId: item.workspaceId, projectId: item.projectId, hostId: host.id, directory }
    return {
      schema: { type: 'object', properties: {
        action: { type: 'string', enum: ['list', 'read', 'consult', 'relay', 'comment', 'deliver', 'remember'] },
        query: { type: 'string' }, cardId: { type: 'string' }, agentId: { type: 'string' }, squadId: { type: 'string' },
        body: { type: 'string' }, file: { type: 'object', properties: { path: { type: 'string' }, label: { type: 'string' } }, required: ['path'] },
      }, required: ['action'], additionalProperties: false },
      instructions: [
        '你正在执行 Pocket 任务 #' + item.number + '。cardId 可以省略以操作本卡。使用 list/read 查看卡片。可以用 comment 提交讨论、deliver登记产物、remember 记录已经确认的项目决定。',
        own && 'consult 可在此卡请本队成员给出意见（agentId）或邀请另一支小队的队长（squadId），body 写清问题。调用会等到意见返回。同队成员与职责：' +
          JSON.stringify(squadMembers(item, own, host.id)),
        '可邀请的小队：' + JSON.stringify(team.load().squads.filter((entry) => entry.workspaceId === item.workspaceId && entry.id !== squadId).map(({ id, name }) => ({ id, name }))),
        own?.directHandoff && '启用 relay 后，可指定同队成员 agentId 和交接说明 body。先完成本轮报告，随后 Pocket 将在本卡自动续跑。',
      ].filter(Boolean).join('\n\n'),
      async handle(request, event) {
        const current = work.get(item.id)
        const attempt = current?.attempts?.find((entry) => entry.id === current.runId)
        if (!current || current.status !== 'running' || attempt?.sessionId !== event.sessionId || attempt?.turnId && attempt.turnId !== event.turnId) {
          throw new Error('当前执行轮次已结束。')
        }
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
          work.save({ id: item.id, nextRelay: { runId: current.runId, agentId: request.agentId, note: String(request.body || '').slice(0, 12000) } }, true)
          return { queuedAfterRun: true, agent: target.name, returnedToLead: limited }
        }
        if (!['list', 'read', 'remember'].includes(request.action) && request.cardId && request.cardId !== item.id) throw new Error('执行会话只能修改本卡。')
        return boardAction(scope, { ...request, cardId: request.cardId || item.id }, event, item)
      },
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
    const report = planned && result.status === 'succeeded' && parseWorkerResult(result.output)
    const checks = report?.checks?.map(({ criterion, evidence, passed }) => '- ' + (passed ? '通过' : '待解决') + ' · ' + criterion + ' · ' + evidence)
    const summary = (report ? [report.summary, checks.length && '### 核验记录\n\n' + checks.join('\n')].filter(Boolean).join('\n\n')
      : typeof result.output === 'string' ? result.output : '').trim().slice(0, 32000)
    const blocked = report && (report.outcome === 'blocked' || report.checks.some((check) => !check.passed))
    const review = synthesis || item.reviewRequired || (planned ? !report || item.acceptance && !checks.length : item.acceptance)
    const status = remoteStatus || (result.status === 'succeeded' ? (blocked ? 'blocked' : review ? 'review' : 'done')
      : result.status === 'canceled' ? 'canceled' : 'failed')
    const error = result.status === 'succeeded' ? result.error : result.error || 'Codex 执行未完成。'
    const relay = item.nextRelay?.runId === item.runId && item.nextRelay
    const saved = work.save({ id: item.id, status, error, tracking: undefined, queueReason: undefined, nextRelay: undefined,
      ...(remoteStatus ? { remoteBoard: undefined } : {}),
      ...(summary ? { summary } : {}),
      ...(report?.deliverables?.length ? { deliverables: mergeReportedFiles(item, attempt, report.deliverables) } : {}),
      attempts: updateAttempt(item, item.runId, { status: result.status, error, finishedAt: Date.now(),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.turnId ? { turnId: result.turnId } : {}), ...(summary ? { summary } : {}) }),
    }, true)
    if (!remoteStatus && result.status !== 'canceled' && (relay || result.status === 'failed' && item.handoffs?.at(-1)?.direct)) {
      const squad = team.load().squads.find((entry) => entry.id === (item.squadOriginId || item.planRequest?.squadId))
      const recipient = result.status === 'failed' ? squad?.leadId : relay?.agentId
      if (recipient && recipient !== saved.assignee?.id) {
        try { handoffDirect({ id: saved.id, agentId: recipient, note: result.status === 'failed' ? error : relay?.note }) }
        catch (cause) { work.save({ id: saved.id, error: [error, cause.message].filter(Boolean).join(' / ') }, true) }
      }
    }
    return result
  }

  function execute({ host, prompt, directory, sessionId, model, effort, tier, skills, images, instructions, outputSchema, planning, agent, squadId, squadPhase, workDelegation, workScope,
    workId, projectId, directoryKey, chat, title, titleText, parentTurnId, rootTurnId, automationId, automationChain, dispatchRequestedAt, retryAttemptId, replaceMissingWorkThread }) {
    let ready
    const opened = new Promise((resolve) => { ready = resolve })
    const startedAt = Date.now()
    const record = (id, update) => {
      if (agent) team.recordRun({ id, workspaceId: agent.workspaceId, agentId: agent.id, environmentRevision: agent.environmentRevision, squadId, workId, hostId: host.id,
        directory, projectId, title: title || work.get(workId)?.title, startedAt, ...(chat ? { chat: true } : {}), ...update })
    }
    const priorEnvironment = agent && sessionId && team.load().runs.find((entry) => entry.agentId === agent.id && entry.hostId === host.id &&
      entry.sessionId === sessionId)?.environmentRevision
    const forkEnvironment = !!(agent && sessionId && priorEnvironment !== agent.environmentRevision)
    const run = codex.startRun({
      host: host.alias || undefined, cwd: directory, prompt, sessionId, model, effort, tier, skills, images, instructions, outputSchema, planning,
      workDelegation, titleText, parentTurnId, rootTurnId, replaceMissingWorkThread, environment: agent?.environment, forkEnvironment,
    }, (event) => {
      if (!event.sessionId || (event.type !== 'thread' && (event.type !== 'status' || event.status !== 'running' || !event.turnId))) return
      if (workId) {
        const item = work.get(workId)
        if (workRunOwnsCard(item, event.runId)) work.save({ id: workId, sessionId: event.sessionId, sessionHostId: host.id,
          attempts: updateAttempt(item, event.runId, { sessionId: event.sessionId,
            directory: event.thread?.cwd || event.cwd || directory, ...(event.turnId ? { turnId: event.turnId } : {}),
            ...(event.continuity ? { continuity: event.continuity } : {}) }),
        }, true)
      }
      record(event.runId, { status: 'running', sessionId: event.sessionId, ...(event.turnId ? { turnId: event.turnId } : {}) })
      ready({ id: event.runId, sessionId: event.sessionId, hostId: host.id, directory })
    })
    try {
      if (workId) work.save({
        id: workId, status: 'running', runId: run.id, startedAt, automationId, automationChain,
        error: undefined, tracking: undefined, queueReason: undefined, retryNewSession: undefined,
        retryAttemptId: undefined,
        sessionId, sessionHostId: sessionId ? host.id : undefined,
        attempts: updateAttempt(work.get(workId), run.id, { status: 'running', agentId: agent?.id, ...(squadId ? { squadId, squadPhase } : {}), startedAt, sessionId, workScope,
          hostId: host.id, directory, directoryKey, prompt, instructions, model, effort, tier, skills }),
      }, true)
    } catch (error) {
      void codex.cancelRun(run.id).catch(() => {})
      throw error
    }

    const completion = run.completion.catch((error) => ({ status: 'failed', error: error.message })).then((result) => {
      const now = Date.now()
      const item = workId && work.get(workId)
      if (workRunOwnsCard(item, run.id)) {
        const updated = result.sessionId && item.sessionId !== result.sessionId
          ? work.save({ id: workId, sessionId: result.sessionId, sessionHostId: host.id,
              attempts: updateAttempt(item, run.id, { sessionId: result.sessionId }) }, true) : item
        if (result.connectionLost && updated.sessionId) {
          work.save({ id: workId, tracking: 'reconnecting', error: result.turnId ? result.error : '已失去连接，提交结果待核对。',
            attempts: updateAttempt(updated, run.id, { ...(result.turnId ? { turnId: result.turnId } : {}), sessionId: updated.sessionId,
              ...(result.usage ? { usage: result.usage } : {}) }),
          }, true)
        } else if (['POCKET_SESSION_BUSY', 'POCKET_OFFLINE_BEFORE_SUBMISSION'].includes(result.code) && dispatchRequestedAt) {
          work.save({ id: workId, status: 'queued', runId: undefined, retryAttemptId,
            queueReason: result.code === 'POCKET_SESSION_BUSY' ? '等待原会话空闲' : hostOffline, dispatchRequestedAt,
            retryAfter: Date.now() + 12_000,
            attempts: (updated.attempts || []).filter((attempt) => attempt.id !== run.id),
          }, true)
        } else result = finishWork(updated, result)
      } else if (item?.attempts?.some((attempt) => attempt.id === run.id && attempt.status === 'running')) {
        work.save({ id: item.id, attempts: updateAttempt(item, run.id, {
          status: result.connectionLost ? 'interrupted' : result.status, finishedAt: now, error: result.error,
          ...(result.sessionId ? { sessionId: result.sessionId } : {}), ...(result.turnId ? { turnId: result.turnId } : {}),
          ...(result.usage ? { usage: result.usage } : {}), ...(result.output ? { summary: String(result.output).slice(0, 32000) } : {}),
        }) }, true)
      }
      const error = result.status === 'succeeded' ? undefined : result.error || 'Codex 执行未完成。'
      if (!dispatchRequestedAt || !['POCKET_OFFLINE_BEFORE_SUBMISSION', 'POCKET_SESSION_BUSY'].includes(result.code)) {
        record(run.id, { finishedAt: now, status: result.connectionLost ? 'interrupted' : result.status,
          error, sessionId: result.sessionId || sessionId, ...(result.turnId ? { turnId: result.turnId } : {}),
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
      model: agent.model, effort: agent.effort, tier: agent.tier, skills: agent.skills, projectId: project?.id,
      agent, prompt: instruction, instructions: contextPrompt(agent.workspaceId, selected, ''),
    })
  }

  function launchAgentChat({ agentId, prompt, sessionId, cwd, model, effort, tier, images, skills, workDelegation } = {}) {
    const selected = lookupAgent(agentId)
    const { agent } = selected
    const host = hostById(agent.hostId)
    const project = team.load().projects.find(({ id }) => id === agent.projectId)
    const instructions = contextPrompt(agent.workspaceId, selected, [agent.name, agent.role].filter(Boolean).join(' · '))
    return execute({ host, agent, prompt, sessionId, chat: true, directory: cwd || agent.directory || project?.directory || host.cwd,
      projectId: project?.id, images, skills: skills ?? agent.skills,
      model: model ?? (!sessionId ? agent.model : undefined), effort: effort ?? (!sessionId ? agent.effort : undefined),
      tier: tier ?? (!sessionId ? agent.tier : undefined), instructions, workDelegation })
  }

  async function planWork(options = {}) {
    const { workspaceId, agentId, projectId, hostId, parentId, source, dispatch = false, requestId = randomUUID() } = options
    const requested = typeof options.prompt === 'string' && options.prompt.trim()
    if (!requested || requested.length > 24000) throw new Error('请输入 24,000 字符以内的任务目标。')
    validatePlanKey(requestId)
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
    const directory = validateDirectory(host, options.directory || (parent?.hostId === host.id && parent.directory) || projectDirectory ||
      (agent.hostId === host.id && agent.directory) || host.cwd)
    const scope = digest([workspaceId, agentId, project?.id, host.id, host.alias, directory])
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

    const preceding = plannerTurns.get(scope)
    const task = (async () => {
      await preceding?.catch(() => {})
      const available = delegationRoster({ workspaceId, agentId, projectId: project?.id, hostId: host.id })
      const sameDirectory = (value) => typeof value === 'string' && (host.alias ? path.posix : path).normalize(value).replace(/[\\/]+$/, '') === directory.replace(/[\\/]+$/, '')
      const legacyRun = team.load().runs.find((run) => run.workspaceId === workspaceId && run.agentId === agentId && run.projectId === project?.id
        && run.hostId === host.id && run.status === 'succeeded' && run.sessionId && !run.chat && !run.workId
        && run.title?.startsWith('规划 · ') && sameDirectory(run.directory))
      const previous = team.readPlanningSession(agentId, scope) || legacyRun?.sessionId
      let sourceContext
      let excerpt
      let sourceFields = {}
      if (source?.sessionId) {
        if (source.hostId !== host.id) sourceContext = 'different-host'
        else {
          try {
            const snapshot = await codex.readThread({ id: source.sessionId, host: host.alias || undefined, limit: 20 })
            if (snapshot.thread?.id !== source.sessionId) throw new Error('来源会话不一致。')
            excerpt = snapshot.messages.filter((message) => ['user', 'assistant'].includes(message.role) && message.text?.trim())
              .slice(-10).map((message) => (message.role === 'user' ? '用户' : 'Codex') + '\n' + message.text.trim().slice(0, 1100))
              .join('\n\n').slice(0, 10000)
            sourceContext = 'included'
            sourceFields = { sourceSessionId: source.sessionId, sourceHostId: host.id, sourceDirectory: snapshot.thread.cwd }
          } catch { sourceContext = 'unavailable' }
        }
      }
      const related = work.load().items.filter((item) => item.workspaceId === workspaceId &&
        (project ? item.projectId === project.id : parentId && (item.id === parentId || item.parentId === parentId))).slice(0, 12)
      const priorWork = related.map((item) => [item.title, item.status, item.summary?.slice(0, 800)].filter(Boolean).join(' · ')).join('\n')
      const roster = available.map((item) => [item.id, item.name, item.role, item.description].filter(Boolean).join(' · ')).join('\n')
      const prompt = [
        '为下面的用户目标拆分真实任务。只进行规划和必要的只读查阅，不修改项目文件，不执行任何计划中的任务，不要自行创建任务。Pocket 校验结果后会负责保存。',
        '仅返回结构化 JSON，含 title、summary、tasks。每项含 id、title、description、acceptance、dependencies、agentId、workerRole、reviewRequired、priority。最多 ' + maxTasks + ' 项。',
        '每张卡的说明要自足：目标、输入位置、范围、预期交付与需要继承的结论。验收写可核对的证据或复现步骤，尊重用户已有标准，缺少依据时勿虚构门槛或结果。',
        '用计划中的短 ID 表示前置依赖，尤其是会写同一产物或需要接收结果时。独立任务可并行。明确需要人工审核才把 reviewRequired 设为 true。',
        '根据名单的职责选择执行者。名单无合适人选时 agentId 为 null，workerRole 填该任务的具体执行角色。任务描述给执行者交付指令，规划者的固定提示只用于规划。',
        '用户点名把工作交给一个小队时，使用名单里的 squad: 标识作为 agentId，把完整目标交给这支小队的队长，由队长分工。',
        '实际工作目录\n' + directory,
        project && ['项目', project.name, project.goal, project.description].filter(Boolean).join('\n'),
        parent && ['父任务', parent.title, parent.description?.slice(0, 4000), parent.acceptance?.slice(0, 1500),
          parent.summary?.slice(0, 1800), publicDiscussion(parent, 2400)].filter(Boolean).join('\n'),
        roster && '同一执行环境可用的 Agent（ID · 名称 · 角色 · 说明）\n' + roster.slice(0, 10000),
        priorWork && '已存在的任务和已记录结论（供参考，避免重复）\n' + priorWork.slice(0, 12000),
        excerpt && '用户提供的来源聊天摘录（历史线索，当前目标优先）\n' + excerpt,
        '当前用户目标\n' + requested,
      ].filter(Boolean).join('\n\n')
      const instructions = '当前角色仅为任务规划。请严格遵守只读操作和结构化返回。\n\n' + contextPrompt(workspaceId, { agent }, '')
      const start = (sessionId) => execute({ host, directory, prompt, agent, projectId: project?.id, title: '任务规划', titleText: requested,
        sessionId, instructions, planning: true, outputSchema: planSchema, model: agent.model, effort: agent.effort, tier: agent.tier,
        skills: host.id === agent.hostId ? agent.skills : undefined }).completion
      let result = await start(previous)
      if (previous && result.status !== 'succeeded' && !result.turnId && !result.connectionLost &&
          (result.code === 'POCKET_THREAD_MISSING' || /(?:thread not loaded: [\w:-]+$|no rollout found|(?:thread|session).{0,100}(?: not found| is archived))/i.test(result.error || ''))) {
        result = await start(undefined)
      }
      if (result.status !== 'succeeded') throw new Error(result.error || 'Codex 未完成任务规划。')
      if (hostById(host.id).alias !== host.alias) throw new Error('规划期间 SSH 执行环境已更改，请重新规划。')
      if (result.sessionId) team.savePlanningSession(agentId, scope, result.sessionId)
      const plan = parseWorkPlan(result.output, available, agentId)
      const planningDirectory = result.cwd || directory
      return savePlan(plan, { workspaceId, projectId: project?.id, hostId: host.id, directory, parentId, ...sourceFields },
        { id: requestId, fingerprint, agentId, hostId: host.id, directory: planningDirectory, sessionId: result.sessionId, sourceContext }, dispatch === true)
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
    if (attempt.squadPhase === 'planning' && item.squadCoordination?.squadId === attempt.squadId) throw new Error('这轮分工已建立子卡，请在对应子卡上重试或返工。')
    if (attempt.squadId && (item.assignee?.id !== attempt.squadId || lookupAgent(undefined, attempt.squadId).agent.id !== attempt.agentId)) throw new Error('小队负责人已更换，请使用当前配置重新派发。')
    return work.retryAttempt(id, attemptId)
  }

  function hasLegacyPlannerAssignment(item) {
    return !!item.planRequest?.agentId && !item.planRequest.separateWorkers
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
    const source = !attempts.length && !item.retryNewSession && item.reuseSourceSession && item.sourceHostId === host.id && !item.isolate
      ? item.sourceSessionId : undefined
    const sessionId = retry ? retry.sessionId : legacyPlannerAssignment ? undefined : previous?.sessionId || source
    const last = attempts.filter((attempt) => attempt.workScope === workScope).at(-1)
    const continuity = !retry && last && (last.id !== previous?.id || !last.turnId || last.status === 'interrupted')
      ? (previous?.turnId ? '从轮次 ' + previous.turnId + ' 恢复。' : '新建会话。') +
        ' 上次执行 ' + (last.turnId || last.id) + ' 未确认完整继承，请从本卡简报重述目标和最新结果。'
      : undefined
    return { selected, project, host, directory, sessionId, workScope, retry, continuity }
  }

  function waitingOnPrerequisites(item) {
    return (item.dependencies || []).some((id) => {
      const status = work.getDependency(id)?.status
      return status !== 'done' && !(item.allowCanceledDependencies && status === 'canceled')
    })
  }

  function dispatchBlock(item) {
    const { host, sessionId, selected, project } = targetFor(item)
    if (remoteOwnsCard(item.id) || item.remoteBoard) return '任务由 SSH 常驻队列执行'
    if (remoteOwnsHost(host.id)) return '等待 SSH 常驻看板队列完成'
    if (waitingOnPrerequisites(item)) return selected?.squad && item.squadCoordination?.squadId === selected.squad.id
      ? '等待小队成员交付' : '等待前置任务完成'
    const agentId = selected?.agent.id
    const active = codex.activeRuns?.() || []
    const followed = work.load().items.filter((row) => row.id !== item.id && row.status === 'running' && row.tracking)
    if (sessionId && (active.some((run) => run.sessionId === sessionId && (run.host || '') === (host.alias || '')) ||
        followed.some((row) => row.sessionId === sessionId && row.sessionHostId === host.id))) {
      return '等待原会话空闲'
    }
    if (agentId && ([...workRunning.values()].some((run) => run.agentId === agentId) ||
        team.load().runs.some((run) => run.agentId === agentId && run.status === 'running') ||
        followed.some((row) => row.attempts?.find((attempt) => attempt.id === row.runId)?.agentId === agentId))) return '等待所选 Agent 空闲'
    if (host.maxConcurrent) {
      const ids = new Set(active.filter((run) => (run.host || '') === (host.alias || '')).map((run) => run.id))
      for (const [id, running] of workRunning) {
        if (running.hostId === host.id) ids.add(running.nativeId || id)
      }
      for (const row of followed) if (row.sessionHostId === host.id && row.runId) ids.add(row.runId)
      if (ids.size >= host.maxConcurrent) return '等待执行环境的并发名额'
    }
    if (project?.maxConcurrent) {
      const running = new Set(work.load().items.filter((row) => row.projectId === project.id && row.id !== item.id && row.status === 'running').map((row) => row.id))
      for (const [id, row] of workRunning) if (row.projectId === project.id && id !== item.id) running.add(id)
      if (running.size >= project.maxConcurrent) return '等待当前项目的并发名额'
    }
  }

  function briefingFor(item, selected, project, extraPrompt, continuity) {
    const teamData = team.load()
    const squad = selected?.squad || teamData.squads.find((entry) => entry.id === (item.squadOriginId || item.planRequest?.squadId))
    const role = selected ? [selected.agent.name, squad?.memberRoles?.[selected.agent.id] || selected.agent.role].filter(Boolean).join(' · ') : item.workerRole
    const squadBrief = !selected?.squad && squad?.instructions
    const related = (key) => {
      const task = key && work.getDependency(key)
      return task?.workspaceId === item.workspaceId ? task : undefined
    }
    const prompt = createWorkBriefing({ item, project, memory: project && projectMemory?.read(project), parent: related(item.parentId), extraPrompt,
      prerequisites: (item.dependencies || []).map(related).filter(Boolean), hosts: workspace.load().hosts, agents: teamData.agents })
    const workInstructions = contextPrompt(item.workspaceId, selected, [
      continuity && '续接提醒\n' + continuity,
      role && '当前执行角色\n' + role,
      squadBrief && '小队协作约定\n' + squadBrief,
      item.planRequest?.separateWorkers && '你负责本卡片的实际交付。先确认项目约定、输入与前置交付，完成适用的检查并记录证据。使用最终结构化报告给出实际结论。关键验收仍失败或无法继续时报告 blocked，说明阻塞和已尝试的恢复。任务完成时汇报改动或产物位置及可复核的结果。',
    ].filter(Boolean).join('\n\n'))
    return { prompt, instructions: workInstructions }
  }

  function planRemoteBoard({ workspaceId, ids }) {
    const candidates = new Map(ids.map((id) => [id, work.get(id)]))
    const cards = []
    const visiting = new Set()
    const prepared = new Set()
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
      if (!target.host.alias || target.host.alias === 'pocket-demo' || host && host.id !== target.host.id) throw new Error('每个 SSH 队列中的任务必须使用同一 Linux SSH 环境。')
      host = target.host
      if (remoteOwnsHost(host.id) || (codex.activeRuns?.() || []).some((entry) => entry.host === host.alias) ||
          [...workRunning.values()].some((entry) => entry.hostId === host.id) ||
          work.load().items.some((entry) => entry.status === 'running' && entry.sessionHostId === host.id)) throw new Error('请等待此 SSH 环境中的桌面运行结束。')
      if (target.selected?.squad && item.squadCoordination?.squadId !== target.selected.squad.id) {
        throw new Error('请先让队长生成成员卡，再交给 SSH 队列执行。')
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
      const context = briefingFor(item, target.selected, target.project, undefined, target.continuity)
      const agent = target.selected?.agent
      const coordination = target.selected?.squad && squadTurnFor(item, target.selected, [])
      const schema = coordination?.schema || (item.planRequest?.separateWorkers ? workerResultSchema : undefined)
      const skills = agent?.skills?.map((skill) => '按需读取 Skill ' + skill.name + '：' + skill.path).join('\n')
      cards.push({
        id, title: item.title, executionId: randomUUID(), directory, isolate: item.isolate, dependencies, prompt: context.prompt,
        instructions: [context.instructions, coordination?.directive, skills].filter(Boolean).join('\n\n'), acceptance: item.acceptance,
        environmentRevision: agent?.environmentRevision,
        schema, review: !!(coordination || item.reviewRequired || item.acceptance && !schema), agentId: agent?.id,
        squadId: target.selected?.squad?.id, squadPhase: coordination?.phase, workScope: target.workScope,
        model: agent?.model, effort: agent?.effort, tier: agent?.tier,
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
    if (result.status === 'queued') return
    const { directory, sessionId, turnId, startedAt, usage } = result
    const attempt = { agentId: card.agentId, squadId: card.squadId, squadPhase: card.squadPhase, directory: directory || card.directory,
      hostId: record.hostId, sessionId, turnId, startedAt: startedAt || result.finishedAt || record.createdAt,
      status: 'running', workScope: card.workScope, prompt: card.prompt, instructions: card.instructions, usage,
      model: card.model, effort: card.effort, tier: card.tier }
    if (result.status === 'running' && existing?.sessionId === sessionId && existing?.directory === attempt.directory && item.status === 'running') return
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
      sessionId, turnId, usage, output: result.output, error: result.error,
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

  function previewWork({ id, agentId, squadId } = {}) {
    const item = work.get(id)
    if (!item) throw new Error('任务已移除。')
    const project = team.load().projects.find((entry) => entry.id === item.projectId)
    if (!agentId && !squadId) {
      const { selected, continuity, retry, host } = targetFor(item)
      if (retry) return { prompt: retry.prompt, instructions: retry.instructions }
      const result = briefingFor(item, selected, project, undefined, continuity)
      const coordination = selected?.squad && squadTurnFor(item, selected, squadMembers(item, selected.squad, host.id))
      return { ...result, instructions: [result.instructions, coordination?.directive].filter(Boolean).join('\n\n') }
    }
    const selected = lookupAgent(agentId, squadId)
    if (selected.agent.workspaceId !== item.workspaceId) throw new Error('接收人不属于当前工作区。')
    const result = briefingFor(item, selected, project)
    const host = hostById(item.hostId || selected.agent.hostId)
    const coordination = selected.squad && squadTurnFor(item, selected, squadMembers(item, selected.squad, host.id))
    return { ...result, instructions: [result.instructions, coordination?.directive].filter(Boolean).join('\n\n') }
  }

  function handoffDirect({ id, agentId, note } = {}) {
    const item = work.get(id)
    if (!item || item.status === 'running' || item.remoteBoard || item.assignee?.kind !== 'agent') throw new Error('成员卡完成当前运行后才能接力。')
    const data = team.load()
    const squadId = item.squadOriginId || item.planRequest?.squadId || (item.assignee?.kind === 'squad' ? item.assignee.id : undefined)
    const squad = data.squads.find((entry) => entry.id === squadId && entry.workspaceId === item.workspaceId)
    const from = item.assignee?.kind === 'squad' ? squad?.leadId : item.assignee?.id
    const { target, limited } = nextHandoff(item, squad, from, agentId, data.agents)
    if (target.hostId !== (item.hostId || target.hostId) || (target.projectId && target.projectId !== item.projectId)) throw new Error('接手智能体与此任务的项目或执行环境不同。')
    return work.save({ id, squadOriginId: squad.id, status: 'queued', assignee: { kind: 'agent', id: target.id },
      sessionId: undefined, sessionHostId: undefined, runId: undefined, retryAttemptId: undefined, reuseSourceSession: false,
      tracking: undefined, queueReason: undefined, error: undefined,
      handoffs: [...(item.handoffs || []), { direct: true, agentId: target.id, agentName: target.name, fromAgentId: from, at: Date.now(),
        sessionId: item.sessionId, hostId: item.sessionHostId, summary: item.summary, note: limited ? '达到接力上限，交还队长。' : String(note || '').slice(0, 12000) }],
    }, true, true)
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
    if ((item.consultations || []).some((entry) => entry.agentId === agent.id && ['running', 'succeeded'].includes(entry.status) && (squadId ? entry.squadId === squadId : entry.note === message))) {
      throw new Error('此卡已有相同接收人的会诊记录。')
    }
    const host = hostById(agent.hostId)
    const project = data.projects.find((entry) => entry.id === item.projectId)
    const directory = agent.directory || host.cwd
    const entry = { id: randomUUID(), agentId: agent.id, agentName: agent.name, squadId: squad?.id, note: message, status: 'running', at: Date.now(), hostId: host.id, directory }
    recordConsultation(work, id, entry)
    try {
      const { prompt, instructions } = briefingFor(item, { agent, squad }, project)
      const run = execute({ host, directory, agent, squadId, model: agent.model, effort: agent.effort, tier: agent.tier, skills: agent.skills, projectId: project?.id, titleText: '会诊 · ' + item.title,
        prompt: prompt + '\n\n咨询问题\n' + message,
        instructions: instructions + '\n\n你是本卡的咨询方。只给出意见、证据及风险，不交付代码、不改任务归属或状态。', planning: true })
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
    const { selected, project, host, directory, sessionId, workScope, retry, continuity } = targetFor(item)
    const { prompt, instructions: workInstructions } = briefingFor(item, selected, project, extraPrompt, continuity)
    const execution = { hostId: host.id, agentId: selected?.agent.id, projectId: project?.id }
    workRunning.set(id, execution)
    function release() {
      if (workRunning.get(id) === execution) workRunning.delete(id)
      onAvailable()
    }
    function start(cwd) {
      const profile = retry || selected?.agent
      const coordination = selected?.squad && squadTurnFor(item, selected, squadMembers(item, selected.squad, host.id))
      const sourceTurnId = !sessionId && !retry && item.planRequest?.sourceTurnId || undefined
      const run = execute({ host, directory: cwd, workId: id, workScope, agent: selected?.agent, squadId: selected?.squad?.id,
        workDelegation: workTool(item, selected, host, cwd),
        automationId: automationId || item.automationId, automationChain: automationChain || item.automationChain,
        projectId: project?.id, directoryKey: execution.directoryKey, titleText: item.title,
        sessionId, replaceMissingWorkThread: !!sessionId && !retry && !!item.attempts?.length,
        dispatchRequestedAt: item.dispatchRequestedAt, retryAttemptId: item.retryAttemptId,
        parentTurnId: sourceTurnId, rootTurnId: sourceTurnId && (item.planRequest.sourceRootTurnId || sourceTurnId),
        model: profile?.model, effort: profile?.effort, tier: profile?.tier, skills: profile?.skills,
        instructions: retry ? retry.instructions : [workInstructions, coordination?.directive].filter(Boolean).join('\n\n'),
        planning: !!coordination, squadPhase: coordination?.phase,
        outputSchema: coordination?.schema || (item.planRequest?.separateWorkers ? workerResultSchema : undefined),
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
      if (targetFor(current).workScope !== workScope || waitingOnPrerequisites(current) ||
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
    if (item.remoteBoard || remoteOwnsCard(id)) throw new Error('请通过 SSH 看板队列撤回任务。')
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

  async function refreshTracking() {
    if (refreshing || !codex.inspectExecution) return
    const candidates = work.load().items.filter((item) => item.tracking && !item.remoteBoard && item.status === 'running' && item.sessionId)
    if (!candidates.length) return
    refreshing = true
    try {
      await Promise.allSettled(candidates.map(async (item) => {
        const attempt = item.attempts?.find((entry) => entry.id === item.runId)
        const host = hostById(item.sessionHostId || item.hostId || 'local')
        let result = await codex.inspectExecution({ id: item.sessionId, host: host.alias || undefined, turnId: attempt?.turnId, executionId: item.runId })
          .catch(() => ({ status: 'offline' }))
        const current = work.get(item.id)
        if (!workRunOwnsCard(current, item.runId) || !current.tracking) return
        if (['succeeded', 'canceled', 'failed'].includes(result.status)) {
          result = finishWork(current, result)
          if (attempt?.agentId && team.load().runs.some((run) => run.id === item.runId)) {
            team.recordRun({ id: item.runId, status: result.status, finishedAt: Date.now(), error: result.error,
              ...(result.usage ? { usage: result.usage } : {}) })
          }
        } else if (result.status === 'running' && (current.error || current.tracking !== 'monitoring' || attempt?.turnId !== result.turnId)) {
          work.save({ id: item.id, error: undefined, tracking: 'monitoring',
            ...(result.turnId ? { attempts: updateAttempt(current, item.runId, { turnId: result.turnId }) } : {}) }, true)
        } else if (result.status === 'offline' && current.tracking !== 'reconnecting') {
          work.save({ id: item.id, tracking: 'reconnecting' }, true)
        }
      }))
    } finally { refreshing = false }
  }

  async function launchAutomation(action, context) {
    const rule = context.automation
    const workspaceId = rule?.workspaceId || 'personal'
    const payload = context.event?.webhookPayload
    const payloadContext = payload === undefined ? '' : '触发 Webhook 数据（供参考）：\n' + JSON.stringify(payload)
    const triggerContext = typeof context.event?.instructions === 'string' ? context.event.instructions : ''
    const extra = [triggerContext, payloadContext].filter(Boolean).join('\n\n')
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
        agent, squadId: squad.id, model: agent.model, effort: agent.effort, tier: agent.tier, skills: agent.skills,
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
      prompt: contextPrompt(workspaceId, null, prompt) }))
  }

  return { launchAgent, launchAgentChat, planWork, delegationRoster, delegateFromChat, boardAction,
    launchWork, launchAutomation, dispatchBlock, stopWork, refreshTracking, retryAttempt, previewWork, consultWork, steerWork, handoffDirect, manageWorktree, planRemoteBoard, applyRemoteBoard }
}

module.exports = { createTeamExecution }
