const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { currentExecutionChat } = require('../runtime/work-chat-binding.cjs')
const { settingsPatch } = require('../runtime/codex-thread-profile.cjs')
const { taskCode, taskSeries, createTaskCodeAllocator } = require('./task-code.cjs')
const { acceptanceCriteria } = require('./work-acceptance.cjs')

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
  'reviewRequired', 'isolate', 'plannedStartAt', 'dueAt', 'workflowId', 'deliverables', 'allowCanceledDependencies', 'customFields', 'customStageId', 'serviceUrl', 'executionSettings', 'continueAgentChat']
const editableFields = ['title', 'description', 'workerRole', ...persistedFields]
const bulkFields = ['projectId', 'priority', 'dueAt', 'labels', 'status', 'assignee', 'customStageId', 'hostId', 'directory']
const windowDate = (value) => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15 ? value : undefined
const normalizeFields = (values) => Object.fromEntries(Object.entries(values && typeof values === 'object' && !Array.isArray(values) ? values : {}).slice(0, 30)
  .filter(([key, value]) => /^[\p{L}\p{N} _-]{1,40}$/u.test(key) && (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)))
  .map(([key, value]) => [key, typeof value === 'string' ? text(value, 500) : value]))
function serviceUrl(value) {
  if (!value) return undefined
  const url = new URL(text(value, 3000))
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('请输入不含凭据的 HTTP 或 HTTPS 服务地址。')
  return url.href
}

function normalizeWorkExecutionSettings(value) {
  if (value == null) return undefined
  if (typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !['model', 'effort', 'tier'].includes(key))) {
    throw new Error('任务的 Codex 模型配置无效。')
  }
  try {
    const { model, effort, serviceTier: tier } = settingsPatch({
      model: value.model ?? undefined, effort: value.effort ?? undefined, tier: value.tier ?? undefined,
    })
    return model || effort || tier ? Object.fromEntries(Object.entries({ model, effort, tier }).filter(([, entry]) => entry !== undefined)) : undefined
  } catch {
    throw new Error('任务的 Codex 模型配置无效。')
  }
}

const baseLane = (status) => ({ claimed: 'queued', failed: 'blocked' })[status] || status
const stages = new Set(['backlog', 'queued', 'running', 'review', 'blocked', 'done'])
const validDispatchTime = (value) => Number.isSafeInteger(value) && value > 0
const isActive = (item) => !item.archivedAt && !item.trashedAt
const workRunScope = (item) => ({ status: item.status, projectId: item.projectId, customStageId: item.customStageId, revision: item.stageRevision })
function workRunOwnsCard(item, runId) {
  if (item?.status !== 'running' || item.runId !== runId) return false
  const expected = item.attempts?.find(({ id }) => id === runId)?.stageScope
  const current = workRunScope(item)
  return !expected || Object.keys(current).every((key) => current[key] === expected[key])
}

function deliveryAttempt(item) {
  const attempts = item.attempts || []
  return (item.runId && attempts.find((attempt) => attempt.id === item.runId)) ||
    (item.sessionId && attempts.findLast((attempt) => attempt.sessionId === item.sessionId &&
      (!item.sessionHostId || attempt.hostId === item.sessionHostId)))
}

function handoffSource(item) {
  const attempt = deliveryAttempt(item)
  return {
    sessionId: attempt?.sessionId || item.sessionId,
    hostId: attempt?.hostId || item.sessionHostId,
    directory: attempt?.directory || item.directory,
    turnId: attempt?.turnId,
    summary: attempt?.summary || item.summary,
  }
}
const checksum = (source) => createHash('sha256').update(source).digest('hex')
const newestFirst = (a, b) => b.updatedAt - a.updatedAt || b.number - a.number

function replaceFile(destination, content) {
  const temp = destination + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, destination)
  } finally { fs.rmSync(temp, { force: true }) }
}

function safeId(id) {
  if (typeof id !== 'string' || !validId.test(id)) throw new Error('任务标识不正确。')
  return id
}

function serialize(item, prefix) {
  const { title, description, ...state } = item
  const taskNumber = taskCode(item, prefix)
  const notes = [item.mergedSources?.length && '## 合并来源\n\n' + item.mergedSources.map((source) => `- [#${source.number} · ${source.title}](./${source.id}.md)`).join('\n'), item.acceptance && '## 验收要求\n\n' + item.acceptance, item.summary && '## 结论与交付\n\n' + item.summary]
  if (item.trashedAt || item.archivedAt) notes.unshift(item.trashedAt ? '此任务在回收站中。' : '此任务已归档。')
  if (item.workerRole && !item.assignee) notes.push('执行角色 · ' + item.workerRole)
  if (item.comments?.length) notes.push('## 任务讨论\n\n' + item.comments.map((entry) =>
    '### ' + (entry.kind === 'changes_requested' ? '退回意见' : '留言') + ' · ' + new Date(entry.at).toISOString() +
    '\n\n' + (entry.quote ? entry.quote.split('\n').map((line) => '> ' + line).join('\n') + '\n\n' : '') + entry.body).join('\n\n'))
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
      [state.taskCode, state.legacyTaskCode].some(code => code !== undefined && (typeof code !== 'string' || !/^[A-Z][A-Z0-9]{0,7}-[1-9]\d*$/.test(code))) ||
      !Number.isFinite(state.createdAt) || !Number.isFinite(state.updatedAt) ||
      (state.comments !== undefined && (!Array.isArray(state.comments) || state.comments.some((entry) =>
        !entry || !validId.test(entry.id) || !Number.isSafeInteger(entry.at) || entry.at < 0 || entry.at > 8.64e15 ||
        entry.author !== 'user' || !['comment', 'changes_requested'].includes(entry.kind) || typeof entry.body !== 'string'))) ||
      [state.archivedAt, state.trashedAt].some((stamp) => stamp !== undefined && !validDispatchTime(stamp)) ||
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
    .split(/^<!-- codex-pocket-task-details -->$/m)[0].trim()
  if (!isActive(state) || state.status !== 'queued' || !validDispatchTime(state.dispatchRequestedAt)) delete state.dispatchRequestedAt
  if (Object.hasOwn(state, 'executionSettings')) state.executionSettings = normalizeWorkExecutionSettings(state.executionSettings)
  return { ...state, title, description, labels: state.labels || [], subscribers: state.subscribers || [] }
}

