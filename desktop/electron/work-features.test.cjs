const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createWorkItems } = require('./work-items.cjs')
const { createLocalTeam } = require('./local-team.cjs')

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-work-features-'))
  const host = { id: 'local', alias: '', cwd: directory }
  const store = createLocalTeam({ filename: path.join(directory, 'team.json'), hosts: () => [host], emit() {} })
  store.save({ kind: 'agent', record: { id: 'reviewer', name: '复核 Agent', workspaceId: 'personal', hostId: 'local',
    effort: 'high', tier: 'fast', starters: [{ label: '接手', prompt: '先读前情' }] } })
  store.save({ kind: 'project', record: { id: 'demo', name: '示例', workspaceId: 'personal', hostId: 'local', directory,
    status: 'in_progress', priority: 'high', serializeDirectory: true,
    stageHandoffs: { review: { assignee: { kind: 'agent', id: 'reviewer' }, next: 'done', returnTo: 'queued',
      instructions: '先检查结论和变更', autoDispatch: true } } } })
  const options = { directory: path.join(directory, 'work'), getTeam: store.load, getHosts: () => [host], events() {} }
  const work = createWorkItems(options)
  t.after(() => { work.shutdown(); store.shutdown(); fs.rmSync(directory, { recursive: true, force: true }) })
  return { work, store, options, draft: { title: '准备结论', workspaceId: 'personal', projectId: 'demo', status: 'backlog' } }
}

test('a task follow-up links the accepted turn once without changing execution or overwriting edits', t => {
  const { work, options, draft } = fixture(t)
  const card = work.save({ ...draft, hostId: 'local', sessionId: 'original', status: 'done', summary: '已保留的结论' }, true)
  const context = { workspaceId: 'personal', continueWorkId: card.id, previousThreadId: card.sessionId }
  const { onEvent: notify, instructions, titleTaskCode } = work.prepareFollowUp(context, '')
  assert.equal(titleTaskCode, card.taskCode)
  assert.match(instructions, /已保留的结论/)
  const event = { type: 'status', status: 'running', sessionId: 'follow-up', turnId: 'accepted', cwd: '/demo' }
  notify({ ...event, turnId: null })
  notify({ ...event, host: 'foreign' })
  assert.throws(() => work.prepareFollowUp({ ...context, workspaceId: 'foreign' }, ''), /任务/)
  assert.throws(() => work.prepareFollowUp({ ...context, previousThreadId: 'another' }, ''), /会话/)
  assert.equal(work.get(card.id).sourceChats, undefined)
  work.save({ id: card.id, title: '新标题' })
  notify(event)
  notify({ ...event, status: 'succeeded' })
  const reopened = createWorkItems(options)
  t.after(reopened.shutdown)
  const saved = reopened.get(card.id)
  assert.equal(saved.title, '新标题')
  assert.equal(saved.status, 'done')
  assert.equal(saved.sessionId, 'original')
  assert.deepEqual(saved.sourceChats, [{ followUp: true, previousThreadId: card.sessionId, hostId: 'local', directory: '/demo', sessionId: 'follow-up', turnId: 'accepted' }])
})

