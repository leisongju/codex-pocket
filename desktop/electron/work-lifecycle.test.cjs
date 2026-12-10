const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createWorkItems } = require('./work-items.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createWorkDispatcher } = require('./work-dispatcher.cjs')
const { taskMatchesCode } = require('./task-code.cjs')

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-lifecycle-'))
  const host = { id: 'local', cwd: directory }
  const team = { workspaces: [{ id: 'personal', taskPrefix: 'CP' }, { id: 'other' }], agents: [], squads: [], projects: [], members: [], runs: [] }
  const opened = []
  const events = []
  const open = () => {
    const work = createWorkItems({ directory, events: (snapshot) => events.push(snapshot), getHosts: () => [host], getTeam: () => team, ...options })
    opened.push(work)
    return work
  }
  t.after(() => { for (const store of opened) store.shutdown(); fs.rmSync(directory, { recursive: true, force: true }) })
  const work = open()
  const draft = (title, overrides) => ({ title, workspaceId: 'personal', hostId: 'local', directory, ...overrides })
  const manage = (action, ids, from) => work.manage({ action, ids, from, workspaceId: 'personal' })
  const exec = createTeamExecution({ work, workspace: { load: () => ({ hosts: [host] }) }, team: { load: () => team }, codex: {} })
  return { work, open, events, draft, manage, exec, team, host }
}

test('a project move previews execution and dependency changes, keeps numbers, and preserves a detached binding', (t) => {
  const { work, team, host, draft, exec, open } = fixture(t)
  const workspaceId = 'personal'
  const projectId = 'previous'
  const assignee = { kind: 'agent', id: 'previous-agent' }
  const target = { id: 'destination', workspaceId, name: 'Destination', hostId: host.id,
    directory: path.join(host.cwd, 'destination'), defaultAgentId: 'next-agent' }
  team.projects.push({ id: projectId, workspaceId, name: 'Previous', hostId: host.id, directory: host.cwd }, target)
  team.agents.push({ id: assignee.id, workspaceId, projectId, hostId: host.id },
    { id: target.defaultAgentId, workspaceId, projectId: target.id, hostId: host.id })
  const prior = work.save(draft('前置任务', { projectId, status: 'done' }))
  const task = work.save(draft('迁移任务', { projectId, assignee, dependencies: [prior.id], sessionId: 'previous-chat', sessionHostId: host.id,
    manualBinding: { workScope: 'previous-scope', directory: host.cwd } }), true)
  const unresolved = exec.previewWorkMoves({ workspaceId, ids: [task.id], patch: { projectId: target.id } })
  assert.match(unresolved[0].error, /负责人配置的项目/)
  const patch = { projectId: target.id, hostId: target.hostId, directory: target.directory, assignee: undefined }
  const [preview] = exec.previewWorkMoves({ workspaceId, ids: [task.id], patch })
  assert.equal(preview.taskCode, task.taskCode)
  assert.equal(preview.toAssignee.id, target.defaultAgentId)
  assert.equal(preview.toDirectory, target.directory)
  assert.equal(preview.detachedSession, true)
  assert.equal(preview.links[0].crossesProject, true)
  assert.equal(work.get(task.id).projectId, projectId)
  const wrongRevision = work.updateMany({ workspaceId, ids: [task.id], patch, perItem: true, expected: { [task.id]: preview.updatedAt + 1 } })
  assert.equal(wrongRevision.results[0].ok, false)
  const receipt = work.updateMany({ workspaceId, ids: [task.id], patch, perItem: true, expected: { [task.id]: preview.updatedAt } })
  assert.equal(receipt.results[0].ok, true)
  const moved = open().get(task.id)
  assert.equal(moved.projectId, target.id)
  assert.ok(taskMatchesCode(moved, task.taskCode))
  assert.deepEqual(moved.dependencies, [prior.id])
  assert.equal(moved.sessionId, undefined)
  assert.equal(moved.sourceChats[0].sessionId, 'previous-chat')
})

