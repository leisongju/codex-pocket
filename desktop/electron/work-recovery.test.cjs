const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createWorkItems } = require('./work-items.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createProjectMemory } = require('./work-collaboration.cjs')
const { currentExecutionChat } = require('../runtime/work-chat-binding.cjs')
const { acceptanceCriteria } = require('./work-acceptance.cjs')
const { readAcceptanceReport } = require('./work-report-recovery.cjs')

function fixture(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-work-recovery-'))
  const hosts = [{ id: 'local', cwd: directory, maxConcurrent: 1 }, { id: 'ssh', alias: 'test-ssh', cwd: '/srv/repo' }]
  const state = {
    workspaces: [{ id: 'personal', taskPrefix: 'CP' }], projects: [], members: [], squads: [], runs: [],
    agents: [{ id: 'remote-worker', workspaceId: 'personal', hostId: 'ssh', name: 'Remote' }],
  }
  const team = { load: () => state, recordRun() {} }
  const workspace = { load: () => ({ hosts }) }
  const stores = []
  const open = () => {
    const store = createWorkItems({ directory, getTeam: team.load, getHosts: () => hosts, events() {} })
    stores.push(store)
    return store
  }
  context.after(() => {
    stores.forEach(store => store.shutdown())
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const draft = { workspaceId: 'personal', title: 'Audit target', hostId: 'local', directory }
  return { directory, hosts, state, team, workspace, open, draft }
}

test('cross-host handoff requires a destination and launches there with the intended Agent', async (context) => {
  const { team, open, workspace, draft } = fixture(context)
  const work = open()
  const item = work.save(draft)
  const calls = []
  const execution = createTeamExecution({ team, workspace, work, codex: { startRun(options) {
    calls.push(options)
    return { id: 'migration-run', completion: Promise.resolve({ status: 'succeeded', sessionId: 'migration-thread', output: 'Done' }) }
  } } })
  const request = { id: item.id, agentId: 'remote-worker' }
  assert.throws(() => execution.handoffWork(request), /绝对工作目录/)
  assert.throws(() => execution.handoffWork({ ...request, destination: { hostId: 'ssh', directory: 'relative' } }), /绝对工作目录/)
  const queued = execution.handoffWork({ ...request, destination: { hostId: 'ssh', directory: '/srv/project' } })
  assert.equal(queued.hostId, 'ssh')
  await execution.launchWork(item.id).completion
  assert.equal(calls[0].host, 'test-ssh')
  assert.equal(calls[0].cwd, '/srv/project')
  assert.equal(currentExecutionChat(work.get(item.id)).hostId, 'ssh')
})

test('duplicate merge transfers execution and comments, requiring a choice for distinct current threads', (context) => {
  const { open, draft } = fixture(context)
  const work = open()
  const primary = work.save(draft)
  function completed(title, session) {
    const item = work.save({ ...draft, title })
    const id = 'run-' + session
    return work.save({ id: item.id, status: 'review', runId: id, sessionId: session, sessionHostId: 'local', summary: title,
      attempts: [{ id, sessionId: session, hostId: 'local', directory: draft.directory, status: 'succeeded' }] }, true)
  }
  const first = completed('First report', 'first')
  const second = completed('Second report', 'second')
  work.discuss({ id: second.id, workspaceId: 'personal', entryId: 'reply', action: 'comment', body: 'Origin retained' })
  const merge = { workspaceId: 'personal', primaryId: primary.id, mergeIds: [first.id, second.id] }
  assert.throws(() => work.organize(merge), /选择合并后/)
  const after = work.organize({ ...merge, executionCardId: second.id }).items.find(({ id }) => id === primary.id)
  assert.equal(after.status, 'review')
  assert.equal(after.summary, 'Second report')
  assert.equal(currentExecutionChat(after).id, 'second')
  assert.deepEqual(after.attempts.map(({ sessionId }) => sessionId), ['first', 'second'])
  assert.equal(after.comments[0].body, 'Origin retained')
})

test('a finished turn survives an external Markdown edit and keeps the exact binding', async (context) => {
  const { open, team, workspace, draft } = fixture(context)
  const work = open()
  const item = work.save(draft)
  let finish
  const execution = createTeamExecution({ team, workspace, work, codex: { startRun() {
    return { id: 'external-edit-run', completion: new Promise(resolve => { finish = resolve }) }
  } } })
  const run = execution.launchWork(item.id)
  const file = work.filename(item.id)
  const text = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, text.replace('# Audit target', '# Renamed in the editor'))
  finish({ status: 'succeeded', sessionId: 'recorded-thread', turnId: 'recorded-turn', output: 'Verified' })
  assert.equal((await run.completion).status, 'succeeded')
  const updated = work.get(item.id)
  assert.equal(updated.title, 'Renamed in the editor')
  assert.equal(updated.status, 'done')
  assert.equal(updated.attempts[0].turnId, 'recorded-turn')
  assert.equal(currentExecutionChat(updated).id, 'recorded-thread')
  assert.deepEqual(work.executionCompletions(), [])
})

test('an active SSH turn can submit its original task receipt through a reopened board', async context => {
  const { open, team, workspace, hosts, draft } = fixture(context)
  const initial = open()
  const [criterion] = acceptanceCriteria('核对斜率图。')
  const card = initial.save({ ...draft, hostId: 'ssh', directory: '/srv/repo', acceptance: criterion.criterion })
  initial.save({ id: card.id, status: 'running', runId: 'active-run', sessionId: 'native-thread', sessionHostId: 'ssh',
    attempts: [{ id: 'active-run', status: 'running', reportChannel: 'tool', sessionId: 'native-thread',
      hostId: 'ssh', turnId: 'native-turn', directory: '/srv/repo' }] }, true)
  initial.shutdown()
  const work = open()
  const execution = createTeamExecution({ team, workspace, work, codex: {} })
  const scope = { workspaceId: 'personal', host: hosts[1], threadId: 'native-thread', turnId: 'native-turn' }
  assert.equal(execution.recoveredBoardTool({ ...scope, turnId: 'other-turn' }), undefined)
  const { board } = execution.recoveredBoardTool(scope)
  const report = { outcome: 'completed', summary: '已复核', checks: [{
    criterion: criterion.criterion, criterionId: criterion.id, evidence: '斜率与预期一致', evidenceRef: 'results.md', passed: true,
  }], deliverables: [] }
  const receipt = await board.handle({ action: 'submit_report', report }, { sessionId: scope.threadId, turnId: scope.turnId })
  assert.deepEqual(receipt, { received: true })
  assert.equal(work.get(card.id).attempts[0].submittedReport?.summary, report.summary)
})

test('unknown recovery does not indefinitely hold capacity, while an exact receipt still settles the task', async (context) => {
  const { open, team, workspace, draft } = fixture(context)
  let work = open()
  const item = work.save(draft)
  const other = work.save({ ...draft, title: 'Independent task' })
  work.save({ id: item.id, status: 'running', runId: 'unknown-run', sessionId: 'known-thread', sessionHostId: 'local',
    attempts: [{ id: 'unknown-run', status: 'running', sessionId: 'known-thread', hostId: 'local' }] }, true)
  work.shutdown()
  work = open()
  let status = 'unknown'
  const execution = createTeamExecution({ team, workspace, work, codex: {
    inspectExecution: async () => ({ status, ...(status === 'succeeded' ? { output: 'Verified result', turnId: 'known-turn' } : {}) }),
  } })
  assert.match(execution.dispatchBlock(other), /并发名额/)
  for (let probe = 0; probe < 3; probe++) await execution.refreshTracking()
  assert.equal(work.get(item.id).tracking, 'unverified')
  assert.equal(execution.dispatchBlock(other), undefined)
  status = 'succeeded'
  await execution.reconcileWork({ id: item.id, runId: 'unknown-run', acknowledgeInterrupted: true })
  assert.equal(work.get(item.id).status, 'done')
  assert.equal(work.get(item.id).summary, 'Verified result')
})

test('an SSH turn publishes its acceptance on disk and is settled after the desktop reconnects', async (context) => {
  const { open, team, workspace, draft } = fixture(context)
  let work = open()
  const item = work.save({ ...draft, hostId: 'ssh', directory: '/srv/repo', acceptance: '保留原始数据。', reviewRequired: true })
  const runId = 'disconnected-report-run'
  let launched
  const original = createTeamExecution({ team, workspace, work, codex: { startRun(options) {
    launched = options
    return { id: runId, completion: Promise.resolve({
      status: 'failed', connectionLost: true, sessionId: 'remote-report-chat', turnId: 'remote-report-turn',
    }) }
  } } })
  await original.launchWork(item.id).completion
  const saved = work.get(item.id)
  const receiptId = saved.attempts[0].reportReceiptId
  assert.ok(receiptId)
  assert.ok(launched.workDelegation.instructions.includes(receiptId + '.json'))
  assert.equal(saved.tracking, 'reconnecting')
  work.shutdown()
  work = open()

  const [{ id, criterion }] = acceptanceCriteria(item.acceptance)
  const report = { outcome: 'completed', summary: '已核验。', checks: [
    { criterion, criterionId: id, evidence: '校验和一致', evidenceRef: '/srv/data/checks.json', passed: true },
  ], deliverables: [{ path: '/srv/data/checks.json' }] }
  const readCalls = []
  const reopened = createTeamExecution({ team, workspace, work, codex: {
    inspectExecution: async () => ({ status: 'succeeded', output: '验证完毕', turnId: 'remote-report-turn' }),
  }, readWorkReport: (host, task, attempt, source) => readAcceptanceReport(host, task, attempt, source, async (alias, script, args) => {
    readCalls.push({ alias, args })
    assert.match(script, /\$HOME\/.local\/state\/codex-pocket\/reports/)
    assert.equal(task.id, item.id)
    return JSON.stringify(report)
  }) })
  await reopened.refreshTracking()
  await reopened.refreshTracking()
  const settled = work.get(item.id)
  assert.deepEqual(readCalls, [{ alias: 'test-ssh', args: ['receipt', receiptId, '262145'] }])
  assert.equal(settled.status, 'review')
  assert.equal(settled.attempts[0].turnId, 'remote-report-turn')
  assert.equal(settled.attempts[0].report.checks[0].criterionId, id)
  assert.equal(settled.deliverables[0].hostId, 'ssh')
  assert.deepEqual(work.executionCompletions(), [])
})

test('the original successful turn supplies its archived report without superseding an operator change', async (context) => {
  const { open, team, workspace, draft } = fixture(context)
  const work = open()
  function reviewed(name) {
    const card = work.save({ ...draft, title: name, hostId: 'ssh', directory: '/srv/repo', acceptance: '保留原始数据。', reviewRequired: true })
    const summary = '交付归档 [验收提交材料](/srv/out/acceptance-submission.json)'
    return work.save({ id: card.id, status: 'review', runId: name, summary, sessionId: 'session-' + name, sessionHostId: 'ssh',
      attempts: [{ id: name, status: 'succeeded', finishedAt: 5123, hostId: 'ssh', directory: '/srv/repo',
        sessionId: 'session-' + name, turnId: 'turn-' + name, reportChannel: 'tool', acceptanceAtStart: card.acceptance, summary }] }, true)
  }
  const eligible = reviewed('existing')
  const edited = reviewed('edited')
  const mismatched = reviewed('foreign')
  const [{ id, criterion }] = acceptanceCriteria(eligible.acceptance)
  let allowEdited
  const editDeferred = new Promise(resolve => { allowEdited = resolve })
  const execution = createTeamExecution({ team, workspace, work, codex: {
    startRun() { assert.fail('an archived report must not launch another turn') },
  }, readWorkReport: (host, card, attempt, source) => readAcceptanceReport(host, card, attempt, source, async (_alias, _script, args) => {
    assert.deepEqual(args, ['archive', '/srv/out/acceptance-submission.json', '262145'])
    if (card.id === edited.id) await editDeferred
    return JSON.stringify({ cardId: card.id === mismatched.id ? 'wrong-card' : card.id, status: 'completed', summary: '数据已验收',
      acceptanceItems: [{ id, text: criterion, status: 'pass', evidence: ['逐项验证', '哈希一致'],
        deliveryPaths: ['/srv/out/proof.json'] }] })
  }) })
  const recovery = execution.refreshTracking()
  work.save({ id: edited.id, status: 'done' }, true)
  allowEdited()
  await recovery
  const result = work.get(eligible.id)
  assert.equal(result.status, 'review')
  assert.equal(result.attempts[0].finishedAt, 5123)
  assert.equal(result.attempts[0].report.checks[0].evidence, '逐项验证\n哈希一致')
  assert.equal(result.deliverables[0].path, '/srv/out/proof.json')
  assert.equal(work.get(edited.id).attempts[0].report, undefined)
  assert.equal(work.get(mismatched.id).attempts[0].report, undefined)
})

test('binding an existing execution only accepts the selected project directory and a free chat', async (context) => {
  const { open, team, workspace, draft } = fixture(context)
  const work = open()
  const item = work.save(draft)
  const other = work.save({ ...draft, title: 'Another card' })
  const execution = createTeamExecution({ team, workspace, work, codex: {
    readThread: async ({ id }) => ({ thread: { id, status: 'idle', cwd: id === 'foreign' ? '/another/location' : draft.directory } }),
  } })
  await assert.rejects(execution.bindWorkChat({ id: item.id, hostId: 'local', sessionId: 'foreign' }), /工作目录/)
  const bound = await execution.bindWorkChat({ id: item.id, hostId: 'local', sessionId: 'existing' })
  assert.equal(currentExecutionChat(bound).id, 'existing')
  await assert.rejects(execution.bindWorkChat({ id: other.id, hostId: 'local', sessionId: 'existing' }), /另一张任务/)
})

test('project facts carry their source and prioritize relevant and newest records', (context) => {
  const { directory } = fixture(context)
  const memory = createProjectMemory(path.join(directory, 'project-memory'))
  const project = { id: 'demo' }
  memory.append(project, { body: '校验和 SHA256 一律采用二进制输入。', source: 'CP-1' })
  for (let index = 0; index < 7; index++) memory.append(project, { body: '部署参数 '.repeat(400), source: 'unrelated-' + index })
  memory.append(project, { body: '本周冻结依赖版本。', source: 'CP-9' })
  const result = memory.context(project, '如何核对原始校验和 SHA256')
  assert.match(result, /^## .+\n\n来源：CP-9/m)
  assert.match(result, /来源：CP-1\n\n校验和 SHA256/)
  assert.ok(result.length <= 8000)
})
