function createTeamExecution({ codex, team, work, workspace }) {
  const workRunning = new Set()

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

  function execute({ host, prompt, directory, sessionId, model, agent, workId, automationId }) {
    let ready
    const opened = new Promise((resolve) => { ready = resolve })
    const run = codex.startRun({
      host: host.alias || undefined, cwd: directory, prompt, sessionId, model,
    }, (event) => {
      if (event.type !== 'thread' || !event.sessionId) return
      if (workId) {
        const item = work.get(workId)
        if (item?.runId === event.runId) work.save({ id: workId, sessionId: event.sessionId, sessionHostId: host.id }, true)
      }
      if (agent) team.recordRun({ id: event.runId, sessionId: event.sessionId })
      ready({ id: event.runId, sessionId: event.sessionId, hostId: host.id, directory })
    })
    const startedAt = Date.now()
    try {
      if (agent) team.recordRun({ id: run.id, workspaceId: agent.workspaceId, agentId: agent.id,
        hostId: host.id, startedAt, status: 'running' })
      if (workId) work.save({
        id: workId, status: 'running', runId: run.id, startedAt, automationId,
        error: undefined, sessionId, sessionHostId: sessionId ? host.id : undefined,
      }, true)
    } catch (error) {
      void codex.cancelRun(run.id).catch(() => {})
      throw error
    }

    const completion = run.completion.then((result) => {
      const now = Date.now()
      const error = result.status === 'succeeded' ? undefined : result.error || 'Codex 执行未完成。'
      if (workId && work.get(workId)?.runId === run.id) {
        const status = result.status === 'succeeded' ? 'done' : result.status === 'canceled' ? 'canceled' : 'failed'
        work.save({ id: workId, status, error, sessionId: result.sessionId, sessionHostId: result.sessionId ? host.id : undefined }, true)
      }
      if (agent) team.recordRun({ id: run.id, finishedAt: now, status: result.status, error, sessionId: result.sessionId })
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
    const host = hostById(hostId || agent.hostId)
    return execute({
      host, directory: directory || agent.directory || host.cwd, sessionId,
      model: agent.model, agent, prompt: contextPrompt(agent.workspaceId, selected, instruction),
    })
  }

  function launchWork(id, extraPrompt, automationId) {
    const item = work.get(id)
    if (!item) throw new Error('任务已移除。')
    if (workRunning.has(id) || (item.status === 'running' && item.runId)) throw new Error('此任务正在运行。')
    const assignee = item.assignee
    const selected = assignee?.kind === 'agent' ? lookupAgent(assignee.id)
      : assignee?.kind === 'squad' ? lookupAgent(undefined, assignee.id)
        : null
    const project = team.load().projects.find(({ id }) => id === item.projectId)
    const host = hostById(item.hostId || selected?.agent.hostId || project?.hostId || 'local')
    const directory = item.directory || selected?.agent.directory || project?.directory || host.cwd
    const title = item.description.startsWith(item.title.replace(/…$/, '')) ? '' : item.title
    const prompt = [title, item.description, extraPrompt].filter(Boolean).join('\n\n')
    workRunning.add(id)
    try {
      const run = execute({ host, directory, workId: id, agent: selected?.agent, automationId,
        sessionId: item.sessionHostId === host.id ? item.sessionId : undefined,
        model: selected?.agent.model, prompt: contextPrompt(item.workspaceId, selected, prompt) })
      void run.completion.finally(() => workRunning.delete(id))
      return run
    } catch (error) {
      workRunning.delete(id)
      throw error
    }
  }

  async function launchAutomation(action, context) {
    const rule = context.automation
    const workspaceId = rule?.workspaceId || 'personal'
    function track(run) {
      void run.opened.then(({ sessionId }) => context.report({ sessionId }))
      return run.completion
    }
    if (action.type === 'work') {
      const item = work.get(action.workId)
      if (!item || item.workspaceId !== workspaceId) throw new Error('唤醒任务不属于当前工作区。')
      context.report({ workId: action.workId })
      return track(launchWork(action.workId, action.prompt, rule.id))
    }
    if (action.type === 'workflow') {
      const target = workspace.load().workflows.find((item) => item.id === action.workflowId)
      if (!target || (target.workspaceId || 'personal') !== workspaceId) throw new Error('工作流不属于当前工作区。')
      const { id } = workspace.start({ id: action.workflowId, taskId: action.taskId, repeat: true, automationId: rule.id })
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
      return track(launchWork(item.id, undefined, rule.id))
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

  return { launchAgent, launchWork, launchAutomation }
}

module.exports = { createTeamExecution }