test('existing card numbers remain searchable after project-scoped numbering and later cards keep the series', (t) => {
  const { work, open, draft } = fixture(t)
  const make = (title, directory) => work.save(draft(title, { directory, status: 'backlog' }))
  const folders = process.platform === 'win32' ? ['C:\\repo\\Blender', 'C:\\repo\\stereo-dual-pixel'] : ['/repo/Blender', '/repo/stereo-dual-pixel']
  const original = [make('Audit', folders[0]), make('Train', folders[1]), make('Evaluate', folders[1])]
  for (const item of original) {
    const file = work.filename(item.id)
    const source = fs.readFileSync(file, 'utf8').replace(/^  "(?:taskCode|numberSeries)": .*?,?\n/gm, '')
    fs.writeFileSync(file, source)
  }
  const migrated = open()
  const cards = original.map(item => migrated.get(item.id))
  assert.deepEqual(cards.map(card => card.taskCode), ['CP-1', 'SDP-1', 'SDP-2'])
  assert.ok(taskMatchesCode(cards[1], 'CP-2', 'CP'))
  assert.ok(taskMatchesCode(cards[1], 'SDP-1', 'CP'))
  assert.equal(migrated.save(draft('Next', { directory: folders[1] })).taskCode, 'SDP-3')
  assert.equal(open().get(cards[1].id).taskCode, 'SDP-1')
})

test('plan queue keeps the current assignees and dependencies with a single board update', (t) => {
  const workspaceId = 'personal'
  const assignee = { kind: 'agent', id: 'edited-agent' }
  const stageAssignee = { kind: 'agent', id: 'stage-agent' }
  const { work, events, draft } = fixture(t, { getTeam: () => ({
    workspaces: [{ id: workspaceId }],
    projects: [{ id: 'project', workspaceId, stageHandoffs: { queued: { assignee: stageAssignee, instructions: 'Verify the artifacts.' } } }],
    agents: [assignee.id, stageAssignee.id].map(id => ({ id, name: id, workspaceId })),
    squads: [], members: [],
  }) })
  const planDraft = (title, overrides) => draft(title, { status: 'backlog', projectId: 'project', ...overrides })
  const first = work.save(planDraft('Audit'))
  const second = work.save(planDraft('Implement', {
    dependencies: [first.id],
    attempts: [{ id: 'previous', status: 'failed' }],
    retryAttemptId: 'previous',
    automationRunId: 'obsolete-wake',
  }), true)
  work.save({ id: second.id, assignee })
  const base = events.length
  const queued = work.enqueueBatch([first.id, second.id])
  assert.equal(events.length, base + 1)
  assert.deepEqual(queued.map((item) => item.status), ['queued', 'queued'])
  assert.ok(queued[0].dispatchRequestedAt < queued[1].dispatchRequestedAt)
  assert.equal(queued[0].assignee, undefined)
  assert.deepEqual(queued[1].assignee, assignee)
  assert.deepEqual(queued[1].stageHandoff.assignee, assignee)
  assert.equal(queued[1].stageHandoff.instructions, 'Verify the artifacts.')
  assert.deepEqual(queued[1].dependencies, [first.id])
  assert.deepEqual(queued[1].attempts, second.attempts)
  assert.equal(queued[1].retryAttemptId, undefined)
  assert.equal(queued[1].automationRunId, undefined)
  assert.throws(() => work.enqueueBatch([first.id, second.id]), /当前不能加入/)
  const single = work.save(planDraft('Single task', { assignee }))
  assert.deepEqual(work.enqueue({ id: single.id }).assignee, stageAssignee)
})

test('plan preview assignments and queue entries are saved together', (t) => {
  const workspaceId = 'personal'
  const current = { kind: 'agent', id: 'current' }
  const replacement = { kind: 'agent', id: 'replacement' }
  const { work, events, draft } = fixture(t, { getTeam: () => ({
    workspaces: [{ id: workspaceId }], projects: [], squads: [], members: [],
    agents: [current.id, replacement.id].map(id => ({ id, workspaceId })),
  }) })
  const previous = { id: 'old-run', status: 'failed', sessionId: 'old-session' }
  const first = work.save(draft('Audit', { status: 'backlog', assignee: current, sessionId: 'old-session',
    runId: previous.id, manualBinding: { sessionId: 'old-session' }, attempts: [previous],
    planRequest: { agentId: replacement.id } }), true)
  const second = work.save(draft('Implement', { status: 'backlog', assignee: current, dependencies: [first.id] }))
  const ids = [first.id, second.id]
  const base = events.length
  assert.throws(() => work.enqueueBatch(ids, new Map([[first.id, replacement], [second.id, { kind: 'agent', id: 'missing' }]])),
    /负责人必须属于当前工作区/)
  assert.deepEqual(work.get(first.id).assignee, current)
  assert.equal(work.get(first.id).planAssigneeConfirmed, undefined)
  assert.equal(work.get(first.id).dispatchRequestedAt, undefined)
  assert.equal(events.length, base)

  assert.throws(() => work.enqueueBatch(ids, new Map([['other-card', replacement]])), /本次入队任务/)
  const [audit, implement] = work.enqueueBatch(ids, new Map([[first.id, replacement], [second.id, null]]))
  assert.equal(events.length, base + 1)
  assert.ok(audit.dispatchRequestedAt < implement.dispatchRequestedAt)
  assert.deepEqual(audit.assignee, replacement)
  assert.equal(audit.planAssigneeConfirmed, true)
  assert.deepEqual(audit.attempts, [previous])
  assert.equal(audit.sessionId, undefined)
  assert.equal(audit.runId, undefined)
  assert.equal(audit.manualBinding, undefined)
  assert.equal(implement.assignee, undefined)
  assert.equal(implement.planAssigneeConfirmed, undefined)
  assert.deepEqual(implement.dependencies, [audit.id])
})

