const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createCache } = require('./cache.cjs')
const { createMarkdownWorkflowStore, parseWorkflow } = require('./markdown-store.cjs')
const { createWorkspace } = require('./workspace.cjs')

function workflow(directory) {
  return {
    id: 'project-plan',
    name: '项目路线图',
    description: '先验证数据，再整理说明。',
    hostId: 'local',
    directory,
    concurrency: 2,
    createdAt: 1,
    tasks: [
      {
        id: 'check-data', title: '验证数据', status: 'ready', dependencies: [],
        prompt: '检查数据。\r\n\n```json\n{"check": "data"}\n```\n',
        position: { x: 15, y: 20 },
      },
      {
        id: 'write-summary', title: '整理说明', status: 'backlog', dependencies: ['check-data'],
        prompt: '汇总检查结论。', position: { x: 350, y: 20 },
      },
    ],
  }
}

test('transcript and attachment caches reopen and clear by environment and session', async (scope) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-cache-test-'))
  scope.after(() => fs.rm(directory, { recursive: true, force: true }))
  const session = { host: 'local', id: 'session-1' }
  const other = { host: 'local', id: 'session-2' }
  const remote = { host: 'remote', id: 'session-1' }
  const latest = { messages: [{ role: 'assistant', text: '检查完成' }], nextCursor: 'older' }
  const earlier = { messages: [{ role: 'user', text: '请检查' }] }
  const document = { name: 'report.md', text: '# Report' }
  const image = { name: 'plot.png', dataUrl: 'data:image/png;base64,eA==' }

  const first = createCache(directory)
  first.write({ ...session, value: latest })
  first.write({ ...session, key: 'older', value: earlier })
  first.write({ ...session, kind: 'file', key: 'report.md', value: document })
  first.write({ ...session, kind: 'image', key: 'plot.png', value: image })
  first.write({ ...other, value: earlier })
  first.write({ ...remote, value: latest })

  const reopened = createCache(directory)
  assert.deepEqual(reopened.read(session), latest)
  assert.deepEqual(reopened.read({ ...session, key: 'older' }), earlier)
  assert.deepEqual(reopened.read({ ...session, kind: 'file', key: 'report.md' }), document)
  assert.deepEqual(reopened.read({ ...session, kind: 'image', key: 'plot.png' }), image)
  assert.deepEqual(reopened.stats(session).history, {
    count: 2,
    bytes: Buffer.byteLength(JSON.stringify(latest)) + Buffer.byteLength(JSON.stringify(earlier)),
  })
  assert.equal(reopened.stats({ host: 'local' }).history.count, 3)
  assert.equal(reopened.stats().history.count, 4)

  const cleared = reopened.clear(session)
  assert.equal(cleared.history.count + cleared.files.count + cleared.images.count, 0)
  assert.equal(reopened.read(session), null)
  assert.deepEqual(reopened.read(other), earlier)
  assert.deepEqual(reopened.read(remote), latest)
  reopened.clear()
  assert.equal(reopened.stats().history.count, 0)
  assert.equal(reopened.read(remote), null)
})

test('cached message search returns body excerpts with message links and honors host, project, archive, and clearing', async scope => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-cache-search-'))
  scope.after(() => fs.rm(directory, { recursive: true, force: true }))
  const cache = createCache(directory)
  const thread = { id: 'session-a', title: 'Project chat', cwd: '/projects/alpha/docs', updatedAt: 20 }
  const messages = [{ id: 'matched', turnId: 'turn-a', role: 'assistant', text: '前言 '.repeat(100) + '验收时间线' },
    { id: 'activity', role: 'activity', text: '扫描 验收时间线' }]
  cache.write({ host: 'fixture-a', id: thread.id, value: { thread, messages } })
  cache.write({ host: 'fixture-a', id: thread.id, key: 'older', value: { thread,
    messages: [...messages, { id: 'older', role: 'user', text: '旧的验收时间线' }] } })
  cache.write({ host: 'fixture-a', id: 'another-project', value: { thread: { ...thread, id: 'another-project', cwd: '/projects/alphabet' }, messages } })
  cache.write({ host: 'fixture-b', id: thread.id, value: { thread, messages } })
  const request = { host: 'fixture-a', directories: ['/projects/alpha'], query: '验收时间线' }
  const hits = await createCache(directory).searchHistory(request)
  assert.deepEqual(hits.map(({ thread: result, messageId }) => [result.id, messageId]), [[thread.id, 'matched'], [thread.id, 'older']])
  assert.equal(hits[0].turnId, 'turn-a')
  assert.match(hits[0].snippet, /^….*验收时间线/)
  cache.setHistoryArchived({ host: request.host, id: thread.id, archived: true })
  assert.deepEqual(await cache.searchHistory(request), [])
  cache.setHistoryArchived({ host: request.host, id: thread.id, archived: false })
  assert.equal((await cache.searchHistory(request)).length, 2)
  cache.clear({ host: request.host, id: thread.id })
  assert.deepEqual(await cache.searchHistory(request), [])
  assert.equal((await cache.searchHistory({ ...request, host: 'fixture-b' })).length, 1)
})

