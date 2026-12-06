// Uses the installed Codex CLI with a temporary home and a loopback Responses fixture.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createCodexRuntime } = require('../runtime/codex.cjs')
const { createTeamExecution } = require('../electron/team-execution.cjs')
const { createWorkItems } = require('../electron/work-items.cjs')
const { createChatDelegation } = require('../electron/chat-delegation.cjs')
const { acceptanceCriteria } = require('../electron/work-acceptance.cjs')
const { followUpContext } = require('../dist/chat-work-context.cjs')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-collaboration-smoke-'))
const codexHome = path.join(root, 'codex')
fs.mkdirSync(codexHome)
process.env.CODEX_HOME = codexHome
const host = { id: 'local', cwd: root }
fs.writeFileSync(path.join(root, 'README.md'), '# Local fixture\n\nRequires Node and npm.\n')
fs.writeFileSync(
  path.join(root, 'verification.txt'),
  'Fixture confirmation recording Node and npm requirements.\n',
)
const agents = [
  { id: 'planning', workspaceId: 'fixture', hostId: 'local', name: '规划', role: '规划师' },
  {
    id: 'quality',
    workspaceId: 'fixture',
    hostId: 'local',
    name: '质量',
    role: '质量检查',
    instructions: '初检角色私有规则',
  },
  {
    id: 'backup',
    workspaceId: 'fixture',
    hostId: 'local',
    name: '接手',
    role: '验证接手',
    instructions: '接手角色私有规则',
  },
  {
    id: 'audit',
    workspaceId: 'fixture',
    hostId: 'local',
    name: '审核',
    role: '最终审核',
    instructions: '审核角色私有规则',
  },
]
const data = {
  workspaces: [{ id: 'fixture', name: 'Fixture' }],
  projects: [],
  agents,
  squads: [],
  members: [],
  runs: [],
}
const team = { load: () => data, readPlanningSession() {}, savePlanningSession() {}, recordRun() {} }
const workspace = { load: () => ({ hosts: [host] }) }
const work = createWorkItems({
  directory: path.join(root, 'board'),
  getHosts: () => [host],
  getTeam: team.load,
  events() {},
})
const http = require('node:http')
const fixtureTool = {
  action: 'create',
  dispatch: true,
  plan: {
    title: '安装验证接力',
    summary: '先查 README，再复核',
    tasks: [
      {
        id: 'quality',
        title: '初检安装条件',
        description: '只读检查 README 中 Node 和 npm 安装条件',
        acceptance: '列出安装环境和说明章节',
        agentId: '质量',
        workerRole: null,
        dependencies: [],
        reviewRequired: true,
        priority: 'normal',
        existingCardId: null,
      },
      {
        id: 'audit',
        title: '复核安装条件',
        description: '只读复核前置记录，确认 Node 和 npm',
        acceptance: '核对 README 所需环境',
        agentId: '审核',
        workerRole: null,
        dependencies: ['quality'],
        reviewRequired: true,
        priority: 'normal',
        existingCardId: null,
      },
    ],
  },
}
const requests = []
const workerReplies = new Map()
let acceptFirst = 0,
  acceptSecond = 0