test('board undo withdraws only the exact pending dispatch and never interrupts a started run', (t) => {
  const { work, draft } = fixture(t)
  const item = work.save(draft('拖动前任务', { status: 'backlog' }))
  const enqueue = () => work.enqueue({ id: item.id, workspaceId: item.workspaceId, dispatchToRunning: true })
  const undo = move => work.save({ id: item.id, status: item.status, undoDispatchAt: move.dispatchRequestedAt,
    undoBoardState: { status: move.status, customStageId: move.customStageId, revision: move.stageRevision } })
  const moved = enqueue()
  assert.ok(moved.dispatchRequestedAt)
  assert.equal(undo(moved).status, 'backlog')
  assert.equal(work.get(item.id).dispatchRequestedAt, undefined)
  const queuedAgain = enqueue()
  assert.throws(() => undo(moved), /已更新|离开本次队列/)
  work.save({ id: item.id, status: 'running', runId: 'native' }, true)
  assert.throws(() => undo(queuedAgain), /已更新|离开本次队列/)
  assert.equal(work.get(item.id).runId, 'native')
})

test('plan queue rejects externally edited cards and rolls back writes if a later write fails', (t) => {
  const { work, events, draft } = fixture(t)
  const first = work.save(draft('Audit', { status: 'backlog' }))
  const second = work.save(draft('Implement', { status: 'backlog', dependencies: [first.id] }))
  const original = fs.readFileSync(work.filename(second.id), 'utf8')
  fs.writeFileSync(work.filename(second.id), original.replace('# Implement', '# External edit'))
  const base = events.length
  assert.throws(() => work.enqueueBatch([first.id, second.id]), { code: 'POCKET_WORK_CONFLICT' })
  assert.equal(events.length, base)
  assert.equal(work.get(first.id).dispatchRequestedAt, undefined)
  fs.writeFileSync(work.filename(second.id), original)

  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === work.filename(second.id)) throw new Error('Test disk write failure')
    return rename(source, target)
  })
  assert.throws(() => work.enqueueBatch([first.id, second.id]), /Test disk write failure/)
  for (const id of [first.id, second.id]) {
    assert.equal(work.get(id).status, 'backlog')
    assert.equal(work.get(id).dispatchRequestedAt, undefined)
  }
})

test('the file watcher reconciles only named Markdown cards and rescans on an unnamed change', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let notify
  t.mock.method(fs, 'watch', (_directory, callback) => {
    notify = callback
    return { unref() {}, close() {} }
  })
  const { work, events, draft } = fixture(t)
  const one = work.save(draft('First', { id: 'first' }))
  const two = work.save(draft('Second', { id: 'second' }))
  const original = fs.readFileSync(work.filename(one.id), 'utf8')
  const read = fs.readFileSync
  const reads = []
  t.mock.method(fs, 'readFileSync', (target, ...options) => {
    if (typeof target === 'string' && target.endsWith('.md')) reads.push(path.basename(target))
    return read(target, ...options)
  })

  const snapshot = work.load()
  const eventCount = events.length
  notify('rename', 'first.md')
  notify('change', 'first.md')
  t.mock.timers.tick(160)
  assert.deepEqual(reads.splice(0), ['first.md'])
  assert.equal(work.load(), snapshot)
  assert.equal(events.length, eventCount)

  fs.writeFileSync(work.filename(one.id), original.replace('# First', '# External title'))
  notify('change', 'first.md')
  t.mock.timers.tick(160)
  assert.deepEqual(reads.splice(0), ['first.md'])
  assert.equal(work.get(one.id).title, 'External title')
  assert.equal(work.get(two.id), two)
  assert.equal(events.length, eventCount + 1)

  fs.writeFileSync(work.filename(one.id), 'Incomplete edit')
  notify('change', 'first.md')
  t.mock.timers.tick(160)
  assert.equal(work.get(one.id), undefined)
  assert.deepEqual(work.load().errors.map(error => error.filename), ['first.md'])
  assert.deepEqual(reads.splice(0), ['first.md'])

  fs.writeFileSync(work.filename(one.id), original)
  fs.unlinkSync(work.filename(two.id))
  notify('rename', null)
  t.mock.timers.tick(160)
  assert.deepEqual(reads, ['first.md'])
  assert.deepEqual(work.load().items.map(item => item.title), ['First'])
  assert.deepEqual(work.load().errors, [])
})