test('Markdown definitions preserve prompt text and protect changes made in an editor', async (scope) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-markdown-test-'))
  scope.after(() => fs.rm(directory, { recursive: true, force: true }))
  const store = createMarkdownWorkflowStore(directory)
  const definition = workflow(directory)
  definition.tasks[0] = { ...definition.tasks[0], status: 'completed', attempts: 3, sessionId: 'runtime-session' }
  const filename = store.save(definition)
  const original = await fs.readFile(filename, 'utf8')
  const parsed = parseWorkflow(original)
  assert.equal(parsed.name, definition.name)
  assert.equal(parsed.description, definition.description)
  assert.deepEqual(parsed.tasks.map((task) => task.prompt), definition.tasks.map((task) => task.prompt))
  assert.deepEqual(parsed.tasks[0].position, definition.tasks[0].position)
  assert.equal(parsed.tasks[0].status, 'ready')
  assert.doesNotMatch(original, /runtime-session|attempts/)

  const edited = original.replace('## 验证数据', '## 对照数据')
  await fs.writeFile(filename, edited)
  assert.throws(() => store.save(definition), /在应用外更新/)
  assert.throws(() => store.remove(definition.id), /在应用外更新/)
  await fs.writeFile(path.join(directory, 'invalid.md'), '# Unrecognized file')
  const reloaded = store.load()
  assert.equal(reloaded.workflows[0].tasks[0].title, '对照数据')
  assert.deepEqual(reloaded.errors.map((error) => error.filename), ['invalid.md'])
  assert.equal(await fs.readFile(filename, 'utf8'), edited)
})

