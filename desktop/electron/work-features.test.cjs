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
