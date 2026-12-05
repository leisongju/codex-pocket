'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const stages = new Set(['backlog', 'queued', 'running', 'review', 'blocked', 'done'])
const validId = /^[\w-]{1,128}$/

function stageTemplates(directory, getTeam) {
  function folder(workspaceId) {
    if (!validId.test(workspaceId) || !getTeam().workspaces.some(w => w.id === workspaceId)) throw new Error('工作区已移除。')
    return path.join(directory, workspaceId)
  }

  function list(workspaceId) {
    const root = folder(workspaceId)
    if (!fs.existsSync(root)) return []
    return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => {
      const text = fs.readFileSync(path.join(root, entry.name), 'utf8')
      const [, header, body] = /^---\n([^\n]+)\n---\n([\s\S]*)$/.exec(text) || []
      if (!header) throw new Error('阶段模板文件格式无效：' + entry.name)
      const value = JSON.parse(header)
      const rules = {}
      for (const block of body.split(/^<!-- pocket-stage /m).slice(1)) {
        const split = block.indexOf(' -->\n')
        const { stage, ...rule } = JSON.parse(block.slice(0, split))
        if (!stages.has(stage)) throw new Error('模板阶段无效。')
        rules[stage] = { ...rule, instructions: block.slice(split + 5).trim() || undefined }
      }
      return { id: entry.name.slice(0,-3), name: value.name, rules }
    }).sort((a,b) => a.name.localeCompare(b.name))
  }
  function save({workspaceId,name,rules}) {
    const root = folder(workspaceId)
    if (typeof name !== 'string' || !name.trim() || /[\n\r]/.test(name) || name.length > 100 || !rules || typeof rules !== 'object') throw new Error('请输入阶段模板名及规则。')
    const existing = list(workspaceId).find(template => template.name === name.trim())
    const id = existing?.id || randomUUID()
    let content = '---\n' + JSON.stringify({ format: 'pocket-stage-template/v1', name: name.trim() }) + '\n---\n\n# ' + name.trim() + '\n'
    for (const [stage, rule] of Object.entries(rules)) {
      if (!stages.has(stage) || !rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error('模板阶段无效。')
      const { instructions = '', assignee, next, returnTo, autoDispatch } = rule
      if ((next && !stages.has(next)) || (returnTo && !stages.has(returnTo))) throw new Error('请选择有效的后续阶段。')
      if (assignee) {
        const records = getTeam()
        const collections = {agent:records.agents, squad:records.squads, member:records.members}
        if (!Object.hasOwn(collections, assignee.kind) || !collections[assignee.kind]?.some(entry => entry.id === assignee.id && entry.workspaceId === workspaceId)) throw new Error('请选择当前工作区的接手人。')
      }
      if (typeof instructions !== 'string' || instructions.length > 12000 || /^<!-- pocket-stage /m.test(instructions)) throw new Error('阶段说明无效。')
      content += '\n<!-- pocket-stage ' + JSON.stringify({stage, assignee, next, returnTo, autoDispatch}) + ' -->\n' + instructions.trim() + '\n'
    }
    fs.mkdirSync(root, { recursive:true, mode:0o700 })
    const temp = path.join(root, randomUUID() + '.tmp')
    try { fs.writeFileSync(temp,content,{flag:'wx',mode:0o600}); fs.renameSync(temp,path.join(root,id+'.md')) }
    finally { fs.rmSync(temp,{force:true}) }
    return { id, name: name.trim(), rules }
  }
  return { list, save }
}
module.exports = { stageTemplates }
