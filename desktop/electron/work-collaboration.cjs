'use strict'

const fs = require('node:fs')
const path = require('node:path')

function createProjectMemory(root) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  function filename(project) {
    if (!project || !/^[\w-]{1,128}$/.test(project.id)) throw new Error('请选择项目。')
    return path.join(root, project.id + '.md')
  }
  function read(project) {
    try { return fs.readFileSync(filename(project), 'utf8') }
    catch (error) { if (error.code === 'ENOENT') return ''; throw error }
  }
  function append(project, { body, source }) {
    const content = typeof body === 'string' && body.trim()
    if (!content || content.length > 6000 || !source) throw new Error('请填写已确认的项目事实和来源。')
    const file = filename(project)
    fs.appendFileSync(file, '\n\n## ' + new Date().toISOString() + '\n\n来源：' + source.replace(/[\r\n]/g, ' ') + '\n\n' + content + '\n', { mode: 0o600 })
    return read(project)
  }
  return { read, append }
}

function nextHandoff(item, squad, from, to, agents, now = Date.now()) {
  if (!squad?.directHandoff || !squad.agentIds.includes(from) || !squad.agentIds.includes(to) || from === to) {
    throw new Error('请选择同队的另一名成员。')
  }
  const daily = (item.handoffs || []).filter((entry) => entry.direct && entry.at > now - 86400000)
  const pair = daily.filter((entry) => [from, to].includes(entry.agentId) && [from, to].includes(entry.fromAgentId))
  const limited = daily.length >= 20 || pair.length >= 6
  const target = agents.find((agent) => agent.id === (limited ? squad.leadId : to) && !agent.archivedAt)
  if (!target) throw new Error('接手智能体已不可用。')
  return { target, limited }
}

function recordConsultation(work, id, entry) {
  const current = work.get(id)
  if (!current) return
  const entries = (current.consultations || []).filter((row) => row.id !== entry.id)
  return work.save({ id, consultations: [...entries, { ...entry }].slice(-40) }, true)
}

function recordSteering(work, id, entry) {
  const current = work.get(id)
  if (!current) return
  const entries = (current.steering || []).filter((row) => row.id !== entry.id)
  return work.save({ id, steering: [...entries, { ...entry }].slice(-80) }, true)
}

module.exports = { createProjectMemory, nextHandoff, recordConsultation, recordSteering }
