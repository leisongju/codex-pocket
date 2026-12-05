const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createLocalTeam, publicTeamSnapshot } = require('./local-team.cjs')
const avatarDefaults = require('./agent-avatar-defaults.json')
const { createTeamExecution } = require('./team-execution.cjs')
const { createWorkItems } = require('./work-items.cjs')
const { createCodexRuntime } = require('../runtime/codex.cjs')

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-team-attempt-'))
  const host = { id: 'fixture', name: 'Fixture SSH', alias: 'fixture', cwd: '/remote/project' }
  const workspace = { load: () => ({ hosts: [host] }) }
  const hosts = () => workspace.load().hosts
  const openTeam = () => createLocalTeam({ filename: path.join(root, 'team.json'), hosts, emit: () => {} })
  const team = openTeam()
  const openWork = () => createWorkItems({
    directory: path.join(root, 'work'), getTeam: team.load, getHosts: hosts, events: () => {},
  })
  for (const [id, name] of [['author', '编写'], ['reviewer', '复核']]) {
    team.save({ kind: 'agent', record: {
      id, workspaceId: 'personal', hostId: host.id, directory: host.cwd, name, instructions: name + '角色指令。',
    } })
  }
  const remove = () => { team.shutdown(); fs.rmSync(root, { recursive: true, force: true }) }
  return { openTeam, openWork, host, team, workspace, remove }
}

test('assigned avatars survive reopening, renaming and editing a legacy Agent', (context) => {
  const { team, openTeam, remove } = fixture()
  context.after(remove)
  const author = team.load().agents.find(({ id }) => id === 'author')
  assert.ok(avatarDefaults.some(emoji => author.icon === 'emoji:' + emoji))
  const { icon, ...record } = author
  team.save({ kind: 'agent', record: { ...record, name: '改名' } })
  const reopened = openTeam()
  try {
    assert.equal(reopened.load().agents.find(({ id }) => id === author.id).icon, icon)
  } finally { reopened.shutdown() }
  const image = 'data:image/webp;base64,UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA='
  for (const custom of ['👩🏽‍💻', 'glyph:brain', image]) {
    const updated = team.save({ kind: 'agent', record: { ...record, icon: custom } })
    assert.equal(publicTeamSnapshot(updated).agents.find(({ id }) => id === author.id).icon, custom)
  }
  assert.throws(() => team.save({ kind: 'agent', record: { ...record, icon: 'data:image/webp;base64,broken' } }), /头像图片无效/)
  assert.equal(team.load().agents.find(({ id }) => id === author.id).icon, image)
  assert.equal(publicTeamSnapshot({ agents: [record] }).agents[0].icon, 'auto:classic')
})