function createWorkItems({ directory, getTeam, getHosts, projectForDirectory, automationReference, events }) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  let data = { items: [], errors: [] }
  let itemsById = new Map()
  let closing = false
  let timer
  let lastDispatchTime = 0
  let diskFiles = new Map()
  const retirementName = '.retired-task-ids'
  const retirementFile = path.join(directory, retirementName)
  const receiptsDir = path.join(directory, '.execution-receipts')
  const submissionsDir = path.join(directory, '.planning-submissions')
  let retired = new Map()
  const pendingRemovals = new Set()
  const changedFiles = new Set()
  let rescan = false
  let projectedData
  let projection

  function snapshot() {
    if (projectedData !== data) {
      projectedData = data
      projection = { items: data.items.filter(isActive), archived: data.items.filter((item) => item.archivedAt && !item.trashedAt),
        trash: data.items.filter((item) => item.trashedAt), errors: data.errors }
    }
    return projection
  }

  function getActiveItem(id) {
    const item = itemsById.get(id)
    return item && isActive(item) ? item : undefined
  }

  function getDependency(id) {
    const item = itemsById.get(id)
    return item?.trashedAt ? undefined : item
  }

  function prepareFollowUp({ continueWorkId, workspaceId, previousThreadId }, host) {
    const profile = getHosts().find(entry => (entry.alias || '') === (host || ''))
    const card = getDependency(continueWorkId)
    if (!profile || !card || card.workspaceId !== workspaceId || !previousThreadId) throw new Error('关联任务或执行环境已变化，请重新打开任务。')
    const project = getTeam().projects.find(entry => entry.workspaceId === workspaceId && entry.id === card.projectId)
    const chats = [
      { sessionId: card.sessionId, hostId: card.sessionHostId },
      { sessionId: card.sourceSessionId, hostId: card.sourceHostId },
      card.planRequest, ...(card.attempts || []), ...(card.handoffs || []), ...(card.sourceChats || []),
    ]
    if (!chats.some(chat => chat?.sessionId === previousThreadId && (chat.hostId || card.hostId || project?.hostId || 'local') === profile.id)) {
      throw new Error('关联会话或执行环境已变化，请重新打开任务。')
    }
    const summary = card.summary || card.attempts?.findLast(attempt => attempt.summary)?.summary
    const instructions = [
      '以下内容来自原会话不可用时保留的任务记录，仅供回答当前追问。请勿据此重新执行任务。',
      (card.taskCode || '#' + card.number) + ' ' + card.title + '（' + workStatusLabels[card.status] + '）',
      card.description, card.acceptance && '验收要求：' + card.acceptance, summary && '已保存的执行结论：' + summary,
    ].filter(Boolean).join('\n\n')
    let linked = false
    function onEvent(event) {
      if (linked || event.type !== 'status' || !event.sessionId || !event.turnId || (event.host || '') !== (host || '')) return
      const item = getDependency(continueWorkId)
      if (!item || item.workspaceId !== workspaceId) return
      const prior = item.sourceChats || []
      if (prior.some(chat => chat.sessionId === event.sessionId && chat.hostId === profile.id)) return
      const chat = { followUp: true, previousThreadId, hostId: profile.id, directory: event.cwd, sessionId: event.sessionId, turnId: event.turnId }
      write({ ...item, sourceChats: [...prior, chat].slice(-16), updatedAt: Date.now() })
      linked = true
    }
    return { instructions, onEvent, titleTaskCode: card.taskCode || '#' + card.number }
  }

  function latestNumber(workspaceId) {
    return Math.max(0, ...data.items.filter((item) => item.workspaceId === workspaceId).map((item) => item.number),
      ...[...retired.values()].filter((item) => item.workspaceId === workspaceId).map((item) => item.number))
  }

  function taskNumbering() {
    return createTaskCodeAllocator([...data.items, ...retired.values()], getTeam(), projectForDirectory, getHosts())
  }

  function filename(id) { return path.join(directory, safeId(id) + '.md') }

  function refreshItem(id) {
    reloadChangedFiles([safeId(id) + '.md'])
    return getActiveItem(id)
  }

  function completionFile(id, runId) {
    return path.join(receiptsDir, safeId(id) + '.' + safeId(runId) + '.json')
  }

  function saveExecutionCompletion(id, runId, result) {
    fs.mkdirSync(receiptsDir, { recursive: true, mode: 0o700 })
    replaceFile(completionFile(id, runId), JSON.stringify({ id, runId, result }))
  }

  function executionCompletions() {
    if (!fs.existsSync(receiptsDir)) return []
    return fs.readdirSync(receiptsDir).filter((name) => name.endsWith('.json')).flatMap((name) => {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(receiptsDir, name), 'utf8'))
        return path.basename(completionFile(record.id, record.runId)) === name && record.result ? [record] : []
      } catch { return [] }
    })
  }

  function clearExecutionCompletion(id, runId) {
    fs.rmSync(completionFile(id, runId), { force: true })
  }

  function submissionFile({ scope, metadata }) {
    return path.join(submissionsDir, safeId(scope.workspaceId) + '.' + safeId(metadata.id) + '.json')
  }

  function savePlanSubmission(submission) {
    fs.mkdirSync(submissionsDir, { recursive: true, mode: 0o700 })
    replaceFile(submissionFile(submission), JSON.stringify(submission))
  }

  function planSubmissions() {
    if (!fs.existsSync(submissionsDir)) return []
    return fs.readdirSync(submissionsDir).filter((name) => name.endsWith('.json')).flatMap((name) => {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(submissionsDir, name), 'utf8'))
        return record.turnId && record.metadata?.sessionId && path.basename(submissionFile(record)) === name ? [record] : []
      } catch { return [] }
    })
  }

  function clearPlanSubmission(submission) {
    fs.rmSync(submissionFile(submission), { force: true })
  }

  function readTaskFile(name, previous, cleanRetired, inspect = false) {
    const id = name.slice(0, -3)
    try {
      if (inspect && !fs.lstatSync(path.join(directory, name)).isFile()) return {}
      const target = filename(id)
      const receipt = retired.get(id)
      if (receipt && pendingRemovals.has(id)) return {}
      const source = fs.readFileSync(target, 'utf8')
      if (receipt) {
        if (receipt.checksum !== checksum(source)) throw new Error('这个编号已永久删除，已保留外部修改过的文件。')
        if (cleanRetired) fs.unlinkSync(target)
        return {}
      }
      if (previous && source === diskFiles.get(id)) return { item: previous, source }
      const item = parse(source, id)
      return { item: previous && JSON.stringify(item) === JSON.stringify(previous) ? previous : item, source }
    } catch (error) {
      return error.code === 'ENOENT' ? {} : { error: { filename: name, message: error.message } }
    }
  }

  function publishChanges(items, errors, notify) {
    items.sort(newestFirst)
    if (items.length === data.items.length && items.every((item, index) => item === data.items[index]) &&
        errors.length === data.errors.length && errors.every((error, index) => error.filename === data.errors[index].filename &&
          error.message === data.errors[index].message)) return
    data = { items, errors }
    itemsById = new Map(items.map(item => [item.id, item]))
    if (notify) events(snapshot())
  }

  function reload(notify = true, cleanRetired = true) {
    const items = []
    const errors = []
    const files = new Map()
    // Commit permanent deletion before unlinking Markdown, so a crash cannot resurrect a card or replay its plan.
    try { retired = new Map(JSON.parse(fs.readFileSync(retirementFile, 'utf8'))) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const { item, source, error } = readTaskFile(entry.name, itemsById.get(entry.name.slice(0, -3)), cleanRetired)
      if (item) { items.push(item); files.set(item.id, source) }
      if (error) errors.push(error)
    }
    diskFiles = files
    publishChanges(items, errors, notify)
  }

  function reloadChangedFiles(names) {
    const items = new Map(itemsById)
    const errors = new Map(data.errors.map(error => [error.filename, error]))
    let changed = false
    for (const name of names) {
      const id = name.slice(0, -3)
      const previous = items.get(id)
      const priorError = errors.get(name)
      const { item, source, error } = readTaskFile(name, previous, true, true)
      if (item) { items.set(id, item); diskFiles.set(id, source) }
      else { items.delete(id); diskFiles.delete(id) }
      if (error) errors.set(name, error)
      else errors.delete(name)
      changed ||= previous !== item || priorError?.message !== error?.message
    }
    if (changed) publishChanges([...items.values()], [...errors.values()], true)
  }

  function write(item, notify = true) {
    const prior = itemsById.get(item.id)
    const additions = []
    const timestamp = item.updatedAt
    function note(kind, text, details) { additions.push({ id: randomUUID(), at: timestamp, kind, text, ...details }) }
    if (!prior) note('created', '创建任务')
    if ((item.comments?.length || 0) > (prior?.comments?.length || 0) && item.comments.at(-1).kind === 'changes_requested') {
      note('review', '提交退回意见')
    }
    if (prior && prior.trashedAt !== item.trashedAt) note(item.trashedAt ? 'trash' : 'restore', item.trashedAt ? '移入回收站' : '从回收站恢复')
    if (prior && prior.archivedAt !== item.archivedAt) note(item.archivedAt ? 'archive' : 'restore', item.archivedAt ? '归档任务' : '从归档恢复')
    if (prior && prior.projectId !== item.projectId) {
      const projectName = (id) => getTeam().projects.find((entry) => entry.id === id)?.name || '无项目'
      note('project', projectName(prior.projectId) + ' → ' + projectName(item.projectId), { fromProjectId: prior.projectId, toProjectId: item.projectId })
    }
    if (prior && prior.title !== item.title) note('edit', '修改标题')
    if (prior && prior.description !== item.description) note('edit', '修改任务说明')
    if (prior && (prior.dueAt !== item.dueAt || prior.plannedStartAt !== item.plannedStartAt)) note('schedule', '调整计划日期')
    if (prior && JSON.stringify(prior.deliverables) !== JSON.stringify(item.deliverables)) note('delivery', '更新交付文件')
    if (prior && prior.mergedSources?.length !== item.mergedSources?.length) note('merge', '合并重复任务')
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
    const prefix = getTeam().workspaces.find((workspace) => workspace.id === item.workspaceId)?.taskPrefix || 'CP'
    let current
    try { current = fs.readFileSync(destination, 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (current !== diskFiles.get(item.id)) throw Object.assign(
      new Error('任务 Markdown 已在外部修改，请重新打开后再保存。'), { code: 'POCKET_WORK_CONFLICT' })
    const source = serialize(item, prefix)
    replaceFile(destination, source)
    diskFiles.set(item.id, source)
    const items = data.items.filter((entry) => entry.id !== item.id)
    items.unshift(item)
    items.sort(newestFirst)
    data = { ...data, items }
    itemsById.set(item.id, item)
    if (notify) events(snapshot())
    return item
  }

  function save(draft, internal = false, requestDispatch = false, validateOnly = false, proposedDependencies) {
    if (!draft || typeof draft !== 'object') throw new Error('任务数据无效。')
    const id = draft.id ? safeId(draft.id) : randomUUID()
    const before = itemsById.get(id)
    const undo = draft.undoBoardState
    if (undo && (!before || before.status !== undo.status || before.customStageId !== undo.customStageId || before.stageRevision !== undo.revision)) {
      throw new Error('任务阶段已更新，请查看当前任务。')
    }
    if (draft.undoDispatchAt && (before?.status !== 'queued' || before.dispatchRequestedAt !== draft.undoDispatchAt)) {
      throw new Error('任务已离开本次队列，请查看当前执行。')
    }
    if (retired.has(id)) throw new Error('此任务已永久删除。')
    if (!internal && before?.remoteBoard && !(validateOnly && draft.expectedRunId && draft.expectedRunId === before.runId)) throw new Error('请先从 SSH 看板队列撤回该任务。')
    if (before && !isActive(before)) throw new Error('请先从归档或回收站恢复此任务。')
    if (!before && fs.existsSync(filename(id))) throw new Error('已有同名任务文件，请先检查文件格式。')
    const edited = internal ? draft : Object.fromEntries(editableFields.filter((name) => Object.hasOwn(draft, name)).map((name) => [name, draft[name]]))
    const input = { ...before, ...edited }
    const executionSettings = normalizeWorkExecutionSettings(input.executionSettings)
    if (!internal && !(validateOnly && draft.expectedRunId === before?.runId) && before?.status === 'running' && before.runId &&
        (input.assignee?.id !== before.assignee?.id || input.assignee?.kind !== before.assignee?.kind ||
          ['hostId', 'directory', 'projectId', 'isolate', 'workerRole'].filter((key) => !draft.moveWhileRunning || !['hostId', 'directory', 'projectId'].includes(key)).some((key) => (input[key] || undefined) !== (before[key] || undefined)))) {
      throw new Error('请先停止当前执行，或等待执行结束后更换负责人、角色或执行环境。')
    }
    const team = getTeam()
    const workspaceId = safeId(input.workspaceId)
    if (!team.workspaces.some((item) => item.id === workspaceId) || (before && before.workspaceId !== workspaceId)) {
      throw new Error('任务必须属于一个有效工作区。')
    }
    const title = text(input.title, 180)
    if (!title || /[\r\n]/.test(title)) throw new Error('请输入一行任务名称。')
    let status = input.status || 'queued'
    if (!Object.hasOwn(workStatusLabels, status)) throw new Error('任务状态无效。')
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
    const project = team.projects.find((entry) => entry.id === projectId)
    const changesProject = before?.projectId !== projectId
    const customStage = project?.customStages?.find((entry) => entry.id === input.customStageId)
    const explicitCustom = !internal && Object.hasOwn(draft, 'customStageId') && input.customStageId !== before?.customStageId
    if (explicitCustom && input.customStageId && !customStage) throw new Error('自定义阶段不属于该项目。')
    if (explicitCustom && customStage) status = customStage.status
    const dispatchToRunning = requestDispatch === 'running'
    if (dispatchToRunning && (status !== 'running' || customStage && customStage.status !== 'running')) {
      throw new Error('请选择进行中的阶段来启动 Codex。')
    }
    const defaultCustom = !internal && changesProject && !Object.hasOwn(draft, 'status') && !Object.hasOwn(draft, 'customStageId')
      ? project?.customStages?.find((entry) => entry.status === baseLane(status)) : undefined
    const nextCustomStage = defaultCustom?.id || (customStage && (customStage.status === baseLane(status) || internal && before?.customStageId === customStage.id &&
      ['queued', 'running'].includes(before?.status) && ['queued', 'running'].includes(status)) ? customStage.id : undefined)
    const enteringStage = before?.status !== status || changesProject || before?.customStageId !== nextCustomStage
    const detachRun = !internal && before?.status === 'running' && before.runId && enteringStage
    if (detachRun && draft.moveWhileRunning !== true) throw new Error('请确认在当前执行结束前移动任务。')
    if (detachRun && status === 'running') status = 'queued'
    const stage = baseLane(status)
    const rule = enteringStage && stages.has(stage) && project?.stageHandoffs?.[stage]
    const dispatchPlan = requestDispatch === 'plan'
    const sameDispatch = internal && before?.stageHandoff && ['queued', 'running'].includes(before.status) &&
      ['queued', 'running'].includes(status) && (before.dispatchRequestedAt || before.runId)
    const handoff = sameDispatch ? before.stageHandoff : rule ? { ...rule, stage } : enteringStage ? undefined : before?.stageHandoff
    const stageHandoff = dispatchPlan && handoff ? { ...handoff, assignee: input.assignee } : handoff
    if (rule?.assignee && !internal && !dispatchPlan && !undo) input.assignee = rule.assignee
    const dispatchStage = !internal && !!rule?.autoDispatch && draft.confirmStageDispatch === true &&
      ['agent', 'squad'].includes(input.assignee?.kind)
    if ((requestDispatch || dispatchStage) && before?.pendingChatTurns?.some(({ queuedAt }) => queuedAt > Date.now() - 7 * 86400_000)) {
      throw new Error('此任务有已发给 Codex 的排队消息，请等待它开始或先从会话撤回。')
    }
    if (dispatchStage || dispatchToRunning) status = 'queued'
    if (input.assignee) {
      const collection = { member: team.members, agent: team.agents, squad: team.squads }
      const selected = assigneeKinds.includes(input.assignee.kind) && collection[input.assignee.kind].find(entry => entry.workspaceId === workspaceId && entry.id === input.assignee.id)
      if (!selected) {
        throw new Error('负责人必须属于当前工作区。')
      }
      if (!internal && selected.archivedAt && (input.assignee.id !== before?.assignee?.id || requestDispatch || dispatchStage)) throw new Error('此 Agent 已停用，请选择其他接手人。')
    }
    const parentId = input.parentId || undefined
    const dependencies = Array.isArray(input.dependencies) ? [...new Set(input.dependencies.map(safeId))] : []
    if (!internal) {
      const siblings = new Map(data.items.filter((item) => item.workspaceId === workspaceId).map((item) => [item.id, item]))
      const invalidLink = (key, existing) => key === id || !siblings.has(key) || (siblings.get(key).trashedAt && !existing)
      if ((parentId && invalidLink(safeId(parentId), before?.parentId === parentId)) ||
          dependencies.some((key) => invalidLink(key, before?.dependencies?.includes(key)))) {
        throw new Error('父任务和前置任务必须是当前工作区内的其他任务。')
      }
      function reachesTask(key, relationship, visited = new Set()) {
        if (key === id) return true
        if (visited.has(key)) return false
        visited.add(key)
        const related = relationship === 'dependencies' && proposedDependencies?.has(key)
          ? proposedDependencies.get(key) : siblings.get(key)?.[relationship]
        return (Array.isArray(related) ? related : related ? [related] : []).some((entry) => reachesTask(entry, relationship, visited))
      }
      if ((parentId && reachesTask(parentId, 'parentId')) || dependencies.some((key) => reachesTask(key, 'dependencies'))) {
        throw new Error('任务关联不能形成循环。')
      }
    }
    const now = Date.now()
    const number = before?.number || 1 + latestNumber(workspaceId)
    const completedAt = status === 'done' ? input.completedAt || now : undefined
    const manualTransition = !internal && enteringStage
    const stageRevision = manualTransition && before ? randomUUID() : before?.stageRevision
    const executionChanged = !internal && before && (
      input.assignee?.id !== before.assignee?.id || input.assignee?.kind !== before.assignee?.kind ||
      projectId !== before.projectId || directory !== (before.directory || '') ||
      ['hostId', 'isolate', 'workerRole'].some((key) => (input[key] || undefined) !== (before[key] || undefined)))
    const formerProject = changesProject && before && team.projects.find((entry) => entry.id === before.projectId)
    const migratedChat = changesProject && executionChanged && currentExecutionChat(before, formerProject?.hostId)
    const preserveMigratedChat = migratedChat && !(before.attempts || []).some(attempt => attempt.sessionId === migratedChat.id && attempt.hostId === migratedChat.hostId) &&
      !(before.sourceChats || []).some(chat => chat.sessionId === migratedChat.id && chat.hostId === migratedChat.hostId && chat.migrated)
    const deliverables = (Array.isArray(input.deliverables) ? input.deliverables : []).slice(0, 60).map((entry) => {
      const file = text(entry?.path, 3000)
      const hostId = text(entry?.hostId, 128) || undefined
      if (!file || /[\r\n\0]/.test(file) || (hostId && !validId.test(hostId))) throw new Error('交付文件的路径或执行环境无效。')
      return { path: file, hostId, label: text(entry.label, 250) || undefined,
        directory: text(entry.directory, 3000) || undefined, sessionId: text(entry.sessionId, 128) || undefined,
        ...(entry.messageId ? { messageId: text(entry.messageId, 128) } : {}), ...(entry.version ? { version: text(entry.version, 120) } : {}),
        ...(typeof entry.snapshot === 'string' ? { snapshot: entry.snapshot.slice(0, 96000) } : {}) }
    })
    if (windowDate(input.plannedStartAt) && windowDate(input.dueAt) && input.plannedStartAt > input.dueAt) throw new Error('计划开始日期不能晚于截止日期。')
    let dispatchRequestedAt
    if (status === 'queued') {
      if (requestDispatch || dispatchStage) {
        dispatchRequestedAt = Math.max(now, lastDispatchTime + 1, (before?.dispatchRequestedAt || 0) + 1)
        if (!validateOnly) lastDispatchTime = dispatchRequestedAt
      } else if (!draft.undoDispatchAt && !manualTransition && validDispatchTime(input.dispatchRequestedAt)) {
        dispatchRequestedAt = input.dispatchRequestedAt
      }
    }
    const result = {
      ...input, id, number, workspaceId, stageRevision, title, description: text(input.description, 120000), status,
      ...(manualTransition ? { runId: undefined, automationId: undefined, error: undefined, tracking: undefined, queueReason: undefined,
        startedAt: status === 'running' ? now : undefined } : {}),
      ...(draft.undoDispatchAt && { queueReason: undefined }),
      ...(detachRun || executionChanged ? { sessionId: undefined, sessionHostId: undefined, runId: undefined,
        pendingChatTurns: undefined, tracking: undefined, reuseSourceSession: undefined, retryAttemptId: undefined, manualBinding: undefined,
        ...(executionChanged ? { retryNewSession: undefined } : {}) } : {}),
      ...(!internal && (requestDispatch || dispatchStage) ? { automationRunId: undefined, automationId: undefined,
        automationChain: undefined, dispatchPrompt: undefined, retryAfter: undefined, retryAttemptId: undefined } : {}),
      priority: priorities.includes(input.priority) ? input.priority : 'normal',
      workerRole: text(input.workerRole, 120) || undefined,
      executionSettings,
      projectId, customStageId: nextCustomStage,
      plannedStartAt: windowDate(input.plannedStartAt),
      customFields: Object.keys(input.customFields || {}).length ? normalizeFields(input.customFields) : undefined,
      serviceUrl: serviceUrl(input.serviceUrl),
      dispatchPlanId: draft.undoDispatchAt || requestDispatch && requestDispatch !== 'plan' ? undefined : input.dispatchPlanId,
      dispatchPlanPaused: dispatchRequestedAt && !requestDispatch ? input.dispatchPlanPaused : undefined,
      executionSessionMode: requestDispatch && requestDispatch !== 'plan' ? undefined : input.executionSessionMode,
      hostId: input.hostId || undefined, directory: directory || undefined,
      sourceSessionId: text(input.sourceSessionId, 128) || undefined, sourceHostId: text(input.sourceHostId, 128) || undefined,
      sourceDirectory: text(input.sourceDirectory, 3000) || undefined,
      ...(preserveMigratedChat && { sourceChats: [...(before.sourceChats || []), { sessionId: migratedChat.id, hostId: migratedChat.hostId,
        directory: migratedChat.directory || before.directory || formerProject?.directory || '', migrated: true }] }),
      reuseSourceSession: !detachRun && !(executionChanged && (before.sessionId || before.attempts?.length)) &&
        input.reuseSourceSession === true || undefined,
      parentId, dependencies: dependencies.length ? dependencies : undefined, acceptance: text(input.acceptance, 24000) || undefined,
      summary: text(input.summary, 32000) || undefined, reviewRequired: input.reviewRequired === true || undefined,
      continueAgentChat: (input.assignee?.kind === 'agent' && input.continueAgentChat === true &&
        (!executionChanged || Object.hasOwn(edited, 'continueAgentChat'))) || undefined,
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
    if (internal && result.status === 'running' && result.runId && result.runId !== before?.runId && result.attempts) {
      result.attempts = result.attempts.map((attempt) => attempt.id === result.runId ? { ...attempt, stageScope: workRunScope(result) } : attempt)
    }
    return validateOnly ? result : write(before ? result : taskNumbering()(result))
  }

  function enqueue(draft) {
    if (!draft || typeof draft !== 'object') throw new Error('任务数据无效。')
    const previous = draft.id && itemsById.get(draft.id)
    if (previous?.dispatchRequestedAt && previous.automationRunId) throw new Error('此任务已由自动化排队。可在任务详情中撤回。')
    if (draft.dispatchToRunning === true) {
      if (!previous || previous.workspaceId !== draft.workspaceId || !isActive(previous)) throw new Error('只能启动当前工作区的有效任务。')
      if (previous.remoteBoard) throw new Error('请先从 SSH 看板队列撤回该任务。')
      if (validDispatchTime(previous.dispatchRequestedAt) || previous.status === 'running' && (previous.runId || previous.workflowRunId)) return previous
      // Resolve the destination's handoff and custom stage now. Only a native run can mark it running.
      return runningDispatch(previous, draft)
    }
    return save({ ...draft, status: 'queued' }, false, true)
  }

  function runningDispatch(previous, draft, preview = false) {
    return save({ id: previous.id, status: 'running', customStageId: draft.customStageId,
      hostId: previous.hostId || draft.hostId,
      ...(Object.hasOwn(draft, 'executionSettings') && { executionSettings: draft.executionSettings }) }, false, 'running', preview)
  }

  function enqueueBatch(ids, assignments = new Map(), settings = new Map(), options = {}) {
    const items = selectItems(ids)
    const selected = new Set(ids)
    if (!(assignments instanceof Map) || [...assignments.keys()].some((id) => !selected.has(id))) {
      throw new Error('只能更改本次入队任务的负责人。')
    }
    if (!(settings instanceof Map) || [...settings.keys()].some((id) => !selected.has(id))) {
      throw new Error('只能更改本次入队任务的执行设置。')
    }
    const originals = new Map()
    const pending = items.map((item) => {
      if (!['backlog', 'queued', 'claimed'].includes(item.status) || validDispatchTime(item.dispatchRequestedAt)) {
        throw new Error('任务「' + item.title + '」当前不能加入计划队列。')
      }
      const source = diskFiles.get(item.id)
      if (fs.readFileSync(filename(item.id), 'utf8') !== source) {
        throw Object.assign(new Error('任务 Markdown 已在外部修改，请重新打开后再执行计划。'), { code: 'POCKET_WORK_CONFLICT' })
      }
      originals.set(item.id, source)
      const draft = { id: item.id, status: 'queued' }
      if (settings.has(item.id)) draft.executionSettings = settings.get(item.id)
      if (options.dependencies?.has(item.id)) draft.dependencies = options.dependencies.get(item.id)
      if (assignments.has(item.id)) {
        const assignee = assignments.get(item.id)
        if (assignee !== null && (!['agent', 'squad'].includes(assignee?.kind) || typeof assignee.id !== 'string')) {
          throw new Error('请选择 Agent、小队或默认 Codex。')
        }
        draft.assignee = assignee ? { kind: assignee.kind, id: assignee.id } : undefined
      }
      const result = save(draft, false, 'plan', true, options.dependencies)
      if (options.requestId) result.dispatchPlanId = options.requestId
      delete result.dispatchPlanPaused
      if (options.sessionModes?.has(item.id)) result.executionSessionMode = options.sessionModes.get(item.id)
      if (draft.assignee?.kind === 'agent' && draft.assignee.id === item.planRequest?.agentId && !item.planRequest.separateWorkers) {
        result.planAssigneeConfirmed = true
      }
      return result
    })
    return writePlanItems(pending, originals, true)
  }

  function writePlanItems(pending, originals, enqueue = false) {
    const written = []
    try {
      for (const item of pending) {
        const dispatchRequestedAt = enqueue ? Math.max(item.dispatchRequestedAt, lastDispatchTime + 1) : item.dispatchRequestedAt
        written.push(write({ ...item, dispatchRequestedAt }, false))
        if (enqueue) lastDispatchTime = dispatchRequestedAt
      }
    } catch (error) {
      const conflicts = []
      for (const { id } of written.reverse()) {
        try {
          const target = filename(id)
          if (fs.readFileSync(target, 'utf8') !== diskFiles.get(id)) conflicts.push(id)
          else replaceFile(target, originals.get(id))
        } catch { conflicts.push(id) }
      }
      reload(false)
      events(snapshot())
      if (conflicts.length) throw new Error('计划入队未完成，请检查这些任务的 Markdown 文件：' + conflicts.join('、'), { cause: error })
      throw error
    }
    events(snapshot())
    return written
  }

  function setPlanPaused(ids, paused, requestId) {
    if (!ids.length) return []
    const items = selectItems(ids)
    return writePlanItems(items.map((item) => ({ ...item, dispatchPlanId: requestId,
      dispatchPlanPaused: paused || undefined, queueReason: paused ? '整组计划已暂停' : undefined,
      updatedAt: Math.max(Date.now(), item.updatedAt + 1) })), new Map(items.map(({ id }) => [id, diskFiles.get(id)])))
  }

  function createPlannedItems(drafts, { dispatch = false } = {}) {
    if (!Array.isArray(drafts) || !drafts.length || drafts.length > 12) throw new Error('任务计划必须包含 1 至 12 个任务。')
    const workspaceId = drafts[0]?.workspaceId
    const existing = new Map(snapshot().items.filter((item) => item.workspaceId === workspaceId).map((item) => [item.id, item]))
    const seen = new Set(existing.keys())
    const pending = drafts.map((draft) => {
      const id = safeId(draft?.id)
      if (draft.workspaceId !== workspaceId || seen.has(id) || fs.existsSync(filename(id))) throw new Error('任务计划存在重复标识或工作区不一致。')
      if (draft.parentId && !existing.has(safeId(draft.parentId))) throw new Error('计划的父任务必须属于当前工作区。')
      if ((draft.dependencies || []).some((key) => !seen.has(safeId(key)))) throw new Error('任务计划存在未定义的依赖，或依赖顺序不正确。')
      seen.add(id)
      return save({ ...draft, status: dispatch ? 'queued' : 'backlog' }, true, false, true)
    })
    let number = latestNumber(workspaceId)
    const assignTaskCode = taskNumbering()
    const written = []
    try {
      for (const item of pending) {
        const dispatchRequestedAt = dispatch ? Math.max(Date.now(), lastDispatchTime + 1) : undefined
        if (dispatchRequestedAt) lastDispatchTime = dispatchRequestedAt
        written.push(write(assignTaskCode({ ...item, number: ++number, dispatchRequestedAt }), false))
      }
    } catch (error) {
      for (const item of written.reverse()) {
        const file = filename(item.id)
        try {
          if (fs.readFileSync(file, 'utf8') === diskFiles.get(item.id)) fs.rmSync(file)
        } catch { /* Preserve files changed or held by another process. */ }
      }
      reload(false)
      events(snapshot())
      throw error
    }
    events(snapshot())
    return written
  }

  function enqueueAutomation(draft, metadata) {
    const runId = safeId(metadata.automationRunId)
    const previous = itemsById.get(draft.id)
    if (previous && !isActive(previous)) throw new Error('请先从归档或回收站恢复此任务。')
    if (previous?.automationRunId === runId) return previous
    if (previous?.status === 'running' || previous?.dispatchRequestedAt) throw new Error('此任务已在执行或排队。')
    return save({ ...draft, status: 'queued', automationRunId: runId, automationId: safeId(metadata.automationId),
      automationChain: (metadata.automationChain || []).map(safeId), dispatchPrompt: text(metadata.dispatchPrompt, 120000) || undefined,
      runId: undefined, workflowRunId: undefined, error: undefined, startedAt: undefined, tracking: undefined, queueReason: undefined,
      retryAfter: undefined, retryAttemptId: undefined,
    }, true, true)
  }

  function retryAttempt(id, attemptId, patch = {}) {
    const item = itemsById.get(safeId(id))
    const attempt = item?.attempts?.find((entry) => entry.id === safeId(attemptId))
    if (!attempt || attempt.status === 'running') throw new Error('请选择已结束的执行尝试。')
    if (item.status === 'running' || item.dispatchRequestedAt) throw new Error('当前任务已在执行或排队。')
    return save({ ...patch, id, status: 'queued', retryAttemptId: attemptId, runId: undefined, workflowRunId: undefined,
      startedAt: undefined, error: undefined, tracking: undefined, queueReason: undefined, retryAfter: undefined,
      automationId: undefined, automationRunId: undefined, automationChain: undefined, dispatchPrompt: undefined,
    }, true, true)
  }

  function selectItems(ids, includeHidden = false) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 3000 || new Set(ids).size !== ids.length) throw new Error('任务列表无效。')
    const items = ids.map(id => includeHidden ? itemsById.get(safeId(id)) : getActiveItem(safeId(id)))
    if (items.some((item) => !item || item.workspaceId !== items[0]?.workspaceId)) throw new Error('只能更改同一工作区内的任务。')
    return items
  }

  function manage({ workspaceId, ids, action, from, direct = false } = {}) {
    safeId(workspaceId)
    if (!['archive', 'trash', 'restore', 'purge'].includes(action)) throw new Error('未知的任务操作。')
    const selected = selectItems(ids, true)
    const selectedIds = new Set(ids)
    const beforeFiles = new Map()
    for (const item of selected) {
      if (item.workspaceId !== workspaceId) throw new Error('只能更改当前工作区的任务。')
      if (item.remoteBoard) throw new Error('请先从 SSH 看板队列撤回该任务。')
      if (item.status === 'running' && item.runId) throw new Error('请先停止正在执行的任务，或等待执行结束。')
      if ((action === 'archive' && !isActive(item)) || (action === 'trash' && item.trashedAt) ||
          (action === 'purge' && !item.trashedAt && direct !== true) || (action === 'restore' && (isActive(item) ||
            (from && from !== (item.trashedAt ? 'trash' : 'archive'))))) throw new Error('任务所在位置已改变，请刷新后再操作。')
      const source = diskFiles.get(item.id)
      if (fs.readFileSync(filename(item.id), 'utf8') !== source) throw new Error('任务 Markdown 已在外部修改，请重新打开后再操作。')
      beforeFiles.set(item.id, source)
    }
    if (action === 'purge') {
      // Include externally edited links and other hidden cards in the reference check.
      reload(true, false)
      const referring = data.items.find((item) => !selectedIds.has(item.id) &&
        (selectedIds.has(item.parentId) || item.dependencies?.some((id) => selectedIds.has(id)) || item.mergedSources?.some(({ id }) => selectedIds.has(id))))
      if (referring) throw new Error('任务「' + referring.title + '」仍引用选中的卡片，请先解除父任务或前置任务关联。')
      const rule = automationReference?.(selectedIds)
      if (rule) throw new Error('自动化「' + rule + '」仍引用选中的卡片，请先修改或移除该自动化。')
      const next = new Map(retired)
      for (const item of selected) {
        if (diskFiles.get(item.id) !== beforeFiles.get(item.id)) throw new Error('任务 Markdown 已在外部修改，请重新打开后再操作。')
        next.set(item.id, { workspaceId, number: item.number, taskCode: item.taskCode, numberSeries: item.numberSeries,
          globalTaskNumber: item.globalTaskNumber, planRequestId: item.planRequest?.id, checksum: checksum(beforeFiles.get(item.id)) })
      }
      replaceFile(retirementFile, JSON.stringify([...next]))
      if (direct) for (const id of ids) pendingRemovals.add(id)
      reload(false, !direct)
      events(snapshot())
      if (direct) return Promise.all(ids.map(removeRetiredFile)).then((results) => ({ ...snapshot(), results }))
      const failed = data.errors.find((entry) => selectedIds.has(entry.filename.slice(0, -3)))
      if (failed) throw new Error('已移出回收站，磁盘文件待处理：' + failed.message)
      return snapshot()
    }
    const now = Date.now()
    const changed = []
    try {
      for (const item of selected) {
        const changes = action === 'trash' ? { trashedAt: now } : action === 'archive' ? { archivedAt: now }
          : item.trashedAt ? { trashedAt: undefined } : { archivedAt: undefined }
        write({ ...item, ...changes, dispatchRequestedAt: undefined, queueReason: undefined, retryAfter: undefined,
          updatedAt: now }, false)
        changed.push(item.id)
      }
    } catch (error) {
      const conflicts = []
      for (const id of changed) {
        try {
          const target = filename(id)
          if (fs.readFileSync(target, 'utf8') !== diskFiles.get(id)) conflicts.push(id)
          else replaceFile(target, beforeFiles.get(id))
        } catch { conflicts.push(id) }
      }
      if (conflicts.length) throw new Error('批量操作未完成，请检查这些任务的 Markdown 文件：' + conflicts.join('、'), { cause: error })
      throw error
    } finally {
      if (changed.length !== selected.length) reload(false)
      events(snapshot())
    }
    return snapshot()
  }


  async function removeRetiredFile(id) {
    const receipt = retired.get(id)
    const target = filename(id)
    try {
      const source = await fs.promises.readFile(target, 'utf8')
      if (receipt.checksum !== checksum(source)) throw new Error('任务 Markdown 在删除期间已被外部修改。')
      await fs.promises.unlink(target)
      return { id, ok: true }
    } catch (error) {
      if (error.code === 'ENOENT') return { id, ok: true }
      const next = new Map(retired)
      next.delete(id)
      replaceFile(retirementFile, JSON.stringify([...next]))
      pendingRemovals.delete(id)
      reload()
      return { id, ok: false, error: error.message }
    } finally { pendingRemovals.delete(id) }
  }

  function planItems(workspaceId, requestId) {
    if ([...retired.values()].some((item) => item.workspaceId === workspaceId && item.planRequestId === requestId)) {
      throw new Error('此计划包含已永久删除的任务，不能重复创建。')
    }
    const items = data.items.filter((item) => item.workspaceId === workspaceId && item.planRequest?.id === requestId)
    if (items.some((item) => !isActive(item))) throw new Error('此计划已有任务归档或移入回收站，可从看板恢复。')
    return items
  }

  function reorder({ ids } = {}) {
    const items = selectItems(ids)
    const statuses = new Map(data.items.filter((item) => !item.trashedAt).map((item) => [item.id, item.status]))
    function lane(item) {
      if (baseLane(item.status) !== 'queued') return baseLane(item.status)
      return item.dependencies?.some((id) => statuses.get(id) !== 'done' &&
        !(item.allowCanceledDependencies && statuses.get(id) === 'canceled')) ? 'blocked' : 'queued'
    }
    const selectedLane = lane(items[0])
    if (items.some((item) => lane(item) !== selectedLane)) throw new Error('只能在同一列内排序。')
    const requested = new Set(ids)
    let next = 0
    const ordered = snapshot().items.filter((entry) => entry.workspaceId === items[0].workspaceId && lane(entry) === selectedLane)
      .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity) || b.updatedAt - a.updatedAt || b.number - a.number)
      .map((entry) => requested.has(entry.id) ? items[next++] : entry)
    try {
      for (const [position, item] of ordered.entries()) {
        if (item.position !== position) write({ ...item, position }, false)
      }
    } finally { events(snapshot()) }
    return snapshot()
  }

  function updateMany({ ids, patch, workspaceId, addLabels, removeLabels, perItem = false, expected } = {}) {
    const edits = Object.fromEntries(bulkFields.filter((field) => Object.hasOwn(patch || {}, field)).map((field) => [field, patch[field]]))
    if (perItem) {
      const normalizeLabels = (values) => (Array.isArray(values) ? values : []).map((value) => text(value, 40)).filter(Boolean)
      const added = normalizeLabels(addLabels), removed = new Set(normalizeLabels(removeLabels))
      if (!Array.isArray(ids) || ids.length > 3000 || new Set(ids).size !== ids.length) throw new Error('任务列表无效。')
      const referenceId = workspaceId ? safeId(workspaceId) : getActiveItem(ids[0])?.workspaceId
      const results = ids.map((id) => {
        try {
          const item = getActiveItem(id)
          if (!item || item.workspaceId !== referenceId) throw new Error('任务已移除、归档或不属于当前工作区。')
          if (expected && item.updatedAt !== expected[id]) throw new Error('任务已更新，请重新预览迁移影响。')
          const labels = added.length || removed.size ? [...new Set([...item.labels.filter((label) => !removed.has(label)), ...added])] : edits.labels
          if (labels?.length > 15) throw new Error('每张任务最多 15 个标签。')
          const draft = { ...edits, id }
          if (labels) draft.labels = labels
          const updated = save(draft, false, false, true)
          write(updated, false)
          return { id, ok: true }
        } catch (error) { return { id, ok: false, error: error.message } }
      })
      events(snapshot())
      return { ...snapshot(), results }
    }
    if (!Object.keys(edits).length) return snapshot()
    const updates = selectItems(ids).map((item) => save({ ...edits, id: item.id }, false, false, true))
    try {
      for (const item of updates) write(item, false)
    } finally { events(snapshot()) }
    return snapshot()
  }

  function updateDelivery({ id, workspaceId, reference, remove } = {}) {
    const item = getActiveItem(safeId(id))
    if (!item || item.workspaceId !== workspaceId || !reference || typeof reference.path !== 'string') throw new Error('无法更新当前工作区的任务交付。')
    const prior = item.deliverables || []
    const matches = (entry) => ['path', 'hostId', 'directory', 'version'].every((key) => (entry[key] || '') === (reference[key] || ''))
    if (remove) return save({ id, deliverables: prior.filter((entry) => !matches(entry)) })
    if (prior.some(matches)) throw new Error('这个版本的文件引用已存在。')
    if (prior.length >= 60) throw new Error('每项任务最多保存 60 个交付文件引用。')
    return save({ id, deliverables: [...prior, reference] })
  }

  function promptActions({ workspaceId, action, remove } = {}) {
    safeId(workspaceId)
    if (!getTeam().workspaces.some(({ id }) => id === workspaceId)) throw new Error('工作区不存在。')
    const folder = path.join(directory, '.work-actions')
    const filename = path.join(folder, workspaceId + '.md')
    let records = []
    try {
      const source = fs.readFileSync(filename, 'utf8')
      if (!source.startsWith('---\n') || source.indexOf('\n---\n', 4) === -1) throw new Error('快捷动作 Markdown 文件头无效。')
      records = JSON.parse(source.slice(4, source.indexOf('\n---\n', 4)))
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (!action) return records
    const id = safeId(action.id)
    const name = text(action.name, 80).replace(/[\r\n]+/g, ' ')
    const prompt = text(action.prompt, 12000)
    if (!remove && (!name || !prompt)) throw new Error('请输入动作名称和提示词。')
    records = records.filter((entry) => entry.id !== id)
    if (!remove) records.push({ id, name, prompt })
    if (records.length > 60) throw new Error('最多可保存 60 个快捷动作。')
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    replaceFile(filename, '---\n' + JSON.stringify(records, null, 2) + '\n---\n\n# 任务快捷动作\n\n' +
      records.map((entry) => '## ' + entry.name + '\n\n' + entry.prompt).join('\n\n') + '\n')
    return records
  }

  function organize({ workspaceId, primaryId, mergeIds, batches, executionCardId } = {}) {
    const primary = getActiveItem(safeId(primaryId))
    if (!primary || primary.workspaceId !== workspaceId) throw new Error('主任务已移除或归档。')
    const plan = new Map()
    const replaceLink = (id, sources) => sources.has(id) ? primary.id : id
    if (mergeIds) {
      if (mergeIds.includes(primary.id)) throw new Error('主任务不能合并到自身。')
      const duplicates = selectItems(mergeIds).filter((entry) => entry.workspaceId === workspaceId)
      if (duplicates.length !== mergeIds.length) throw new Error('只能合并当前工作区的任务。')
      const keys = new Set(mergeIds)
      const merged = [primary, ...duplicates]
      if (merged.some((item) => item.remoteBoard || item.dispatchRequestedAt || item.pendingChatTurns?.length)) {
        throw new Error('请先撤回选中任务的派发和排队消息，再合并。')
      }
      const rule = automationReference?.(keys)
      if (rule) throw new Error('请先调整引用重复任务的自动化「' + rule + '」。')
      const now = Date.now()
      const sources = duplicates.flatMap((item) => [{ id: item.id, number: item.number, title: item.title }, ...(item.mergedSources || [])])
      const links = new Map()
      for (const item of merged) for (const entry of item.deliverables || []) links.set(JSON.stringify(entry), entry)
      const projects = getTeam().projects
      const candidates = merged.flatMap((item) => {
        const chat = currentExecutionChat(item, projects.find(({ id }) => id === item.projectId)?.hostId)
        return chat ? [{ item, chat }] : []
      })
      const distinct = new Set(candidates.map(({ chat }) => JSON.stringify([chat.hostId, chat.id])))
      const selected = executionCardId ? candidates.find(({ item }) => item.id === executionCardId)
        : candidates.find(({ item }) => item.id === primary.id) || candidates[0]
      if (executionCardId && !selected || distinct.size > 1 && !executionCardId) {
        throw new Error('选中的卡片有不同的执行会话，请选择合并后继续使用的会话。')
      }
      const adopt = selected && selected.item.id !== primary.id ? selected.item : undefined
      const combine = (field, key, time) => [...new Map(merged.flatMap((item) => item[field] || [])
        .map((entry) => [key(entry), entry])).values()].sort((a, b) => time(a) - time(b))
      const origins = new Map()
      for (const item of merged) {
        const fallback = item.hostId || projects.find(({ id }) => id === item.projectId)?.hostId || 'local'
        const source = item.sourceSessionId && { sessionId: item.sourceSessionId, hostId: item.sourceHostId || fallback,
          directory: item.sourceDirectory, turnId: item.planRequest?.sourceTurnId }
        const planRequest = item.planRequest
        const planner = planRequest?.sessionId && { sessionId: planRequest.sessionId, hostId: planRequest.hostId || fallback,
          directory: planRequest.directory, turnId: planRequest.sourceTurnId, planner: true }
        for (const entry of [source, planner, ...(item.sourceChats || [])].filter(Boolean)) {
          origins.set(JSON.stringify([entry.hostId, entry.sessionId, entry.turnId, !!entry.planner, !!entry.followUp]), entry)
        }
      }
      plan.set(primary.id, { ...primary, updatedAt: now, mergedSources: [...new Map([...(primary.mergedSources || []), ...sources].map((item) => [item.id, item])).values()],
        ...(adopt ? { status: adopt.status, customStageId: adopt.status === primary.status ? primary.customStageId : undefined,
          summary: adopt.summary || primary.summary, completedAt: adopt.completedAt, runId: adopt.runId,
          sessionId: selected.chat.id, sessionHostId: selected.chat.hostId, tracking: undefined, error: adopt.error,
          workflowRunId: undefined, assignee: primary.assignee || adopt.assignee,
          acceptance: primary.acceptance || adopt.acceptance, deliveryRunId: adopt.deliveryRunId, manualBinding: adopt.manualBinding } : {}),
        attempts: combine('attempts', (entry) => entry.id, (entry) => entry.startedAt || 0),
        comments: combine('comments', (entry) => entry.id, (entry) => entry.at),
        handoffs: combine('handoffs', (entry) => JSON.stringify(entry), (entry) => entry.at),
        sourceChats: [...origins.values()],
        dependencies: [...new Set([primary, ...duplicates].flatMap((item) => item.dependencies || []))].filter((id) => id !== primary.id && !keys.has(id)),
        parentId: keys.has(primary.parentId) ? undefined : primary.parentId,
        deliverables: [...links.values()], labels: [...new Set([primary, ...duplicates].flatMap((item) => item.labels))].slice(0, 15) })
      for (const item of data.items) {
        if (item.workspaceId !== workspaceId || item.id === primary.id) continue
        if (keys.has(item.id)) {
          plan.set(item.id, { ...item, archivedAt: now, updatedAt: now, mergedInto: primary.id, dispatchRequestedAt: undefined, queueReason: undefined })
        } else if (keys.has(item.parentId) || item.dependencies?.some((id) => keys.has(id))) {
          plan.set(item.id, { ...item, updatedAt: now, parentId: replaceLink(item.parentId, keys),
            dependencies: item.dependencies && [...new Set(item.dependencies.map((id) => replaceLink(id, keys)))] })
        }
      }
    } else if (Array.isArray(batches) && batches.length >= 2 && batches.every(Array.isArray)) {
      const jobs = selectItems(batches.flat())
      if (jobs.some((item) => item.workspaceId !== workspaceId || item.parentId !== primary.id)) throw new Error('批次只能包含此任务的子任务。')
      const byId = new Map(jobs.map((item) => [item.id, item]))
      const now = Date.now()
      for (const [index, batch] of batches.entries()) {
        if (!batch.length) throw new Error('批次不能为空。')
        for (const id of batch) {
          const item = byId.get(id)
          if (index) plan.set(id, { ...item, updatedAt: now, dependencies: [...new Set([...(item.dependencies || []), ...batches[index - 1]])] })
        }
      }
    } else throw new Error('请选择重复任务或至少两个执行批次。')
    for (const item of plan.values()) {
      if (item.status === 'running' && item.runId) throw new Error('请先停止执行中的任务：' + item.title)
    }
    const lookup = new Map(data.items.map((item) => [item.id, plan.get(item.id) || item]))
    for (const item of plan.values()) for (const field of ['parentId', 'dependencies']) {
      const visited = new Set()
      function reaches(id) {
        if (id === item.id) return true
        if (!id || visited.has(id)) return false
        visited.add(id)
        return related(lookup.get(id)).some(reaches)
      }
      function related(entry) { return field === 'parentId' ? [entry?.parentId] : entry?.dependencies || [] }
      if (related(item).some(reaches)) throw new Error('该操作会创建循环关联：' + item.title)
    }
    const changed = []
    const originals = new Map(diskFiles)
    try {
      for (const item of plan.values()) {
        write(item, false)
        changed.push(item.id)
      }
    } catch (error) {
      const conflicts = []
      for (const id of changed) {
        try {
          if (fs.readFileSync(filename(id), 'utf8') !== diskFiles.get(id)) conflicts.push(id)
          else replaceFile(filename(id), originals.get(id))
        } catch { conflicts.push(id) }
      }
      reload(false)
      if (conflicts.length) throw new Error('部分文件已在外部修改，请核对：' + conflicts.join('、'), { cause: error })
      throw error
    } finally { events(snapshot()) }
    return snapshot()
  }

  function handoff({ id, agentId, note, destination } = {}) {
    const item = itemsById.get(safeId(id))
    if (!item) throw new Error('找不到此任务。')
    if (item.remoteBoard) throw new Error('请先从 SSH 看板队列撤回该任务。')
    if (item.status === 'running' && item.runId) throw new Error('请先停止当前执行，或等待它结束后交接。')
    const { agents, projects, squads } = getTeam()
    const agent = agents.find((entry) => !entry.archivedAt && entry.id === agentId && entry.workspaceId === item.workspaceId)
    if (!agent) throw new Error('接手 Agent 必须属于当前工作区。')
    if (item.assignee?.kind === 'agent' && item.assignee.id === agentId) throw new Error('请选择另一名接手 Agent。')
    if (agent.projectId && agent.projectId !== item.projectId) throw new Error('接手 Agent 与此任务所属项目不同。')
    const project = projects.find(({ id }) => id === item.projectId)
    const owner = agents.find(({ id }) => id === (item.assignee?.kind === 'squad'
      ? squads.find(({ id }) => id === item.assignee.id)?.leadId : item.assignee?.kind === 'agent' ? item.assignee.id
        : !item.planRequest ? project?.defaultAgentId : undefined))
    const currentHostId = item.hostId || project?.hostId || owner?.hostId || 'local'
    const targetHost = getHosts().find(({ id }) => id === agent.hostId)
    if (!targetHost) throw new Error('接手 Agent 的执行环境已移除。')
    const moving = targetHost.id !== currentHostId
    const directory = text(destination?.directory, 3000)
    if (moving && (destination?.hostId !== targetHost.id || !(targetHost.alias ? path.posix : path).isAbsolute(directory))) {
      throw new Error('跨执行环境交接需要明确选择接手主机和绝对工作目录。')
    }
    return save({ id, status: 'queued', assignee: { kind: 'agent', id: agent.id }, sessionId: undefined,
      sessionHostId: undefined, runId: undefined, reuseSourceSession: false, retryNewSession: true, tracking: undefined, queueReason: undefined,
      retryAttemptId: undefined, retryAfter: undefined, pendingChatTurns: undefined, manualBinding: undefined,
      ...(moving ? { hostId: targetHost.id, directory } : {}),
      handoffs: [...(item.handoffs || []), { agentId, agentName: agent.name, fromAgentId: item.assignee?.id,
        ...handoffSource(item), note: text(note, 24000), at: Date.now() }],
    }, true, true)
  }

  function reviewChecks(id) {
    const item = getDependency(safeId(id))
    if (!item) throw new Error('任务已移除。')
    const attempt = deliveryAttempt(item)
    const source = handoffSource(item)
    return acceptanceCriteria(item.acceptance).map(({ id, criterion }) => {
      const report = attempt?.report?.checks.find(check => check.criterionId === id || check.criterion === criterion)
      const saved = item.acceptanceChecks?.[id]
      const verified = saved?.runId === attempt?.id && saved?.verified === true
      const file = report?.evidenceRef && (item.deliverables || []).find(entry => [entry.path, entry.label, entry.messageId].includes(report.evidenceRef))
      return { id, criterion, verified, runId: attempt?.id, evidence: report?.evidence,
        session: source.sessionId && { id: file?.sessionId || source.sessionId, hostId: file?.hostId || source.hostId || item.hostId || 'local',
          directory: file?.directory || source.directory, turnId: source.turnId, messageId: file?.messageId } }
    })
  }

  function setWorkAcceptanceCheck({ id, workspaceId, criterionId, verified, runId } = {}) {
    const item = getActiveItem(safeId(id))
    if (!item || item.workspaceId !== workspaceId || typeof verified !== 'boolean' || deliveryAttempt(item)?.id !== runId ||
        !reviewChecks(id).some(criterion => criterion.id === criterionId)) throw new Error('验收项或交付版本已变化，请重新打开任务。')
    return write({ ...item, acceptanceChecks: { ...item.acceptanceChecks, [criterionId]: { verified, runId } }, updatedAt: Date.now() })
  }

  function discuss({ workspaceId, id, entryId, action, body, expectedBody, replyTo, quote, remainingChecks } = {}) {
    const item = getActiveItem(safeId(id))
    if (!item || item.workspaceId !== workspaceId) throw new Error('请打开当前工作区中的活动任务。')
    safeId(entryId)
    if (!['comment', 'changes_requested', 'edit', 'remove'].includes(action)) throw new Error('无效的讨论操作。')
    const content = typeof body === 'string' ? body.trim() : ''
    if (action !== 'remove' && (!content || content.includes('\0') || content.length > 12000)) throw new Error('请输入 1 至 12,000 字的内容。')
    const comments = item.comments || []
    const existing = comments.find((entry) => entry.id === entryId)
    const now = Date.now()
    if (action === 'edit' || action === 'remove') {
      if (existing?.kind !== 'comment') throw new Error('此条留言已移除或属于审核记录。')
      if (existing.body !== expectedBody) throw new Error('这条留言已更新，请重新打开后编辑。')
      const next = action === 'remove' ? comments.filter((entry) => entry !== existing)
        : comments.map((entry) => entry === existing ? { ...entry, body: content, editedAt: now } : entry)
      return write({ ...item, comments: next, updatedAt: now })
    }
    if (existing) {
      if (existing.kind === action && existing.body === content) return item
      throw new Error('这条留言已经提交。')
    }
    if (replyTo && !comments.some((entry) => entry.id === replyTo)) throw new Error('原留言已删除，请直接发表新留言。')
    const reference = text(quote, 12000) || undefined
    const entry = { id: entryId, at: now, author: 'user', kind: action, body: content, replyTo, quote: reference }
    if (action === 'comment') return write({ ...item, comments: [...comments, entry], updatedAt: now })
    if (item.status !== 'review') throw new Error('任务已离开审核阶段，请刷新后查看。')
    if (remainingChecks !== undefined && !Array.isArray(remainingChecks)) throw new Error('无效的验收项。')
    const selected = new Set(remainingChecks || [])
    const checks = selected.size ? reviewChecks(id).filter(check => selected.has(check.id)) : []
    if (selected.size !== checks.length) throw new Error('验收项已更新，请刷新后重新选择。')
    const reviewed = deliveryAttempt(item)
    const target = item.stageHandoff?.returnTo || 'queued'
    const updated = save({ id, status: target, reviewRequired: true, confirmStageDispatch: true }, false, target === 'queued', true)
    return write({ ...updated, comments: [...comments, { ...entry, reviewRunId: reviewed?.id, reviewTurnId: reviewed?.turnId,
      ...(checks.length && { checks }) }] })
  }

  function withdraw(id) {
    const key = safeId(id)
    const item = itemsById.get(key)
    if (!item || !isActive(item)) throw new Error('找不到此任务。')
    if (item.remoteBoard) throw new Error('请从 SSH 看板队列撤回该任务。')
    if (item.status !== 'queued') throw new Error('任务已离开队列，不能撤回。')
    if (!validDispatchTime(item.dispatchRequestedAt)) return item
    return write({ ...item, dispatchRequestedAt: undefined, queueReason: undefined, updatedAt: Date.now() })
  }

  function failDispatch(id, requestedAt, reason) {
    const item = itemsById.get(id)
    if (item?.status !== 'queued' || item.dispatchRequestedAt !== requestedAt) return false
    write({
      ...item, status: 'failed', dispatchRequestedAt: undefined, runId: undefined, automationId: undefined,
      startedAt: undefined, completedAt: undefined, updatedAt: Date.now(),
      error: reason?.message || String(reason || '无法启动 Codex 任务。'),
    })
    return true
  }

  reload(false)
  const legacyCards = data.items.filter(item => !item.taskCode).sort((a, b) => a.number - b.number)
  if (legacyCards.length) {
    const assignTaskCode = taskNumbering()
    const primaryScopes = new Map()
    const numberedPrimary = new Set(data.items.filter(item => item.globalTaskNumber).map(item => item.workspaceId))
    const team = getTeam()
    const hosts = getHosts()
    for (const item of legacyCards) {
      if (primaryScopes.has(item.workspaceId) || numberedPrimary.has(item.workspaceId)) continue
      const scope = taskSeries(item, team, projectForDirectory, hosts)
      if (scope && !item.projectId) primaryScopes.set(item.workspaceId, scope.key)
    }
    for (const item of legacyCards) write(assignTaskCode(item, true, primaryScopes.get(item.workspaceId)), false)
  }
  for (const item of snapshot().items) {
    if (!item.remoteBoard && item.status === 'running' && item.runId) {
      const now = Date.now()
      const error = '应用退出时中断了对本次执行的跟踪，尚未收到会话标识。'
      const recoverable = item.workflowRunId !== item.runId && (item.sessionId || item.attempts?.some(({ id }) => id === item.runId))
      write({ ...item, ...(recoverable ? { tracking: item.tracking === 'unverified' ? 'unverified' : 'reconnecting' }
        : { status: 'failed', error, attempts: item.attempts?.map((attempt) => attempt.id === item.runId
          ? { ...attempt, status: 'interrupted', finishedAt: now, error } : attempt) }), updatedAt: now }, false)
    }
  }
  const watcher = fs.watch(directory, (_event, name) => {
    if (closing) return
    const entry = name?.toString()
    if (!entry || entry === retirementName || entry !== path.basename(entry)) rescan = true
    else if (entry.endsWith('.md')) changedFiles.add(entry)
    else return
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (closing) return
      const names = [...changedFiles]
      changedFiles.clear()
      const full = rescan
      rescan = false
      if (full) reload()
      else reloadChangedFiles(names)
    }, 160)
  })
  watcher.unref()

  return {
    load: snapshot,
    allItems: () => data.items,
    get: getActiveItem,
    getDependency,
    prepareFollowUp,
    planItems,
    manage,
    save,
    validateEditAfterStop(draft) {
      return save({ ...draft, moveWhileRunning: true }, false, false, true)
    },
    previewEdit: (draft) => save(draft, false, false, true),
    enqueue,
    enqueueBatch,
    setPlanPaused,
    previewRunning(id, hostId) {
      const item = getActiveItem(id)
      if (!item) throw new Error('任务已移除。')
      return item.dispatchRequestedAt || item.status === 'running' ? item : runningDispatch(item, { hostId }, true)
    },
    createPlannedItems,
    enqueueAutomation,
    retryAttempt,
    reorder,
    updateMany,
    updateDelivery,
    organize,
    promptActions,
    handoff,
    discuss,
    reviewChecks, setWorkAcceptanceCheck,
    withdraw,
    failDispatch,
    refreshItem, saveExecutionCompletion, executionCompletions, clearExecutionCompletion,
    savePlanSubmission, planSubmissions, clearPlanSubmission,
    filename,
    shutdown() { closing = true; clearTimeout(timer); watcher.close() },
  }
}

