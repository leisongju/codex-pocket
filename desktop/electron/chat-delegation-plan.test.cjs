'use strict'

const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createChatDelegation } = require('./chat-delegation.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createWorkItems } = require('./work-items.cjs')
const { createCodexRuntime } = require('../runtime/codex.cjs')

const task = (id, attrs = {}) => ({ id, title: id, description: '交付 ' + id, acceptance: '复核交付', dependencies: [], ...attrs })
const plan = (...tasks) => ({ title: '协作验证', summary: '产品交付', tasks })

function fixture(context, codex = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'pocket-chat-plan-'))
  const host = { id: 'test', alias: 'fixture', cwd: '/repo' }
  const data = {
    agents: [
      { id: 'planner', name: '规划', workspaceId: 'ws', hostId: 'test' },
      { id: 'owner', name: 'QA', role: '质量核验', skills: [{ name: '文档检查' }], workspaceId: 'ws', projectId: 'proj', hostId: 'test' },
      { id: 'mobile', name: '交付', role: '移动端', workspaceId: 'ws', hostId: 'test' },
      { id: 'desktop', name: '交付', role: '桌面端', workspaceId: 'ws', hostId: 'test' },
    ],
    projects: [
      { id: 'proj', name: '产品', directory: '/repo/product', workspaceId: 'ws', hostId: 'test' },
      { id: 'private', name: '独立项目', directory: '/repo/private', workspaceId: 'ws', hostId: 'test' },
    ],
    workspaces: [{ id: 'ws', taskPrefix: 'PRJ' }], members: [], squads: [{ id: 'team', name: '质量小队', workspaceId: 'ws', leadId: 'planner', agentIds: ['owner'] }], runs: [],
  }
  const workspace = { load: () => ({ hosts: [host] }) }
  const team = { load: () => data, recordRun() {}, readPlanningSession() {}, savePlanningSession() {} }
  const open = () => {
    const work = createWorkItems({ directory: path.join(root, 'work'), getTeam: team.load, getHosts: () => [host], events() {} })
    context.after(() => work.shutdown())
    return { work, execution: createTeamExecution({ codex, team, work, workspace }) }
  }
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const scope = { workspaceId: 'ws', hostId: 'test', projectId: 'proj', directory: '/repo/product' }
  const request = { ...scope, agentId: 'planner', sourceSessionId: 'source', sourceTurnId: 'turn', dispatch: true }
  return { ...open(), team, workspace, scope, request, open, data }
}

test('a planner can assign an existing Agent and explicitly inherit relevant context for just one card', async (context) => {
  const calls = []
  const codex = {
    startRun(options) {
      calls.push(options)
      return { id: 'test-run-' + calls.length, completion: new Promise(() => {}) }
    },
  }
  const { execution, request, data, scope } = fixture(context, codex)
  const agent = data.agents.find(({ id }) => id === 'owner')
  agent.chat = { hostId: scope.hostId, directory: scope.directory, sessionId: 'prior-qa-chat' }
  const roster = execution.delegationRoster({ ...scope, agentId: 'planner' })
  assert.equal(roster.find(({ id }) => id === 'owner').hasContext, true)
  const { items } = execution.delegateFromChat({ ...request, requestId: 'independent-context',
    plan: plan(task('continued', { agentId: 'owner', continueAgentChat: true }), task('new', { agentId: 'desktop' })) })
  assert.equal(items[0].assignee.id, 'owner')
  assert.equal(items[1].assignee.id, 'desktop')
  execution.launchWork(items[0].id)
  execution.launchWork(items[1].id)
  assert.deepEqual(calls.map(({ sessionId, forkAgentChat }) => ({ sessionId, forkAgentChat })), [
    { sessionId: undefined, forkAgentChat: 'prior-qa-chat' }, { sessionId: undefined, forkAgentChat: undefined },
  ])
  assert.throws(() => execution.delegateFromChat({ ...request, requestId: 'no-context',
    plan: plan(task('missing', { agentId: 'desktop', continueAgentChat: true })) }), /没有可继承/)
})