test('Codex planning saves dependency-ordered Markdown cards without replacing the source or Agent chat', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  team.save({ kind: 'project', record: {
    id: 'research', workspaceId: 'personal', hostId: host.id, name: '研究项目', directory: host.cwd,
    goal: '查明模型差异', description: '保持评测版本可复现',
  } })
  const parent = work.save({ workspaceId: 'personal', projectId: 'research', title: '完成对照评测' })
  team.recordRun({ id: 'agent-chat', workspaceId: 'personal', agentId: 'author', hostId: host.id,
    sessionId: 'named-agent-chat', startedAt: Date.now(), status: 'succeeded', chat: true })
  const plan = { title: '对照评测', summary: '先产出基线，再核对报告。', tasks: [
    { id: 'review', title: '核对报告', description: '按相同数据核对。', acceptance: '列出指标差异。', agentId: 'reviewer', dependencies: ['baseline'] },
    { id: 'baseline', title: '记录基线', description: '生成可复现的记录。', acceptance: '', dependencies: [] },
  ] }
  let result = plan
  const starts = []
  const reads = []
  const codex = {
    async readThread(args) {
      reads.push(args)
      return { thread: { id: args.id, cwd: '/remote/source' },
        messages: [{ role: 'user', text: '来源研究讨论' }, { role: 'activity', text: '不应纳入的命令输出' }] }
    },
    startRun(options) {
      starts.push(options)
      const id = 'plan-run-' + starts.length
      return { id, completion: Promise.resolve({
        status: 'succeeded', sessionId: options.sessionId || 'session-' + id, cwd: '/resolved/project', output: JSON.stringify(result),
      }) }
    },
  }
  const execution = createTeamExecution({ codex, team, work, workspace })
  const args = { requestId: 'plan-request', workspaceId: 'personal', agentId: 'author', parentId: parent.id,
    hostId: host.id, projectId: 'research', prompt: '拆出执行步骤。',
    source: { hostId: host.id, sessionId: 'source-chat', directory: '/should-not-be-project' } }
  const [first, duplicate] = await Promise.all([execution.planWork(args), execution.planWork(args)])
  assert.equal(starts.length, 1)
  assert.deepEqual(duplicate, first)
  assert.deepEqual(reads, [{ id: 'source-chat', host: host.alias, limit: 20 }])
  assert.equal(starts[0].host, host.alias)
  assert.equal(starts[0].cwd, host.cwd)
  assert.equal(starts[0].sessionId, undefined)
  assert.equal(starts[0].planning, true)
  assert.equal(starts[0].outputSchema.type, 'object')
  assert.match(starts[0].instructions, /编写角色指令/)
  assert.match(starts[0].prompt, /查明模型差异[\s\S]+来源研究讨论/)
  assert.doesNotMatch(starts[0].prompt, /不应纳入的命令输出/)
  assert.equal(first.sourceContext, 'included')
  assert.equal(first.sessionId, 'session-plan-run-1')
  const [baseline, review] = first.items
  assert.equal(baseline.title, '记录基线')
  assert.equal(review.assignee.id, 'reviewer')
  assert.equal(baseline.assignee, undefined)
  assert.equal(baseline.workerRole, '执行 Agent')
  assert.equal(review.status, 'backlog')
  assert.equal(review.dispatchRequestedAt, undefined)
  assert.deepEqual(review.dependencies, [baseline.id])
  assert.equal(review.parentId, parent.id)
  assert.equal(review.sourceDirectory, '/remote/source')
  assert.equal(review.planRequest.sessionId, first.sessionId)
  assert.equal(review.planRequest.directory, '/resolved/project')
  assert.equal(review.planRequest.hostId, host.id)
  assert.match(fs.readFileSync(work.filename(review.id), 'utf8'), new RegExp(baseline.id + '\\.md'))
  assert.equal(team.load().agents.find((item) => item.id === 'author').chat.sessionId, 'named-agent-chat')
  assert.deepEqual((await execution.planWork(args)).items.map(({ id }) => id), first.items.map(({ id }) => id))
  assert.equal(starts.length, 1)
  await assert.rejects(execution.planWork({ ...args, prompt: '用同一请求创建不同任务' }), /另一份计划/)

  const deferred = await execution.planWork({ ...args, requestId: 'explicit-dispatch', dispatch: true,
    source: { hostId: 'another-host', sessionId: 'other-chat' } })
  assert.equal(starts[1].sessionId, first.sessionId)
  assert.equal(reads.length, 1)
  assert.equal(deferred.sourceContext, 'different-host')
  assert.ok(deferred.items.every((item) => item.status === 'queued' && item.dispatchRequestedAt && !item.sourceSessionId))
  assert.equal(execution.dispatchBlock(deferred.items[1]), '等待前置任务完成')

  result = { ...plan, tasks: plan.tasks.map((entry) => entry.id === 'baseline' ? { ...entry, dependencies: ['review'] } : entry) }
  const previous = work.load().items.length
  await assert.rejects(execution.planWork({ ...args, requestId: 'invalid-cycle' }), /循环依赖/)
  assert.equal(work.load().items.length, previous)
})