test('review feedback is committed with its transition and survives replay, reload and competing comment edits', (t) => {
  const { work, options, draft } = fixture(t)
  const card = work.save({ ...draft, projectId: undefined, status: 'review' })
  work.save({ id: card.id, runId: 'reviewed-run', attempts: [{ id: 'reviewed-run', turnId: 'reviewed-turn', status: 'succeeded', startedAt: 1 }] }, true)
  const key = { id: card.id, workspaceId: 'personal' }
  const add = { ...key, entryId: 'remarks', action: 'comment', body: '交付时列出版本' }
  work.discuss(add)
  assert.equal(work.discuss(add).comments.length, 1)
  work.discuss({ ...add, action: 'edit', expectedBody: add.body, body: '补充输入版本' })
  assert.throws(() => work.discuss({ ...add, action: 'remove', expectedBody: add.body }), /已更新/)
  const feedback = { ...key, entryId: 'review-1', action: 'changes_requested', body: '核对输入版本后重新提交' }
  assert.throws(() => work.discuss({ ...feedback, workspaceId: 'foreign' }), /活动任务/)
  const revision = work.discuss(feedback)
  assert.equal(revision.status, 'queued')
  assert.equal(revision.reviewRequired, true)
  assert.ok(revision.dispatchRequestedAt)
  assert.equal(revision.comments.at(-1).reviewRunId, 'reviewed-run')
  assert.equal(revision.comments.at(-1).reviewTurnId, 'reviewed-turn')
  assert.equal(work.discuss(feedback).dispatchRequestedAt, revision.dispatchRequestedAt)
  assert.throws(() => work.discuss({ ...feedback, entryId: 'other-review' }), /离开审核/)
  assert.throws(() => work.discuss({ ...feedback, action: 'remove', expectedBody: feedback.body }), /审核记录/)
  const reread = createWorkItems(options)
  t.after(reread.shutdown)
  assert.equal(reread.get(card.id).comments.at(-1).body, feedback.body)
  assert.equal(reread.get(card.id).comments.at(-1).reviewTurnId, 'reviewed-turn')
  assert.match(fs.readFileSync(work.filename(card.id), 'utf8'), /## 任务讨论[\s\S]+核对输入版本后重新提交/)
})

test('stage rules add review context and require confirmation before dispatch', (t) => {
  const { work, store, draft } = fixture(t)
  const project = store.load().projects[0]
  assert.equal(project.serializeDirectory, true)
  assert.equal(store.load().agents[0].starters[0].prompt, '先读前情')
  const task = work.save(draft)
  const review = work.save({ id: task.id, status: 'review' })
  assert.equal(review.status, 'review')
  assert.equal(review.dispatchRequestedAt, undefined)
  assert.deepEqual(review.assignee, { kind: 'agent', id: 'reviewer' })
  assert.equal(review.stageHandoff.next, 'done')
  work.save({ id: task.id, status: 'backlog' })
  const dispatched = work.save({ id: task.id, status: 'review', confirmStageDispatch: true })
  assert.equal(dispatched.status, 'queued')
  assert.ok(dispatched.dispatchRequestedAt)
  assert.equal(dispatched.stageHandoff.stage, 'review')
  assert.ok(dispatched.events.some((event) => event.kind === 'stage' && event.toStatus === 'review'))
  assert.ok(dispatched.events.some((event) => event.kind === 'dispatch'))
  work.save({ id: task.id, status: 'running', runId: 'review-attempt' }, true)
  const waiting = work.save({ id: task.id, status: 'queued', runId: undefined,
    dispatchRequestedAt: dispatched.dispatchRequestedAt }, true)
  assert.equal(waiting.stageHandoff.instructions, '先检查结论和变更')
})

test('manual lane sort and bulk edits persist without dispatching any of the selected tasks', (t) => {
  const { work, options, draft } = fixture(t)
  const a = work.save({ ...draft, title: 'A' })
  const hidden = work.save({ ...draft, title: '隐藏任务' })
  const b = work.save({ ...draft, title: 'B' })
  work.reorder({ ids: [a.id, hidden.id, b.id] })
  work.reorder({ ids: [b.id, a.id] })
  assert.equal(work.get(hidden.id).position, 1)
  assert.equal(work.get(b.id).position, 0)
  work.updateMany({ ids: [a.id, b.id], patch: { status: 'queued', priority: 'urgent', dueAt: 5000 } })
  assert.equal(work.get(a.id).status, 'queued')
  assert.equal(work.get(b.id).priority, 'urgent')
  assert.ok(work.load().items.every((entry) => !entry.dispatchRequestedAt))
  const reread = createWorkItems(options)
  t.after(reread.shutdown)
  assert.equal(reread.get(hidden.id).position, 1)
  assert.ok(reread.get(a.id).events.some((event) => event.fromStatus === 'backlog' && event.toStatus === 'queued'))
})

test('duplicate automation intents and exact-attempt retries retain the Markdown execution record', (t) => {
  const { work, draft } = fixture(t)
  const metadata = { automationRunId: 'run-1', automationId: 'schedule-1', automationChain: ['schedule-1'], dispatchPrompt: '检查' }
  const target = { ...draft, id: 'test-work', deliverables: [{ path: 'report.md', label: '交付说明' }] }
  const queued = work.enqueueAutomation(target, metadata)
  assert.equal(work.enqueueAutomation(target, metadata).dispatchRequestedAt, queued.dispatchRequestedAt)
  assert.throws(() => work.enqueueAutomation(target, { ...metadata, automationRunId: 'other' }), /执行或排队/)
  work.save({ id: queued.id, status: 'failed', attempts: [{ id: 'native-attempt', status: 'failed', startedAt: 1, finishedAt: 2 }] }, true)
  const retried = work.retryAttempt(queued.id, 'native-attempt', { sessionId: 'prior' })
  assert.equal(retried.retryAttemptId, 'native-attempt')
  assert.equal(retried.sessionId, 'prior')
  assert.equal(retried.attempts.length, 1)
  assert.equal(retried.automationRunId, undefined)
  assert.match(fs.readFileSync(work.filename(retried.id), 'utf8'), /交付说明 · report\.md/)
})
