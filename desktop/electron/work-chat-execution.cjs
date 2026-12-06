const { deliveryAttempt, workRunOwnsCard } = require('./work-items.cjs')
const { currentExecutionChat } = require('../runtime/work-chat-binding.cjs')
const { acceptanceCriteria, continuationReportInstructions, storeSubmittedReport } = require('./work-acceptance.cjs')

const terminal = new Set(['succeeded', 'failed', 'canceled'])
const pendingLimit = 40
const pendingLifetime = 7 * 86400_000

function createWorkChatExecution({ codex, team, work, workspace, prerequisiteBlock, remoteOwnsHost, remoteOwnsCard,
  locallyRunning, updateAttempt, finishWork, onAvailable, admissionBlock = () => undefined }) {
  const probes = new Map()
  const lastCheck = new Map()
  const preparing = new Map()

  function matchingHost(alias, hostId) {
    return workspace.load().hosts.find(host => (!hostId || host.id === hostId) && (host.alias || '') === (alias || ''))
  }

  function binding(item) {
    const project = team.load().projects.find(project => project.id === item.projectId && project.workspaceId === item.workspaceId)
    return currentExecutionChat(item, project?.hostId)
  }

  function attachedTo(item, threadId, hostId) {
    const chat = binding(item)
    return !!chat && chat.id === threadId && chat.hostId === hostId
  }

  function requireGoalAllowed({ id, host: alias, objective, status } = {}) {
    if (objective === undefined && status !== 'active') return
    const host = matchingHost(alias)
    if (host && work.load().items.some((item) => (item.readOnly || item.assignee?.kind === 'squad') && attachedTo(item, id, host.id))) {
      throw new Error('此任务需要只读沙箱。请直接发消息继续任务。')
    }
  }

  function revision(item) {
    const chat = binding(item)
    return JSON.stringify([item.workspaceId, item.projectId, item.stageRevision, item.assignee, item.workerRole,
      item.directory, item.hostId, item.isolate, chat?.id, chat?.hostId, ...(item.readOnly ? [true] : [])])
  }

  function executionBlock(item, host, sessionId) {
    if (item.remoteBoard || remoteOwnsCard(item.id) || remoteOwnsHost(host.id)) return '任务由 SSH 常驻队列管理，请在看板上操作。'
    if (item.dispatchRequestedAt) return '任务已有待派发执行，请在看板撤回或等待它开始。'
    if (work.load().items.some(other => other.id !== item.id && other.status === 'running' && attachedTo(other, sessionId, host.id))) {
      return '此会话正在执行另一张任务卡。'
    }
  }

  function pending(item) {
    return Array.isArray(item.pendingChatTurns) ? item.pendingChatTurns.filter(entry => typeof entry?.id === 'string') : []
  }

  function removePending(item, id) {
    const entries = pending(item)
    if (entries.some(entry => entry.id === id)) work.save({ id: item.id, pendingChatTurns: entries.filter(entry => entry.id !== id) }, true)
    lastCheck.delete(id)
  }

  function accept(intent, event, external) {
    if (!event.turnId || !event.id || event.sessionId !== intent.sessionId || (event.host || '') !== (intent.alias || '')) return
    const item = work.get(intent.workId)
    const host = matchingHost(event.host, intent.hostId)
    if (!item) return
    if (!host || !attachedTo(item, intent.sessionId, host.id) || revision(item) !== intent.revision || executionBlock(item, host, intent.sessionId)) {
      removePending(item, event.id)
      return
    }
    if (item.attempts?.some(attempt => attempt.id === event.id || (attempt.sessionId === event.sessionId && attempt.turnId === event.turnId))) {
      removePending(item, event.id)
      return
    }
    if ((item.status === 'running' && item.runId) || locallyRunning(item.id)) {
      if (external && pending(item).some(entry => entry.id === event.id && !entry.turnId)) {
        work.save({ id: item.id, pendingChatTurns: pending(item).map(entry => entry.id === event.id ? { ...entry, turnId: event.turnId } : entry) }, true)
        lastCheck.delete(event.id)
      }
      return
    }
    const previous = deliveryAttempt(item)
    const { prompt, instructions, skills, model, effort, tier, reportSchemaVersion, reportChannel, acceptanceAtStart, criteria, squadId, squadGeneration } = intent
    const startedAt = event.startedAt || Date.now()
    const accepted = work.save({ id: item.id, status: 'running', runId: event.id, startedAt, sessionId: event.sessionId, sessionHostId: host.id,
      tracking: external ? 'monitoring' : undefined, error: undefined, queueReason: undefined, workflowRunId: undefined, automationId: undefined,
      automationRunId: undefined, automationChain: undefined, retryAttemptId: undefined, retryNewSession: undefined,
      pendingChatTurns: pending(item).filter(entry => entry.id !== event.id),
      attempts: updateAttempt(item, event.id, { source: 'chat-follow-up', status: 'running', startedAt, hostId: host.id, sessionId: event.sessionId,
        turnId: event.turnId, directory: event.cwd || previous?.directory || intent.directory, agentId: previous?.agentId,
        workScope: previous?.workScope, directoryKey: previous?.directoryKey, acceptanceAtStart: acceptanceAtStart ?? (item.acceptance || ''),
        structuredReport: !!(reportChannel || reportSchemaVersion), reportChannel, reportSchemaVersion, acceptanceCriteria: criteria,
        ...(intent.readOnly && { readOnly: true }),
        ...(squadId && { squadId, squadGeneration, squadPhase: 'synthesis' }),
        prompt, instructions, skills, model, effort, tier }),
    }, true)
    lastCheck.delete(event.id)
    return accepted
  }

  function settle(workId, runId, result) {
    const item = work.get(workId)
    const attempt = item?.attempts?.find(entry => entry.id === runId && entry.source === 'chat-follow-up' && entry.status === 'running')
    if (!attempt) return
    if (workRunOwnsCard(item, runId)) {
      if (result.connectionLost) work.save({ id: item.id, tracking: 'reconnecting', error: result.error || '已失去连接，正在核对原会话。' }, true)
      else if (terminal.has(result.status)) finishWork(item, result)
    } else if (!result.connectionLost && terminal.has(result.status)) {
      work.save({ id: item.id, attempts: updateAttempt(item, runId, { status: result.status, finishedAt: Date.now(),
        summary: result.output?.slice(0, 32000), error: result.error, usage: result.usage }) }, true)
    }
    if (terminal.has(result.status)) onAvailable()
  }

  function prepare(input = {}, context, { direct = false } = {}) {
    if (!context?.executionWorkId) {
      if (input.mode === 'steer') {
        const host = matchingHost(input.host, context?.hostId)
        const executing = host && work.load().items.some(item => {
          if (item.status !== 'running' || !item.runId || !attachedTo(item, input.id, host.id)) return false
          const turnId = item.attempts?.find(entry => entry.id === item.runId)?.turnId
          return !input.expectedTurnId || !turnId || turnId === input.expectedTurnId
        })
        if (executing) throw new Error('当前轮次正在执行看板任务，普通聊天请在下一轮发送。')
      }
      return
    }
    const sessionId = input.sessionId || input.id
    const host = matchingHost(input.host, context.hostId)
    const item = work.get(context.executionWorkId)
    if (!host || !sessionId || !item || item.workspaceId !== context.workspaceId || !attachedTo(item, sessionId, host.id)) {
      throw new Error('任务会话的绑定已变化，请从任务卡重新打开，或切换为普通聊天。')
    }
    const currentAttempt = item.attempts?.find(attempt => attempt.id === item.runId)
    if (input.mode === 'steer' && (item.status !== 'running' || !input.expectedTurnId || currentAttempt?.turnId !== input.expectedTurnId)) {
      throw new Error('当前轮次并未执行这张任务卡，请使用排队开启新的执行轮次。')
    }
    const prerequisite = prerequisiteBlock(item)
    const blocked = executionBlock(item, host, sessionId) || (prerequisite && '等待前置任务完成 · ' + prerequisite) ||
      admissionBlock(item, { host, sessionId })
    if (blocked) throw new Error(blocked)
    const { prompt, cwd: directory, skills, model, effort, tier } = input
    const prior = deliveryAttempt(item)
    const coordination = item.squadCoordination
    const squad = item.assignee?.kind === 'squad' && item.assignee.id === coordination?.squadId ? coordination : undefined
    if (item.assignee?.kind === 'squad' && input.mode !== 'steer' && (!squad || squad.replan)) {
      throw new Error('请先在任务卡完成队长分工，再继续此任务。')
    }
    const readOnly = item.readOnly === true || !!squad
    if (!direct && readOnly && (input.mode !== 'steer' || currentAttempt?.readOnly !== true)) {
      throw new Error('此任务需要只读沙箱。请在会话空闲时直接发送。')
    }
    const acceptanceAtStart = item.acceptance || ''
    const reportExpected = !!(squad || item.planRequest?.separateWorkers || acceptanceAtStart || item.reviewRequired)
    const structured = direct && reportExpected
    const criteria = reportExpected ? acceptanceCriteria(acceptanceAtStart) : undefined
    const intent = { workId: item.id, hostId: host.id, alias: host.alias, sessionId, revision: revision(item), directory,
      prompt: typeof prompt === 'string' && prompt.trim() ? prompt : '', instructions: prior?.instructions, skills, model, effort, tier,
      acceptanceAtStart, criteria, reportChannel: structured ? 'tool' : undefined, readOnly,
      ...(squad && { squadId: squad.squadId, squadGeneration: squad.generation || 1 }) }
    const reservation = Symbol(item.id)
    preparing.set(reservation, intent)
    function release() {
      if (preparing.delete(reservation)) onAvailable()
    }
    function remember(latest, id, cwd) {
      work.save({ id: item.id, pendingChatTurns: [...pending(latest).filter(entry => entry.id !== id && Date.now() - entry.queuedAt < pendingLifetime),
        { ...intent, id, directory: cwd || intent.directory, queuedAt: Date.now() }].slice(-pendingLimit) }, true)
      lastCheck.set(id, Date.now() + 12_000)
      release()
    }
    return {
      readOnly,
      scope: { workspaceId: item.workspaceId, projectId: item.projectId, parentId: item.id, hostId: host.id,
        agentId: prior?.agentId },
      reportInstructions: structured ? continuationReportInstructions(criteria, acceptanceAtStart) : undefined,
      submitReport: structured ? (report, event) => {
        const current = work.get(item.id)
        const attempt = current?.attempts?.find((entry) => entry.id === current.runId)
        if (!current || !attempt || !workRunOwnsCard(current, attempt.id) || revision(current) !== intent.revision ||
            event.sessionId !== intent.sessionId || (event.host || '') !== (intent.alias || '') ||
            attempt.sessionId !== event.sessionId || attempt.turnId !== event.turnId || attempt.source !== 'chat-follow-up') {
          throw new Error('此验收报告未匹配当前任务轮次。')
        }
        return storeSubmittedReport(work, current, attempt, report)
      } : undefined,
      release,
      setInstructions(instructions) { intent.instructions = instructions },
      onRun(event) {
        if (event.type !== 'status') return
        const id = event.runId || event.id
        if (!id) return
        if (event.turnAccepted) {
          try { accept(intent, { ...event, id, startedAt: event.turnStartedAt }, false) }
          finally { release() }
          if (terminal.has(event.status)) settle(item.id, id, event)
        } else if (event.connectionLost && event.sessionId === intent.sessionId && (event.host || '') === (intent.alias || '')) {
          const latest = work.get(item.id)
          if (latest && revision(latest) === intent.revision && !executionBlock(latest, host, sessionId)) remember(latest, id, event.cwd)
        }
      },
      onQueue({ id, cwd, error, submissionId }) {
        const latest = work.get(item.id)
        if (!latest) return
        if (error) { removePending(latest, id); return }
        if (revision(latest) !== intent.revision || executionBlock(latest, host, sessionId)) return
        if (submissionId) {
          if (pending(latest).some(entry => entry.id === id)) work.save({ id: item.id,
            pendingChatTurns: pending(latest).map(entry => entry.id === id ? { ...entry, submissionId } : entry) }, true)
          return
        }
        remember(latest, id, cwd)
      },
      onAccepted(event) {
        try { accept(intent, { ...event, host: host.alias, sessionId }, true) }
        finally { release() }
      },
    }
  }

  function acceptedUser({ id, host, sessionId, turnId, startedAt }) {
    for (const item of work.load().items) {
      const entry = pending(item).find(entry => entry.id === id)
      if (entry) { accept(entry, { id, host, sessionId, turnId, startedAt }, true); return }
    }
  }

  function discardedSubmission({ id, host, sessionId }) {
    for (const item of work.load().items) {
      const entry = pending(item).find(entry => entry.submissionId === id && entry.sessionId === sessionId && (entry.alias || '') === (host || ''))
      if (entry) { removePending(item, entry.id); return }
    }
  }

  function probe(id, operation) {
    if (probes.has(id)) return probes.get(id)
    const task = operation().catch(() => {}).finally(() => probes.delete(id))
    probes.set(id, task)
    return task
  }

  function completedTurn({ host, sessionId, turnId }) {
    for (const item of work.load().items) {
      const attempt = item.attempts?.find(entry => entry.source === 'chat-follow-up' && entry.status === 'running' &&
        entry.sessionId === sessionId && entry.turnId === turnId && matchingHost(host, entry.hostId))
      if (attempt) void probe(attempt.id, async () => {
        const result = await codex.inspectExecution({ id: sessionId, host, turnId, executionId: attempt.id })
        if (terminal.has(result.status)) settle(item.id, attempt.id, result)
      })
    }
  }

  function reservations() {
    const owners = []
    const intents = new Map([...preparing.values()].map(entry => [entry.workId, entry]))
    const now = Date.now()
    for (const item of work.load().items) {
      const prepared = intents.get(item.id)
      const queued = pending(item)
      if (!prepared && !queued.length) continue
      const currentRevision = revision(item)
      const intent = (prepared ? [prepared, ...queued] : queued).find(entry =>
        (!entry.queuedAt || now - entry.queuedAt <= pendingLifetime) && currentRevision === entry.revision && matchingHost(entry.alias, entry.hostId))
      if (!intent) continue
      const prior = deliveryAttempt(item)
      owners.push({ workId: item.id, hostId: intent.hostId, sessionId: intent.sessionId,
        agentId: prior?.agentId || (item.assignee?.kind === 'agent' ? item.assignee.id : undefined),
        projectId: item.projectId, directory: prior?.directory || intent.directory, directoryKey: prior?.directoryKey })
    }
    return owners
  }

  async function refresh() {
    const items = work.load().items
    const now = Date.now()
    const activeIds = new Set(items.flatMap(item => pending(item).map(entry => entry.id)))
    for (const id of lastCheck.keys()) if (!activeIds.has(id)) lastCheck.delete(id)
    const candidates = items.flatMap(item => pending(item).map(entry => ({ item, entry })))
      .filter(({ entry }) => (lastCheck.get(entry.id) || 0) <= now)
      .sort((a, b) => (lastCheck.get(a.entry.id) || 0) - (lastCheck.get(b.entry.id) || 0)).slice(0, 4)
    await Promise.all(candidates.map(({ item, entry }) => probe(entry.id, async () => {
      lastCheck.set(entry.id, now + 60_000)
      const latest = work.get(item.id)
      if (!latest || !pending(latest).some(candidate => candidate.id === entry.id)) return
      if (revision(latest) !== entry.revision || now - entry.queuedAt > pendingLifetime) { removePending(latest, entry.id); return }
      const result = await codex.inspectExecution({ id: entry.sessionId, host: entry.alias, turnId: entry.turnId, executionId: entry.id })
      if (!result.turnId || result.status !== 'running' && !terminal.has(result.status)) return
      const accepted = accept(entry, { id: entry.id, host: entry.alias, sessionId: entry.sessionId,
        turnId: result.turnId, cwd: result.cwd }, true)
      if (accepted && terminal.has(result.status)) settle(item.id, entry.id, result)
    })))
  }

  return { prepare, acceptedUser, discardedSubmission, completedTurn, refresh, reservations, requireGoalAllowed }
}

module.exports = { createWorkChatExecution }