test('a named squad in chat becomes the parent card assignee and cannot be fabricated across workspaces', (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  team.save({ kind: 'squad', record: { id: 'audit', name: '复核小队', workspaceId: 'personal',
    leadId: 'author', agentIds: ['reviewer'] } })
  const execution = createTeamExecution({ codex: {}, team, workspace, work })
  const scope = { workspaceId: 'personal', agentId: 'author', hostId: host.id, directory: host.cwd }
  assert.ok(execution.delegationRoster(scope).some((entry) => entry.id === 'squad:audit'))
  const task = { id: 'goal', title: '核对结论', description: '由复核小队负责', acceptance: '确认验证依据', dependencies: [], agentId: 'squad:audit' }
  const args = { ...scope, plan: { title: '整体核对', summary: '', tasks: [task] }, requestId: 'chat-squad', sourceSessionId: 'chat', sourceTurnId: 'turn' }
  const { items } = execution.delegateFromChat(args)
  assert.deepEqual(items[0].assignee, { id: 'audit', kind: 'squad' })
  assert.ok(items[0].dispatchRequestedAt)
  assert.throws(() => execution.delegateFromChat({ ...args, requestId: 'unknown', plan: { ...args.plan, tasks: [{ ...task, agentId: 'squad:unknown' }] } }), /不可用/)
})

test('the scoped planner resumes native history after restart and replaces only a missing planner thread', async (context) => {
  const { openTeam, openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  team.recordRun({ id: 'old-plan', workspaceId: 'personal', agentId: 'author', hostId: host.id,
    sessionId: 'previous-planner', directory: host.cwd, title: '规划 · 之前的目标', startedAt: Date.now(), status: 'succeeded' })
  const calls = []
  let fail
  const output = JSON.stringify({ title: '制作基线', summary: '', tasks: [
    { id: 'baseline', title: '记录指标', description: '生成版本记录。', dependencies: [] },
  ] })
  const codex = {
    startRun(params) {
      calls.push(params)
      const id = 'plan-' + calls.length
      const completion = Promise.resolve(fail?.(params) || { status: 'succeeded', sessionId: params.sessionId || id, output })
      return { id, completion }
    },
  }
  const args = { workspaceId: 'personal', agentId: 'author', prompt: '建立可复用的验证流程。' }
  await createTeamExecution({ codex, team, work, workspace }).planWork({ ...args, requestId: 'migrated' })
  assert.equal(calls[0].sessionId, 'previous-planner')
  const reopened = openTeam()
  context.after(() => reopened.shutdown())
  const execution = createTeamExecution({ codex, team: reopened, work, workspace })
  fail = () => ({ status: 'failed', code: 'POCKET_SESSION_BUSY', error: 'Codex 尚在执行。' })
  await assert.rejects(execution.planWork({ ...args, requestId: 'busy' }), /尚在执行/)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].sessionId, 'previous-planner')
  fail = ({ sessionId }) => sessionId ? { status: 'failed', code: 'POCKET_THREAD_MISSING', error: '已删除。' } : undefined
  const next = await execution.planWork({ ...args, requestId: 'missing' })
  assert.equal(calls[2].sessionId, 'previous-planner')
  assert.equal(calls[3].sessionId, undefined)
  fail = undefined
  await execution.planWork({ ...args, requestId: 'latest' })
  assert.equal(calls[4].sessionId, next.sessionId)
  await execution.planWork({ ...args, directory: '/remote/other-project', requestId: 'different-scope' })
  assert.equal(calls[5].sessionId, undefined)
})

