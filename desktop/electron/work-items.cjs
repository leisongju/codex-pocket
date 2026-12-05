const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const workStatusLabels = {
  backlog: '待规划', queued: '待办', claimed: '已领取', running: '进行中', review: '审核中',
  blocked: '已阻塞', done: '已完成', failed: '执行失败', canceled: '已取消',
}
const priorities = ['none', 'low', 'normal', 'high', 'urgent']
const assigneeKinds = ['member', 'agent', 'squad']
const validId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const persistedFields = ['workspaceId', 'status', 'priority', 'projectId', 'hostId', 'directory', 'assignee', 'subscribers', 'labels',
  'sourceSessionId', 'sourceHostId', 'sourceDirectory', 'reuseSourceSession', 'parentId', 'dependencies', 'acceptance', 'summary',
  'reviewRequired', 'isolate', 'dueAt', 'workflowId']
const editableFields = ['title', 'description', ...persistedFields]
const validDispatchTime = (value) => Number.isSafeInteger(value) && value > 0

function safeId(id) {
  if (typeof id !== 'string' || !validId.test(id)) throw new Error('任务标识不正确。')
  return id
}

function serialize(item, prefix) {
  const { title, description, ...state } = item
  const taskNumber = prefix + '-' + item.number
  const notes = [item.acceptance && '## 验收要求\n\n' + item.acceptance, item.summary && '## 结论与交付\n\n' + item.summary]
  if (item.parentId) notes.push(`上级任务：[${item.parentId}](./${item.parentId}.md)`)
  if (item.dependencies?.length) notes.push('前置任务：' + item.dependencies.map((id) => `[${id}](./${id}.md)`).join(' · '))
  if (item.handoffs?.length) notes.push('## 交接\n\n' + item.handoffs.map((handoff) =>
    `- ${handoff.agentName || handoff.agentId} · ${new Date(handoff.at).toISOString()}${handoff.note ? '\n\n  ' + handoff.note.replaceAll('\n', '\n  ') : ''}`).join('\n'))
  const appendix = notes.filter(Boolean).join('\n\n')
  return ['---', JSON.stringify({ format: 'codex-pocket-task/v1', ...state }, null, 2), '---', '',
    '# ' + title, '', '<!-- ' + taskNumber + ' · ' + workStatusLabels[item.status] + ' -->', '', description,
    ...(appendix ? ['', '<!-- codex-pocket-task-details -->', '', appendix] : []), ''].join('\n')
}

function parse(source, id) {
  const normalized = source.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) throw new Error('缺少任务文件头。')
  const end = normalized.indexOf('\n---\n', 4)
  if (end < 0) throw new Error('任务文件头缺少结束标记。')
  const { format, ...state } = JSON.parse(normalized.slice(4, end))
  if (format !== 'codex-pocket-task/v1' || state.id !== id || typeof state.workspaceId !== 'string' || !validId.test(state.workspaceId) ||
      !Object.hasOwn(workStatusLabels, state.status) || !Number.isSafeInteger(state.number) || state.number < 1 ||
      !Number.isFinite(state.createdAt) || !Number.isFinite(state.updatedAt) ||
      (state.labels !== undefined && (!Array.isArray(state.labels) || state.labels.some((value) => typeof value !== 'string'))) ||
      (state.subscribers !== undefined && (!Array.isArray(state.subscribers) || state.subscribers.some((value) => typeof value !== 'string')))) {
    throw new Error('任务文件头无效。')
  }
  const body = normalized.slice(end + 5).trimStart()
  const title = body.match(/^# (.+)(?:\n|$)/)?.[1]?.trim()
  if (!title) throw new Error('缺少任务标题。')
  const firstNewline = body.indexOf('\n')
  const description = firstNewline < 0 ? '' : body.slice(firstNewline + 1).replace(/^\s*<!-- [^\n]* -->\s*/, '')
    .split('\n<!-- codex-pocket-task-details -->')[0].trim()
  if (state.status !== 'queued' || !validDispatchTime(state.dispatchRequestedAt)) delete state.dispatchRequestedAt
  return { ...state, title, description, labels: state.labels || [], subscribers: state.subscribers || [] }
}

