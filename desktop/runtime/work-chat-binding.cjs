'use strict'

function currentExecutionChat(item, defaultHost = 'local') {
  const attempts = item.attempts || []
  const active = item.runId && attempts.find(attempt => attempt.id === item.runId)
  const id = item.sessionId || active?.sessionId
  if (!id) return
  const matches = attempt => attempt.sessionId === id && (!item.sessionHostId || !attempt.hostId || attempt.hostId === item.sessionHostId)
  const attempt = active && matches(active) ? active : attempts.findLast(matches)
  return { id, hostId: item.sessionHostId || attempt?.hostId || item.hostId || defaultHost,
    directory: attempt?.directory || item.manualBinding?.directory || item.directory || '' }
}

module.exports = { currentExecutionChat }
