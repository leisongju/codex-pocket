const { realpath } = require('node:fs/promises')
const { runSshScript } = require('../runtime/codex-transport.cjs')
const { connectionFailure } = require('../runtime/codex-extras.cjs')

const directoryBusy = '等待同一工作目录空闲'
const hostOffline = '等待 SSH 执行环境恢复'

function createTeamExecution({ codex, team, work, workspace, prepareWorktree, onAvailable = () => {} }) {
  const workRunning = new Map()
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
    const error = result.status === 'succeeded' ? undefined : result.error || 'Codex 执行未完成。'
    const summary = typeof result.output === 'string' ? result.output.trim().slice(0, 32000) : ''
    const status = result.status === 'succeeded' ? (item.reviewRequired || item.acceptance ? 'review' : 'done')
      : result.status === 'canceled' ? 'canceled' : 'failed'
    work.save({ id: item.id, status, error, tracking: undefined, queueReason: undefined,
      ...(summary ? { summary } : {}),
      attempts: updateAttempt(item, item.runId, { status: result.status, error, finishedAt: Date.now(),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.turnId ? { turnId: result.turnId } : {}), ...(summary ? { summary } : {}) }),
    }, true)
  }

  function execute({ host, prompt, directory, sessionId, model, effort, tier, skills, images, instructions, agent, squadId,
    workId, projectId, directoryKey, chat, automationId, automationChain, dispatchRequestedAt, retryAttemptId }) {
    let ready
    const opened = new Promise((resolve) => { ready = resolve })
    const startedAt = Date.now()
    const record = (id, update) => {
      if (agent) team.recordRun({ id, workspaceId: agent.workspaceId, agentId: agent.id, squadId, workId, hostId: host.id,
        directory, projectId, title: work.get(workId)?.title, startedAt, ...(chat ? { chat: true } : {}), ...update })
    }
    const run = codex.startRun({
      host: host.alias || undefined, cwd: directory, prompt, sessionId, model, effort, tier, skills, images, instructions,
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
          hostId: host.id, directory, directoryKey, prompt, model, effort, tier, skills }),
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

  function launchAgentChat({ agentId, prompt, sessionId, cwd, model, effort, tier, images, skills } = {}) {
    const selected = lookupAgent(agentId)
    const { agent } = selected
    const host = hostById(agent.hostId)
    const project = team.load().projects.find(({ id }) => id === agent.projectId)
    const instructions = contextPrompt(agent.workspaceId, selected, [agent.name, agent.role].filter(Boolean).join(' · '))
    return execute({ host, agent, prompt, sessionId, chat: true, directory: cwd || agent.directory || project?.directory || host.cwd,
      projectId: project?.id, images, skills: skills ?? agent.skills,
      model: model ?? (!sessionId ? agent.model : undefined), effort: effort ?? (!sessionId ? agent.effort : undefined),
      tier: tier ?? (!sessionId ? agent.tier : undefined), instructions: sessionId ? undefined : instructions })
  }

  function retryAttempt({ id, attemptId } = {}) {
    const attempt = work.get(id)?.attempts?.find((item) => item.id === attemptId)
    if (!attempt?.prompt || !attempt.hostId || !attempt.directory) throw new Error('该历史执行缺少原始参数，不能精确重试。')
    return work.retryAttempt(id, attemptId)
  }

  function targetFor(item) {
    const project = team.load().projects.find(({ id }) => id === item.projectId)
    const retry = item.retryAttemptId && item.attempts?.find((attempt) => attempt.id === item.retryAttemptId)
    const assignee = retry ? retry.agentId && { kind: 'agent', id: retry.agentId }
      : item.assignee || (project?.defaultAgentId ? { kind: 'agent', id: project.defaultAgentId } : undefined)
    const selected = assignee?.kind === 'agent' ? lookupAgent(assignee.id)
      : assignee?.kind === 'squad' ? lookupAgent(undefined, assignee.id)
        : null
    const host = hostById(retry?.hostId || item.hostId || project?.hostId || selected?.agent.hostId || 'local')
    const directory = retry?.directory || item.directory || project?.directory || selected?.agent.directory || host.cwd
    const sessionId = retry ? retry.sessionId : item.retryNewSession ? undefined : item.sessionHostId === host.id && item.sessionId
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
    const item = work.get(id)
    if (!item) throw new Error('任务已移除。')
    if (workRunning.has(id) || (item.status === 'running' && item.runId)) throw new Error('此任务正在运行。')
    const blocked = dispatchBlock(item)
    if (blocked) throw new Error(blocked)
    const { selected, project, host, directory, sessionId, retry } = targetFor(item)
    const title = item.description.startsWith(item.title.replace(/…$/, '')) ? '' : item.title
    const handoff = item.retryNewSession && item.handoffs?.at(-1)
    const files = (task) => (task.deliverables || []).map((entry) => {
      const profile = workspace.load().hosts.find((candidate) => candidate.id === (entry.hostId || task.sessionHostId || task.hostId))
      return [entry.label, entry.path, profile && '环境 ' + (profile.alias || profile.name),
        (entry.directory || task.directory) && '目录 ' + (entry.directory || task.directory)].filter(Boolean).join(' · ')
    }).join('\n')
    const upstream = (item.dependencies || []).map((key) => work.get(key)).filter(Boolean)
      .map((task) => [`### ${task.title}`, task.status === 'canceled' ? '已取消。' : task.summary || '已完成。', files(task)].filter(Boolean).join('\n'))
      .join('\n\n').slice(0, 36000)
    const prompt = [title, item.description, item.acceptance && '验收要求\n' + item.acceptance,
      project?.description && '项目说明\n' + project.description, project?.goal && '项目目标\n' + project.goal,
      item.stageHandoff?.instructions && '阶段交接\n' + item.stageHandoff.instructions,
      files(item) && '资料与交付文件\n' + files(item),
      handoff && ['交接', handoff.note, handoff.summary].filter(Boolean).join('\n\n'),
      upstream && '前置任务交付\n' + upstream, extraPrompt || item.dispatchPrompt].filter(Boolean).join('\n\n')
    const execution = { hostId: host.id, agentId: selected?.agent.id, projectId: project?.id }
    workRunning.set(id, execution)
    function release() {
      if (workRunning.get(id) === execution) workRunning.delete(id)
      onAvailable()
    }
    function start(cwd) {
      const profile = retry || selected?.agent
      const run = execute({ host, directory: cwd, workId: id, agent: selected?.agent, squadId: selected?.squad?.id,
        automationId: automationId || item.automationId, automationChain: automationChain || item.automationChain,
        projectId: project?.id, directoryKey: execution.directoryKey,
        sessionId, dispatchRequestedAt: item.dispatchRequestedAt, retryAttemptId: item.retryAttemptId,
        model: profile?.model, effort: profile?.effort, tier: profile?.tier, skills: profile?.skills,
        prompt: retry?.prompt || contextPrompt(item.workspaceId, selected, prompt) })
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

  return { launchAgent, launchAgentChat, launchWork, launchAutomation, dispatchBlock, stopWork, refreshTracking, retryAttempt }
}

module.exports = { createTeamExecution }
