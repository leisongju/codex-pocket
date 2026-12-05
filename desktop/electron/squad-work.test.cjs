const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { setImmediate: nextTick } = require('node:timers/promises')
const { createCodexRuntime } = require('../runtime/codex.cjs')
const { createLocalTeam } = require('./local-team.cjs')
const { createWorkItems } = require('./work-items.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createWorkDispatcher } = require('./work-dispatcher.cjs')

function squadFixture(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-squad-'))
  const host = { id: 'ssh-machine', alias: 'squad-test', cwd: '/project' }
  const hosts = () => [host]
  const workspace = { load: () => ({ hosts: hosts() }) }
  const team = createLocalTeam({ filename: path.join(directory, 'team.json'), hosts, emit() {} })
  for (const id of ['lead', 'builder', 'reviewer', 'outsider']) {
    team.save({ kind: 'agent', record: { id, name: id, workspaceId: 'personal', hostId: host.id,
      directory: host.cwd, role: id + ' role', instructions: 'Private instructions for ' + id } })
  }
  team.save({ kind: 'squad', record: { id: 'delivery', name: 'Delivery team', workspaceId: 'personal', leadId: 'lead',
    agentIds: ['builder', 'reviewer'], instructions: 'Common team convention' } })
  let dispatcher
  const work = createWorkItems({ directory: path.join(directory, 'cards'), getTeam: team.load, getHosts: hosts,
    events: () => dispatcher?.schedule() })
  const threads = new Map()
  const turns = []
  let notify
  const connection = {
    mode: 'shared',
    async request(method, params) {
      if (method === 'thread/start') {
        const id = 'thread-' + (threads.size + 1)
        const thread = { id, cwd: params.cwd, name: id, status: { type: 'idle' } }
        threads.set(id, { thread, instructions: params.developerInstructions })
        return { thread }
      }
      const record = threads.get(params.threadId)
      if (method === 'thread/read' || method === 'thread/resume') {
        assert.ok(record, 'resume only a thread that already exists')
        if (method === 'thread/resume') record.instructions = params.developerInstructions
        return { thread: record.thread }
      }
      if (method === 'turn/start') {
        const id = 'turn-' + (turns.length + 1)
        turns.push({ id, params, instructions: record.instructions,
          finish(result) {
            notify({ method: 'turn/completed', params: { threadId: params.threadId, turn: {
              id, status: 'completed', items: [{ id: id + '-result', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(result) }],
            } } }, connection)
          } })
        return { turn: { id, status: 'inProgress' } }
      }
      throw new Error('Unexpected Codex request ' + method)
    },
    close() {},
  }
  const codex = createCodexRuntime({ async connect(alias, callback) {
    assert.equal(alias, host.alias)
    notify = callback
    return connection
  } })
  const execution = createTeamExecution({ team, work, workspace, codex, onAvailable: () => dispatcher?.schedule() })
  dispatcher = createWorkDispatcher({ work, launchWork: execution.launchWork, dispatchBlock: execution.dispatchBlock })
  const task = work.enqueue({ title: 'Deliver a verified report', description: 'Verify the shared manifest.',
    acceptance: 'Include both evidence records.', workspaceId: 'personal', hostId: host.id, directory: host.cwd,
    assignee: { kind: 'squad', id: 'delivery' } })
  context.after(() => {
    dispatcher.shutdown()
    codex.shutdown()
    work.shutdown()
    team.shutdown()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return { work, turns, task, execution }
}

const plan = {
  title: 'Shared manifest', summary: 'Gather evidence, then verify.',
  tasks: [
    { id: 'review', agentId: 'reviewer', title: 'Verify result', description: 'Check the report.', acceptance: 'Cite counts.', dependencies: ['build'] },
    { id: 'build', agentId: 'builder', title: 'Prepare manifest', description: 'Gather evidence.', acceptance: 'Record input revision.', dependencies: [] },
  ],
}
const report = (summary, passed = true) => ({ outcome: passed ? 'completed' : 'blocked', summary,
  checks: [{ criterion: 'Revision', evidence: summary, passed }] })

test('squad runs its leader, distinct dependent members and the same leader for review through the Codex RPC surface', async (context) => {
  const { work, turns, task, execution } = squadFixture(context)
  await nextTick()
  assert.equal(turns.length, 1)
  const planning = turns[0]
  assert.ok(planning.params.outputSchema.properties.tasks)
  assert.deepEqual(planning.params.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.match(planning.instructions, /Private instructions for lead/)
  assert.doesNotMatch(planning.instructions, /Private instructions for builder|outsider/)
  planning.finish(plan)
  await nextTick()
  // A duplicate completion notification cannot advance the workflow again.
  planning.finish(plan)
  await nextTick()
  const children = work.load().items.filter((card) => card.parentId === task.id)
  assert.equal(children.length, 2)
  const builder = children.find((card) => card.assignee.id === 'builder')
  const reviewer = children.find((card) => card.assignee.id === 'reviewer')
  assert.deepEqual(reviewer.dependencies, [builder.id])
  assert.deepEqual(work.get(task.id).dependencies, [builder.id, reviewer.id])
  assert.equal(work.get(task.id).status, 'queued')
  assert.throws(() => execution.retryAttempt({ id: task.id, attemptId: work.get(task.id).attempts[0].id }), /已建立子卡/)
  assert.equal(turns.length, 2)
  const build = turns[1]
  assert.notEqual(build.params.threadId, planning.params.threadId)
  assert.match(build.instructions, /Private instructions for builder/)
  assert.match(build.instructions, /Common team convention/)
  assert.doesNotMatch(build.instructions + build.params.input[0].text, /Private instructions for lead/)
  assert.equal(build.params.parentTurnId, planning.id)
  assert.equal(build.params.rootTurnId, planning.id)
  work.save({ id: builder.id, deliverables: [{ path: '/project/results.md', label: '保留手工标题', hostId: 'ssh-machine' }] })
  const delivery = { path: './artifacts/debug.json', label: '诊断', hostId: 'forged-host', directory: '/forged', sessionId: 'forged' }
  build.finish({ ...report('Missing asset revision', false), deliverables: [delivery,
    { path: 'results.md', label: '另一标题' }, { path: 'https://bad.test/file' }, { path: 'bad\nfile.png' }] })
  await nextTick()
  assert.equal(work.get(builder.id).status, 'blocked')
  assert.deepEqual(work.get(builder.id).deliverables.map((file) => file.path), ['/project/results.md', delivery.path])
  assert.equal(work.get(builder.id).deliverables[0].label, '保留手工标题')
  assert.deepEqual(work.get(builder.id).deliverables[1], { path: delivery.path, label: '诊断', directory: '/project',
    sessionId: build.params.threadId, hostId: 'ssh-machine' })
  assert.equal(turns.length, 2)
  work.enqueue({ id: builder.id })
  await nextTick()
  assert.equal(turns[2].params.threadId, build.params.threadId)
  turns[2].finish({ ...report('Evidence from build #21'), deliverables: [{ path: '/project/artifacts/debug.json' }, { path: '../reports/checked.csv' }] })
  await nextTick()
  const review = turns[3]
  assert.ok(review)
  assert.notEqual(review.params.threadId, build.params.threadId)
  assert.notEqual(review.params.threadId, planning.params.threadId)
  assert.match(review.params.input[0].text, /Evidence from build #21/)
  assert.match(review.params.input[0].text, /reports\/checked\.csv/)
  assert.equal(work.get(builder.id).deliverables.length, 3)
  assert.match(review.instructions, /Private instructions for reviewer/)
  assert.doesNotMatch(review.instructions, /Private instructions for (lead|builder)/)
  review.finish(report('Checked manifest and counts #22'))
  await nextTick()
  const synthesis = turns[4]
  assert.equal(synthesis.params.threadId, planning.params.threadId)
  assert.ok(synthesis.params.outputSchema.properties.outcome)
  assert.match(synthesis.params.input[0].text, /Evidence from build #21/)
  assert.match(synthesis.params.input[0].text, /Checked manifest and counts #22/)
  synthesis.finish({ ...report('Both records verified #23'), deliverables: [{ path: 'final.zip', label: null }] })
  await nextTick()
  assert.equal(work.get(task.id).status, 'review')
  assert.match(work.get(task.id).summary, /Both records verified #23/)
  assert.equal(work.get(task.id).deliverables[0].sessionId, planning.params.threadId)
  assert.equal(work.get(task.id).deliverables[0].path, 'final.zip')
  assert.deepEqual(work.get(task.id).attempts.map((attempt) => attempt.sessionId), [planning.params.threadId, synthesis.params.threadId])
  assert.equal(turns.length, 5)
})

test('a squad plan naming a non-member fails before any child is queued and can be corrected', async (context) => {
  const { work, turns, task } = squadFixture(context)
  await nextTick()
  turns[0].finish({ ...plan, tasks: plan.tasks.map((entry) => ({ ...entry, agentId: 'outsider' })) })
  await nextTick()
  assert.equal(work.get(task.id).status, 'failed')
  assert.match(work.get(task.id).error, /不可用的 Agent/)
  assert.equal(work.load().items.length, 1)
  work.enqueue({ id: task.id })
  await nextTick()
  assert.equal(turns[1].params.threadId, turns[0].params.threadId)
  turns[1].finish(plan)
  await nextTick()
  assert.equal(work.load().items.filter((card) => card.parentId === task.id).length, 2)
})

test('old worker reports retain their outcome and malformed attachments are bounded before writing Markdown', () => {
  const { parseWorkerResult, workerResultSchema } = require('./work-planning.cjs')
  const report = { outcome: 'completed', summary: '结果可复核', checks: [] }
  assert.ok(workerResultSchema.required.includes('deliverables'))
  assert.deepEqual(parseWorkerResult(JSON.stringify(report)).deliverables, [])
  assert.deepEqual(parseWorkerResult(JSON.stringify({ ...report, deliverables: {} })).deliverables, [])
  const invalid = [null, {}, { path: 5 }, ...['https://bad/file.png', 'file:///outside/t.md', 'data:x',
    '//network/a.md', './', 'folder/..', '\\n.md\n', '~/report.md', 'x'.repeat(3001)].map((path) => ({ path }))]
  const many = Array.from({ length: 70 }, (_, i) => ({ path: 'reports/result-' + i + '.md', label: '标题',
    hostId: 'other', directory: '/wrong', sessionId: 'other-thread' }))
  const parsed = parseWorkerResult(JSON.stringify({ ...report, deliverables: [...invalid, ...many] }))
  assert.equal(parsed.outcome, 'completed')
  assert.equal(parsed.deliverables.length, 60 - invalid.length)
  assert.deepEqual(parsed.deliverables[0], { path: 'reports/result-0.md', label: '标题' })
})
