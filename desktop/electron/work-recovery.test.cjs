const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createWorkItems } = require('./work-items.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createProjectMemory } = require('./work-collaboration.cjs')
const { currentExecutionChat } = require('../runtime/work-chat-binding.cjs')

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