test('delegated work uses scoped worker identities and releases dependencies only after verification', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  team.save({ kind: 'project', record: {
    id: 'evaluation', name: '评测项目', workspaceId: 'personal', hostId: host.id, directory: host.cwd, defaultAgentId: 'author',
  } })
  const calls = []
  let report = { outcome: 'completed', summary: '对照评测记录已提交。', checks: [
    { criterion: '结果可复核', evidence: '验证脚本成功，版本已记录。', passed: true },
  ] }
  const codex = { startRun(options, emit) {
    calls.push(options)
    const id = 'run-worker-' + calls.length
    const sessionId = 'thread-worker-' + calls.length
    queueMicrotask(() => emit({ type: 'thread', runId: id, sessionId }))
    return { id, completion: Promise.resolve({ status: 'succeeded', sessionId, output: JSON.stringify(report) }) }
  } }
  const execution = createTeamExecution({ codex, team, work, workspace })
  const args = {
    workspaceId: 'personal', projectId: 'evaluation', hostId: host.id, directory: host.cwd, agentId: 'author',
    sourceSessionId: 'planner-chat', sourceTurnId: 'planner-turn', sourceRootTurnId: 'project-turn', requestId: 'native-call-1',
    plan: { title: '对照评测', summary: '确认数据，再做独立验证。', tasks: [
      { id: 'baseline', title: '建立基线', description: '复现对照指标。', dependencies: [], agentId: 'author',
        workerRole: '基线执行员', acceptance: '保留复核证据。' },
      { id: 'audit', title: '独立复核', description: '抽样检查核验记录。', dependencies: ['baseline'], agentId: 'reviewer',
        acceptance: '复核指标误差。' },
    ] },
  }
  const [baseline, audit] = execution.delegateFromChat(args).items
  assert.equal(baseline.assignee, undefined)
  assert.equal(baseline.workerRole, '基线执行员')
  assert.deepEqual(audit.assignee, { kind: 'agent', id: 'reviewer' })
  assert.equal(audit.sourceSessionId, 'planner-chat')
  assert.deepEqual(execution.delegateFromChat(args).items.map(({ id }) => id), [baseline.id, audit.id])
  assert.equal(execution.dispatchBlock(audit), '等待前置任务完成')
  const first = execution.launchWork(baseline.id)
  assert.equal((await first.opened).sessionId, 'thread-worker-1')
  await first.completion
  assert.equal(work.get(baseline.id).status, 'done')
  assert.equal(work.get(baseline.id).sessionId, 'thread-worker-1')
  assert.match(calls[0].instructions, /基线执行员/)
  assert.ok(calls[0].outputSchema.properties.outcome)
  assert.doesNotMatch(calls[0].instructions, /编写角色指令/)
  assert.equal(calls[0].sessionId, undefined)
  assert.equal(calls[0].parentTurnId, 'planner-turn')
  assert.equal(calls[0].rootTurnId, 'project-turn')
  assert.equal(execution.dispatchBlock(audit), undefined)
  report = { outcome: 'blocked', summary: '结果的验证数据无法取得。', checks: [] }
  await execution.launchWork(audit.id).completion
  assert.equal(work.get(audit.id).status, 'blocked')
  assert.match(calls[1].instructions, /复核角色指令/)
  assert.doesNotMatch(calls[1].instructions, /编写角色指令/)
  assert.match(calls[1].prompt, /验证脚本成功，版本已记录/)
  assert.match(calls[1].prompt, /thread-worker-1/)
})