test('an explicitly delegated legacy conversation creates cards from its readable reply without publishing a protocol envelope', async (context) => {
  const reply = '## 看板任务计划\n\n### 1. 核对版本\n\n核对交付文档里记录的版本。\n\n- 负责人：QA\n- 验收：记录版本和证据。'
  let notify
  let turnNumber = 0
  const connection = { mode: 'shared', async request(method, params) {
    const thread = { id: params.threadId, cwd: '/repo/product', status: { type: 'idle' } }
    if (method === 'thread/read' || method === 'thread/resume') return { thread }
    assert.equal(method, 'turn/start')
    assert.equal(params.outputSchema, undefined)
    assert.doesNotMatch(params.additionalContext['codex-pocket-work-board'].value, /\[\[codex-pocket-delegation:/)
    const turn = { id: 'legacy-turn-' + ++turnNumber, status: 'inProgress' }
    queueMicrotask(() => notify({ method: 'turn/completed', params: { threadId: thread.id, turn: {
      ...turn, status: 'completed', items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: reply }],
    } } }, connection))
    return { turn }
  }, close() {} }
  const codex = createCodexRuntime({ connect: async (_host, listener) => { notify = listener; return connection } })
  context.after(() => codex.shutdown())
  const { work, execution, team, workspace } = fixture(context, codex)
  async function send(prompt) {
    const options = { agentId: 'planner', host: 'fixture', cwd: '/repo/product', sessionId: 'legacy-source', prompt }
    const workDelegation = createChatDelegation({ options, team, workspace, execution, publish() {} })
    return codex.startRun({ ...options, workDelegation }).completion
  }
  await send('先讨论怎么把这个目标拆给几个 Agent 做')
  assert.equal(work.load().items.length, 0)
  assert.equal((await send('把这个目标拆一下，分给几个 Agent 做')).output, reply)
  const [card] = work.load().items
  assert.equal(card.title, '核对版本')
  assert.equal(card.status, 'queued')
  assert.ok(card.dispatchRequestedAt)
  assert.equal(card.sourceSessionId, 'legacy-source')
})

test('chat tool documents natural-language modes and finds an Agent by its skills before assigning by unique name', async (context) => {
  const { work, execution, team, workspace } = fixture(context)
  const events = []
  const delegation = createChatDelegation({
    options: { agentId: 'planner', host: 'fixture', cwd: '/repo/product', prompt: '让 QA Agent 核对安装文档' },
    team, workspace, execution, publish: (event) => events.push(event),
  })
  assert.match(delegation.instructions, /people 查负责人/)
  assert.doesNotMatch(delegation.instructions, /owner|文档检查/)
  assert.doesNotMatch(delegation.instructions, /三级编号|正常 Markdown/)
  assert.equal(delegation.legacyInstructions, undefined)
  assert.ok(delegation.schema.properties.action.enum.includes('people'))
  const turn = { host: 'fixture', cwd: '/repo/product', sessionId: 'chat', turnId: 'turn' }
  const people = await delegation.handle({ action: 'people', query: '文档检查' }, turn)
  assert.deepEqual(people.people.map(({ id }) => id), ['owner'])
  await assert.rejects(delegation.handle({ plan: plan(task('delivery', { agentId: '交付' })), dispatch: true }, turn), /多个匹配.*mobile.*desktop/)
  await assert.rejects(delegation.handle({ plan: plan(task('self', { agentId: 'planner' })), dispatch: true }, turn), /不能接收自己/)
  assert.equal(work.load().items.length, 0)
  const input = { plan: plan(task('check', { agentId: 'ＱＡ', description: '只读核对 docs/install.md', acceptance: '列出实际章节和所缺依赖' })), dispatch: false }
  const result = await delegation.handle(input, turn)
  assert.deepEqual(result.items.map(({ label, agentId, status }) => ({ label, agentId, status })),
    [{ label: 'WK-1', agentId: 'owner', status: 'backlog' }])
  await delegation.handle(input, { ...turn, callId: 'retry' })
  assert.equal(events.length, 1)
  assert.equal(work.load().items.length, 1)
})

test('a bound chat in a separate worktree keeps the parent project and can delegate to its roster', async (context) => {
  const { work, execution, team, workspace, scope } = fixture(context)
  const directory = '/worktrees/review'
  const parent = work.save({ ...scope, title: 'Audit', status: 'backlog' })
  const delegation = createChatDelegation({
    options: { host: 'fixture', cwd: directory, workContext: { workspaceId: 'ws', hostId: 'test' } },
    bindingScope: { workspaceId: 'ws', projectId: 'proj', parentId: parent.id, hostId: 'test', agentId: 'planner' },
    team, workspace, execution, publish() {},
  })
  const turn = { host: 'fixture', cwd: directory, sessionId: 'worker', turnId: 'bound-turn' }
  const people = await delegation.handle({ action: 'people', query: '文档检查' }, turn)
  assert.deepEqual(people.people.map(({ id }) => id), ['owner'])
  const { items: [child] } = await delegation.handle({
    plan: plan(task('detail', { agentId: 'owner' })), dispatch: false,
  }, turn)
  assert.equal(work.get(child.id).parentId, parent.id)
  assert.equal(work.get(child.id).projectId, 'proj')
})