test('running a Markdown workflow updates the project progress and preserves definition edits', { timeout: 5000 }, async (scope) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-progress-test-'))
  const filename = path.join(directory, 'workspace.json')
  const launched = []
  const codex = {
    startRun(options, publish) {
      launched.push(options)
      const id = 'execution-' + launched.length
      const sessionId = 'session-' + launched.length
      const output = launched.length === 1 ? '数据通过校验。' : '检查结论已整理。'
      const completion = Promise.resolve().then(() => {
        publish({ type: 'thread', runId: id, sessionId })
        publish({ type: 'message', runId: id, sessionId, text: output, final: true })
        return { status: 'succeeded', sessionId }
      })
      return { id, completion }
    },
    cancelRun() {},
  }
  let workspace
  scope.after(async () => {
    workspace?.shutdown()
    await fs.rm(directory, { recursive: true, force: true })
  })
  const finished = new Promise((resolve) => {
    workspace = createWorkspace({ directory, filename, codex, events(data) {
      const latest = data.runs[0]
      if (latest && latest.status !== 'running') resolve(latest)
    } })
  })

  const definition = workflow(directory)
  workspace.saveWorkflow(definition)
  const markdownPath = path.join(directory, 'workflows', definition.id + '.md')
  const originalSource = await fs.readFile(markdownPath, 'utf8')
  const progressPath = workspace.markdownPath(definition.id)
  assert.match(await fs.readFile(progressPath, 'utf8'), /完成 0 \/ 2 个任务/)

  const { id } = workspace.start({ id: definition.id })
  const run = await finished
  assert.equal(run.id, id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(launched.map(({ prompt }) => prompt), definition.tasks.map(({ prompt }) => prompt))
  assert.deepEqual(run.tasks.map(({ status }) => status), ['completed', 'completed'])
  assert.equal(await fs.readFile(markdownPath, 'utf8'), originalSource)

  const progress = await fs.readFile(progressPath, 'utf8')
  assert.match(progress, /完成 2 \/ 2 个任务/)
  assert.match(progress, /\[工作流定义\]\(\.\.\/project-plan\.md\)/)
  assert.match(progress, /- \[x\] \*\*验证数据\*\* · 已完成/)
  assert.match(progress, /前置任务：验证数据/)
  assert.match(progress, /数据通过校验。/)
  assert.match(progress, /检查结论已整理。/)
  assert.match(workspace.markdownExport(definition.id).text, /## 任务指令/)

  const persisted = JSON.parse(await fs.readFile(filename, 'utf8'))
  assert.equal(persisted.workflows, undefined)
  assert.equal(persisted.workflowState[definition.id]['check-data'].sessionId, 'session-1')
  workspace.shutdown()
  workspace = undefined

  const edited = originalSource.replace('检查数据。', '复查数据。')
  await fs.writeFile(markdownPath, edited)
  workspace = createWorkspace({ directory, filename, codex, events() {} })
  const reopened = workspace.load()
  const updated = reopened.workflows.find(({ id: workflowId }) => workflowId === definition.id)
  assert.deepEqual(updated.tasks.map(({ status }) => status), ['ready', 'backlog'])
  assert.deepEqual(updated.tasks.map(({ sessionId }) => sessionId), [undefined, undefined])
  assert.equal(reopened.runs[0].id, id)
  assert.equal(await fs.readFile(markdownPath, 'utf8'), edited)
})

test('workflow approval, remote-agent handoff and descendant retry preserve completed delivery', async (scope) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-workflow-handoff-'))
  const launched = []
  let fail = true
  const codex = {
    startRun(options) {
      launched.push(options)
      const id = 'turn-' + launched.length
      const sessionId = options.sessionId || 'session-' + launched.length
      const completion = Promise.resolve(options.prompt.includes('复核') && fail
        ? { status: 'failed', error: '测试失败', sessionId }
        : { status: 'succeeded', sessionId, output: '检查完成。[报告](reports/result.md)' })
      return { id, completion }
    },
    cancelRun() {},
  }
  const workspace = createWorkspace({
    directory, filename: path.join(directory, 'workspace.json'), codex, events() {},
    resolveAgent: (id) => id === 'agent' && { workspaceId: 'personal', hostId: 'remote', directory: '/repo', instructions: '检查数据标准', model: 'chosen-model' },
  })
  scope.after(async () => { workspace.shutdown(); await fs.rm(directory, { recursive: true, force: true }) })
  workspace.saveHost({ id: 'remote', name: 'Fixture', alias: 'fixture', cwd: '/tmp' })
  workspace.saveWorkflow({
    ...workflow(directory), source: { hostId: 'local', sessionId: 'source-session', directory },
    tasks: [
      { id: 'data', title: '准备数据', prompt: '整理数据', status: 'ready', dependencies: [], agentId: 'agent', deliverables: ['reports/result.md'] },
      { id: 'approval', title: '人工审批', prompt: '确认报告', status: 'backlog', dependencies: ['data'], execution: 'manual' },
      { id: 'verify', title: '复核', prompt: '复核', status: 'backlog', dependencies: ['approval'], handoff: 'outputs' },
      { id: 'finish', title: '交付', prompt: '整理交付', status: 'backlog', dependencies: ['verify'], handoff: 'outputs' },
    ],
  })
  const { id } = workspace.start({ id: 'project-plan', workId: 'linked-work' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(launched.length, 1)
  assert.equal(launched[0].host, 'fixture')
  assert.equal(launched[0].cwd, '/repo')
  assert.equal(launched[0].model, 'chosen-model')
  assert.equal(launched[0].instructions, '检查数据标准')
  assert.doesNotMatch(launched[0].prompt, /检查数据标准/)
  assert.equal(workspace.approve({ id: 'project-plan', taskId: 'approval' }), true)
  assert.equal(workspace.approve({ id: 'project-plan', taskId: 'approval' }), false)
  const first = await workspace.waitRun(id)
  assert.equal(first.workId, 'linked-work')
  assert.deepEqual(first.tasks.map((task) => task.status), ['completed', 'completed', 'failed', 'blocked'])
  assert.match(launched[1].prompt, /reports\/result\.md/)
  assert.match(launched[1].prompt, /人工验收/)
  const saved = parseWorkflow(await fs.readFile(path.join(directory, 'workflows/project-plan.md'), 'utf8'))
  assert.equal(saved.source.sessionId, 'source-session')
  assert.equal(saved.tasks[1].execution, 'manual')
  assert.deepEqual(saved.tasks[0].deliverables, ['reports/result.md'])
  fail = false
  const retried = workspace.start({ id: 'project-plan', taskId: 'verify', resumeDownstream: true })
  const second = await workspace.waitRun(retried.id)
  assert.equal(second.status, 'succeeded')
  assert.deepEqual(second.tasks.map((task) => task.status), ['completed', 'completed', 'completed', 'completed'])
  assert.equal(launched[2].sessionId, first.tasks[2].sessionId)
  assert.equal(second.tasks[0].sessionId, first.tasks[0].sessionId)
  assert.equal(launched.length, 4)
})

test('workflow edits preserve existing archived Agent bindings and reject new ones', async (scope) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-archived-agent-'))
  const agent = { workspaceId: 'personal', hostId: 'local', directory }
  const workspace = createWorkspace({
    directory, filename: path.join(directory, 'workspace.json'), events() {},
    codex: { startRun() { assert.fail('An archived Agent must not run') } },
    resolveAgent: (id) => id === 'archived-agent' ? agent : undefined,
  })
  scope.after(async () => { workspace.shutdown(); await fs.rm(directory, { recursive: true, force: true }) })
  const plan = workflow(directory)
  plan.tasks[0].agentId = 'archived-agent'
  workspace.saveWorkflow(plan)
  agent.archivedAt = Date.now()
  plan.tasks[1].prompt = '修订另一节点的指令'
  assert.doesNotThrow(() => workspace.saveWorkflow(plan))
  assert.throws(() => workspace.saveWorkflow({
    ...plan,
    tasks: [...plan.tasks, { ...plan.tasks[0], id: 'new-node' }],
  }), /智能体已归档/)
  const run = workspace.start({ id: plan.id, taskId: plan.tasks[0].id })
  const result = await workspace.waitRun(run.id)
  assert.equal(result.status, 'failed')
  assert.match(result.tasks[0].error, /智能体已归档/)
  const repaired = { ...plan, tasks: [{ ...plan.tasks[0], agentId: undefined }, plan.tasks[1]] }
  assert.doesNotThrow(() => workspace.saveWorkflow(repaired))
})

test('confirmed workflow branch retries reuse exact successful inputs and leave unselected failures pending', async (scope) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-branch-retry-'))
  const requests = []
  let retrying = false
  let context = '背景 v1'
  const workspace = createWorkspace({
    directory, filename: path.join(directory, 'workspace.json'), events() {}, contextFor: () => context,
    codex: {
      startRun(options) {
        requests.push(options)
        const id = 'native-run-' + requests.length
        return { id, completion: Promise.resolve({
          status: /失败分支/.test(options.prompt) && !retrying ? 'failed' : 'succeeded',
          sessionId: options.sessionId || id, output: '交付版本 v1',
        }) }
      },
      cancelRun() {},
    },
  })
  scope.after(async () => { workspace.shutdown(); await fs.rm(directory, { recursive: true, force: true }) })
  const task = (id, prompt, dependencies = []) => ({ id, title: id, prompt, dependencies, status: 'ready', handoff: 'outputs' })
  workspace.saveWorkflow({ ...workflow(directory), tasks: [
    task('upstream', '生成交付'),
    task('left', '左侧失败分支', ['upstream']),
    task('right', '右侧失败分支', ['upstream']),
    task('merge', '汇总结果', ['left', 'right']),
  ] })
  const id = 'project-plan'
  const original = await workspace.waitRun(workspace.start({ id }).id)
  const ids = ['left']
  const preview = workspace.previewRetryBranch({ id, ids })
  assert.deepEqual(preview.inputs.map(task => task.id), ['left'])
  assert.deepEqual(preview.deferred.map(task => task.id), ['merge'])
  assert.equal(preview.reused[0].workflowRunId, original.id)

  context = '背景 v2'
  assert.throws(() => workspace.start({ id, retryBranch: { ids, token: preview.token } }), /重新预览/)
  const fresh = workspace.previewRetryBranch({ id, ids })
  retrying = true
  const result = await workspace.waitRun(workspace.start({ id, retryBranch: { ids, token: fresh.token } }).id)
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(result.tasks.map(task => task.status), ['completed', 'completed', 'failed', 'blocked'])
  assert.equal(requests.length, 4)
  assert.match(requests[3].prompt, /背景 v2[\s\S]+左侧失败分支[\s\S]+交付版本 v1/)
})