test('Markdown tasks follow native Codex state and preserve links and workspace assignments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-team-test-'))
  const host = { id: 'wgc-test', name: 'SSH 测试', alias: 'wgc-test', cwd: '/remote/project' }
  const workspace = { load: () => ({ hosts: [host] }) }
  const hosts = () => workspace.load().hosts
  const team = createLocalTeam({ filename: path.join(root, 'team.json'), hosts, emit: () => {} })
  const directory = path.join(root, 'work')
  const work = createWorkItems({ directory, getTeam: team.load, getHosts: hosts, projectForDirectory: team.projectForDirectory, events: () => {} })
  try {
    team.save({ kind: 'workspace', record: { ...team.load().workspaces[0], context: '使用当前项目约定。' } })
    team.save({ kind: 'agent', record: { id: 'agent-1', workspaceId: 'personal', hostId: host.id,
      name: '验证', instructions: '记录验证结果。', directory: host.cwd } })
    const item = work.save({ workspaceId: 'personal', title: '复核文档', description: '核对 **Markdown**。',
      assignee: { kind: 'agent', id: 'agent-1' }, status: 'claimed', hostId: host.id, directory: host.cwd, linkCurrentProject: true })
    const sameProject = work.save({ workspaceId: 'personal', title: '记录改动', hostId: host.id, directory: host.cwd + '/', linkCurrentProject: true })
    assert.ok(item.projectId)
    assert.equal(sameProject.projectId, item.projectId)
    assert.deepEqual(team.load().projects.map(({ name, directory }) => [name, directory]), [['project', host.cwd]])
    let finish
    const codex = {
      startRun(options, onEvent) {
        assert.equal(options.host, host.alias)
        assert.equal(options.cwd, host.cwd)
        assert.match(options.instructions, /使用当前项目约定/)
        assert.match(options.instructions, /记录验证结果/)
        assert.match(options.prompt, /核对 \*\*Markdown\*\*/)
        queueMicrotask(() => onEvent({ type: 'thread', runId: 'run-1', sessionId: 'session-1' }))
        return { id: 'run-1', completion: new Promise((resolve) => { finish = resolve }) }
      },
    }
    const execution = createTeamExecution({ codex, team, work, workspace })
    const run = execution.launchWork(item.id, undefined, 'wakeup-1')
    assert.equal(work.get(item.id).status, 'running')
    assert.throws(() => execution.launchWork(item.id), /正在运行/)
    assert.equal((await run.opened).sessionId, 'session-1')
    finish({ status: 'succeeded', sessionId: 'session-1' })
    assert.equal((await run.completion).status, 'succeeded')
    const saved = work.get(item.id)
    assert.equal(saved.status, 'done')
    assert.equal(saved.automationId, 'wakeup-1')
    assert.equal(saved.sessionHostId, host.id)
    assert.equal(team.load().runs[0].status, 'succeeded')
    assert.match(fs.readFileSync(work.filename(item.id), 'utf8'), /# 复核文档\n[\s\S]+核对 \*\*Markdown\*\*。/)
    const reopened = createWorkItems({ directory, getTeam: team.load, getHosts: hosts, events: () => {} })
    try { assert.deepEqual(JSON.parse(JSON.stringify(reopened.get(item.id))), JSON.parse(JSON.stringify(saved))) }
    finally { reopened.shutdown() }
  } finally {
    work.shutdown()
    team.shutdown()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('review preserves every attempt and a handoff opens a fresh native session with prior context', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  let work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const calls = []
  const codex = {
    startRun(options, emit) {
      const id = 'run-' + (calls.length + 1)
      const sessionId = options.sessionId || 'session-' + id
      const turnId = 'turn-' + id
      let finish
      const completion = new Promise((resolve) => { finish = resolve })
      calls.push({ options, id, sessionId, turnId, finish })
      queueMicrotask(() => {
        emit({ type: 'thread', runId: id, sessionId, thread: { cwd: options.cwd } })
        emit({ type: 'status', status: 'running', runId: id, sessionId, turnId })
      })
      return { id, completion }
    },
  }
  const execution = createTeamExecution({ codex, team, work, workspace })
  const task = work.save({
    workspaceId: 'personal', title: '比较评测结果', description: '从基线确认差异。',
    assignee: { kind: 'agent', id: 'author' }, acceptance: '列出评测版本和指标。',
    sourceSessionId: 'source-session', sourceHostId: host.id, reuseSourceSession: true,
  })
  const first = execution.launchWork(task.id)
  assert.throws(() => work.handoff({ id: task.id, agentId: 'reviewer' }), /停止当前执行/)
  assert.equal((await first.opened).sessionId, 'source-session')
  assert.match(calls[0].options.instructions, /编写角色指令/)
  assert.match(calls[0].options.prompt, /列出评测版本和指标/)
  calls[0].finish({ status: 'succeeded', sessionId: 'source-session', turnId: calls[0].turnId, output: '  基线准确率 90%。  ' })
  await first.completion
  const awaiting = work.get(task.id)
  assert.equal(awaiting.status, 'review')
  assert.equal(awaiting.completedAt, undefined)
  assert.equal(awaiting.summary, '基线准确率 90%。')
  assert.equal(awaiting.attempts[0].turnId, 'turn-run-1')
  assert.equal(awaiting.attempts[0].status, 'succeeded')
  assert.equal(awaiting.attempts[0].summary, awaiting.summary)

  const assigned = work.handoff({ id: task.id, agentId: 'reviewer', note: '独立检查差异。' })
  assert.equal(assigned.status, 'queued')
  assert.ok(assigned.dispatchRequestedAt)
  assert.equal(assigned.sessionId, undefined)
  assert.equal(assigned.reuseSourceSession, undefined)
  assert.deepEqual(assigned.attempts, awaiting.attempts)
  assert.deepEqual({ ...assigned.handoffs[0], at: 0 }, {
    agentId: 'reviewer', agentName: '复核', fromAgentId: 'author', sessionId: 'source-session',
    hostId: host.id, note: '独立检查差异。', summary: awaiting.summary, at: 0,
  })
  const second = execution.launchWork(task.id)
  const opened = await second.opened
  assert.equal(calls[1].options.sessionId, undefined)
  assert.equal(opened.sessionId, 'session-run-2')
  assert.match(calls[1].options.instructions, /复核角色指令/)
  assert.match(calls[1].options.prompt, /交接记录\n编写 → 复核\n独立检查差异。\n基线准确率 90%。/)
  calls[1].finish({ status: 'succeeded', sessionId: opened.sessionId, turnId: calls[1].turnId, output: '复核通过。' })
  await second.completion
  const updated = work.get(task.id)
  assert.equal(updated.status, 'review')
  assert.equal(updated.summary, '复核通过。')
  assert.deepEqual(updated.attempts.map(({ agentId, sessionId, turnId, summary }) => [agentId, sessionId, turnId, summary]), [
    ['author', 'source-session', 'turn-run-1', '基线准确率 90%。'],
    ['reviewer', 'session-run-2', 'turn-run-2', '复核通过。'],
  ])
  assert.deepEqual(new Set(team.load().runs.map(({ agentId }) => agentId)), new Set(['author', 'reviewer']))
  assert.match(fs.readFileSync(work.filename(task.id), 'utf8'), /## 验收要求[\s\S]+## 结论与交付[\s\S]+## 交接/)
  const accepted = work.save({ id: task.id, status: 'done' })
  assert.ok(accepted.completedAt)
  work.shutdown()
  work = openWork()
  assert.deepEqual(work.get(task.id).attempts, JSON.parse(JSON.stringify(updated.attempts)))
  assert.deepEqual(work.get(task.id).handoffs, updated.handoffs)
  assert.equal(work.get(task.id).status, 'done')
})

test('reassignment keeps private threads per worker and project, sharing evidence, files and review decisions', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const project = team.save({ kind: 'project', record: {
    id: 'project-a', name: '项目 A', workspaceId: 'personal', hostId: host.id, directory: host.cwd,
  } })
  assert.ok(project)
  const parent = work.save({ workspaceId: 'personal', projectId: 'project-a', title: '总目标', description: '父任务范围' })
  const prereqs = []
  for (let i = 0; i < 3; i++) {
    prereqs.push(work.save({ workspaceId: 'personal', title: '上游 ' + i, status: 'done',
      summary: '上游证据 ' + i + '。' + '详细记录'.repeat(9000),
      deliverables: [{ label: '核对表', path: 'artifacts/source-' + i + '.md', hostId: host.id, directory: host.cwd }],
    }))
  }
  const item = work.save({ workspaceId: 'personal', title: '对照审阅', parentId: parent.id, projectId: 'project-a',
    sourceSessionId: 'original', sourceHostId: host.id, reuseSourceSession: true, hostId: host.id,
    dependencies: prereqs.map((entry) => entry.id), assignee: { kind: 'agent', id: 'author' } })
  const calls = []
  const execution = createTeamExecution({ team, workspace, work, codex: { startRun(options) {
    const id = 'work-run-' + (calls.length + 1)
    const sessionId = options.sessionId || 'thread-' + id
    calls.push(options)
    return { id, completion: Promise.resolve({ status: 'succeeded', sessionId, output: '公用证据 ' + id }) }
  } } })
  await execution.launchWork(item.id).completion
  assert.equal(calls[0].sessionId, 'original')
  work.save({ id: item.id, assignee: { kind: 'agent', id: 'reviewer' } })
  work.save({ id: item.id, comments: [{ id: 'note', at: 100, author: 'user', kind: 'changes_requested', body: '请覆盖异常输入。' }] }, true)
  await execution.launchWork(item.id).completion
  assert.equal(calls[1].sessionId, undefined)
  assert.match(calls[1].instructions, /复核角色指令/)
  assert.doesNotMatch(calls[1].prompt + calls[1].instructions, /编写角色指令/)
  for (const needle of ['父任务范围', '请覆盖异常输入。', '公用证据 work-run-1', ...prereqs.flatMap((_, i) => ['上游证据 ' + i, 'source-' + i + '.md'])]) {
    assert.ok(calls[1].prompt.includes(needle), needle)
  }
  // A bulk edit returns this card to its author. The author resumes their own
  // thread and reads the reviewer's public finding from the issue briefing.
  work.updateMany({ ids: [item.id], patch: { assignee: { kind: 'agent', id: 'author' } } })
  await execution.launchWork(item.id).completion
  assert.equal(calls[2].sessionId, 'original')
  assert.match(calls[2].prompt, /公用证据 work-run-2/)
  work.save({ id: item.id, directory: '/remote/elsewhere' })
  await execution.launchWork(item.id).completion
  assert.equal(calls[3].sessionId, undefined)
  work.save({ id: item.id, directory: host.cwd, projectId: undefined })
  await execution.launchWork(item.id).completion
  assert.equal(calls[4].sessionId, undefined)
})

test('an old card with a thread previously shared across worker identities starts a clean thread', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const item = work.save({ workspaceId: 'personal', title: '已换过执行者的旧任务', hostId: host.id,
    assignee: { kind: 'agent', id: 'reviewer' } })
  const attempts = ['author', 'reviewer'].map((agentId, i) => ({
    id: 'old-' + i, status: 'succeeded', agentId, hostId: host.id, directory: host.cwd,
    sessionId: 'shared-by-mistake', startedAt: i + 1, summary: '历史公开结论 ' + i, instructions: '私有历史指令',
  }))
  work.save({ id: item.id, attempts, sessionId: 'shared-by-mistake', sessionHostId: host.id }, true)
  for (const attempt of attempts) team.recordRun({ ...attempt, workId: item.id, workspaceId: 'personal' })
  let options
  const execution = createTeamExecution({ team, workspace, work, codex: { startRun(params) {
    options = params
    return { id: 'clean', completion: Promise.resolve({ status: 'succeeded', sessionId: 'new-session' }) }
  } } })
  await execution.launchWork(item.id).completion
  assert.equal(options.sessionId, undefined)
  assert.match(options.prompt, /历史公开结论 0[\s\S]*历史公开结论 1/)
  assert.doesNotMatch(options.prompt, /私有历史指令/)
})

