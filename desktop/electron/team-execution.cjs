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
        ...(result.turnId ? { turnId: result.turnId } : {}), ...(summary ? { summary } : {}) }),
    }, true)
  }

  function execute({ host, prompt, directory, sessionId, model, agent, squadId, workId, automationId, automationChain, dispatchRequestedAt }) {
    let ready
    const opened = new Promise((resolve) => { ready = resolve })
    const run = codex.startRun({
      host: host.alias || undefined, cwd: directory, prompt, sessionId, model,
    }, (event) => {
      if (!event.sessionId || (event.type !== 'thread' && (event.type !== 'status' || event.status !== 'running' || !event.turnId))) return
      if (workId) {
        const item = work.get(workId)
        if (item?.runId === event.runId) work.save({ id: workId, sessionId: event.sessionId, sessionHostId: host.id,
          attempts: updateAttempt(item, event.runId, { sessionId: event.sessionId,
            directory: event.thread?.cwd || event.cwd || directory, ...(event.turnId ? { turnId: event.turnId } : {}) }),
        }, true)
      }
      if (agent && event.type === 'thread') team.recordRun({ id: event.runId, sessionId: event.sessionId })
      ready({ id: event.runId, sessionId: event.sessionId, hostId: host.id, directory })
    })
    const startedAt = Date.now()
    try {
      if (agent) team.recordRun({ id: run.id, workspaceId: agent.workspaceId, agentId: agent.id, squadId, workId,
        hostId: host.id, directory, title: work.get(workId)?.title, startedAt, status: 'running' })
      if (workId) work.save({
        id: workId, status: 'running', runId: run.id, startedAt, automationId, automationChain,
        error: undefined, tracking: undefined, queueReason: undefined, retryNewSession: undefined,
        sessionId, sessionHostId: sessionId ? host.id : undefined,
        attempts: updateAttempt(work.get(workId), run.id, { status: 'running', agentId: agent?.id, startedAt, sessionId, hostId: host.id, directory }),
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
          work.save({ id: workId, tracking: 'reconnecting', error,
            attempts: updateAttempt(updated, run.id, { ...(result.turnId ? { turnId: result.turnId } : {}), sessionId: updated.sessionId }),
          }, true)
        } else if (result.code === 'POCKET_SESSION_BUSY' && dispatchRequestedAt) {
          work.save({ id: workId, status: 'queued', runId: undefined, queueReason: '等待原会话空闲', dispatchRequestedAt,
            retryAfter: Date.now() + 12_000,
            attempts: (updated.attempts || []).filter((attempt) => attempt.id !== run.id),
          }, true)
        } else finishWork(updated, result)
      }
      if (agent) team.recordRun({ id: run.id, finishedAt: now, status: result.connectionLost ? 'interrupted' : result.status,
        error, sessionId: result.sessionId || sessionId })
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
      model: agent.model, agent, squadId, prompt: contextPrompt(agent.workspaceId, selected, instruction),
    })
  }

  function targetFor(item) {
    const project = team.load().projects.find(({ id }) => id === item.projectId)
    const assignee = item.assignee || (project?.defaultAgentId ? { kind: 'agent', id: project.defaultAgentId } : undefined)
    const selected = assignee?.kind === 'agent' ? lookupAgent(assignee.id)
      : assignee?.kind === 'squad' ? lookupAgent(undefined, assignee.id)
        : null
    const host = hostById(item.hostId || project?.hostId || selected?.agent.hostId || 'local')
    const directory = item.directory || project?.directory || selected?.agent.directory || host.cwd
    const sessionId = item.retryNewSession ? undefined : item.sessionHostId === host.id && item.sessionId
      ? item.sessionId : item.reuseSourceSession && item.sourceHostId === host.id && !item.isolate ? item.sourceSessionId : undefined
    return { selected, project, host, directory, sessionId }
  }

  function dispatchBlock(item) {
    const { host, sessionId, selected, project } = targetFor(item)
    if ((item.dependencies || []).some((id) => work.get(id)?.status !== 'done')) return '等待前置任务完成'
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
    const { selected, project, host, directory, sessionId } = targetFor(item)
    const title = item.description.startsWith(item.title.replace(/…$/, '')) ? '' : item.title
    const handoff = item.retryNewSession && item.handoffs?.at(-1)
    const upstream = (item.dependencies || []).map((key) => work.get(key)).filter(Boolean)
      .map((task) => `### ${task.title}\n${task.summary || '已完成。'}`).join('\n\n').slice(0, 36000)
    const prompt = [title, item.description, item.acceptance && '验收要求\n' + item.acceptance,
      project?.description && '项目说明\n' + project.description, project?.goal && '项目目标\n' + project.goal,
      handoff && ['交接', handoff.note, handoff.summary].filter(Boolean).join('\n\n'),
      upstream && '前置任务交付\n' + upstream, extraPrompt].filter(Boolean).join('\n\n')
    const execution = { hostId: host.id, agentId: selected?.agent.id, projectId: project?.id }
    workRunning.set(id, execution)
    function release() {
      if (workRunning.get(id) === execution) workRunning.delete(id)
      onAvailable()
    }
    function start(cwd) {
      const run = execute({ host, directory: cwd, workId: id, agent: selected?.agent, squadId: selected?.squad?.id, automationId, automationChain,
        sessionId, dispatchRequestedAt: item.dispatchRequestedAt, model: selected?.agent.model,
        prompt: contextPrompt(item.workspaceId, selected, prompt) })
      execution.nativeId = run.id
      void run.completion.then(release, release)
      return run
    }
    if (!item.isolate || !prepareWorktree) {
      try { return start(directory) } catch (error) { release(); throw error }
    }
    execution.controller = new AbortController()
    const started = prepareWorktree({ host, directory, id, signal: execution.controller.signal }).then((cwd) => {
      const current = work.get(id)
      if (execution.controller.signal.aborted || current?.dispatchRequestedAt !== item.dispatchRequestedAt || current?.status !== item.status) {
        throw new Error('任务已撤回。')
      }
      return start(cwd)
    })
    const errorResult = (error) => { release(); return { hostId: host.id, directory, status: 'failed', error: error.message } }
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
        const result = await codex.inspectExecution({ id: item.sessionId, host: host.alias || undefined, turnId: attempt?.turnId }).catch(() => ({ status: 'offline' }))
        const current = work.get(item.id)
        if (current?.runId !== item.runId || !current?.tracking) return
        if (['succeeded', 'canceled', 'failed'].includes(result.status)) {
          finishWork(current, result)
          if (attempt?.agentId && team.load().runs.some((run) => run.id === item.runId)) {
            team.recordRun({ id: item.runId, status: result.status, finishedAt: Date.now(), error: result.error })
          }
        } else if (result.status === 'running' && (current.error || current.tracking !== 'monitoring')) {
          work.save({ id: item.id, error: undefined, tracking: 'monitoring' }, true)
        } else if (result.status === 'offline' && current.tracking !== 'reconnecting') {
          work.save({ id: item.id, tracking: 'reconnecting' }, true)
        }
      }))
    } finally { refreshing = false }
  }

  async function launchAutomation(action, context) {
    const rule = context.automation
    const workspaceId = rule?.workspaceId || 'personal'
    function track(run) {
      void run.opened.then(({ sessionId, hostId, directory }) => context.report({ sessionId, hostId, directory }))
      return run.completion
    }
    if (action.type === 'work') {
      const item = work.get(action.workId)
      if (!item || item.workspaceId !== workspaceId) throw new Error('唤醒任务不属于当前工作区。')
      context.report({ workId: action.workId })
      return track(launchWork(action.workId, action.prompt, rule.id, context.automationChain))
    }
    if (action.type === 'workflow') {
      const target = workspace.load().workflows.find((item) => item.id === action.workflowId)
      if (!target || (target.workspaceId || 'personal') !== workspaceId) throw new Error('工作流不属于当前工作区。')
      if (context.event?.type === 'task-completion' && context.event.workflowId === action.workflowId) {
        await workspace.waitRun(context.event.sourceRunId)
      }
      const { id } = workspace.start({ id: action.workflowId, taskId: action.taskId, repeat: true,
        automationId: rule.id, automationChain: context.automationChain })
      context.report({ workflowRunId: id })
      const result = await workspace.waitRun(id)
      return { workflowRunId: id, status: result?.status || 'failed', error: result?.status === 'succeeded' ? undefined : result?.error || '工作流未完成。' }
    }
    if (rule?.execution === 'task' && rule.kind !== 'wake') {
      const item = work.save({
        workspaceId, title: rule.name, description: action.prompt, projectId: rule.projectId,
        hostId: action.hostId, directory: action.cwd, status: 'queued',
        assignee: rule.agentId ? { kind: 'agent', id: rule.agentId } : undefined,
      })
      context.report({ workId: item.id })
      return track(launchWork(item.id, undefined, rule.id, context.automationChain))
    }
    if (rule?.agentId) {
      const { agent } = lookupAgent(rule.agentId)
      if (agent.workspaceId !== workspaceId) throw new Error('智能体不属于当前工作区。')
      return track(launchAgent({ agentId: agent.id, prompt: action.prompt, hostId: action.hostId, directory: action.cwd,
        sessionId: action.sessionId }))
    }
    const host = hostById(action.hostId)
    return track(execute({ host, directory: action.cwd || host.cwd, sessionId: action.sessionId,
      prompt: contextPrompt(workspaceId, null, action.prompt) }))
  }

  return { launchAgent, launchWork, launchAutomation, dispatchBlock, stopWork, refreshTracking }
}

module.exports = { createTeamExecution }