test('chat dispatch reuses a precise existing card, queues it and persists a full mixed receipt', (context) => {
  const { work, execution, scope, request, open } = fixture(context)
  const prior = work.save({ ...scope, title: '安装说明', description: '核对 Linux 文档', acceptance: '记录版本', assignee: { kind: 'agent', id: 'owner' } })
  work.save({ ...scope, title: '安装说明', description: '核对 Windows 入门文档' })
  const priorDraft = task('existing', { existingCardId: prior.id })
  const followUp = task('check', { title: '复核安装说明', agentId: 'squad:质量小队', dependencies: ['existing', 'card:' + prior.id] })
  const input = { ...request, requestId: 'mixed', plan: plan(followUp, priorDraft) }
  const result = execution.delegateFromChat(input)
  assert.equal(result.items.length, 2)
  assert.deepEqual(result.items[0].assignee, { kind: 'agent', id: 'owner' })
  assert.equal(result.items[0].id, prior.id)
  assert.equal(result.items[0].reused, true)
  assert.ok(result.items[0].dispatchRequestedAt)
  assert.deepEqual(result.items[1].assignee, { kind: 'squad', id: 'team' })
  assert.deepEqual(result.items[1].waitingFor, [{ id: prior.id, number: prior.number, title: prior.title, taskCode: prior.taskCode }])
  assert.deepEqual(result.items[1].dependencies, [prior.id])
  const reordered = Object.fromEntries(Object.entries(followUp).reverse())
  const reopened = open()
  const replay = reopened.execution.delegateFromChat({ ...input, plan: plan(reordered, priorDraft) })
  assert.equal(replay.replayed, true)
  assert.deepEqual(replay.items.map(({ id, reused }) => [id, reused]), result.items.map(({ id, reused }) => [id, reused]))
  assert.equal(replay.items[0].dispatchRequestedAt, result.items[0].dispatchRequestedAt)
  assert.equal(reopened.work.load().items.length, 3)
  assert.throws(() => reopened.execution.delegateFromChat({ ...input, plan: plan({ ...followUp, title: '另一项' }, priorDraft) }), /另一份计划/)
  assert.equal(execution.boardAction(scope, { action: 'list', query: '#' + prior.taskCode }, {}).items[0].id, prior.id)
})

test('same-title requests only reuse matching assignments, acceptance and dependencies', (context) => {
  const { work, execution, scope, request } = fixture(context)
  const existing = work.save({ ...scope, title: '文档核验', description: '查安装依赖', acceptance: '验证 Linux', assignee: { kind: 'agent', id: 'owner' } })
  const items = execution.delegateFromChat({ ...request, requestId: 'title', plan: plan(
    task('one', { title: existing.title, description: existing.description, acceptance: existing.acceptance, agentId: 'owner' }),
    task('two', { title: existing.title, description: existing.description, acceptance: '验证 Windows', agentId: 'owner' }),
  ) }).items
  assert.equal(items[0].id, existing.id)
  assert.notEqual(items[1].id, existing.id)
  assert.equal(work.load().items.length, 2)
  assert.equal(items[1].acceptance, '验证 Windows')
})

test('invalid graph and cross-project references do not write any cards', (context) => {
  const { work, execution, scope, request } = fixture(context)
  const privateCard = work.save({ ...scope, directory: '/repo/private', projectId: 'private', title: '另一个项目的卡' })
  function delegate(tasks) {
    return execution.delegateFromChat({ ...request, requestId: 'invalid', plan: plan(...tasks) })
  }
  assert.throws(() => delegate([task('here', { dependencies: ['card:' + privateCard.id] })]), /here.*范围外/)
  assert.throws(() => delegate([task('here', { existingCardId: privateCard.id })]), /找不到可复用卡片/)
  assert.throws(() => delegate([task('one', { dependencies: ['two'] }), task('two', { dependencies: ['one'] })]), /one → two → one/)
  assert.throws(() => delegate([task('here', { dependencies: ['missing'] })]), /here.*missing/)
  assert.equal(work.load().items.length, 1)
})

