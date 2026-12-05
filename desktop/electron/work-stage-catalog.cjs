'use strict'

const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const behavior = new Set(['backlog', 'queued', 'review', 'blocked', 'done', 'canceled'])
const boundary = /^---\r?\n([\s\S]+?)\r?\n---\r?\n/
const digest = (value) => createHash('sha256').update(value).digest('hex')

function normalizeStages(stages) {
  if (!Array.isArray(stages) || stages.length > 30) throw new Error('最多可保存 30 个工作区阶段。')
  const ids = new Set()
  return stages.map((entry) => {
    const { id, color, status } = entry || {}
    const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
    if (typeof id !== 'string' || !idPattern.test(id) || ids.has(id) || !name || name.length > 80 ||
        /[\r\n]/.test(name) || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color) || !behavior.has(status)) {
      throw new Error('请为每个阶段填写名称、颜色和有效的执行行为。')
    }
    ids.add(id)
    return { id, name, color, status }
  })
}

function createWorkStageCatalog(directory, getTeam) {
  function filename(workspaceId) {
    if (typeof workspaceId !== 'string' || !idPattern.test(workspaceId) || !getTeam().workspaces.some(({ id }) => id === workspaceId)) {
      throw new Error('工作区不存在。')
    }
    return path.join(directory, workspaceId + '.md')
  }
  function load(workspaceId) {
    const target = filename(workspaceId)
    let source
    try { source = fs.readFileSync(target, 'utf8') }
    catch (error) {
      if (error.code === 'ENOENT') return { stages: [], revision: null }
      throw error
    }
    const [, header] = boundary.exec(source) || []
    if (!header) throw new Error('工作区阶段 Markdown 缺少文件头。')
    const parsed = JSON.parse(header)
    if (parsed.format !== 'pocket-work-stage-catalog/v1') throw new Error('工作区阶段 Markdown 格式无效。')
    return { stages: normalizeStages(parsed.stages), revision: digest(source) }
  }
  function save({ workspaceId, stages, expectedRevision } = {}) {
    const target = filename(workspaceId)
    if (load(workspaceId).revision !== expectedRevision) throw new Error('工作区阶段已更新，请关闭目录后重新打开。')
    const catalog = normalizeStages(stages)
    const metadata = { format: 'pocket-work-stage-catalog/v1', stages: catalog }
    const content = '---\n' + JSON.stringify(metadata, null, 2) + '\n---\n\n# 工作区自定义阶段\n\n' +
      catalog.map(({ name, color, status }) => '- ' + name + ' · ' + color + ' · ' + status).join('\n') + '\n'
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temp = target + '.' + randomUUID() + '.tmp'
    try {
      fs.writeFileSync(temp, content, { mode: 0o600, flag: 'wx' })
      fs.renameSync(temp, target)
    } finally { fs.rmSync(temp, { force: true }) }
    return { stages: catalog, revision: digest(content) }
  }
  return { load, save }
}

module.exports = { createWorkStageCatalog }
