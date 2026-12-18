const { randomUUID, randomInt } = require('node:crypto')
const avatarDefaults = require('./agent-avatar-defaults.json')
const fs = require('node:fs')
const path = require('node:path')

const collections = {
  workspace: 'workspaces', project: 'projects', agent: 'agents', squad: 'squads', member: 'members',
}
const roles = new Set(['owner', 'admin', 'member'])
const projectStatuses = new Set(['planned', 'in_progress', 'paused', 'completed', 'canceled'])
const priorities = new Set(['none', 'low', 'normal', 'high', 'urgent'])
const stages = new Set(['backlog', 'queued', 'running', 'review', 'blocked', 'done'])
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/

function label(value, length = 120) {
  return typeof value === 'string' ? value.trim().slice(0, length) : ''
}

function projectGroup(value, previous) {
  if (value == null) return undefined
  if (typeof value !== 'string') throw new Error('项目分组请填写名称，留空可取消分组。')
  const name = value.trim()
  // Keep existing labels editable even if an older client stored a path here.
  if (name !== previous && (path.posix.isAbsolute(name) || name.startsWith('~/'))) {
    throw new Error('项目分组只填写分组名称。请将路径填入项目目录（directory）。')
  }
  if (name.length > 100) throw new Error('项目分组名称不能超过 100 个字符。')
  return name || undefined
}

function identifier(value) {
  if (typeof value !== 'string' || !safeId.test(value)) throw new Error('标识格式无效。')
  return value
}

function agentIcon(record, prior) {
  const value = record.icon ?? (prior && (prior.icon || 'auto:classic'))
  const prefix = 'data:image/webp;base64,'
  if (typeof value === 'string' && value.startsWith('data:')) {
    if (value.startsWith(prefix) && value.length <= prefix.length + 4 * Math.ceil(32768 / 3)) {
      const image = Buffer.from(value.slice(prefix.length), 'base64')
      if (image.length >= 20 && image.length <= 32768 && image.toString('ascii', 0, 4) === 'RIFF' &&
          image.toString('ascii', 8, 12) === 'WEBP' && image.readUInt32LE(4) + 8 === image.length) {
        return prefix + image.toString('base64')
      }
    }
    throw new Error('头像图片无效，请重新选择。')
  }
  const icon = label(value, 40)
  return icon && icon !== 'auto:v2' ? icon : 'emoji:' + avatarDefaults[randomInt(avatarDefaults.length)]
}

function skillReferences(value, host) {
  const isAbsolute = host.alias ? path.posix.isAbsolute : path.isAbsolute
  return (Array.isArray(value) ? value : []).slice(0, 20).flatMap((entry) => {
    const name = label(entry?.name, 128)
    const filename = label(entry?.path, 3000)
    return name && isAbsolute(filename) && !/[\r\n\0]/.test(filename) ? [{ name, path: filename }] : []
  })
}

function agentEnvironment(value) {
  if (value == null) return undefined
  if (!Array.isArray(value) || value.length > 32) throw new Error('每个智能体最多设置 32 个环境变量。')
  const names = new Set()
  return value.map(({ name, value }) => {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,95}$/.test(name) || names.has(name.toUpperCase()) ||
        typeof value !== 'string' || value.length > 4000 || value.includes('\0')) throw new Error('环境变量名称或值无效，名称不能重复。')
    names.add(name.toUpperCase())
    return { name, value }
  })
}

function publicTeamSnapshot(state) {
  return { ...state, agents: state.agents.map(({ environment, ...agent }) => ({
    ...agent, icon: agent.icon || 'auto:classic',
    ...(environment?.length ? { environmentNames: environment.map(({ name }) => name) } : {}),
  })) }
}

function workspaceOwner(workspaceId) {
  return { id: workspaceId + '-owner', workspaceId, name: '我', role: 'owner' }
}

function atomicText(filename, content) {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
  const temporary = filename + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' })
    fs.renameSync(temporary, filename)
  } finally { fs.rmSync(temporary, { force: true }) }
}

function atomicJson(filename, value) { atomicText(filename, JSON.stringify(value, null, 2) + '\n') }

const goalBoundary = '\n<!-- codex-pocket-project-goal -->\n'

function projectMarkdown(project) {
  const { name, description, goal, ...metadata } = project
  return `---\n${JSON.stringify({ format: 'codex-pocket-project/v1', ...metadata }, null, 2)}\n---\n\n# ${name}\n\n${description || ''}\n` +
    (goal ? `${goalBoundary}\n## 项目目标\n\n${goal}\n` : '')
}