test('the planner excludes an explicitly chosen source linked to another registered project', async (context) => {
  const options = []
  const { execution, scope } = fixture(context, {
    async readThread({ id }) {
      return { thread: { id, cwd: '/repo/private' }, messages: [{ role: 'user', text: '其他项目的专用资料' }] }
    },
    startRun(args) {
      options.push(args)
      return { id: 'plan-run', completion: Promise.resolve({ status: 'succeeded', sessionId: 'planner-native', cwd: scope.directory,
        output: JSON.stringify(plan(task('first', { agentId: 'QA' }))) }) }
    },
  })
  const result = await execution.planWork({ ...scope, requestId: 'source', agentId: 'planner', prompt: '规划产品资料',
    source: { hostId: scope.hostId, directory: '/repo/product', sessionId: 'source-session' } })
  assert.equal(options[0].prompt, '规划产品资料')
  assert.doesNotMatch(options[0].workDelegation.instructions, /其他项目的专用资料/)
  assert.doesNotMatch(options[0].workDelegation.instructions, /文档检查/)
  assert.equal(result.sourceContext, 'different-project')
  assert.equal(result.items[0].sourceSessionId, undefined)
})

test('a reuse-only chat receipt survives reopening without replacing the original source or queuing a withdrawn card', (context) => {
  const { work, execution, scope, request, open } = fixture(context)
  const old = work.save({ ...scope, title: '编辑安装说明', description: '写安装说明', acceptance: '复核交付',
    sourceSessionId: 'original-chat', sourceHostId: scope.hostId, sourceDirectory: scope.directory,
    assignee: { kind: 'agent', id: 'owner' } })
  const input = { ...request, requestId: 'reuse-only', sourceRootTurnId: 'root-turn',
    plan: plan(task('only', { title: old.title, description: old.description, agentId: 'owner' })) }
  const first = execution.delegateFromChat(input)
  assert.equal(first.items[0].id, old.id)
  assert.equal(first.items[0].reused, true)
  assert.ok(first.items[0].dispatchRequestedAt)
  work.withdraw(old.id)

  const reopened = open()
  const replay = reopened.execution.delegateFromChat(input)
  assert.equal(replay.replayed, true)
  assert.equal(replay.items[0].reused, true)
  assert.equal(replay.items[0].dispatchRequestedAt, undefined)
  const saved = reopened.work.get(old.id)
  assert.equal(saved.sourceSessionId, 'original-chat')
  assert.deepEqual(saved.sourceChats, [
    { sessionId: 'source', hostId: scope.hostId, directory: scope.directory, turnId: 'turn', rootTurnId: 'root-turn' },
  ])
  assert.equal(reopened.work.load().items.length, 1)
})

test('planning a reused card records both the selected chat and the distinct planning session', async (context) => {
  let card, starts = 0
  const { work, execution, scope, open } = fixture(context, {
    async readThread({ id }) {
      return { thread: { id, cwd: scope.directory }, messages: [{ role: 'user', text: '由卡片继续规划' }] }
    },
    startRun() {
      starts += 1
      return { id: 'reused-plan-run', completion: Promise.resolve({ status: 'succeeded', sessionId: 'planner-chat', cwd: scope.directory,
        output: JSON.stringify(plan(task('only', { existingCardId: card.id }))) }) }
    },
  })
  card = work.save({ ...scope, title: '可复用卡片', sourceSessionId: 'original-chat',
    sourceHostId: scope.hostId, sourceDirectory: scope.directory })
  const input = { ...scope, requestId: 'plan-only-reuse', agentId: 'planner', prompt: '规划已有卡片',
    source: { hostId: scope.hostId, sessionId: 'selected-chat' } }
  const result = await execution.planWork(input)
  assert.ok(result.items[0].reused)
  const reopened = open()
  const replay = await reopened.execution.planWork(input)
  assert.equal(starts, 1)
  assert.deepEqual(replay.items[0].sourceChats, [
    { sessionId: 'selected-chat', hostId: scope.hostId, directory: scope.directory },
    { sessionId: 'planner-chat', hostId: scope.hostId, directory: scope.directory, planner: true },
  ])
  assert.equal(replay.items[0].sourceSessionId, 'original-chat')
})