function createWorkItems({ directory, getTeam, getHosts, projectForDirectory, events }) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  let data = { items: [], errors: [] }
  let closing = false
  let timer
  let lastDispatchTime = 0

  function filename(id) { return path.join(directory, safeId(id) + '.md') }

  function reload(notify = true) {
    const previous = data
    const items = []
    const errors = []
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const id = entry.name.slice(0, -3)
      try {
        items.push(parse(fs.readFileSync(filename(id), 'utf8'), id))
      } catch (error) { errors.push({ filename: entry.name, message: error.message }) }
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number)
    data = { items, errors }
    if (notify && JSON.stringify(previous) !== JSON.stringify(data)) events(data)
  }

  function write(item, notify = true) {
    const destination = filename(item.id)
    const temporary = destination + '.' + randomUUID() + '.tmp'
    const prefix = getTeam().workspaces.find((workspace) => workspace.id === item.workspaceId)?.taskPrefix || 'CP'
    try {
      fs.writeFileSync(temporary, serialize(item, prefix), { mode: 0o600, flag: 'wx' })
      fs.renameSync(temporary, destination)
    } finally { fs.rmSync(temporary, { force: true }) }
    const items = data.items.filter((entry) => entry.id !== item.id)
    items.unshift(item)
    items.sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number)
    data = { ...data, items }
    if (notify) events(data)
    return item
  }

  function save(draft, internal = false, requestDispatch = false) {
    if (!draft || typeof draft !== 'object') throw new Error('任务数据无效。')
    const id = draft.id ? safeId(draft.id) : randomUUID()
    const before = data.items.find((item) => item.id === id)
    if (!before && fs.existsSync(filename(id))) throw new Error('已有同名任务文件，请先检查文件格式。')
    const edited = internal ? draft : Object.fromEntries(editableFields.filter((name) => Object.hasOwn(draft, name)).map((name) => [name, draft[name]]))
    const input = { ...before, ...edited }
    const team = getTeam()
    const workspaceId = safeId(input.workspaceId)
    if (!team.workspaces.some((item) => item.id === workspaceId) || (before && before.workspaceId !== workspaceId)) {
      throw new Error('任务必须属于一个有效工作区。')
    }
    const title = text(input.title, 180)
    if (!title || /[\r\n]/.test(title)) throw new Error('请输入一行任务名称。')
    const status = input.status || 'queued'
    if (!Object.hasOwn(workStatusLabels, status)) throw new Error('任务状态无效。')
    if (!internal && before?.status === 'running' && before.runId && status !== before.status) throw new Error('Codex 执行结束后可更改状态。')
    if (input.projectId && !team.projects.some((item) => item.id === input.projectId && item.workspaceId === workspaceId)) {
      throw new Error('所选项目与任务工作区不一致。')
    }
    if (input.hostId && input.hostId !== before?.hostId && !getHosts().some((host) => host.id === input.hostId)) {
      throw new Error('执行环境不存在。')
    }
    const directory = text(input.directory, 3000)
    const host = getHosts().find((entry) => entry.id === input.hostId)
    if (directory && !(host?.alias ? path.posix : path).isAbsolute(directory)) throw new Error('请输入绝对项目路径。')
    if (input.assignee) {
      const collection = { member: team.members, agent: team.agents, squad: team.squads }
      if (!assigneeKinds.includes(input.assignee.kind) ||
          !collection[input.assignee.kind].some((entry) => entry.workspaceId === workspaceId && entry.id === input.assignee.id)) {
        throw new Error('负责人必须属于当前工作区。')
      }
    }
    const projectId = input.projectId || (!before && draft.linkCurrentProject === true && input.hostId && directory
      ? projectForDirectory?.({ workspaceId, hostId: input.hostId, directory })
      : undefined)
    const parentId = input.parentId || undefined
    const dependencies = Array.isArray(input.dependencies) ? [...new Set(input.dependencies.map(safeId))] : []
    if (!internal) {
      const siblings = new Map(data.items.filter((item) => item.workspaceId === workspaceId).map((item) => [item.id, item]))
      if ([...(parentId ? [safeId(parentId)] : []), ...dependencies].some((key) => key === id || !siblings.has(key))) {
        throw new Error('父任务和前置任务必须是当前工作区内的其他任务。')
      }
      function reachesTask(key, relationship, visited = new Set()) {
        if (key === id) return true
        if (visited.has(key)) return false
        visited.add(key)
        const related = siblings.get(key)?.[relationship]
        return (Array.isArray(related) ? related : related ? [related] : []).some((entry) => reachesTask(entry, relationship, visited))
      }
      if ((parentId && reachesTask(parentId, 'parentId')) || dependencies.some((key) => reachesTask(key, 'dependencies'))) {
        throw new Error('任务关联不能形成循环。')
      }
    }
    const now = Date.now()
    const number = before?.number || 1 + Math.max(0, ...data.items.filter((item) => item.workspaceId === workspaceId).map((item) => item.number))
    const completedAt = status === 'done' ? input.completedAt || now : undefined
    const manualTransition = !internal && before?.status !== status
    let dispatchRequestedAt
    if (status === 'queued') {
      if (requestDispatch) {
        lastDispatchTime = Math.max(now, lastDispatchTime + 1, (before?.dispatchRequestedAt || 0) + 1)
        dispatchRequestedAt = lastDispatchTime
      } else if (validDispatchTime(input.dispatchRequestedAt)) {
        dispatchRequestedAt = input.dispatchRequestedAt
      }
    }
    return write({
      ...input, id, number, workspaceId, title, description: text(input.description, 120000), status,
      ...(manualTransition ? { runId: undefined, automationId: undefined, error: undefined, tracking: undefined, queueReason: undefined,
        startedAt: status === 'running' ? now : undefined } : {}),
      priority: priorities.includes(input.priority) ? input.priority : 'normal',
      projectId, hostId: input.hostId || undefined, directory: directory || undefined,
      sourceSessionId: text(input.sourceSessionId, 128) || undefined, sourceHostId: text(input.sourceHostId, 128) || undefined,
      sourceDirectory: text(input.sourceDirectory, 3000) || undefined, reuseSourceSession: input.reuseSourceSession === true || undefined,
      parentId, dependencies: dependencies.length ? dependencies : undefined, acceptance: text(input.acceptance, 24000) || undefined,
      summary: text(input.summary, 32000) || undefined, reviewRequired: input.reviewRequired === true || undefined,
      isolate: input.isolate === true || undefined, dueAt: Number.isSafeInteger(input.dueAt) && input.dueAt > 0 ? input.dueAt : undefined,
      workflowId: input.workflowId ? safeId(input.workflowId) : undefined,
      assignee: input.assignee || undefined,
      labels: [...new Set((Array.isArray(input.labels) ? input.labels : []).map((value) => text(value, 40)).filter(Boolean))].slice(0, 15),
      subscribers: [...new Set((Array.isArray(input.subscribers) ? input.subscribers : []).filter((id) =>
        team.members.some((member) => member.id === id && member.workspaceId === workspaceId)))],
      createdAt: before?.createdAt || now, updatedAt: now, completedAt, dispatchRequestedAt,
    })
  }

  function enqueue(draft) {
    if (!draft || typeof draft !== 'object') throw new Error('任务数据无效。')
    return save({ ...draft, status: 'queued' }, false, true)
  }

  function handoff({ id, agentId, note } = {}) {
    const item = data.items.find((entry) => entry.id === safeId(id))
    if (!item) throw new Error('找不到此任务。')
    if (item.status === 'running' && item.runId) throw new Error('请先停止当前执行，或等待它结束后交接。')
    const agent = getTeam().agents.find((entry) => entry.id === agentId && entry.workspaceId === item.workspaceId)
    if (!agent) throw new Error('接手 Agent 必须属于当前工作区。')
    return save({ id, status: 'queued', assignee: { kind: 'agent', id: agent.id }, sessionId: undefined,
      sessionHostId: undefined, runId: undefined, reuseSourceSession: false, retryNewSession: true, tracking: undefined, queueReason: undefined,
      handoffs: [...(item.handoffs || []), { agentId, agentName: agent.name, fromAgentId: item.assignee?.id,
        sessionId: item.sessionId, hostId: item.sessionHostId, note: text(note, 24000), summary: item.summary, at: Date.now() }],
    }, true, true)
  }

  function withdraw(id) {
    const key = safeId(id)
    const item = data.items.find((entry) => entry.id === key)
    if (!item) throw new Error('找不到此任务。')
    if (item.status !== 'queued') throw new Error('任务已离开队列，不能撤回。')
    if (!validDispatchTime(item.dispatchRequestedAt)) return item
    return write({ ...item, dispatchRequestedAt: undefined, queueReason: undefined, updatedAt: Date.now() })
  }

  function failDispatch(id, requestedAt, reason) {
    const item = data.items.find((entry) => entry.id === id)
    if (item?.status !== 'queued' || item.dispatchRequestedAt !== requestedAt) return false
    write({
      ...item, status: 'failed', dispatchRequestedAt: undefined, runId: undefined, automationId: undefined,
      startedAt: undefined, completedAt: undefined, updatedAt: Date.now(),
      error: reason?.message || String(reason || '无法启动 Codex 任务。'),
    })
    return true
  }

  reload(false)
  for (const item of [...data.items]) {
    if (item.status === 'running' && item.runId) {
      const now = Date.now()
      const error = '应用退出时中断了对本次执行的跟踪，尚未收到会话标识。'
      write({ ...item, ...(item.sessionId && item.workflowRunId !== item.runId ? { tracking: 'reconnecting' }
        : { status: 'failed', error, attempts: item.attempts?.map((attempt) => attempt.id === item.runId
          ? { ...attempt, status: 'interrupted', finishedAt: now, error } : attempt) }), updatedAt: now }, false)
    }
  }
  const watcher = fs.watch(directory, (_event, name) => {
    if (closing || !name?.toString().endsWith('.md')) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (!closing) reload()
    }, 160)
  })
  watcher.unref()

  return {
    load: () => data,
    get: (id) => data.items.find((item) => item.id === id),
    save,
    enqueue,
    handoff,
    withdraw,
    failDispatch,
    filename,
    shutdown() { closing = true; clearTimeout(timer); watcher.close() },
  }
}

module.exports = { createWorkItems, workStatusLabels }