const server = http.createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const data = JSON.parse(body)
  const tool = data.tools?.find(({ name }) => name === 'pocket_delegate_work')
  const worker = tool?.parameters?.properties?.action?.enum?.includes('consult') &&
    !!tool.parameters.properties.report
  const format = data.text?.format?.schema
  const titleRequest = format?.required?.length === 1 && format.required[0] === 'title' && !!format.properties?.title
  const turn = data.input.slice(data.input.findLastIndex(({ role }) => role === 'user') + 1)
  const hasResult = turn.some(
    ({ type, call_id }) => type === 'function_call_output' && call_id === 'pocket_fixture',
  )
  const reportResult = turn.findLast(({ type, call_id }) => type === 'function_call_output' && workerReplies.has(call_id))
  const content = JSON.stringify(data.input)
  const follow = content.includes('这两张卡最终交付了什么')
  const asksDispatch = content.includes('请安排两位同事实际处理')
  requests.push({
    worker,
    follow,
    asksDispatch,
    tool: !!tool,
    hasResult,
    reportResult: reportResult && JSON.stringify(reportResult.output),
    forcedSchema: titleRequest ? undefined : format,
    contextLink: content.includes('当前聊天关联的看板记录'),
    upstream: content.includes('接手证据'),
    reviewFeedback: content.includes('补记 README 对照点'),
  })
  let action
  let callId
  let finalText = '这里仅讨论可选方案。'
  if (titleRequest) {
    finalText = JSON.stringify({ title: '安装验证' })
  } else if (worker && reportResult) {
    finalText = workerReplies.get(reportResult.call_id)
  } else if (worker) {
    const second = content.includes('审核角色私有规则')
    const count = second ? ++acceptSecond : ++acceptFirst
    const criterion = second ? '核对 README 所需环境' : '列出安装环境和说明章节'
    const summary = second
      ? count === 1
        ? '首轮审核'
        : '最终复核证据'
      : count === 1
        ? '初检证据'
        : '接手证据'
    callId = 'pocket_report_' + requests.length
    workerReplies.set(callId, '## ' + summary + '\n\n- README 安装说明记录了 Node 和 npm。')
    action = { action: 'submit_report', report: {
      outcome: 'completed',
      summary,
      checks: [{ criterion, criterionId: acceptanceCriteria(criterion)[0].id, evidence: 'README 安装说明记录 Node 和 npm',
        evidenceRef: 'README.md:3', passed: true }],
      deliverables: count > 1 ? [{ path: 'verification.txt', label: '本地验证记录' }] : [],
    } }
  } else if (follow) finalText = '初检已由接手人补齐，复核记录是 verification.txt。'
  else if (hasResult) finalText = '已通过任务工具派发两张卡。'
  else if (tool && asksDispatch) {
    action = fixtureTool
    callId = 'pocket_fixture'
  }
  const result = action ? {
    type: 'function_call',
    id: 'fc_pocket_' + requests.length,
    call_id: callId,
    name: tool.name,
    arguments: JSON.stringify(action),
    status: 'completed',
  } : {
    type: 'message',
    id: 'msg_pocket_' + requests.length,
    role: 'assistant',
    content: [{ type: 'output_text', text: finalText, annotations: [] }],
    status: 'completed',
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  let seq = 0
  const emit = (type, value) =>
    res.write(
      'event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: seq++, ...value }) + '\n\n',
    )
  const response = {
    id: 'resp_' + requests.length,
    object: 'response',
    created_at: Date.now() / 1000,
    status: 'in_progress',
    output: [],
    model: data.model,
    parallel_tool_calls: true,
  }
  emit('response.created', { response })
  emit('response.output_item.added', {
    output_index: 0,
    item: {
      ...result,
      ...(result.type === 'function_call' ? { arguments: '' } : { content: [] }),
      status: 'in_progress',
    },
  })
  if (result.type === 'function_call')
    emit('response.function_call_arguments.done', {
      item_id: result.id,
      output_index: 0,
      arguments: result.arguments,
      name: result.name,
    })
  else {
    emit('response.content_part.added', {
      item_id: result.id,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    })
    emit('response.output_text.delta', {
      item_id: result.id,
      output_index: 0,
      content_index: 0,
      delta: result.content[0].text,
    })
  }
  emit('response.output_item.done', { output_index: 0, item: result })
  emit('response.completed', {
    response: {
      ...response,
      status: 'completed',
      output: [result],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  })
  res.end()
})
const codex = createCodexRuntime({})
const execution = createTeamExecution({ codex, team, workspace, work })
const delegation = createChatDelegation({
  options: { cwd: root, workContext: { workspaceId: 'fixture' } },
  team,
  workspace,
  execution,
  publish() {},
})
;(async () => {
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      'model = "gpt-6"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:' +
        server.address().port +
        '/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n',
    )
    const status = await codex.status()
    assert.ok(status.available, 'Install Codex CLI before running the native collaboration smoke test')
    const discussed = await codex.startRun({
      cwd: root,
      prompt: '先讨论有哪些检查思路，暂时只讨论。',
      workDelegation: delegation,
    }).completion
    assert.equal(discussed.status, 'succeeded')
    assert.equal(work.load().items.length, 0)
    const result = await codex.startRun({
      cwd: root,
      prompt: '请安排两位同事实际处理。让质量先检查 README 安装要求，再由审核独立核对。',
      workDelegation: delegation,
    }).completion
    assert.equal(result.status, 'succeeded')
    assert.equal(work.load().items.length, 2)
    const [first, second] = work.load().items.sort((left, right) => left.number - right.number)
    assert.equal(first.assignee.id, 'quality')
    assert.equal(second.assignee.id, 'audit')
    assert.deepEqual(second.dependencies, [first.id])
    assert.ok(first.dispatchRequestedAt)
    assert.ok(second.dispatchRequestedAt)
    assert.match(execution.dispatchBlock(second), /前置/)
    const report1 = await execution.launchWork(first.id).completion
    assert.equal(report1.status, 'succeeded', report1.error)
    assert.equal(work.get(first.id).status, 'review')
    assert.match(execution.dispatchBlock(second), /前置/)
    const reassigned = work.handoff({
      id: first.id,
      agentId: 'backup',
      note: '请保留第一轮初检，并记录证据所在章节。',
    })
    assert.equal(reassigned.assignee.id, 'backup')
    assert.equal(reassigned.handoffs[0].sessionId, report1.sessionId)
    const report2 = await execution.launchWork(first.id).completion
    assert.equal(report2.status, 'succeeded', report2.error)
    assert.notEqual(report2.sessionId, report1.sessionId)
    assert.equal(work.get(first.id).status, 'review')
    assert.match(work.get(first.id).summary, /接手证据/)
    work.save({ id: first.id, status: 'done' })
    assert.equal(execution.dispatchBlock(second), undefined)
    const secondReport = await execution.launchWork(second.id).completion
    assert.equal(secondReport.status, 'succeeded', secondReport.error)
    assert.equal(work.get(second.id).status, 'review')
    work.discuss({
      workspaceId: 'fixture',
      id: second.id,
      entryId: 'fixture-feedback',
      action: 'changes_requested',
      body: '补记 README 对照点',
    })
    const revised = await execution.launchWork(second.id).completion
    assert.equal(revised.status, 'succeeded', revised.error)
    assert.equal(work.get(second.id).status, 'review')
    for (const [completed, summary] of [[report1, '初检证据'], [report2, '接手证据'], [secondReport, '首轮审核'], [revised, '最终复核证据']]) {
      assert.equal(completed.output, '## ' + summary + '\n\n- README 安装说明记录了 Node 和 npm。')
      const history = await codex.readThread({ id: completed.sessionId, limit: 50 })
      const answers = history.messages.filter(({ role }) => role === 'assistant').map(({ text }) => text)
      assert.ok(answers.includes(completed.output), `native history includes ${summary}`)
      assert.ok(answers.every(text => !text.includes('"deliverables"') && !text.includes('"criterionId"')))
    }
    for (const id of [first.id, second.id]) {
      for (const attempt of work.get(id).attempts) {
        assert.equal(attempt.report.checks[0].evidenceRef, 'README.md:3')
      }
    }
    work.save({ id: second.id, status: 'done' })
    const context = followUpContext(work.load(), team.load(), 'fixture', host.id, result.sessionId)
    assert.match(context, /初检安装条件[\s\S]*接手证据/)
    assert.match(context, /复核安装条件[\s\S]*最终复核证据/)
    assert.match(context, /最近退回：补记 README 对照点/)
    assert.match(context, /verification\.txt/)
    const followDelegation = createChatDelegation({
      options: { cwd: root, workContext: { workspaceId: 'fixture' } },
      team,
      workspace,
      execution,
      publish() {},
    })
    followDelegation.instructions += '\n\n' + context
    const followResult = await codex.startRun({
      cwd: root,
      sessionId: result.sessionId,
      prompt: '这两张卡最终交付了什么？',
      workDelegation: followDelegation,
    }).completion
    assert.equal(followResult.status, 'succeeded', followResult.error)
    assert.equal(followResult.sessionId, result.sessionId)
    assert.match(followResult.output, /verification\.txt/)
    assert.ok(requests.some((r) => r.follow && r.contextLink && r.upstream && r.reviewFeedback))
    assert.ok(requests.some((r) => r.worker && r.upstream))
    assert.ok(requests.some((r) => r.worker && r.reviewFeedback))
    assert.equal(requests.filter((r) => r.worker && r.reportResult).length, 4)
    assert.deepEqual(requests.map(r => r.forcedSchema).filter(Boolean), [])
    assert.equal(work.load().items.length, 2)
    console.log(
      'verified: native tool dispatch, dependent cards, private evidence receipts, visible Markdown replies, handoff, human review, requested changes and original chat follow-up',
    )
  } finally {
    await codex.shutdown()
    work.shutdown()
    server.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6 })
  }
})().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