test('archive, trash, restore and purge leave dependency and retry semantics consistent across restarts', (t) => {
  const { work, open, events, draft, manage, exec } = fixture(t)
  const a = work.save(draft('验收原始素材', { status: 'done', id: 'prerequisite', summary: '标记了 2 个损坏文件',
    planRequest: { id: 'source-plan' }, sessionId: 'retained-thread' }), true)
  const b = work.enqueue(draft('下游处理', { dependencies: [a.id] }))
  assert.equal(exec.dispatchBlock(b), undefined)
  const base = events.length
  let state = manage('archive', [a.id])
  assert.equal(events.length, base + 1)
  assert.deepEqual(state.items.map(({ id }) => id), [b.id])
  assert.equal(state.archived[0].summary, a.summary)
  const reader = open()
  assert.equal(reader.load().archived[0].description, '')
  reader.shutdown()
  assert.equal(work.get(a.id), undefined)
  assert.equal(exec.dispatchBlock(b), undefined)
  state = manage('trash', [a.id])
  assert.equal(state.trash[0].sessionId, a.sessionId)
  assert.equal(work.getDependency(a.id), undefined)
  assert.match(exec.dispatchBlock(b), /前置/)
  assert.throws(() => work.planItems('personal', 'source-plan'), /回收站/)
  assert.equal(work.save({ id: b.id, title: '保持已有依赖' }).dependencies[0], a.id)
  assert.throws(() => work.save(draft('新引用', { dependencies: [a.id] })), /前置任务/)
  assert.throws(() => manage('purge', [a.id]), /仍引用/)
  state = manage('restore', [a.id], 'trash')
  assert.equal(state.archived[0].id, a.id)
  assert.throws(() => manage('restore', [a.id], 'trash'), /位置已改变/)
  state = manage('restore', [a.id], 'archive')
  assert.ok(state.items.find((item) => item.id === a.id)?.events.some((e) => e.kind === 'restore'))
  assert.equal(work.planItems('personal', 'source-plan')[0].id, a.id)
  manage('trash', [a.id, b.id])
  assert.throws(() => work.save({ id: b.id, title: '过期窗口' }), /恢复/)
  assert.throws(() => work.enqueueAutomation({ id: b.id }, { automationRunId: 'later', automationId: 'rule' }), /恢复/)
  state = manage('restore', [b.id], 'trash')
  assert.equal(state.items[0].dispatchRequestedAt, undefined)
  manage('trash', [b.id])
  const savedFile = work.filename(a.id)
  state = manage('purge', [a.id, b.id])
  assert.equal(state.trash.length, 0)
  assert.equal(fs.existsSync(savedFile), false)
  const reopened = open()
  assert.deepEqual(reopened.load().items, [])
  assert.throws(() => reopened.save(draft('失效写入', { id: a.id })), /永久删除/)
  assert.throws(() => reopened.planItems('personal', 'source-plan'), /永久删除/)
  assert.ok(reopened.save(draft('新卡')).number > b.number)
  assert.doesNotMatch(fs.readFileSync(path.join(path.dirname(savedFile), '.retired-task-ids'), 'utf8'), /原始素材|损坏文件|retained-thread/)
})

