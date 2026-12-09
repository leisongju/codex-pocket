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
const { acceptanceCriteria } = require('./work-acceptance.cjs')

function squadFixture(context, { fromPlan, reviewRequired = false, executionSettings } = {}) {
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
  const replies = new Map()
  let notify
  const connection = {
    mode: 'shared',
    send(message) {
      const resolve = replies.get(message.id)
      if (resolve) {
        replies.delete(message.id)
        resolve(message.result)
      }
    },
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
          submit(action, data) {
            const callId = id + '-' + action
            const response = new Promise(resolve => replies.set(callId, resolve))
            notify({ id: callId, method: 'item/tool/call', params: { threadId: params.threadId, turnId: id,
              callId, tool: 'pocket_delegate_work', arguments: { action, ...data } } }, connection)
            return response
          },
          async finishReport(report) {
            const receipt = await this.submit('submit_report', { report })
            assert.equal(receipt.success, true, receipt.contentItems?.[0]?.text)
            this.finish(report.summary)
          },
          finish(result) {
            notify({ method: 'turn/completed', params: { threadId: params.threadId, turn: {
              id, status: 'completed', items: [{ id: id + '-result', type: 'agentMessage', phase: 'final_answer',
                text: typeof result === 'string' ? result : JSON.stringify(result) }],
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
  const title = 'Deliver a verified report'
  const description = 'Verify the shared manifest.'
  const acceptance = 'Include both evidence records.'
  const scope = { workspaceId: 'personal', hostId: host.id, directory: host.cwd }
  const task = fromPlan ? execution.delegateFromChat({ ...scope, requestId: 'release-after-audit', sourceSessionId: 'source',
    plan: { title: 'Verify and implement', tasks: [
      { id: 'audit', title, description, acceptance, reviewRequired, dependencies: [], agentId: 'squad:delivery' },
      { id: 'execute', title: 'Apply the verified changes', description: 'Implement the changes based on the accepted evidence.',
        acceptance: 'Verify the changes.', dependencies: ['audit'], agentId: 'outsider' },
    ] } }).items[0] : work.enqueue({ ...scope, title, description, acceptance, executionSettings, assignee: { kind: 'squad', id: 'delivery' } })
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
const report = (summary, criterion, passed = true) => ({ outcome: passed ? 'completed' : 'blocked', summary,
  checks: [{ criterion, criterionId: acceptanceCriteria(criterion)[0].id, evidence: summary, evidenceRef: 'records.md:5', passed }] })

test('squad runs its leader, distinct dependent members and the same leader for review through the Codex RPC surface', async (context) => {
  const { work, turns, task, execution } = squadFixture(context,
    { executionSettings: { model: 'leader-model', effort: 'high', tier: 'priority' } })
  await nextTick()
  assert.equal(turns.length, 1)
  const planning = turns[0]
  assert.deepEqual([planning.params.model, planning.params.effort, planning.params.serviceTier], ['leader-model', 'high', 'priority'])
  assert.equal(planning.params.outputSchema, undefined)
  assert.deepEqual(planning.params.sandboxPolicy, { type: 'dangerFullAccess' })
  assert.equal(planning.params.approvalPolicy, 'never')
  assert.match(planning.instructions, /Private instructions for lead/)
  assert.doesNotMatch(planning.instructions, /Private instructions for builder|outsider/)
  assert.equal((await planning.submit('create', { plan })).success, true)
  assert.equal(work.load().items.filter((card) => card.parentId === task.id).length, 0)
  const reply = '先准备清单，完成后由另一位成员复核。'
  planning.finish(reply)
  await nextTick()
  // A duplicate completion notification cannot advance the workflow again.
  planning.finish(reply)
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
  assert.equal(build.params.model, undefined)
  assert.notEqual(build.params.threadId, planning.params.threadId)
  assert.match(build.instructions, /Private instructions for builder/)
  assert.match(build.instructions, /Common team convention/)
  assert.doesNotMatch(build.instructions + build.params.input[0].text, /Private instructions for lead/)
  assert.equal(build.params.parentTurnId, planning.id)
  assert.equal(build.params.rootTurnId, planning.id)
  work.save({ id: builder.id, deliverables: [{ path: '/project/results.md', label: '保留手工标题', hostId: 'ssh-machine' }] })
  const delivery = { path: './artifacts/debug.json', label: '诊断', hostId: 'forged-host', directory: '/forged', sessionId: 'forged' }
  await build.finishReport({ ...report('Missing asset revision', 'Record input revision.', false), deliverables: [delivery,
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
  await turns[2].finishReport({ ...report('Evidence from build #21', 'Record input revision.'), deliverables: [{ path: '/project/artifacts/debug.json' }, { path: '../reports/checked.csv' }] })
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
  await review.finishReport(report('Checked manifest and counts #22', 'Cite counts.'))
  await nextTick()
  const synthesis = turns[4]
  assert.equal(synthesis.params.threadId, planning.params.threadId)
  assert.deepEqual([synthesis.params.model, synthesis.params.effort, synthesis.params.serviceTier], ['leader-model', 'high', 'priority'])
  assert.equal(synthesis.params.outputSchema, undefined)
  assert.match(synthesis.params.input[0].text, /Evidence from build #21/)
  assert.match(synthesis.params.input[0].text, /Checked manifest and counts #22/)
  await synthesis.finishReport({ ...report('Both records verified #23', 'Include both evidence records.'), deliverables: [{ path: 'final.zip', label: null }] })
  await nextTick()
  assert.equal(work.get(task.id).status, 'review')
  assert.match(work.get(task.id).summary, /Both records verified #23/)
  assert.equal(work.get(task.id).deliverables[0].sessionId, planning.params.threadId)
  assert.equal(work.get(task.id).deliverables[0].path, 'final.zip')
  assert.deepEqual(work.get(task.id).attempts.map((attempt) => attempt.sessionId), [planning.params.threadId, synthesis.params.threadId])
  assert.equal(turns.length, 5)
})

test('planned squad review releases the next execution after verified evidence or one requested human approval', async (context) => {
  for (const reviewRequired of [false, true]) {
    await context.test(reviewRequired ? 'requested human approval' : 'verified Agent approval', async (run) => {
      const { work, turns, task } = squadFixture(run, { fromPlan: true, reviewRequired })
      const executionCard = work.load().items.find(({ title }) => title === 'Apply the verified changes')
      assert.deepEqual(executionCard.dependencies, [task.id])
      assert.ok(executionCard.dispatchRequestedAt)
      await nextTick()
      turns[0].finish(plan)
      await nextTick()
      await turns[1].finishReport(report('Verified input revision.', 'Record input revision.'))
      await nextTick()
      await turns[2].finishReport(report('Verified manifest counts.', 'Cite counts.'))
      await nextTick()
      assert.equal(turns.length, 4)
      assert.equal(turns[3].params.threadId, turns[0].params.threadId)
      await turns[3].finishReport(report('Accepted audit evidence A-41.', 'Include both evidence records.'))
      await nextTick()
      if (reviewRequired) {
        assert.equal(turns.length, 4)
        assert.equal(work.get(task.id).status, 'review')
        assert.equal(work.get(executionCard.id).status, 'queued')
        work.save({ id: task.id, status: 'done' })
        await nextTick()
      }
      assert.equal(work.get(task.id).status, 'done')
      assert.equal(work.get(executionCard.id).status, 'running')
      assert.equal(turns.length, 5)
      assert.match(turns[4].params.input[0].text, /前置任务交付[\s\S]+Accepted audit evidence A-41/)
      await turns[4].finishReport(report('Implemented and validated.', 'Verify the changes.'))
      await nextTick()
      assert.equal(work.get(executionCard.id).status, 'done')
    })
  }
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

test('replanning on the leader thread preserves usable children and removes the old dependency gates', async (context) => {
  const { work, turns, task, execution } = squadFixture(context)
  const input = { id: task.id, workspaceId: task.workspaceId, note: 'Use the manifest already checked, then check the new input.' }
  await nextTick()
  turns[0].finish(plan)
  await nextTick()
  await turns[1].finishReport(report('Baseline recorded.', 'Record input revision.'))
  await nextTick()
  const old = work.load().items.filter((card) => card.parentId === task.id)
  const useful = old.find((card) => card.assignee.id === 'builder')
  const obsolete = old.find((card) => card.assignee.id === 'reviewer')
  assert.equal(useful.status, 'done')
  assert.throws(() => execution.replanSquad(input), /等待当前成员/)
  await turns[2].finishReport(report('No longer the right input.', 'Cite counts.', false))
  await nextTick()
  work.enqueue({ id: obsolete.id })
  const queued = execution.replanSquad(input)
  assert.equal(queued.squadCoordination.replan.generation, 2)
  assert.equal(execution.replanSquad(input).dispatchRequestedAt, queued.dispatchRequestedAt)
  await nextTick()
  const change = turns[3]
  assert.equal(change.params.threadId, turns[0].params.threadId)
  assert.match(change.instructions, /Use the manifest already checked/)
  assert.ok(change.instructions.includes(useful.id))
  assert.ok(!change.instructions.includes(obsolete.id))
  change.finish([
    '## Updated manifest', '', 'Keep the verified baseline.', '',
    '### 1. Retain checked baseline', '- 沿用卡片：#' + useful.number, '',
    '### 2. Check the new input', 'Compare against the existing baseline.',
    '- 负责人：reviewer', '- 验收：Cite the new counts.', '- 依赖：1',
  ].join('\n'))
  await nextTick()
  const replacement = work.load().items.find((card) => card.title === 'Check the new input')
  assert.ok(replacement)
  const parent = work.get(task.id)
  assert.equal(parent.squadCoordination.generation, 2)
  assert.deepEqual(parent.squadCoordination.reusedIds, [useful.id])
  assert.deepEqual(parent.squadCoordination.removedIds, [obsolete.id])
  assert.deepEqual(parent.dependencies, [useful.id, replacement.id])
  assert.deepEqual(replacement.dependencies, [useful.id])
  assert.equal(work.get(obsolete.id).dispatchRequestedAt, undefined)
  assert.equal(work.get(obsolete.id).attempts.length, 1)
  assert.equal(work.get(useful.id).attempts.length, 1)
  assert.equal(turns.length, 5)
  assert.match(turns[4].params.input[0].text, /Baseline recorded/)
  await turns[4].finishReport(report('Verified the new input.', 'Cite the new counts.'))
  await nextTick()
  assert.equal(turns[5].params.threadId, turns[0].params.threadId)
  await turns[5].finishReport(report('Both outputs checked.', 'Include both evidence records.'))
  await nextTick()
  assert.equal(work.get(task.id).status, 'review')
  assert.deepEqual(work.get(task.id).attempts.map(({ squadGeneration }) => squadGeneration), [1, 2, 2])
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