function finishLinkedWorkflow(work, itemId, runId, hostId, result) {
  const current = work.get(itemId)
  if (!current?.attempts?.some((attempt) => attempt.id === runId && attempt.status === 'running')) return
  const finishedAt = Date.now()
  const status = result?.status === 'succeeded' ? 'succeeded' : result?.status === 'canceled' ? 'canceled' : 'failed'
  const summary = result?.tasks.filter((task) => task.resultSummary).map((task) => `### ${task.title}\n${task.resultSummary}`).join('\n\n').slice(0, 32000)
  const last = result?.tasks.findLast((task) => task.sessionId)
  const attempts = current.attempts.map((attempt) => attempt.id === runId ? { ...attempt, status, finishedAt, summary } : attempt)
  if (current.workflowRunId !== runId || !workRunOwnsCard(current, runId)) {
    work.save({ id: itemId, attempts }, true)
    return
  }
  work.save({ id: itemId, status: status === 'succeeded' ? current.reviewRequired || current.acceptance ? 'review' : 'done' : status,
    error: status === 'failed' ? result?.error || '工作流未完成。' : undefined,
    ...(last ? { sessionId: last.sessionId, sessionHostId: last.executionHostId || hostId } : {}), ...(summary ? { summary } : {}),
    attempts,
  }, true)
}

module.exports = { createWorkItems, workStatusLabels, workRunOwnsCard, finishLinkedWorkflow, deliveryAttempt, handoffSource, normalizeWorkExecutionSettings }