test('bulk operations validate the whole selection, protect running turns and automation references', (t) => {
  const { work, draft, manage } = fixture(t, { automationReference: (ids) => ids.has('automated') && '定时检查' })
  const a = work.save(draft('创建时复制角色', { workerRole: '  数据检查  ', id: 'automated' }))
  assert.equal(a.workerRole, '数据检查')
  const running = work.save(draft('执行中', { status: 'running', runId: 'native' }), true)
  assert.throws(() => manage('trash', [a.id, running.id]), /先停止/)
  assert.throws(() => work.updateMany({ ids: [running.id], patch: { assignee: { kind: 'agent', id: 'work' } } }), /先停止/)
  assert.throws(() => work.save({ id: running.id, directory: '/other' }), /先停止/)
  assert.equal(work.load().items.length, 2)
  const other = work.save(draft('另一工作区', { workspaceId: 'other' }))
  assert.throws(() => manage('archive', [other.id]), /当前工作区/)
  const src = work.filename(a.id)
  const original = fs.readFileSync(src, 'utf8')
  fs.appendFileSync(src, '\n外部更新')
  assert.throws(() => manage('trash', [a.id]), /外部修改/)
  fs.writeFileSync(src, original)
  manage('trash', [a.id])
  assert.throws(() => manage('purge', [a.id]), /定时检查/)
  assert.equal(fs.existsSync(src), true)
})

test('deleting a queued task before dispatch cancels its intent, including after restore', async (t) => {
  const { work, draft, manage } = fixture(t)
  let launches = 0
  const dispatcher = createWorkDispatcher({ work, launchWork() { launches++; throw new Error('unexpected start') } })
  t.after(dispatcher.shutdown)
  const job = work.enqueue(draft('待派发'))
  dispatcher.schedule()
  manage('trash', [job.id])
  manage('restore', [job.id], 'trash')
  await new Promise(setImmediate)
  assert.equal(launches, 0)
  assert.equal(work.get(job.id).dispatchRequestedAt, undefined)
})

test('direct permanent deletion hides immediately, restores failed files, and keeps successful numbers retired', async (t) => {
  const { work, open, draft } = fixture(t)
  const first = work.save(draft('Delete successfully'))
  const second = work.save(draft('Restore if unlink fails'))
  const unlink = fs.promises.unlink.bind(fs.promises)
  const mock = t.mock.method(fs.promises, 'unlink', async (target) => {
    if (target === work.filename(second.id)) throw Object.assign(new Error('read-only volume'), { code: 'EACCES' })
    return unlink(target)
  })
  const request = work.manage({ action: 'purge', workspaceId: 'personal', ids: [first.id, second.id], direct: true })
  assert.equal(work.load().items.length, 0)
  const { results } = await request
  mock.mock.restore()
  assert.deepEqual(results, [{ id: first.id, ok: true }, { id: second.id, ok: false, error: 'read-only volume' }])
  assert.equal(work.get(second.id).title, 'Restore if unlink fails')
  assert.equal(fs.existsSync(work.filename(first.id)), false)
  const reopened = open()
  assert.deepEqual(reopened.load().items.map(({ id }) => id), [second.id])
  assert.throws(() => reopened.save(draft('Old number', { id: first.id })), /永久删除/)
  assert.equal(reopened.save(draft('Next number')).number, 3)
})

test('label edits return per-card receipts without overwriting surviving labels', (t) => {
  const { work, draft } = fixture(t)
  const first = work.save(draft('Tags', { labels: ['existing', 'obsolete'] }))
  const missing = 'no-longer-present'
  const edit = { workspaceId: 'personal', perItem: true, ids: [missing, first.id], addLabels: ['new', 'existing'], removeLabels: ['obsolete'] }
  const { results } = work.updateMany(edit)
  assert.deepEqual(results.map(({ id, ok }) => [id, ok]), [[missing, false], [first.id, true]])
  assert.deepEqual(work.get(first.id).labels, ['existing', 'new'])
  work.updateMany({ ...edit, ids: [first.id] })
  assert.deepEqual(work.get(first.id).labels, ['existing', 'new'])
})

test('batch dependency shorthand and duplicate consolidation preserve the Markdown source graph', (t) => {
  const { work, open, draft } = fixture(t)
  const primary = work.save(draft('Canonical', { customFields: { Iteration: 3, Review: true } }))
  const duplicate = work.save(draft('Duplicate', { summary: 'Original delivery', sourceSessionId: 'original-session' }))
  const current = work.save(draft('Parallel A', { parentId: duplicate.id }))
  const parallel = work.save(draft('Parallel B', { parentId: primary.id }))
  const reviewer = work.save(draft('Review both', { parentId: primary.id, dependencies: [duplicate.id] }))
  work.organize({ workspaceId: 'personal', primaryId: primary.id, mergeIds: [duplicate.id] })
  assert.equal(work.get(current.id).parentId, primary.id)
  assert.deepEqual(work.get(reviewer.id).dependencies, [primary.id])
  assert.equal(work.load().archived[0].sourceSessionId, 'original-session')
  assert.equal(work.get(primary.id).mergedSources[0].id, duplicate.id)
  work.organize({ workspaceId: 'personal', primaryId: primary.id, batches: [[current.id, parallel.id], [reviewer.id]] })
  assert.deepEqual(work.get(reviewer.id).dependencies, [primary.id, current.id, parallel.id])
  assert.throws(() => work.organize({ workspaceId: 'personal', primaryId: primary.id, batches: [[reviewer.id], [current.id]] }), /循环关联/)
  assert.deepEqual(open().get(primary.id).customFields, { Iteration: 3, Review: true })
})

