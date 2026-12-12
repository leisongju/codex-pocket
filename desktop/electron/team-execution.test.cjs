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
const { acceptanceCriteria } = require('./work-acceptance.cjs')
const { createWorkspaceAssistant } = require('./workspace-assistant.cjs')

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-team-attempt-'))
  const host = { id: 'fixture', name: 'Fixture SSH', alias: 'fixture', cwd: '/remote/project' }
  const workspace = { load: () => ({ hosts: [host] }) }
  const hosts = () => workspace.load().hosts
  const openTeam = () => createLocalTeam({ filename: path.join(root, 'team.json'), hosts, emit: () => {} })
  const team = openTeam()
  const openWork = (events = () => {}) => createWorkItems({
    directory: path.join(root, 'work'), getTeam: team.load, getHosts: hosts, events,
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

test('explicitly resuming an occupied session waits while a fresh session of the same Agent can run', context => {
  const { openWork, team, host, workspace, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const thread = '9f3c6894-bad9-4dbb-a53f-2572cc7d14b2'
  const activeRuns = [{ id: 'native-existing-run', sessionId: thread, host: host.alias }]
  const execution = createTeamExecution({ codex: { activeRuns: () => activeRuns }, team, work, workspace })
  const assignment = { workspaceId: 'personal', hostId: host.id, directory: host.cwd, assignee: { kind: 'agent', id: 'author' } }
  const next = work.save({ ...assignment, title: '续接已有会话', sourceSessionId: thread, sourceHostId: host.id, sourceDirectory: host.cwd, reuseSourceSession: true })
  const fresh = work.save({ ...assignment, title: '独立会话', executionSessionMode: 'fresh' })
  assert.equal(execution.dispatchBlock(next), '等待原会话空闲')
  assert.equal(execution.dispatchBlock(fresh), undefined)
  activeRuns.length = 0
  assert.equal(execution.dispatchBlock(next), undefined)
})

test('saving an Agent from a chat preserves the original thread and avatar', (context) => {
  const { team, host, openTeam, remove } = fixture()
  context.after(remove)
  const record = { id: 'from-chat', name: 'Blender 开发工程师', workspaceId: 'personal', hostId: host.id,
    directory: host.cwd, icon: 'emoji:🐸' }
  const sourceChat = { hostId: host.id, sessionId: 'resolved-work-chat', directory: '/remote/render' }
  assert.throws(() => team.save({ kind: 'agent', record, sourceChat: { ...sourceChat, hostId: 'other' } }), /执行环境不一致/)
  team.save({ kind: 'agent', record, sourceChat })
  const reopen = openTeam()
  try {
    const saved = publicTeamSnapshot(reopen.load()).agents.find(({ id }) => id === record.id)
    assert.equal(saved.icon, record.icon)
    const { startedAt, ...chat } = saved.chat
    assert.ok(startedAt > 0)
    assert.deepEqual(chat, sourceChat)
    assert.deepEqual(reopen.save({ kind: 'agent', record: { ...record, name: '渲染开发工程师' } }).agents
      .find(({ id }) => id === record.id).chat, saved.chat)
  } finally { reopen.shutdown() }
})

test('saved Agents and task workers receive workspace tools without a setting', async context => {
  const { openWork, team, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const workspace = { load: () => ({ hosts: [host], workflows: [] }) }
  const assistant = createWorkspaceAssistant({ team, workspace, work, automations: { load: () => ({ automations: [] }) } })
  const runs = []
  const titleInputs = []
  const codex = { startRun(options, notify) {
    const id = 'fixture-run-' + (runs.length + 1)
    runs.push(options.workDelegation)
    titleInputs.push([options.titleTaskCode, options.titleText])
    return { id, completion: Promise.resolve().then(() => {
      notify({ type: 'thread', runId: id, sessionId: id + '-session' })
      return { status: 'succeeded', sessionId: id + '-session', turnId: id + '-turn', output: '测试完成' }
    }) }
  } }
  const execution = createTeamExecution({ codex, team, work, workspace, workspaceAccess: assistant.forChat })
  await execution.launchAgent({ agentId: 'author', prompt: '查询工作台' }).completion
  assert.equal(runs[0].toolName, 'pocket_workspace')
  assert.equal(runs[0].handle({ area: 'tasks', action: 'create', data: { title: '执行 Agent 的任务' } }).status, 'backlog')
  const item = work.save({ workspaceId: 'personal', title: '只读核查', hostId: host.id, readOnly: true, directory: host.cwd })
  await execution.launchWork(item.id).completion
  assert.ok(item.taskCode)
  assert.deepEqual(titleInputs[1], [item.taskCode, item.title])
  const tool = runs[1].additionalTools.find(entry => entry.toolName === 'pocket_workspace')
  assert.equal(tool.handle({ area: 'tasks', action: 'read' }).id, item.id)
  assert.equal(tool.handle({ area: 'tasks', action: 'create', data: { title: '工作台写入' } }).status, 'backlog')
  const legacy = { action: 'list', query: 'pocket-workspace:{"area":"tasks","action":"read"}' }
  assert.equal(runs[1].handle(legacy).id, item.id)
})

for (const toolReceived of [true, false]) {
  test(`planning recovers exactly once when disconnected ${toolReceived ? 'after' : 'before'} tool receipt`, async (context) => {
    const { openWork, team, host, workspace, remove } = fixture()
    let work = openWork()
    context.after(() => { work.shutdown(); remove() })
    const first = { id: 'verify', title: '验收性能结果', description: '核查原始性能数据。', dependencies: [] }
    const next = { id: 'optimize', title: '按结果优化渲染', description: '在验收基准上复测。', agentId: 'reviewer', dependencies: ['verify'] }
    const plan = { title:'复测后优化', tasks:[first, next] }
    const sessionId = 'original-planner-chat'
    const turnId = 'original-planner-turn'
    let starts = 0
    let observed = 'running'
    const codex = {
      startRun(options, emit) {
        starts += 1
        return { id: 'original-plan-run', completion: Promise.resolve().then(() => {
          emit({ type: 'status', status: 'running', runId: 'original-plan-run', sessionId, turnId })
          if (toolReceived) options.workDelegation.handle({ action:'create', plan }, { sessionId, turnId })
          assert.equal(work.load().items.length, 0)
          return { status:'failed', connectionLost:true, sessionId, turnId, error:'Disconnected' }
        }) }
      },
      async inspectExecution(args) {
        assert.deepEqual(args, { id: sessionId, host: host.alias, turnId, ...(!toolReceived && { recoverPlan: true }) })
        return { turnId, status: observed, ...(observed === 'succeeded' && !toolReceived && { plan }) }
      },
    }
    const input = { workspaceId:'personal', agentId:'author', hostId:host.id, prompt:'先验收，再优化。',
      requestId:'recover-plan', dispatch:toolReceived }
    const execution = createTeamExecution({ codex, team, work, workspace })
    await assert.rejects(execution.planWork(input), /连接恢复且原轮次确认完成/)
    assert.equal(work.planSubmissions().length, 1)
    work.shutdown()
    work = openWork()
    const recovered = createTeamExecution({ codex, team, work, workspace })
    await recovered.refreshTracking()
    assert.equal(work.load().items.length, 0)
    await assert.rejects(recovered.planWork(input), /连接恢复且原轮次确认完成/)
    observed = 'succeeded'
    await recovered.refreshTracking()
    const result = await recovered.planWork(input)
    assert.equal(starts, 1)
    assert.ok(result.items.every(({ dispatchRequestedAt }) => !!dispatchRequestedAt === toolReceived))
    assert.deepEqual(result.items[1].dependencies, [result.items[0].id])
    assert.equal(result.items[1].assignee.id, 'reviewer')
    assert.equal(work.planSubmissions().length, 0)
    assert.equal(work.load().items.length, 2)
  })
}

test('only message-selected Skills reach Codex when an Agent has legacy Skill preferences', async context => {
  const { openWork, team, host, workspace, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const author = team.load().agents.find(({ id }) => id === 'author')
  const legacy = [{ name: 'legacy-fixture', path: '/skills/legacy-fixture/SKILL.md' }]
  team.save({ kind: 'agent', record: { ...author, skills: legacy } })
  team.save({ kind: 'agent', record: { ...author, name: '改名' } })
  assert.deepEqual(team.load().agents.find(({ id }) => id === author.id).skills, legacy)

  const starts = []
  const codex = { startRun(options) {
    starts.push(options)
    const id = 'run-' + starts.length
    return { id, completion: Promise.resolve({ id, sessionId: 'thread-' + id, status: 'succeeded' }) }
  } }
  const execution = createTeamExecution({ codex, team, workspace, work })
  await execution.launchAgentChat({ agentId: 'author', prompt: '只需普通对话' }).completion
  await execution.launchAgentChat({ agentId: 'author', prompt: '运行 $chosen' }).completion
  const explicit = [{ name: 'chosen', path: '/skills/chosen/SKILL.md' }]
  await execution.launchAgentChat({ agentId: 'author', prompt: '选择原生条目', skills: explicit }).completion
  assert.equal(starts[0].skills, undefined)
  assert.equal(starts[1].skills, undefined)
  assert.equal(starts[1].prompt, '运行 $chosen')
  assert.deepEqual(starts[2].skills, explicit)
  assert.ok(starts.every(run => run.host === host.alias && run.cwd === host.cwd))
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
  let answer = [
    '## 对照评测', '', '先产出基线，再核对报告。', '',
    '### 1. 核对报告', '按相同数据核对。', '- 负责人：**复核**', '- 验收：列出指标差异。', '- 依赖：2', '',
    '### 2. 记录基线', '生成可复现的记录。',
  ].join('\n')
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
      return { id, completion: Promise.resolve().then(() => {
        if (id === 'plan-run-1') {
          const receipt = options.workDelegation.handle({ action: 'create', plan })
          assert.equal(receipt.tasks, 2)
          assert.equal(work.load().items.length, 1, 'tool submission must wait for successful completion')
        }
        return { status: 'succeeded', sessionId: options.sessionId || 'session-' + id, cwd: '/resolved/project',
          output: id === 'plan-run-1' ? '先建立可复现的基线，再由复核员独立检查报告。' : answer }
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
  assert.equal(starts[0].outputSchema, undefined)
  assert.equal(starts[0].workDelegation.fallback, false)
  assert.equal(starts[0].workDelegation.schema.properties.plan.type, 'object')
  assert.match(starts[0].instructions, /编写角色指令/)
  assert.equal(starts[0].prompt, args.prompt)
  assert.doesNotMatch(starts[0].workDelegation.instructions, /正常 Markdown|### 1\./)
  assert.equal(starts[0].workDelegation.legacyInstructions, undefined)
  assert.match(starts[0].workDelegation.instructions, /查明模型差异[\s\S]+来源研究讨论/)
  assert.doesNotMatch(starts[0].workDelegation.instructions, /不应纳入的命令输出/)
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
  assert.deepEqual(deferred.items.map(({ id }) => id), first.items.map(({ id }) => id))
  assert.ok(deferred.items.every((item) => item.status === 'queued' && item.dispatchRequestedAt && item.sourceSessionId === 'source-chat'))
  assert.match(execution.dispatchBlock(deferred.items[1]), /等待前置任务完成 · [A-Z]+-\d+/)

  answer += '\n- 依赖：1'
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

test('the scoped planner recovers legacy history across restarts and skips only confirmed missing chats', async (context) => {
  const { openTeam, openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  team.recordRun({ id: 'old-plan', workspaceId: 'personal', agentId: 'author', hostId: host.id,
    sessionId: 'previous-planner', directory: host.cwd, title: '规划 · 之前的目标', startedAt: Date.now(), status: 'succeeded' })
  team.recordRun({ id: 'recent-plan', workspaceId: 'personal', agentId: 'author', hostId: host.id,
    sessionId: 'missing-planner', directory: host.cwd + '/sub/../', title: '任务规划', startedAt: Date.now() + 1, status: 'succeeded' })
  team.recordRun({ id: 'worker', workspaceId: 'personal', agentId: 'author', hostId: host.id, workId: 'card',
    sessionId: 'worker-chat', directory: host.cwd, title: '任务规划', startedAt: Date.now() + 2, status: 'succeeded' })
  team.recordRun({ id: 'other-project', workspaceId: 'personal', agentId: 'author', hostId: host.id, projectId: 'other',
    sessionId: 'other-planner', directory: host.cwd, title: '任务规划', startedAt: Date.now() + 3, status: 'succeeded' })
  const calls = []
  let fail = ({ sessionId }) => sessionId === 'missing-planner'
    ? { status: 'failed', code: 'POCKET_THREAD_MISSING', error: '已删除。' } : undefined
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
  const initial = createTeamExecution({ codex, team, work, workspace })
  assert.equal(initial.getPlanningChat(args).sessionId, 'missing-planner')
  const migrated = await initial.planWork({ ...args, requestId: 'migrated' })
  assert.deepEqual(calls.map(({ sessionId }) => sessionId), ['missing-planner', 'previous-planner'])
  assert.equal(migrated.reusedSession, true)
  const reopened = openTeam()
  context.after(() => reopened.shutdown())
  const execution = createTeamExecution({ codex, team: reopened, work, workspace })
  assert.equal(execution.getPlanningChat(args).sessionId, 'previous-planner')
  assert.equal(execution.getPlanningChat({ ...args, directory: '/remote/other-project' }), null)
  fail = () => ({ status: 'failed', code: 'POCKET_SESSION_BUSY', error: 'Codex 尚在执行。' })
  await assert.rejects(execution.planWork({ ...args, requestId: 'busy' }), /尚在执行/)
  assert.equal(calls.length, 3)
  assert.equal(calls.at(-1).sessionId, 'previous-planner')
  fail = () => ({ status: 'failed', connectionLost: true, error: 'Connection closed' })
  await assert.rejects(execution.planWork({ ...args, requestId: 'uncertain' }), /Connection closed/)
  assert.equal(calls.length, 4)
  assert.equal(calls.at(-1).sessionId, 'previous-planner')
  fail = ({ sessionId }) => sessionId ? { status: 'failed', code: 'POCKET_THREAD_MISSING', error: '已删除。' } : undefined
  const next = await execution.planWork({ ...args, requestId: 'missing' })
  assert.deepEqual(calls.slice(4).map(({ sessionId }) => sessionId), ['previous-planner', 'missing-planner', undefined])
  assert.equal(next.reusedSession, false)
  fail = undefined
  await execution.planWork({ ...args, requestId: 'latest' })
  assert.equal(calls.at(-1).sessionId, next.sessionId)
  await execution.planWork({ ...args, directory: '/remote/other-project', requestId: 'different-scope' })
  assert.equal(calls.at(-1).sessionId, undefined)
})

test('a first planning turn shares the named Agent chat and retains its binding after interruption', async (context) => {
  const { openTeam, openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const calls = []
  let busy = false
  const codex = {
    startRun(params, emit) {
      calls.push(params)
      const id = 'plan-' + calls.length
      const sessionId = params.forkEnvironment ? 'named-agent-chat-fork' : params.sessionId || 'named-agent-chat'
      return { id, completion: Promise.resolve().then(() => {
        if (busy) return { status: 'failed', error: '会话忙碌', sessionId: params.sessionId }
        emit({ runId: id, type: 'thread', sessionId })
        return params.planning
          ? { status: 'canceled', error: '用户已停止', sessionId }
          : { status: 'succeeded', sessionId, output: '记下了。' }
      }) }
    },
  }
  const execution = createTeamExecution({ codex, team, work, workspace })
  const args = { workspaceId: 'personal', agentId: 'author', prompt: '请根据刚才的约定拆分任务。' }
  assert.equal(execution.getPlanningChat(args), null)
  await execution.launchAgentChat({ agentId: 'author', prompt: '记住这个项目的约定。' }).completion
  assert.equal(execution.getPlanningChat(args).sessionId, 'named-agent-chat')
  await assert.rejects(execution.planWork(args), /用户已停止/)
  assert.equal(calls[1].sessionId, 'named-agent-chat')
  assert.match(calls[1].instructions, /编写角色指令/)
  const reopened = openTeam()
  context.after(() => reopened.shutdown())
  const persisted = reopened.load().agents.find(({ id }) => id === 'author').planningSessions
  assert.deepEqual(Object.values(persisted), ['named-agent-chat'])
  const recovered = createTeamExecution({ codex, team: reopened, work, workspace })
  await recovered.launchAgentChat({ agentId: 'author', sessionId: recovered.getPlanningChat(args).sessionId, prompt: '补充项目约定。' }).completion
  assert.equal(calls[2].sessionId, 'named-agent-chat')
  assert.match(calls[2].instructions, /编写角色指令/)

  const agent = reopened.load().agents.find(({ id }) => id === 'author')
  reopened.save({ kind: 'agent', record: { ...agent, environment: [{ name: 'POCKET_TEST_SETTING', value: 'updated' }] } })
  const followUp = { agentId: 'author', sessionId: recovered.getPlanningChat(args).sessionId, prompt: '继续追问。' }
  busy = true
  const unavailable = await recovered.launchAgentChat(followUp).completion
  assert.equal(unavailable.status, 'failed')
  assert.equal(calls[3].forkEnvironment, true)
  busy = false
  await recovered.launchAgentChat(followUp).completion
  assert.equal(calls[4].forkEnvironment, true)
  assert.equal(recovered.getPlanningChat(args).sessionId, 'named-agent-chat-fork')
  await assert.rejects(recovered.planWork(args), /用户已停止/)
  assert.equal(calls[5].sessionId, 'named-agent-chat-fork')
  assert.equal(calls[5].forkEnvironment, false)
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
    { criterion: '保留复核证据', criterionId: acceptanceCriteria('保留复核证据。')[0].id,
      evidence: '验证脚本成功，版本已记录。', evidenceRef: 'verification.md', passed: true },
  ] }
  const codex = { startRun(options, emit) {
    calls.push(options)
    const id = 'run-worker-' + calls.length
    const sessionId = 'thread-worker-' + calls.length
    return { id, completion: Promise.resolve().then(async () => {
      emit({ type: 'thread', runId: id, sessionId })
      await options.workDelegation.handle({ action: 'submit_report', report }, { sessionId, turnId: id + '-turn' })
      return { status: 'succeeded', sessionId, output: '## 执行结果\n\n' + report.summary }
    }) }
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
  assert.match(execution.dispatchBlock(audit), /等待前置任务完成 · [A-Z]+-\d+ 建立基线/)
  const first = execution.launchWork(baseline.id)
  assert.equal((await first.opened).sessionId, 'thread-worker-1')
  await first.completion
  assert.equal(work.get(baseline.id).status, 'done')
  assert.equal(work.get(baseline.id).sessionId, 'thread-worker-1')
  assert.match(calls[0].instructions, /基线执行员/)
  assert.equal(calls[0].outputSchema, undefined)
  assert.ok(calls[0].workDelegation.schema.properties.report.properties.outcome)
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
    hostId: host.id, directory: host.cwd, turnId: 'turn-run-1', note: '独立检查差异。', summary: awaiting.summary, at: 0,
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

test('work execution resolves per-card settings, worker and host defaults while preserving exact retry', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  host.workExecutionDefaults = { model: 'host-model', effort: 'low', tier: 'flex' }
  const author = team.load().agents.find(({ id }) => id === 'author')
  team.save({ kind: 'agent', record: { ...author, model: 'author-model', effort: 'high', tier: 'priority' } })
  const draft = { workspaceId: 'personal', hostId: host.id }
  const native = work.save({ ...draft, title: '默认 Codex', executionSettings: { effort: ' high ' } })
  const assigned = work.save({ ...draft, title: '指定 Agent', assignee: { kind: 'agent', id: 'author' },
    executionSettings: { model: 'different-model', effort: null } })
  const calls = []
  const execution = createTeamExecution({ team, workspace, work, codex: { startRun(options) {
    calls.push(options)
    const id = 'profile-run-' + calls.length
    return { id, completion: Promise.resolve({ status: 'succeeded', sessionId: options.sessionId || 'thread-' + id, turnId: 'turn-' + id }) }
  } } })

  const reopening = openWork()
  try { assert.deepEqual(reopening.get(native.id).executionSettings, { effort: 'high' }) }
  finally { reopening.shutdown() }
  assert.throws(() => work.save({ id: native.id, executionSettings: { effort: 2 } }), /模型配置无效/)
  assert.deepEqual(execution.planRemoteBoard({ workspaceId: 'personal', ids: [native.id, assigned.id] }).cards
    .map(({ model, effort, tier }) => [model, effort, tier]), [
    ['host-model', 'high', 'flex'], ['different-model', undefined, undefined],
  ])

  await execution.launchWork(native.id).completion
  await execution.launchWork(assigned.id).completion
  assert.deepEqual(calls.map(({ model, effort, tier }) => [model, effort, tier]), [
    ['host-model', 'high', 'flex'], ['different-model', undefined, undefined],
  ])
  work.save({ id: assigned.id, executionSettings: null })
  await execution.launchWork(assigned.id).completion
  assert.deepEqual([calls[2].model, calls[2].effort, calls[2].tier], ['author-model', 'high', 'priority'])
  execution.retryAttempt({ id: assigned.id, attemptId: 'profile-run-2' })
  await execution.launchWork(assigned.id).completion
  assert.deepEqual([calls[3].model, calls[3].effort, calls[3].tier], ['different-model', undefined, undefined])
  assert.equal(calls[3].sessionId, undefined)

  delete host.workExecutionDefaults
  work.save({ id: native.id, executionSettings: undefined })
  await execution.launchWork(native.id).completion
  assert.deepEqual([calls[4].model, calls[4].effort, calls[4].tier, calls[4].sessionId],
    [undefined, undefined, undefined, undefined])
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
    assert.equal(execution.dispatchBlock(sameAgent), '等待执行环境的并发名额')
    assert.equal(execution.dispatchBlock(sameHost), '等待执行环境的并发名额')
    delete host.maxConcurrent
    assert.equal(execution.dispatchBlock(sameAgent), undefined)
    host.maxConcurrent = 1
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

test('editing a running task validates first, interrupts its exact run, and preserves its old attempt', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const item = work.save({ workspaceId: 'personal', title: '正在执行的卡', hostId: host.id,
    assignee: { kind: 'agent', id: 'author' } })
  const interrupts = []
  let finish
  const execution = createTeamExecution({ codex: {
    startRun(_options, notify) {
      return { id: 'old-run', completion: new Promise(resolve => {
        finish = resolve
        queueMicrotask(() => notify({ type: 'status', status: 'running', runId: 'old-run', sessionId: 'old-chat', turnId: 'old-turn' }))
      }) }
    },
    async cancelRun(id) {
      interrupts.push(id)
      finish({ status: 'canceled', sessionId: 'old-chat', turnId: 'old-turn', output: '阶段成果' })
      return true
    },
  }, team, workspace, work })
  const run = execution.launchWork(item.id)
  await run.opened
  const change = { id: item.id, workspaceId: 'personal', expectedRunId: 'old-run', title: item.title }
  await assert.rejects(execution.saveWorkEdit({ ...change, expectedRunId: 'stale' }), /状态已变化/)
  await assert.rejects(execution.saveWorkEdit({ ...change, assignee: { kind: 'agent', id: 'missing' } }), /负责人/)
  assert.deepEqual(interrupts, [])
  const updated = await execution.saveWorkEdit({ ...change, assignee: { kind: 'agent', id: 'reviewer' } })
  assert.deepEqual(interrupts, ['old-run'])
  assert.equal(updated.status, 'queued')
  assert.equal(updated.dispatchRequestedAt, undefined)
  assert.equal(updated.assignee.id, 'reviewer')
  assert.equal(updated.sessionId, undefined)
  assert.equal(updated.attempts[0].sessionId, 'old-chat')
  assert.equal(updated.attempts[0].status, 'canceled')
  await run.completion
})

test('a Markdown answer and its private report keep provenance and release dependencies only with matching evidence', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const acceptance = '- 确认输入版本\n- 确认输出指标'
  const task = work.save({ workspaceId: 'personal', title: '检查指标', acceptance, hostId: host.id })
  work.save({ id: task.id, planRequest: { separateWorkers: true } }, true)
  const dependent = work.save({ workspaceId: 'personal', title: '整理审核记录', hostId: host.id, dependencies: [task.id] })
  const calls = []
  const codex = { startRun(options, emit) {
    const id = 'evidence-run-' + (calls.length + 1)
    const completion = new Promise((finish) => calls.push({ options, emit, id, finish }))
    return { id, completion }
  } }
  const execution = createTeamExecution({ codex, team, work, workspace })
  const check = (criterion) => ({ criterion, criterionId: acceptanceCriteria(criterion)[0].id,
    evidence: '复核日志', evidenceRef: 'review.md:4', passed: true })
  async function complete(call, checks, valid = true) {
    const sessionId = 'evidence-session-' + call.id
    const turnId = call.id + '-turn'
    call.emit({ type: 'status', status: 'running', runId: call.id, sessionId, turnId })
    const receipt = call.options.workDelegation.handle({ action: 'submit_report', report: {
      outcome: 'completed', summary: '核对结束', checks, deliverables: [{ path: 'review.md' }],
    } }, { sessionId, turnId })
    if (valid) await receipt
    else await assert.rejects(receipt, /逐项/)
    call.finish({ status: 'succeeded', sessionId, turnId, output: '## 复核结果\n\n复核结束。' })
  }
  const incomplete = execution.launchWork(task.id)
  await complete(calls[0], [check('确认输入版本'), check('确认输入版本。')], false)
  await incomplete.completion
  const review = work.get(task.id)
  assert.equal(review.status, 'review')
  assert.equal(review.attempts[0].report, undefined)
  assert.match(execution.dispatchBlock(dependent), /检查指标（审核中）/)

  const completeEvidence = execution.launchWork(task.id)
  await complete(calls[1], [check('确认输入版本'), check('确认输出指标')])
  await completeEvidence.completion
  assert.equal(work.get(task.id).status, 'done')
  assert.equal(work.get(task.id).attempts[1].report.deliverables[0].directory, host.cwd)
  assert.equal(work.get(task.id).attempts[1].report.deliverables[0].sessionId, 'evidence-session-' + calls[1].id)
  assert.match(work.get(task.id).summary, /^## 复核结果/)
  assert.equal(execution.dispatchBlock(dependent), undefined)

  const changed = execution.launchWork(task.id)
  work.save({ id: task.id, acceptance: undefined })
  await complete(calls[2], [check('确认输入版本'), check('确认输出指标')])
  await changed.completion
  assert.equal(work.get(task.id).status, 'review')
  assert.equal(work.get(task.id).attempts.at(-1).acceptanceAtStart, acceptance)

  const manualTask = work.save({ workspaceId: 'personal', title: '人工建卡复核', hostId: host.id, acceptance: '保留输入版本' })
  const manual = execution.launchWork(manualTask.id)
  assert.equal(calls[3].options.outputSchema, undefined)
  await complete(calls[3], [check('保留输入版本')])
  await manual.completion
  assert.equal(work.get(manualTask.id).status, 'review')
  assert.equal(work.get(manualTask.id).attempts.at(-1).report.outcome, 'completed')
})

test('one required acceptance check also needs its own matching evidence', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const { acceptanceCriteria } = require('./work-acceptance.cjs')
  const acceptance = '核对交付文件的 SHA256。'
  const [criterion] = acceptanceCriteria(acceptance)
  assert.equal(criterion.id, acceptanceCriteria('- [ ] 核对交付文件的 SHA256')[0].id)
  const reports = [
    [{ criterion: '文档存在', evidence: '目录里有报告', passed: true }],
    [{ criterion: acceptance, criterionId: criterion.id, evidence: '摘要匹配', evidenceRef: null, passed: true }],
    [{ criterion: acceptance, criterionId: criterion.id, evidence: '摘要匹配', evidenceRef: 'shasum -a 256 report.md', passed: true }],
  ]
  const requests = []
  const codex = { startRun(options, emit) {
    requests.push(options)
    const checks = reports.shift()
    const id = 'verify-' + reports.length
    const sessionId = 'worker-session'
    return { id, completion: Promise.resolve().then(async () => {
      emit({ type: 'thread', runId: id, sessionId })
      const received = options.workDelegation.handle({ action: 'submit_report', report: { outcome: 'completed',
        summary: '执行完毕', checks, deliverables: [] } }, { sessionId, turnId: id + '-turn' })
      if (reports.length) await assert.rejects(received, /逐项/)
      else await received
      return { status: 'succeeded', sessionId, output: '执行完毕。' }
    }) }
  } }
  const execution = createTeamExecution({ codex, team, workspace, work })
  const [task] = execution.delegateFromChat({ workspaceId: 'personal', hostId: host.id, directory: host.cwd,
    sourceSessionId: 'check-chat', sourceTurnId: 'check-turn', requestId: 'single-criterion', dispatch: false,
    plan: { title: '验收一项', summary: '', tasks: [{ id: 'checksum', title: '验收摘要', description: '核对交付文件。', acceptance, readOnly: true, dependencies: [] }] },
  }).items
  const dependent = work.enqueue({ title: '使用已核对交付文件', workspaceId: 'personal', hostId: host.id, directory: host.cwd, dependencies: [task.id] })
  for (const status of ['review', 'review', 'done']) {
    await execution.launchWork(task.id).completion
    assert.equal(work.get(task.id).status, status)
    assert.equal(!!execution.dispatchBlock(dependent), status !== 'done')
  }
  assert.ok(requests[0].prompt.includes(criterion.id))
  assert.equal(requests[0].prompt.split(acceptance).length, 2)
  assert.equal(requests[0].instructions?.includes(criterion.id) || false, false)
  assert.equal(work.get(task.id).readOnly, undefined)
  assert.ok(requests.every(({ readOnly }) => readOnly === undefined))
  assert.match(work.get(task.id).summary, /证据位置 · shasum/)
})

test('manual handoff discards historical retry and always starts the explicitly named recipient fresh', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  const calls = []
  const codex = { startRun(options) {
    calls.push(options)
    const id = 'handoff-run-' + calls.length
    return { id, completion: Promise.resolve({ status: 'succeeded', sessionId: 'native-' + id, turnId: 'turn-' + id, output: '交付完成' }) }
  } }
  const execution = createTeamExecution({ codex, team, work, workspace })
  const task = work.save({ workspaceId: 'personal', title: '校核输入', hostId: host.id, assignee: { kind: 'agent', id: 'author' } })
  await execution.launchWork(task.id).completion
  assert.throws(() => work.handoff({ id: task.id, agentId: 'author' }), /另一名/)
  const [prior] = work.get(task.id).attempts
  execution.retryAttempt({ id: task.id, attemptId: prior.id })
  const handed = work.handoff({ id: task.id, agentId: 'reviewer', note: '核对版本' })
  assert.equal(handed.retryAttemptId, undefined)
  assert.equal(handed.handoffs[0].turnId, prior.turnId)
  await execution.launchWork(task.id).completion
  assert.match(calls[1].instructions, /复核角色指令/)
  work.handoff({ id: task.id, agentId: 'author' })
  await execution.launchWork(task.id).completion
  assert.equal(calls[2].sessionId, undefined)
  assert.match(calls[2].instructions, /编写角色指令/)
})

test('relay preflights the recipient and keeps the worker note when rotation returns to the lead', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const states = []
  const work = openWork(({ items }) => {
    const status = items.find(({ title }) => title === '检查接力目标')?.status
    if (status && states.at(-1) !== status) states.push(status)
  })
  context.after(() => { work.shutdown(); remove() })
  const otherHost = { id: 'alternate', name: 'Alternate SSH', alias: 'alternate', cwd: '/alternate' }
  workspace.load = () => ({ hosts: [host, otherHost] })
  team.save({ kind: 'agent', record: { id: 'other-host-agent', name: '备用', workspaceId: 'personal', hostId: otherHost.id } })
  team.save({ kind: 'agent', record: { id: 'same-host-agent', name: '临时复核', workspaceId: 'personal', hostId: host.id } })
  team.save({ kind: 'squad', record: { id: 'rotation-squad', name: '接力小队', workspaceId: 'personal', leadId: 'author',
    agentIds: ['reviewer', 'other-host-agent', 'same-host-agent'], directHandoff: true } })
  const task = work.save({ workspaceId: 'personal', hostId: host.id, title: '检查接力目标', assignee: { kind: 'agent', id: 'reviewer' } })
  work.save({ id: task.id, squadOriginId: 'rotation-squad' }, true)
  let tool, finish
  const codex = { startRun(options, emit) {
    tool = options.workDelegation
    queueMicrotask(() => emit({ type: 'thread', runId: 'relay-run', sessionId: 'relay-session' }))
    return { id: 'relay-run', completion: new Promise((resolve) => { finish = resolve }) }
  } }
  const execution = createTeamExecution({ codex, team, work, workspace })
  const run = execution.launchWork(task.id)
  await run.opened
  await assert.rejects(tool.handle({ action: 'relay', agentId: 'other-host-agent', body: '交接给另一主机' }, { sessionId: 'relay-session' }), /执行环境不同/)
  assert.equal(work.get(task.id).nextRelay, undefined)
  work.save({ id: task.id, handoffs: Array.from({ length: 6 }, () => ({
    direct: true, fromAgentId: 'same-host-agent', agentId: 'reviewer', at: Date.now(),
  })) }, true)
  const result = await tool.handle({ action: 'relay', agentId: 'same-host-agent', body: '提交复核并核对版本' }, { sessionId: 'relay-session' })
  assert.equal(result.returnedToLead, true)
  assert.equal(result.agent, '编写')
  finish({ status: 'succeeded', sessionId: 'relay-session', turnId: 'relay-turn', output: '核对完成' })
  await run.completion
  const queued = work.get(task.id)
  assert.equal(queued.status, 'queued')
  assert.equal(queued.assignee.id, 'author')
  assert.equal(queued.handoffs.at(-1).turnId, 'relay-turn')
  assert.match(queued.handoffs.at(-1).note, /交还队长。\n提交复核并核对版本/)
  assert.equal(queued.attempts.at(-1).status, 'succeeded')
  assert.deepEqual(states, ['queued', 'running', 'queued'])
})

test('consultation deduplicates a question while allowing a new question for the same squad', async (context) => {
  const { openWork, team, workspace, host, remove } = fixture()
  const work = openWork()
  context.after(() => { work.shutdown(); remove() })
  team.save({ kind: 'squad', record: { id: 'consulting-squad', name: '咨询小队', workspaceId: 'personal', leadId: 'reviewer' } })
  const task = work.save({ workspaceId: 'personal', hostId: host.id, title: '咨询验收证据', assignee: { kind: 'agent', id: 'author' } })
  let runs = 0
  const codex = { startRun() {
    return { id: 'consult-' + ++runs, completion: Promise.resolve({ status: 'succeeded', output: '请保存版本。' }) }
  } }
  const execution = createTeamExecution({ codex, team, work, workspace })
  const request = { id: task.id, squadId: 'consulting-squad', note: '如何审核输入？' }
  await execution.consultWork(request)
  await assert.rejects(execution.consultWork({ ...request, note: ' 如何审核输入？ ' }), /已有/)
  await execution.consultWork({ ...request, note: '如何审核输出？' })
  assert.deepEqual(work.get(task.id).consultations.map(({ note }) => note), ['如何审核输入？', '如何审核输出？'])
  assert.equal(runs, 2)
})
