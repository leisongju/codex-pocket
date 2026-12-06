const { deliveryAttempt, workRunOwnsCard } = require('./work-items.cjs')

const terminal = new Set(['succeeded', 'failed', 'canceled'])
const pendingLimit = 40
const pendingLifetime = 7 * 86400_000

function createWorkChatExecution({ codex, team, work, workspace, prerequisiteBlock, remoteOwnsHost, remoteOwnsCard,
  locallyRunning, updateAttempt, finishWork, onAvailable }) {
  const probes = new Map()
  const lastCheck = new Map()

  function hostByAlias(alias) {
    return workspace.load().hosts.find(host => (host.alias || '') === (alias || ''))
  }

  function attachedTo(item, threadId, hostId) {
    if (!threadId || item.sessionId !== threadId) return false
    const project = team.load().projects.find(project => project.id === item.projectId && project.workspaceId === item.workspaceId)
    const attempt = deliveryAttempt(item)
    return (attempt?.hostId || item.sessionHostId || item.hostId || project?.hostId || 'local') === hostId
  }

  function revision(item) {
    return JSON.stringify([item.workspaceId, item.projectId, item.stageRevision, item.assignee, item.workerRole,
      item.directory, item.hostId, item.isolate, item.sessionId, item.sessionHostId])
  }

  function available(item, host) {
    return !item.remoteBoard && !remoteOwnsCard(item.id) && !remoteOwnsHost(host.id) && !item.dispatchRequestedAt &&
      !prerequisiteBlock(item) && !work.load().items.some(other => other.id !== item.id && other.status === 'running' &&
        attachedTo(other, item.sessionId, host.id))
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
    const host = hostByAlias(event.host)
    if (!item) return
    if (!host || intent.hostId !== host.id || !attachedTo(item, intent.sessionId, host.id) || revision(item) !== intent.revision || !available(item, host)) {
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
    const { prompt, instructions, skills, model, effort, tier } = intent
    const startedAt = event.startedAt || Date.now()
    const accepted = work.save({ id: item.id, status: 'running', runId: event.id, startedAt, sessionId: event.sessionId, sessionHostId: host.id,
      tracking: external ? 'monitoring' : undefined, error: undefined, queueReason: undefined, workflowRunId: undefined, automationId: undefined,
      automationRunId: undefined, automationChain: undefined, retryAttemptId: undefined, retryNewSession: undefined,
      pendingChatTurns: pending(item).filter(entry => entry.id !== event.id),
      attempts: updateAttempt(item, event.id, { source: 'chat-follow-up', status: 'running', startedAt, hostId: host.id, sessionId: event.sessionId,
        turnId: event.turnId, directory: event.cwd || previous?.directory || intent.directory, agentId: previous?.agentId,
        workScope: previous?.workScope, acceptanceAtStart: item.acceptance || '', structuredReport: false,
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

  function prepare(input, context) {
    const sessionId = input.sessionId || input.id
    const host = hostByAlias(input.host)
    if (!host || !sessionId || !context?.workspaceId) return
    const matches = work.load().items.filter(item => item.workspaceId === context.workspaceId && attachedTo(item, sessionId, host.id))
    const item = context.executionWorkId ? matches.find(item => item.id === context.executionWorkId)
      : matches.length === 1 ? matches[0] : undefined
    if (!item || !available(item, host)) return
    const { prompt, cwd: directory, skills, model, effort, tier } = input
    const intent = { workId: item.id, hostId: host.id, alias: host.alias, sessionId, revision: revision(item), directory,
      prompt: typeof prompt === 'string' && prompt.trim() ? prompt : '', skills, model, effort, tier }
    function remember(latest, id, cwd) {
      work.save({ id: item.id, pendingChatTurns: [...pending(latest).filter(entry => entry.id !== id && Date.now() - entry.queuedAt < pendingLifetime),
        { ...intent, id, directory: cwd || intent.directory, queuedAt: Date.now() }].slice(-pendingLimit) }, true)
      lastCheck.set(id, Date.now() + 12_000)
    }
    return {
      setInstructions(instructions) { intent.instructions = instructions },
      onRun(event) {
        if (event.type !== 'status') return
        const id = event.runId || event.id
        if (!id) return
        if (event.turnAccepted) {
          accept(intent, { ...event, id, startedAt: event.turnStartedAt }, false)
          if (terminal.has(event.status)) settle(item.id, id, event)
        } else if (event.connectionLost && event.sessionId === intent.sessionId && (event.host || '') === (intent.alias || '')) {
          const latest = work.get(item.id)
          if (latest && revision(latest) === intent.revision && available(latest, host)) remember(latest, id, event.cwd)
        }
      },
      onQueue({ id, cwd, error, submissionId }) {
        const latest = work.get(item.id)
        if (!latest) return
        if (error) { removePending(latest, id); return }
        if (revision(latest) !== intent.revision || !available(latest, host)) return
        if (submissionId) {
          if (pending(latest).some(entry => entry.id === id)) work.save({ id: item.id,
            pendingChatTurns: pending(latest).map(entry => entry.id === id ? { ...entry, submissionId } : entry) }, true)
          return
        }
        remember(latest, id, cwd)
      },
      onAccepted(event) {
        accept(intent, { ...event, host: host.alias, sessionId }, true)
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
    const profile = hostByAlias(host)
    if (!profile) return
    for (const item of work.load().items) {
      const attempt = item.attempts?.find(entry => entry.source === 'chat-follow-up' && entry.status === 'running' &&
        entry.hostId === profile.id && entry.sessionId === sessionId && entry.turnId === turnId)
      if (attempt) void probe(attempt.id, async () => {
        const result = await codex.inspectExecution({ id: sessionId, host, turnId, executionId: attempt.id })
        if (terminal.has(result.status)) settle(item.id, attempt.id, result)
      })
    }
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

  return { prepare, acceptedUser, discardedSubmission, completedTurn, refresh }
}

module.exports = { createWorkChatExecution }