test('a workflow settling after phase remapping updates the old attempt without overwriting the current card', (t) => {
  const { finishLinkedWorkflow, workRunOwnsCard } = require('./work-items.cjs')
  const projects = [
    { id: 'first', workspaceId: 'personal', customStages: [{ id: 'intake', status: 'queued' }, { id: 'next', status: 'queued' }] },
    { id: 'second', workspaceId: 'personal', customStages: [{ id: 'new-stage', status: 'queued' }] },
  ]
  const { work, draft } = fixture(t, { getTeam: () => ({ workspaces: [{ id: 'personal' }], projects, agents: [], squads: [], members: [] }) })
  const task = work.save(draft('Linked workflow', { projectId: 'first', customStageId: 'intake', summary: 'Current summary' }))
  assert.equal(task.customStageId, 'intake')
  const runId = 'work-flow'
  const running = work.save({ id: task.id, status: 'running', runId, workflowRunId: runId,
    attempts: [{ id: runId, status: 'running', startedAt: Date.now() }] }, true)
  assert.equal(workRunOwnsCard(running, runId), true)
  assert.equal(workRunOwnsCard({ ...running, customStageId: 'next' }, runId), false)
  assert.equal(workRunOwnsCard({ ...running, projectId: 'second' }, runId), false)
  assert.throws(() => work.save({ id: task.id, projectId: 'second', customStageId: 'new-stage' }), /停止|确认/)
  const moved = work.save({ id: task.id, projectId: 'second', customStageId: 'new-stage', moveWhileRunning: true })
  assert.equal(moved.status, 'queued')
  assert.equal(moved.customStageId, 'new-stage')
  const remapped = work.save({ id: task.id, projectId: 'first', customStageId: 'next' })
  assert.equal(remapped.status, moved.status)
  assert.notEqual(remapped.stageRevision, moved.stageRevision)
  finishLinkedWorkflow(work, task.id, runId, 'local', { status: 'succeeded', tasks: [{ title: 'A step', resultSummary: 'Old result', sessionId: 'detached-session' }] })
  const current = work.get(task.id)
  assert.equal(current.status, 'queued')
  assert.equal(current.projectId, 'first')
  assert.equal(current.customStageId, 'next')
  assert.equal(current.summary, 'Current summary')
  assert.equal(current.sessionId, undefined)
  assert.equal(current.attempts[0].status, 'succeeded')
  assert.match(current.attempts[0].summary, /Old result/)
})

test('a native run keeps its late result in the original attempt after a move', async (t) => {
  const { work, draft } = fixture(t)
  const job = draft('Move while Codex runs')
  const item = work.enqueue(job)
  const host = { id: 'local', cwd: job.directory }
  let complete
  const runId = 'detached-native'
  const execution = createTeamExecution({
    work, workspace: { load: () => ({ hosts: [host] }) },
    team: { load: () => ({ workspaces: [{ id: 'personal' }], projects: [], agents: [], squads: [], members: [] }) },
    codex: { startRun(_options, emit) {
      const completion = new Promise((resolve) => { complete = resolve })
      queueMicrotask(() => emit({ type: 'thread', runId, sessionId: 'detached-thread' }))
      return { id: runId, completion }
    } },
  })
  const run = execution.launchWork(item.id)
  await run.opened
  work.save({ id: item.id, status: 'review', moveWhileRunning: true })
  complete({ status: 'succeeded', output: 'Detached output', sessionId: 'detached-thread' })
  await run.completion
  const current = work.get(item.id)
  assert.equal(current.status, 'review')
  assert.equal(current.sessionId, undefined)
  assert.equal(current.summary, undefined)
  assert.equal(current.attempts[0].sessionId, 'detached-thread')
  assert.equal(current.attempts[0].summary, 'Detached output')
})