function parseProject(source, id) {
  const normalized = source.replaceAll('\r\n', '\n')
  const end = normalized.indexOf('\n---\n', 4)
  if (!normalized.startsWith('---\n') || end < 0) throw new Error('项目文件缺少文件头。')
  const { format, ...metadata } = JSON.parse(normalized.slice(4, end))
  // With an empty description the newline before the goal marker belongs to goalBoundary.
  const match = /^# ([^\n]+)([\s\S]*)$/.exec(normalized.slice(end + 5).trimStart())
  if (id !== metadata.id || format !== 'codex-pocket-project/v1' || !match) throw new Error('项目 Markdown 格式无效。')
  const [description, goal] = match[2].split(goalBoundary)
  return { ...metadata, name: match[1].trim(), description: description.trim(),
    goal: goal?.replace(/^\s*## 项目目标\s*/, '').trim() || undefined }
}

function createLocalTeam({ filename, hosts, emit, references = () => false }) {
  const projectsDirectory = path.join(path.dirname(filename), 'projects')
  fs.mkdirSync(projectsDirectory, { recursive: true, mode: 0o700 })
  const projectPath = (id) => path.join(projectsDirectory, identifier(id) + '.md')
  let initial
  try { initial = JSON.parse(fs.readFileSync(filename, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const data = initial || {
    workspaces: [{ id: 'personal', name: '个人工作区', slug: 'personal', description: '', context: '', taskPrefix: 'CP' }],
    projects: [], agents: [], squads: [], members: [workspaceOwner('personal')], runs: [],
  }
  for (const run of data.runs) {
    if (run.status !== 'running') continue
    run.status = 'interrupted'
    run.finishedAt = Date.now()
  }
  for (const project of data.projects || []) {
    if (!fs.existsSync(projectPath(project.id))) atomicText(projectPath(project.id), projectMarkdown(project))
  }
  const diskProjects = new Map()
  function reloadProjects() {
    const next = []
    for (const entry of fs.readdirSync(projectsDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const id = entry.name.slice(0, -3)
      try {
        const source = fs.readFileSync(projectPath(id), 'utf8')
        const project = parseProject(source, id)
        if (!data.workspaces.some((scope) => scope.id === project.workspaceId)) continue
        diskProjects.set(id, source)
        next.push(project)
      } catch (error) {
        const previous = data.projects.find((project) => project.id === id)
        if (previous) next.push(previous)
        console.warn('Could not reload project Markdown:', error.message)
      }
    }
    const changed = JSON.stringify(next) !== JSON.stringify(data.projects)
    data.projects = next
    return changed
  }
  reloadProjects()
  const persistTeam = () => {
    const { projects: _projects, ...state } = data
    atomicJson(filename, state)
  }
  persistTeam()
  let reloadTimer
  const watcher = fs.watch(projectsDirectory, (_event, name) => {
    if (name && !String(name).endsWith('.md')) return
    clearTimeout(reloadTimer)
    reloadTimer = setTimeout(() => { if (reloadProjects()) emit(data) }, 150)
  })
  watcher.unref()

  function publish() {
    persistTeam()
    emit(data)
    return data
  }

  function save({ kind, record, sourceChat } = {}) {
    const collection = collections[kind]
    if (!collection || !record) throw new Error('无法保存此记录。')
    const id = identifier(record.id)
    const name = label(record.name).replace(/[\r\n]+/g, ' ')
    if (!name) throw new Error('请输入名称。')
    const prior = data[collection].find((item) => item.id === id)
    const description = label(record.description, 12000)
    let result
    if (kind === 'workspace') {
      const slug = prior?.slug || label(record.slug, 80).toLowerCase() || 'workspace-' + id.slice(0, 8)
      const prefix = label(record.taskPrefix, 8).toUpperCase()
      if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || data.workspaces.some((item) => item.id !== id && item.slug === slug)) {
        throw new Error('工作区标识应为唯一的小写字母、数字或连字符。')
      }
      if (!/^[A-Z][A-Z0-9]{0,7}$/.test(prefix)) throw new Error('任务前缀应为 1 至 8 位字母或数字，并以字母开头。')
      result = { id, name, slug, description, context: label(record.context, 30000), taskPrefix: prefix }
    } else {
      const workspaceId = identifier(record.workspaceId)
      if (!data.workspaces.some((item) => item.id === workspaceId)) throw new Error('工作区不存在。')
      if (prior && prior.workspaceId !== workspaceId) throw new Error('记录所属工作区无法更改。')
      const base = { id, workspaceId, name }
      if (kind === 'agent' || kind === 'project') {
        const hostId = identifier(record.hostId)
        const host = hosts().find((entry) => entry.id === hostId)
        if (!host) throw new Error('请选择有效的执行环境。')
        const directory = label(record.directory, 3000)
        if (directory && !(host.alias ? path.posix : path).isAbsolute(directory)) throw new Error('请输入绝对项目路径。')
        if (kind === 'project') {
          const color = /^#[0-9a-f]{6}$/i.test(record.color) ? record.color : undefined
          const environments = (Array.isArray(record.environments) ? record.environments : []).map((entry) => {
            const profile = hosts().find((item) => item.id === entry.hostId)
            const folder = label(entry.directory, 3000)
            if (!profile || !(profile.alias ? path.posix : path).isAbsolute(folder)) throw new Error('备用目录必须使用有效环境和绝对路径。')
            return { hostId: profile.id, directory: folder }
          }).filter((entry, i, entries) => entries.findIndex((other) => other.hostId === entry.hostId && other.directory === entry.directory) === i)
          const defaultAgentId = record.defaultAgentId || undefined
          if (defaultAgentId && !data.agents.some((agent) => agent.id === defaultAgentId && agent.workspaceId === workspaceId)) {
            throw new Error('默认 Agent 必须属于当前工作区。')
          }
          const stageHandoffs = {}
          for (const stage of stages) {
            const rule = record.stageHandoffs?.[stage]
            if (!rule) continue
            const assignee = rule.assignee
            const assignees = { agent: data.agents, member: data.members, squad: data.squads }
            if (assignee && (!Object.hasOwn(assignees, assignee.kind) || !assignees[assignee.kind].some((entry) =>
              entry.id === assignee.id && entry.workspaceId === workspaceId))) throw new Error('阶段接手人必须属于当前工作区。')
            stageHandoffs[stage] = { assignee, instructions: label(rule.instructions, 12000) || undefined,
              next: stages.has(rule.next) ? rule.next : undefined, returnTo: stages.has(rule.returnTo) ? rule.returnTo : undefined,
              autoDispatch: rule.autoDispatch === true && ['agent', 'squad'].includes(assignee?.kind) || undefined }
          }
          const customStages = (Array.isArray(record.customStages) ? record.customStages : []).slice(0, 30).map((entry) => {
            const id = identifier(entry.id)
            const name = label(entry.name, 80).replace(/[\r\n]+/g, ' ')
            const color = /^#[0-9a-f]{6}$/i.test(entry.color) ? entry.color : '#777777'
            if (!name || !['backlog', 'queued', 'review', 'blocked', 'done', 'canceled'].includes(entry.status)) throw new Error('请输入有效的自定义阶段和执行行为。')
            return { id, name, color, status: entry.status }
          })
          if (new Set(customStages.map(({ id }) => id)).size !== customStages.length) throw new Error('自定义阶段编号重复。')
          let serviceUrl
          if (record.serviceUrl) {
            const url = new URL(label(record.serviceUrl, 3000))
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('请输入不含凭据的 HTTP 或 HTTPS 服务地址。')
            serviceUrl = url.href
          }
          result = { ...base, description, hostId, directory, color, serviceUrl, folder: projectGroup(record.folder, prior?.folder),
            pinned: record.pinned === true || undefined, archivedAt: Number.isSafeInteger(record.archivedAt) && record.archivedAt > 0 ? record.archivedAt : undefined,
            customStages: customStages.length ? customStages : undefined, defaultAgentId, goal: label(record.goal, 24000) || undefined,
            dueAt: Number.isSafeInteger(record.dueAt) && record.dueAt > 0 ? record.dueAt : undefined,
            maxConcurrent: Number.isSafeInteger(record.maxConcurrent) && record.maxConcurrent >= 1 && record.maxConcurrent <= 64 ? record.maxConcurrent : undefined,
            status: projectStatuses.has(record.status) ? record.status : undefined,
            priority: priorities.has(record.priority) ? record.priority : undefined,
            stageHandoffs: Object.keys(stageHandoffs).length ? stageHandoffs : undefined,
            serializeDirectory: record.serializeDirectory === true || undefined,
            environments: environments.length ? environments : undefined }
        } else {
          const ownerId = record.ownerId || prior?.ownerId || workspaceOwner(workspaceId).id
          if (!data.members.some((member) => member.id === ownerId && member.workspaceId === workspaceId)) {
            throw new Error('智能体所有者必须是当前工作区成员。')
          }
          const projectId = record.projectId || undefined
          if (projectId && !data.projects.some((project) => project.id === projectId && project.workspaceId === workspaceId)) {
            throw new Error('Agent 项目必须属于当前工作区。')
          }
          const starters = (Array.isArray(record.starters) ? record.starters : []).slice(0, 16).map((entry) => ({
            label: label(entry?.label, 80), prompt: label(entry?.prompt, 16000),
          })).filter((entry) => entry.label && entry.prompt)
          // Keep legacy agent selections in existing records. Only explicit chat selections are sent to Codex.
          const skills = record.skills === undefined ? prior?.skills : skillReferences(record.skills, host)
          if (Object.hasOwn(record, 'environment') && prior && record.environmentRevision !== prior.environmentRevision)
            throw new Error('环境变量已被其他窗口更新，请重新打开设置。')
          const environment = Object.hasOwn(record, 'environment') ? agentEnvironment(record.environment) : prior?.environment
          const environmentRevision = JSON.stringify(environment || []) === JSON.stringify(prior?.environment || [])
            ? prior?.environmentRevision : randomUUID()
          const icon = agentIcon(record, prior)
          let chat = prior?.chat?.hostId === hostId ? prior.chat : undefined
          if (sourceChat) {
            const { sessionId, directory: sourceDirectory } = sourceChat
            const paths = host.alias ? path.posix : path
            if (sourceChat.hostId !== hostId || typeof sessionId !== 'string' || !/^[\w:-]{1,128}$/.test(sessionId) ||
                (sourceDirectory && (typeof sourceDirectory !== 'string' || !paths.isAbsolute(sourceDirectory) || /[\r\n\0]/.test(sourceDirectory)))) {
              throw new Error('来源会话与智能体的执行环境不一致。')
            }
            chat = { hostId, sessionId, directory: sourceDirectory || directory, startedAt: Date.now() }
          }
          result = { ...base, description, hostId, directory, icon, role: label(record.role), instructions: label(record.instructions, 30000),
            model: label(record.model) || undefined, effort: label(record.effort, 40) || undefined, tier: label(record.tier, 40) || undefined,
            starters: starters.length ? starters : undefined, skills: skills?.length ? skills : undefined, ownerId, projectId,
            environment, environmentRevision,
            archivedAt: prior?.archivedAt, chat, planningSessions: prior?.planningSessions }
        }
      } else if (kind === 'squad') {
        const leadId = identifier(record.leadId)
        const agentIds = [...new Set([leadId, ...(Array.isArray(record.agentIds) ? record.agentIds : [])])]
        if (!agentIds.every((agentId) => data.agents.some((agent) => agent.id === agentId && agent.workspaceId === workspaceId))) {
          throw new Error('小队成员必须属于此工作区。')
        }
        const memberRoles = Object.fromEntries(agentIds.map((agentId) => [agentId, label(record.memberRoles?.[agentId], 240)]).filter(([, role]) => role))
        result = { ...base, description, leadId, agentIds, memberRoles, directHandoff: record.directHandoff === true || undefined, instructions: label(record.instructions, 30000) || undefined }
      } else {
        const role = id === workspaceOwner(workspaceId).id ? 'owner' : record.role
        if (!roles.has(role)) throw new Error('请选择有效的成员角色。')
        result = { ...base, role, email: label(record.email, 250) || undefined }
      }
    }
    if (kind === 'project') {
      const destination = projectPath(id)
      if (fs.existsSync(destination) && fs.readFileSync(destination, 'utf8') !== diskProjects.get(id)) {
        throw new Error('项目 Markdown 已在外部更新，请重新打开项目后保存。')
      }
      const source = projectMarkdown(result)
      atomicText(destination, source)
      diskProjects.set(id, source)
    }
    const index = data[collection].findIndex((item) => item.id === id)
    if (index === -1) {
      data[collection].push(result)
      if (kind === 'workspace') data.members.push(workspaceOwner(id))
    } else data[collection][index] = result
    return publish()
  }

  function readAgentEnvironment({ id, workspaceId } = {}) {
    const agent = data.agents.find((entry) => entry.id === id && entry.workspaceId === workspaceId)
    if (!agent) throw new Error('找不到本工作区的智能体。')
    return { revision: agent.environmentRevision, entries: agent.environment || [] }
  }

  function archiveAgent({ id, archived } = {}) {
    const agent = data.agents.find((entry) => entry.id === id)
    if (!agent) throw new Error('找不到智能体。')
    if (archived && data.runs.some((run) => run.agentId === id && run.status === 'running')) throw new Error('请等待该智能体结束当前运行。')
    agent.archivedAt = archived ? Date.now() : undefined
    return publish()
  }

  function remove({ kind, id } = {}) {
    const collection = collections[kind]
    if (!collection) throw new Error('无法移除此记录。')
    const row = data[collection].find((item) => item.id === id)
    if (!row) return data
    if (kind === 'workspace') throw new Error('工作区资料应先迁移后再移除。')
    if (kind === 'member' && row.id === workspaceOwner(row.workspaceId).id) throw new Error('工作区的当前用户不能移除。')
    if ((kind === 'agent' && (data.squads.some((squad) => squad.agentIds.includes(id)) || data.projects.some((project) => project.defaultAgentId === id)))
        || (kind === 'project' && data.agents.some((agent) => agent.projectId === id))
        || (kind === 'member' && data.agents.some((agent) => agent.ownerId === id)) || references(kind, id)) {
      throw new Error('此记录仍用于小队、任务或自动化。请先更换关联。')
    }
    if (kind === 'project') {
      fs.rmSync(projectPath(id), { force: true })
      diskProjects.delete(id)
    }
    data[collection] = data[collection].filter((item) => item.id !== id)
    return publish()
  }

  function recordRun(run) {
    const index = data.runs.findIndex((item) => item.id === run.id)
    if (index >= 0) data.runs[index] = { ...data.runs[index], ...run }
    else data.runs.unshift(run)
    const current = data.runs[Math.max(0, index)]
    if (current.chat && current.sessionId && current.agentId && !current.workId && !current.squadId) {
      const agent = data.agents.find((entry) => entry.id === current.agentId && entry.hostId === current.hostId)
      if (agent && current.environmentRevision === agent.environmentRevision && current.startedAt >= (agent.chat?.startedAt || 0)) {
        agent.chat = { sessionId: current.sessionId, hostId: current.hostId, directory: current.directory,
          startedAt: current.startedAt, scope: current.chatScope }
      }
    }
    data.runs = data.runs.filter((item, i) => i < 250 || item.status === 'running')
    publish()
  }

  function readPlanningSession(agentId, key) {
    return data.agents.find((agent) => agent.id === agentId)?.planningSessions?.[key]
  }

  function savePlanningSession(agentId, key, sessionId) {
    const agent = data.agents.find((entry) => entry.id === agentId)
    if (!agent || readPlanningSession(agentId, key) === sessionId) return
    agent.planningSessions = { ...agent.planningSessions, [key]: sessionId }
    publish()
  }

  function projectForDirectory({ workspaceId, hostId, directory }) {
    const host = hosts().find((item) => item.id === hostId)
    if (!host) return
    const paths = host.alias ? path.posix : path
    const canonical = (value) => {
      const normalized = paths.normalize(value)
      return normalized.endsWith(paths.sep) && normalized !== paths.parse(normalized).root ? normalized.slice(0, -1) : normalized
    }
    const folder = canonical(directory)
    const name = paths.basename(folder)
    if (!name || !paths.isAbsolute(folder)) return
    const existing = data.projects.find((project) => project.workspaceId === workspaceId && [project, ...(project.environments || [])]
      .some((entry) => entry.hostId === hostId && entry.directory && canonical(entry.directory) === folder))
    if (existing) return existing.id
    const id = randomUUID()
    save({ kind: 'project', record: { id, workspaceId, hostId, directory: folder, name } })
    return id
  }

  function reorderAgents({ workspaceId, sourceId, targetId, after = false } = {}) {
    const source = data.agents.find(agent => agent.id === sourceId)
    const target = data.agents.find(agent => agent.id === targetId)
    if (!source || !target || source.workspaceId !== workspaceId || target.workspaceId !== workspaceId ||
        !!source.archivedAt !== !!target.archivedAt) throw new Error('只能调整当前工作区同一列表的 Agent。')
    if (source === target) return data
    const agents = data.agents.filter(agent => agent !== source)
    agents.splice(agents.indexOf(target) + Number(after === true), 0, source)
    data.agents = agents
    publish()
    return data
  }

  return { load: () => data, save, remove, archiveAgent, reorderAgents, readAgentEnvironment, recordRun, readPlanningSession, savePlanningSession, projectForDirectory, projectPath, projectMarkdown,
    shutdown() { clearTimeout(reloadTimer); watcher.close() } }
}

module.exports = { createLocalTeam, publicTeamSnapshot, workspaceOwner }
