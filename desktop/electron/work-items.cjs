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
  'reviewRequired', 'isolate', 'dueAt', 'workflowId', 'deliverables', 'allowCanceledDependencies']
const editableFields = ['title', 'description', ...persistedFields]
const bulkFields = ['projectId', 'priority', 'dueAt', 'labels', 'status', 'assignee']
const baseLane = (status) => ({ claimed: 'queued', failed: 'blocked' })[status] || status
const stages = new Set(['backlog', 'queued', 'running', 'review', 'blocked', 'done'])
const validDispatchTime = (value) => Number.isSafeInteger(value) && value > 0

function safeId(id) {
  if (typeof id !== 'string' || !validId.test(id)) throw new Error('任务标识不正确。')
  return id
}

function serialize(item, prefix) {
  const { title, description, ...state } = item
  const taskNumber = prefix + '-' + item.number
  const notes = [item.acceptance && '## 验收要求\n\n' + item.acceptance, item.summary && '## 结论与交付\n\n' + item.summary]
  if (item.workerRole && !item.assignee) notes.push('执行角色 · ' + item.workerRole)
  if (item.parentId) notes.push(`上级任务：[${item.parentId}](./${item.parentId}.md)`)
  if (item.dependencies?.length) notes.push('前置任务：' + item.dependencies.map((id) => `[${id}](./${id}.md)`).join(' · '))
  if (item.handoffs?.length) notes.push('## 交接\n\n' + item.handoffs.map((handoff) =>
    `- ${handoff.agentName || handoff.agentId} · ${new Date(handoff.at).toISOString()}${handoff.note ? '\n\n  ' + handoff.note.replaceAll('\n', '\n  ') : ''}`).join('\n'))
  if (item.deliverables?.length) notes.push('## 资料与交付文件\n\n' + item.deliverables.map((entry) =>
    '- ' + (entry.label ? entry.label + ' · ' : '') + entry.path).join('\n'))
  if (item.events?.length) notes.push('## 最近活动\n\n' + item.events.slice(-40).map((event) => {
    const transition = [workStatusLabels[event.fromStatus], workStatusLabels[event.toStatus]].filter(Boolean).join(' → ')
    const details = [transition, event.text?.replace(/\s+/g, ' ').slice(0, 500)].filter(Boolean).join(' · ')
    return '- ' + new Date(event.at).toISOString() + ' · ' + (details || event.kind)
  }).join('\n'))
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
      (state.subscribers !== undefined && (!Array.isArray(state.subscribers) || state.subscribers.some((value) => typeof value !== 'string'))) ||
      (state.events !== undefined && (!Array.isArray(state.events) || state.events.some((event) =>
        !event || typeof event.id !== 'string' || typeof event.kind !== 'string' || !Number.isSafeInteger(event.at) ||
        event.at < 0 || event.at > 8.64e15 || (event.text !== undefined && typeof event.text !== 'string'))))) {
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
  let diskFiles = new Map()

  function filename(id) { return path.join(directory, safeId(id) + '.md') }

  function reload(notify = true) {
    const previous = data
    const items = []
    const errors = []
    const files = new Map()
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const id = entry.name.slice(0, -3)
      try {
        const source = fs.readFileSync(filename(id), 'utf8')
        items.push(parse(source, id))
        files.set(id, source)
      } catch (error) { errors.push({ filename: entry.name, message: error.message }) }
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number)
    data = { items, errors }
    diskFiles = files
    if (notify && JSON.stringify(previous) !== JSON.stringify(data)) events(data)
  }

  function write(item, notify = true) {
    const prior = data.items.find((entry) => entry.id === item.id)
    const additions = []
    const timestamp = item.updatedAt
    function note(kind, text, details) { additions.push({ id: randomUUID(), at: timestamp, kind, text, ...details }) }
    if (!prior) note('created', '创建任务')
    if (prior && prior.status !== item.status) note('status', undefined, { fromStatus: prior.status, toStatus: item.status })
    if (prior?.assignee?.id !== item.assignee?.id || prior?.assignee?.kind !== item.assignee?.kind) {
      const collection = { member: 'members', agent: 'agents', squad: 'squads' }[item.assignee?.kind]
      const name = collection && getTeam()[collection].find((entry) => entry.id === item.assignee.id)?.name
      note('assignment', name || (item.assignee ? item.assignee.id : '取消分配'))
    }
    if (item.dispatchRequestedAt && item.dispatchRequestedAt !== prior?.dispatchRequestedAt) note('dispatch', '进入 Codex 执行队列')
    if (prior?.dispatchRequestedAt && !item.dispatchRequestedAt && item.status === 'queued') note('withdrawn', '撤回执行队列')
    if (item.handoffs?.length > (prior?.handoffs?.length || 0)) note('handoff', item.handoffs.at(-1).agentName)
    if (item.stageHandoff && (item.stageHandoff.stage !== prior?.stageHandoff?.stage || item.projectId !== prior?.projectId)) {
      note('stage', item.stageHandoff.instructions || '应用项目阶段交接', { toStatus: item.stageHandoff.stage })
    }
    if (item.automationRunId && item.automationRunId !== prior?.automationRunId) note('wake', '自动化触发')
    for (const attempt of item.attempts || []) {
      const earlier = prior?.attempts?.find((entry) => entry.id === attempt.id)
      if (!earlier || attempt.status !== earlier.status) note('attempt', attempt.error || ({
        running: '开始 Codex 执行', succeeded: 'Codex 执行完成', failed: 'Codex 执行失败', canceled: '取消 Codex 执行', interrupted: '执行状态待确认',
      })[attempt.status])
    }
    if (additions.length) item = { ...item, events: [...(prior?.events || []), ...additions] }
    const destination = filename(item.id)
    const temporary = destination + '.' + randomUUID() + '.tmp'
    const prefix = getTeam().workspaces.find((workspace) => workspace.id === item.workspaceId)?.taskPrefix || 'CP'
    let current
    try { current = fs.readFileSync(destination, 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (current !== diskFiles.get(item.id)) throw new Error('任务 Markdown 已在外部修改，请重新打开后再保存。')
    const source = serialize(item, prefix)
    try {
      fs.writeFileSync(temporary, source, { mode: 0o600, flag: 'wx' })
      fs.renameSync(temporary, destination)
    } finally { fs.rmSync(temporary, { force: true }) }
    diskFiles.set(item.id, source)
    const items = data.items.filter((entry) => entry.id !== item.id)
    items.unshift(item)
    items.sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number)
    data = { ...data, items }
    if (notify) events(data)
    return item
  }

  function save(draft, internal = false, requestDispatch = false, validateOnly = false) {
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
    let status = input.status || 'queued'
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
    const projectId = input.projectId || (!before && draft.linkCurrentProject === true && input.hostId && directory
      ? projectForDirectory?.({ workspaceId, hostId: input.hostId, directory })
      : undefined)
    const enteringStage = before?.status !== status || before?.projectId !== projectId
    const stage = baseLane(status)
    const rule = enteringStage && stages.has(stage) && team.projects.find((entry) => entry.id === projectId)?.stageHandoffs?.[stage]
    const sameDispatch = internal && before?.stageHandoff && ['queued', 'running'].includes(before.status) &&
      ['queued', 'running'].includes(status) && (before.dispatchRequestedAt || before.runId)
    const stageHandoff = sameDispatch ? before.stageHandoff : rule ? { ...rule, stage } : enteringStage ? undefined : before?.stageHandoff
    if (rule?.assignee && !internal) input.assignee = rule.assignee
    const dispatchStage = !internal && !!rule?.autoDispatch && draft.confirmStageDispatch === true &&
      ['agent', 'squad'].includes(input.assignee?.kind)
    if (dispatchStage) status = 'queued'
    if (input.assignee) {
      const collection = { member: team.members, agent: team.agents, squad: team.squads }
      if (!assigneeKinds.includes(input.assignee.kind) ||
          !collection[input.assignee.kind].some((entry) => entry.workspaceId === workspaceId && entry.id === input.assignee.id)) {
        throw new Error('负责人必须属于当前工作区。')
      }
    }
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
    const deliverables = (Array.isArray(input.deliverables) ? input.deliverables : []).slice(0, 60).map((entry) => {
      const file = text(entry?.path, 3000)
      const hostId = text(entry?.hostId, 128) || undefined
      if (!file || /[\r\n\0]/.test(file) || (hostId && !validId.test(hostId))) throw new Error('交付文件的路径或执行环境无效。')
      return { path: file, hostId, label: text(entry.label, 250) || undefined,
        directory: text(entry.directory, 3000) || undefined, sessionId: text(entry.sessionId, 128) || undefined }
    })
    let dispatchRequestedAt
    if (status === 'queued') {
      if (requestDispatch || dispatchStage) {
        lastDispatchTime = Math.max(now, lastDispatchTime + 1, (before?.dispatchRequestedAt || 0) + 1)
        dispatchRequestedAt = lastDispatchTime
      } else if (validDispatchTime(input.dispatchRequestedAt)) {
        dispatchRequestedAt = input.dispatchRequestedAt
      }
    }
    const result = {
      ...input, id, number, workspaceId, title, description: text(input.description, 120000), status,
      ...(manualTransition ? { runId: undefined, automationId: undefined, error: undefined, tracking: undefined, queueReason: undefined,
        startedAt: status === 'running' ? now : undefined } : {}),
      ...(!internal && (requestDispatch || dispatchStage) ? { automationRunId: undefined, automationId: undefined,
        automationChain: undefined, dispatchPrompt: undefined, retryAfter: undefined, retryAttemptId: undefined } : {}),
      priority: priorities.includes(input.priority) ? input.priority : 'normal',
      projectId, hostId: input.hostId || undefined, directory: directory || undefined,
      sourceSessionId: text(input.sourceSessionId, 128) || undefined, sourceHostId: text(input.sourceHostId, 128) || undefined,
      sourceDirectory: text(input.sourceDirectory, 3000) || undefined, reuseSourceSession: input.reuseSourceSession === true || undefined,
      parentId, dependencies: dependencies.length ? dependencies : undefined, acceptance: text(input.acceptance, 24000) || undefined,
      summary: text(input.summary, 32000) || undefined, reviewRequired: input.reviewRequired === true || undefined,
      isolate: input.isolate === true || undefined, dueAt: Number.isSafeInteger(input.dueAt) && input.dueAt > 0 ? input.dueAt : undefined,
      workflowId: input.workflowId ? safeId(input.workflowId) : undefined,
      position: before && baseLane(before.status) === baseLane(status) ? before.position : undefined,
      stageHandoff,
      allowCanceledDependencies: input.allowCanceledDependencies === true || undefined,
      deliverables: deliverables.length ? deliverables : undefined,
      assignee: input.assignee || undefined,
      labels: [...new Set((Array.isArray(input.labels) ? input.labels : []).map((value) => text(value, 40)).filter(Boolean))].slice(0, 15),
      subscribers: [...new Set((Array.isArray(input.subscribers) ? input.subscribers : []).filter((id) =>
        team.members.some((member) => member.id === id && member.workspaceId === workspaceId)))],
      createdAt: before?.createdAt || now, updatedAt: now, completedAt, dispatchRequestedAt,
    }
    return validateOnly ? result : write(result)
  }

  function enqueue(draft) {
    if (!draft || typeof draft !== 'object') throw new Error('任务数据无效。')
    const previous = draft.id && data.items.find((item) => item.id === draft.id)
    if (previous?.dispatchRequestedAt && previous.automationRunId) throw new Error('此任务已由自动化排队。可在任务详情中撤回。')
    return save({ ...draft, status: 'queued' }, false, true)
  }

  function createPlannedItems(drafts, { dispatch = false } = {}) {
    if (!Array.isArray(drafts) || !drafts.length || drafts.length > 12) throw new Error('任务计划必须包含 1 至 12 个任务。')
    const workspaceId = drafts[0]?.workspaceId
    const existing = new Map(data.items.filter((item) => item.workspaceId === workspaceId).map((item) => [item.id, item]))
    const seen = new Set(existing.keys())
    const pending = drafts.map((draft) => {
      const id = safeId(draft?.id)
      if (draft.workspaceId !== workspaceId || seen.has(id) || fs.existsSync(filename(id))) throw new Error('任务计划存在重复标识或工作区不一致。')
      if (draft.parentId && !existing.has(safeId(draft.parentId))) throw new Error('计划的父任务必须属于当前工作区。')
      if ((draft.dependencies || []).some((key) => !seen.has(safeId(key)))) throw new Error('任务计划存在未定义的依赖，或依赖顺序不正确。')
      seen.add(id)
      return save({ ...draft, status: dispatch ? 'queued' : 'backlog' }, true, false, true)
    })
    let number = Math.max(0, ...[...existing.values()].map((item) => item.number))
    const written = []
    try {
      for (const item of pending) {
        const dispatchRequestedAt = dispatch ? Math.max(Date.now(), lastDispatchTime + 1) : undefined
        if (dispatchRequestedAt) lastDispatchTime = dispatchRequestedAt
        written.push(write({ ...item, number: ++number, dispatchRequestedAt }, false))
      }
    } catch (error) {
      for (const item of written.reverse()) {
        const file = filename(item.id)
        try {
          if (fs.readFileSync(file, 'utf8') === diskFiles.get(item.id)) fs.rmSync(file)
        } catch { /* Preserve files changed or held by another process. */ }
      }
      reload(false)
      events(data)
      throw error
    }
    events(data)
    return written
  }

  function enqueueAutomation(draft, metadata) {
    const runId = safeId(metadata.automationRunId)
    const previous = data.items.find((item) => item.id === draft.id)
    if (previous?.automationRunId === runId) return previous
    if (previous?.status === 'running' || previous?.dispatchRequestedAt) throw new Error('此任务已在执行或排队。')
    return save({ ...draft, status: 'queued', automationRunId: runId, automationId: safeId(metadata.automationId),
      automationChain: (metadata.automationChain || []).map(safeId), dispatchPrompt: text(metadata.dispatchPrompt, 120000) || undefined,
      runId: undefined, workflowRunId: undefined, error: undefined, startedAt: undefined, tracking: undefined, queueReason: undefined,
      retryAfter: undefined, retryAttemptId: undefined,
    }, true, true)
  }

  function retryAttempt(id, attemptId, patch = {}) {
    const item = data.items.find((entry) => entry.id === safeId(id))
    const attempt = item?.attempts?.find((entry) => entry.id === safeId(attemptId))
    if (!attempt || attempt.status === 'running') throw new Error('请选择已结束的执行尝试。')
    if (item.status === 'running' || item.dispatchRequestedAt) throw new Error('当前任务已在执行或排队。')
    return save({ ...patch, id, status: 'queued', retryAttemptId: attemptId, runId: undefined, workflowRunId: undefined,
      startedAt: undefined, error: undefined, tracking: undefined, queueReason: undefined, retryAfter: undefined,
      automationId: undefined, automationRunId: undefined, automationChain: undefined, dispatchPrompt: undefined,
    }, true, true)
  }

  function selectItems(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 3000 || new Set(ids).size !== ids.length) throw new Error('任务列表无效。')
    const byId = new Map(data.items.map((entry) => [entry.id, entry]))
    const items = ids.map((id) => byId.get(safeId(id)))
    if (items.some((item) => !item || item.workspaceId !== items[0]?.workspaceId)) throw new Error('只能更改同一工作区内的任务。')
    return items
  }

  function reorder({ ids } = {}) {
    const items = selectItems(ids)
    const statuses = new Map(data.items.map((item) => [item.id, item.status]))
    function lane(item) {
      if (baseLane(item.status) !== 'queued') return baseLane(item.status)
      return item.dependencies?.some((id) => statuses.get(id) !== 'done' &&
        !(item.allowCanceledDependencies && statuses.get(id) === 'canceled')) ? 'blocked' : 'queued'
    }
    const selectedLane = lane(items[0])
    if (items.some((item) => lane(item) !== selectedLane)) throw new Error('只能在同一列内排序。')
    const requested = new Set(ids)
    let next = 0
    const ordered = data.items.filter((entry) => entry.workspaceId === items[0].workspaceId && lane(entry) === selectedLane)
      .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity) || b.updatedAt - a.updatedAt || b.number - a.number)
      .map((entry) => requested.has(entry.id) ? items[next++] : entry)
    try {
      for (const [position, item] of ordered.entries()) {
        if (item.position !== position) write({ ...item, position }, false)
      }
    } finally { events(data) }
    return data
  }

  function updateMany({ ids, patch } = {}) {
    const edits = Object.fromEntries(bulkFields.filter((field) => Object.hasOwn(patch || {}, field)).map((field) => [field, patch[field]]))
    if (!Object.keys(edits).length) return data
    const updates = selectItems(ids).map((item) => save({ ...edits, id: item.id }, false, false, true))
    try {
      for (const item of updates) write(item, false)
    } finally { events(data) }
    return data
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
    createPlannedItems,
    enqueueAutomation,
    retryAttempt,
    reorder,
    updateMany,
    handoff,
    withdraw,
    failDispatch,
    filename,
    shutdown() { closing = true; clearTimeout(timer); watcher.close() },
  }
}

module.exports = { createWorkItems, workStatusLabels }
