const { realpath } = require('node:fs/promises')
const { createHash, randomUUID } = require('node:crypto')
const path = require('node:path')
const { runSshScript } = require('../runtime/codex-transport.cjs')
const { connectionFailure } = require('../runtime/codex-extras.cjs')
const { maxTasks, planSchema, parseWorkPlan, plannedDrafts, workerResultSchema, parseWorkerResult } = require('./work-planning.cjs')

const directoryBusy = '等待同一工作目录空闲'
const hostOffline = '等待 SSH 执行环境恢复'

function createTeamExecution({ codex, team, work, workspace, prepareWorktree, onAvailable = () => {} }) {
  const workRunning = new Map()
  const plansRunning = new Map()
  const plannerTurns = new Map()
  let refreshing = false

  function lookupAgent(agentId, squadId) {
    const data = team.load()
    const squad = squadId && data.squads.find(({ id }) => id === squadId)
    const agent = data.agents.find(({ id }) => id === (squad?.leadId || agentId))
    if (!agent || (squadId && !squad)) throw new Error('找不到可运行的智能体。')
    return { agent, squad }
  }

  function hostById(hostId) {
    const host = workspace.load().hosts.find(({ id }) => id === hostId)
    if (!host) throw new Error('执行环境已移除。')
    return host
  }

  function delegationRoster({ workspaceId, hostId, projectId, agentId }) {
    return team.load().agents.filter((agent) => agent.workspaceId === workspaceId && agent.hostId === hostId
      && agent.id !== agentId && (!agent.projectId || agent.projectId === projectId))
      .map(({ id, name, role, description }) => ({ id, name, role, description }))
  }

  function validatePlanKey(requestId) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(requestId)) throw new Error('任务计划请求标识无效。')
  }

  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

  function completedPlan(workspaceId, requestId, fingerprint) {
    const items = work.load().items.filter((item) => item.workspaceId === workspaceId && item.planRequest?.id === requestId)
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

  function delegateFromChat({ workspaceId, projectId, hostId, directory, agentId, sourceSessionId, sourceTurnId, sourceRootTurnId,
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
    return savePlan(validated, { workspaceId, projectId: project?.id, hostId, directory: cwd,
      sourceSessionId, sourceHostId: hostId, sourceDirectory: cwd },
    { id: requestId, fingerprint, agentId, hostId, directory: cwd, sessionId: sourceSessionId, sourceTurnId, sourceRootTurnId }, dispatch === true)
  }

  function contextPrompt(workspaceId, selected, prompt) {
    const data = team.load()
    const setup = data.workspaces.find(({ id }) => id === workspaceId)?.context
    const { agent, squad } = selected ?? {}
    const roles = squad && data.agents.filter(({ id }) => squad.agentIds.includes(id))
      .map((entry) => [entry.name, entry.role, entry.description].filter(Boolean).join(' · ')).join('\n')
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

  function finishWork(item, result) {
    const planned = item.planRequest?.separateWorkers
    const report = planned && result.status === 'succeeded' && parseWorkerResult(result.output)
    const checks = report?.checks?.map(({ criterion, evidence, passed }) => '- ' + (passed ? '通过' : '待解决') + ' · ' + criterion + ' · ' + evidence)
    const summary = (report ? [report.summary, checks.length && '### 核验记录\n\n' + checks.join('\n')].filter(Boolean).join('\n\n')
      : typeof result.output === 'string' ? result.output : '').trim().slice(0, 32000)
    const blocked = report && (report.outcome === 'blocked' || report.checks.some((check) => !check.passed))
    const review = item.reviewRequired || (planned ? !report || item.acceptance && !checks.length : item.acceptance)
    const status = result.status === 'succeeded' ? (blocked ? 'blocked' : review ? 'review' : 'done')
      : result.status === 'canceled' ? 'canceled' : 'failed'
    const error = result.status === 'succeeded' ? undefined : result.error || 'Codex 执行未完成。'
    work.save({ id: item.id, status, error, tracking: undefined, queueReason: undefined,
      ...(summary ? { summary } : {}),
      attempts: updateAttempt(item, item.runId, { status: result.status, error, finishedAt: Date.now(),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.turnId ? { turnId: result.turnId } : {}), ...(summary ? { summary } : {}) }),
    }, true)
  }

  function execute({ host, prompt, directory, sessionId, model, effort, tier, skills, images, instructions, outputSchema, planning, agent, squadId, workDelegation,
    workId, projectId, directoryKey, chat, title, titleText, parentTurnId, rootTurnId, automationId, automationChain, dispatchRequestedAt, retryAttemptId }) {
    let ready
    const opened = new Promise((resolve) => { ready = resolve })
    const startedAt = Date.now()
    const record = (id, update) => {
      if (agent) team.recordRun({ id, workspaceId: agent.workspaceId, agentId: agent.id, squadId, workId, hostId: host.id,
        directory, projectId, title: title || work.get(workId)?.title, startedAt, ...(chat ? { chat: true } : {}), ...update })
    }
    const run = codex.startRun({
      host: host.alias || undefined, cwd: directory, prompt, sessionId, model, effort, tier, skills, images, instructions, outputSchema, planning,
      workDelegation, titleText, parentTurnId, rootTurnId,
    }, (event) => {
      if (!event.sessionId || (event.type !== 'thread' && (event.type !== 'status' || event.status !== 'running' || !event.turnId))) return
      if (workId) {
        const item = work.get(workId)
        if (item?.runId === event.runId) work.save({ id: workId, sessionId: event.sessionId, sessionHostId: host.id,
          attempts: updateAttempt(item, event.runId, { sessionId: event.sessionId,
            directory: event.thread?.cwd || event.cwd || directory, ...(event.turnId ? { turnId: event.turnId } : {}) }),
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
        attempts: updateAttempt(work.get(workId), run.id, { status: 'running', agentId: agent?.id, startedAt, sessionId,
          hostId: host.id, directory, directoryKey, prompt, instructions, model, effort, tier, skills }),
      }, true)
    } catch (error) {
      void codex.cancelRun(run.id).catch(() => {})
      throw error
    }

    const completion = run.completion.catch((error) => ({ status: 'failed', error: error.message })).then((result) => {
      const now = Date.now()
      const error = result.status === 'succeeded' ? undefined : result.error || 'Codex 执行未完成。'
      const item = workId && work.get(workId)
      if (item?.runId === run.id) {
        const updated = result.sessionId && item.sessionId !== result.sessionId
          ? work.save({ id: workId, sessionId: result.sessionId, sessionHostId: host.id }, true) : item
        if (result.connectionLost && updated.sessionId) {
          work.save({ id: workId, tracking: 'reconnecting', error: result.turnId ? error : '已失去连接，提交结果待核对。',
            attempts: updateAttempt(updated, run.id, { ...(result.turnId ? { turnId: result.turnId } : {}), sessionId: updated.sessionId,
              ...(result.usage ? { usage: result.usage } : {}) }),
          }, true)
        } else if (['POCKET_SESSION_BUSY', 'POCKET_OFFLINE_BEFORE_SUBMISSION'].includes(result.code) && dispatchRequestedAt) {
          work.save({ id: workId, status: 'queued', runId: undefined, retryAttemptId,
            queueReason: result.code === 'POCKET_SESSION_BUSY' ? '等待原会话空闲' : hostOffline, dispatchRequestedAt,
            retryAfter: Date.now() + 12_000,
            attempts: (updated.attempts || []).filter((attempt) => attempt.id !== run.id),
          }, true)
        } else finishWork(updated, result)
      }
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
    return execute({
      host, directory: directory || agent.directory || project?.directory || host.cwd, sessionId,
      model: agent.model, effort: agent.effort, tier: agent.tier, skills: agent.skills, projectId: project?.id,
      agent, squadId, prompt: contextPrompt(agent.workspaceId, selected, instruction),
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
        '实际工作目录\n' + directory,
        project && ['项目', project.name, project.goal, project.description].filter(Boolean).join('\n'),
        parent && ['父任务', parent.title, parent.description, parent.acceptance, parent.summary].filter(Boolean).join('\n').slice(0, 10000),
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
    const attempt = work.get(id)?.attempts?.find((item) => item.id === attemptId)
    if (!attempt?.prompt || !attempt.hostId || !attempt.directory) throw new Error('该历史执行缺少原始参数，不能精确重试。')
    return work.retryAttempt(id, attemptId)
  }

  function hasLegacyPlannerAssignment(item) {
    return !!item.planRequest?.agentId && !item.planRequest.separateWorkers
      && item.assignee?.kind === 'agent' && item.assignee.id === item.planRequest.agentId
  }

  function targetFor(item) {
    const project = team.load().projects.find(({ id }) => id === item.projectId)
    const legacyPlannerAssignment = hasLegacyPlannerAssignment(item)
    const retry = !legacyPlannerAssignment && item.retryAttemptId && item.attempts?.find((attempt) => attempt.id === item.retryAttemptId)
    const assignee = legacyPlannerAssignment ? undefined : retry ? retry.agentId && { kind: 'agent', id: retry.agentId }
      : item.assignee || (!item.planRequest && project?.defaultAgentId ? { kind: 'agent', id: project.defaultAgentId } : undefined)
    const selected = assignee?.kind === 'agent' ? lookupAgent(assignee.id)
      : assignee?.kind === 'squad' ? lookupAgent(undefined, assignee.id)
        : null
    const host = hostById(retry?.hostId || item.hostId || project?.hostId || selected?.agent.hostId || 'local')
    const directory = retry?.directory || item.directory || project?.directory || selected?.agent.directory || host.cwd
    const sessionId = retry ? retry.sessionId : item.retryNewSession || legacyPlannerAssignment ? undefined : item.sessionHostId === host.id && item.sessionId
      ? item.sessionId : item.reuseSourceSession && item.sourceHostId === host.id && !item.isolate ? item.sourceSessionId : undefined
    return { selected, project, host, directory, sessionId, retry }
  }

  function dispatchBlock(item) {
    const { host, sessionId, selected, project } = targetFor(item)
    if ((item.dependencies || []).some((id) => {
      const status = work.get(id)?.status
      return status !== 'done' && !(item.allowCanceledDependencies && status === 'canceled')
    })) return '等待前置任务完成'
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

  function launchWork(id, extraPrompt, automationId, automationChain) {
    let item = work.get(id)
    if (!item) throw new Error('任务已移除。')
    if (workRunning.has(id) || (item.status === 'running' && item.runId)) throw new Error('此任务正在运行。')
    const blocked = dispatchBlock(item)
    if (blocked) throw new Error(blocked)
    if (hasLegacyPlannerAssignment(item)) item = work.save({ id, assignee: undefined, workerRole: '执行 Agent',
      sessionId: undefined, sessionHostId: undefined, reuseSourceSession: undefined, retryAttemptId: undefined }, true)
    const { selected, project, host, directory, sessionId, retry } = targetFor(item)
    const title = item.description.startsWith(item.title.replace(/…$/, '')) ? '' : item.title
    const handoff = item.retryNewSession && item.handoffs?.at(-1)
    const knownHosts = workspace.load().hosts
    const hostLabel = (id) => {
      const profile = knownHosts.find((entry) => entry.id === id)
      return profile?.alias || profile?.name || id
    }
    const sessionLink = (sessionId, hostId, directory) => sessionId && [
      'Codex 会话 ' + sessionId, hostId && '环境 ' + hostLabel(hostId), directory && '目录 ' + directory,
    ].filter(Boolean).join(' · ')
    const files = (task) => (task.deliverables || []).map((entry) => {
      const origin = entry.hostId || task.sessionHostId || task.hostId
      return [entry.label, entry.path, origin && '环境 ' + hostLabel(origin),
        (entry.directory || task.directory) && '目录 ' + (entry.directory || task.directory)].filter(Boolean).join(' · ')
    }).join('\n')
    const upstream = (item.dependencies || []).map((key) => work.get(key)).filter(Boolean)
      .map((task) => [`### ${task.title}`, task.status === 'canceled' ? '已取消。' : task.summary || '已完成。',
        sessionLink(task.sessionId, task.sessionHostId || task.hostId, task.directory), files(task)].filter(Boolean).join('\n'))
      .join('\n\n').slice(0, 36000)
    const origin = sessionLink(item.sourceSessionId, item.sourceHostId, item.sourceDirectory)
    const planned = item.planRequest?.sessionId && sessionLink(item.planRequest.sessionId, item.planRequest.hostId, item.planRequest.directory)
    const handoffSource = handoff && sessionLink(handoff.sessionId, handoff.hostId)
    const role = selected ? [selected.agent.name, selected.agent.role].filter(Boolean).join(' · ') : item.workerRole
    const attachedFiles = files(item)
    const prompt = [title, item.description, item.acceptance && '验收要求\n' + item.acceptance,
      project?.description && '项目说明\n' + project.description, project?.goal && '项目目标\n' + project.goal,
      item.planRequest?.summary && '整体目标与分工\n' + item.planRequest.summary,
      origin && '原始会话\n' + origin, planned && planned !== origin && '规划会话\n' + planned,
      item.stageHandoff?.instructions && '阶段交接\n' + item.stageHandoff.instructions,
      attachedFiles && '资料与交付文件\n' + attachedFiles,
      handoff && ['交接', handoff.note, handoff.summary, handoffSource].filter(Boolean).join('\n\n'),
      upstream && '前置任务交付\n' + upstream, extraPrompt || item.dispatchPrompt].filter(Boolean).join('\n\n')
    const workInstructions = contextPrompt(item.workspaceId, selected, [
      role && '当前执行角色\n' + role,
      item.planRequest?.separateWorkers && '你负责本卡片的实际交付。先确认项目约定、输入与前置交付，完成适用的检查并记录证据。使用最终结构化报告给出实际结论。关键验收仍失败或无法继续时报告 blocked，说明阻塞和已尝试的恢复。任务完成时汇报改动或产物位置及可复核的结果。',
    ].filter(Boolean).join('\n\n'))
    const execution = { hostId: host.id, agentId: selected?.agent.id, projectId: project?.id }
    workRunning.set(id, execution)
    function release() {
      if (workRunning.get(id) === execution) workRunning.delete(id)
      onAvailable()
    }
    function start(cwd) {
      const profile = retry || selected?.agent
      const sourceTurnId = !sessionId && !retry && item.planRequest?.sourceTurnId || undefined
      const run = execute({ host, directory: cwd, workId: id, agent: selected?.agent, squadId: selected?.squad?.id,
        automationId: automationId || item.automationId, automationChain: automationChain || item.automationChain,
        projectId: project?.id, directoryKey: execution.directoryKey, titleText: item.title,
        sessionId, dispatchRequestedAt: item.dispatchRequestedAt, retryAttemptId: item.retryAttemptId,
        parentTurnId: sourceTurnId, rootTurnId: sourceTurnId && (item.planRequest.sourceRootTurnId || sourceTurnId),
        model: profile?.model, effort: profile?.effort, tier: profile?.tier, skills: profile?.skills,
        instructions: retry ? retry.instructions : workInstructions,
        outputSchema: item.planRequest?.separateWorkers ? workerResultSchema : undefined,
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
      const code = error.code === 'POCKET_DIRECTORY_BUSY' ? error.code : host.alias && connectionFailure(error)
        ? 'POCKET_OFFLINE_BEFORE_SUBMISSION' : undefined
      const current = work.get(id)
      if (code && item.dispatchRequestedAt && current?.dispatchRequestedAt === item.dispatchRequestedAt) {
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
    const candidates = work.load().items.filter((item) => item.tracking && item.status === 'running' && item.sessionId)
    if (!candidates.length) return
    refreshing = true
    try {
      await Promise.allSettled(candidates.map(async (item) => {
        const attempt = item.attempts?.find((entry) => entry.id === item.runId)
        const host = hostById(item.sessionHostId || item.hostId || 'local')
        const result = await codex.inspectExecution({ id: item.sessionId, host: host.alias || undefined, turnId: attempt?.turnId, executionId: item.runId })
          .catch(() => ({ status: 'offline' }))
        const current = work.get(item.id)
        if (current?.runId !== item.runId || !current?.tracking) return
        if (['succeeded', 'canceled', 'failed'].includes(result.status)) {
          finishWork(current, result)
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
        assignee: rule.agentId ? { kind: 'agent', id: rule.agentId } : undefined,
      }, extra)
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

  return { launchAgent, launchAgentChat, planWork, delegationRoster, delegateFromChat,
    launchWork, launchAutomation, dispatchBlock, stopWork, refreshTracking, retryAttempt }
}

module.exports = { createTeamExecution }