test('restart reattaches the exact saved Codex turn and leaves unrelated active turns alone', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const sessionId = 'shared-session'
  const turnId = 'owned-turn'
  const runId = 'saved-run'
  let work = openWork()
  const item = work.save({ workspaceId: 'personal', title: '恢复评测', reviewRequired: true,
    assignee: { kind: 'agent', id: 'reviewer' } })
  work.save({ id: item.id, status: 'running', runId, sessionId, sessionHostId: host.id,
    attempts: [{ id: runId, startedAt: Date.now(), agentId: 'reviewer', status: 'running', sessionId, turnId, hostId: host.id }],
  }, true)
  team.recordRun({ id: runId, workspaceId: 'personal', agentId: 'reviewer', hostId: host.id,
    status: 'interrupted', sessionId, startedAt: Date.now() })
  work.shutdown()
  work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const turnRequests = []
  const itemRequests = []
  const interrupts = []
  let ownedStatus
  const codex = createCodexRuntime({
    connect: async (alias) => {
      assert.equal(alias, host.alias)
      return {
        mode: 'shared',
        async request(method, params) {
          assert.equal(params.threadId, sessionId)
          if (method === 'thread/read') return { thread: { id: sessionId, cwd: host.cwd, status: { type: 'active' } } }
          if (method === 'thread/turns/list') {
            const unrelated = { id: 'unrelated-turn', status: ownedStatus === 'inProgress' ? 'completed' : 'inProgress', items: [] }
            turnRequests.push(params)
            if (!params.cursor) return { data: [unrelated], nextCursor: 'earlier-turns' }
            return { data: ownedStatus ? [{ id: turnId, status: ownedStatus, items: [] }] : [] }
          }
          if (method === 'thread/items/list') {
            itemRequests.push(params)
            if (!params.cursor) return { data: [{ turnId: 'unrelated-turn',
              item: { id: 'unrelated-output', type: 'agentMessage', phase: 'final_answer', text: '另一轮执行的输出。' },
            }], nextCursor: 'earlier-items' }
            return { data: [{ turnId, item: { id: 'output', type: 'agentMessage', phase: 'final_answer', text: ' 原执行评测成功。 ' } }] }
          }
          if (method === 'turn/interrupt') { interrupts.push(params.turnId); return {} }
          assert.fail('Unexpected native method ' + method)
        },
        close() {},
      }
    },
  })
  context.after(() => codex.shutdown())
  const execution = createTeamExecution({ codex, work, team, workspace })
  host.maxConcurrent = 1
  const sameAgent = work.save({ workspaceId: 'personal', title: '同一 Agent 的后续工作',
    assignee: { kind: 'agent', id: 'reviewer' } })
  const sameHost = work.save({ workspaceId: 'personal', title: '不同 Agent 使用同一执行环境',
    assignee: { kind: 'agent', id: 'author' } })
  const assertReservations = () => {
    assert.equal(execution.dispatchBlock(sameAgent), '等待所选 Agent 空闲')
    assert.equal(execution.dispatchBlock(sameHost), '等待执行环境的并发名额')
  }
  assert.equal(work.get(item.id).tracking, 'reconnecting')
  assertReservations()
  await execution.refreshTracking()
  assert.equal(work.get(item.id).status, 'running')
  assert.equal(work.get(item.id).tracking, 'reconnecting')
  assert.ok(turnRequests.some((params) => params.cursor === 'earlier-turns'))
  assert.equal(await execution.stopWork(item.id), false)
  assert.deepEqual(interrupts, [])
  assert.deepEqual(itemRequests, [])

  ownedStatus = 'inProgress'
  await execution.refreshTracking()
  assert.equal(work.get(item.id).tracking, 'monitoring')
  assertReservations()
  assert.deepEqual(itemRequests, [])

  ownedStatus = 'completed'
  await execution.refreshTracking()
  const resumed = work.get(item.id)
  assert.equal(resumed.status, 'review')
  assert.equal(resumed.tracking, undefined)
  assert.equal(resumed.attempts[0].id, runId)
  assert.equal(resumed.attempts[0].turnId, turnId)
  assert.equal(resumed.attempts[0].status, 'succeeded')
  assert.equal(resumed.summary, '原执行评测成功。')
  assert.equal(resumed.attempts[0].summary, resumed.summary)
  assert.ok(itemRequests.some((params) => params.cursor === 'earlier-items'))
  assert.equal(execution.dispatchBlock(sameAgent), undefined)
  assert.equal(execution.dispatchBlock(sameHost), undefined)
  assert.equal(team.load().runs.find((run) => run.id === runId).status, 'succeeded')
  assert.deepEqual(interrupts, [])
})
