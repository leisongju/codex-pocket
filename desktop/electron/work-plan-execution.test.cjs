'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { acceptanceCriteria } = require('./work-acceptance.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createWorkDispatcher } = require('./work-dispatcher.cjs')
const { createWorkItems } = require('./work-items.cjs')

const tick = () => new Promise((resolve) => setImmediate(resolve))

async function fixture(context, { project = false } = {}) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-execute-work-plan-'))
  const host = { id: 'local', cwd: directory }
  const hosts = [host, { id: 'other-host', alias: 'fixture-remote', cwd: '/fixture' }]
  const projects = project ? [{ id: 'rendering', name: '渲染', workspaceId: 'personal', hostId: host.id, directory }] : []
  const data = {
    workspaces: [{ id: 'personal', taskPrefix: 'CP' }, { id: 'other-workspace', taskPrefix: 'QA' }],
    projects, squads: [], members: [], runs: [],
    agents: [
      { id: 'auditor', hostId: host.id },
      { id: 'original-worker', hostId: host.id },
      { id: 'updated-worker', hostId: host.id },
      { id: 'remote-worker', hostId: 'other-host' },
    ].map((agent) => ({ ...agent, workspaceId: 'personal', name: agent.id, instructions: 'Role instructions: ' + agent.id })),
  }
  const team = { load: () => data, recordRun() {} }
  const workspace = { load: () => ({ hosts }) }
  const scope = { workspaceId: 'personal', hostId: host.id, directory, projectId: projects[0]?.id }
  const calls = []
  const codex = {
    startRun(options, emit) {
      const id = 'run-' + (calls.length + 1)
      const sessionId = 'session-' + id
      const turnId = 'turn-' + id
      let resolve
      const completion = new Promise((done) => { resolve = done })
      calls.push({
        options,
        async complete(output, acceptance) {
          const checks = acceptanceCriteria(acceptance).map(({ id: criterionId, criterion }) => ({
            criterionId, criterion, passed: true, evidence: 'Confirmed in the test delivery.', evidenceRef: 'report.md:1',
          }))
          await options.workDelegation.handle({ action: 'submit_report',
            report: { outcome: 'completed', summary: output, checks, deliverables: [{ path: 'report.md' }] },
          }, { sessionId, turnId })
          resolve({ id, sessionId, turnId, status: 'succeeded', output })
        },
      })
      queueMicrotask(() => emit({ type: 'thread', runId: id, sessionId, turnId }))
      return { id, completion }
    },
  }
  let work
  let dispatcher
  const open = () => {
    dispatcher?.shutdown()
    work?.shutdown()
    work = createWorkItems({ directory: path.join(directory, 'work'), getTeam: team.load,
      getHosts: () => hosts, events: () => dispatcher?.schedule() })
    const execution = createTeamExecution({ codex, team, work, workspace, onAvailable: () => dispatcher?.schedule() })
    dispatcher = createWorkDispatcher({ work, launchWork: execution.launchWork, dispatchBlock: execution.dispatchBlock })
    dispatcher.schedule()
    return { work, execution }
  }
  context.after(async () => {
    dispatcher?.shutdown()
    work?.shutdown()
    await fs.rm(directory, { recursive: true, force: true })
  })
  const savePlan = (execution, requestId, tasks) => execution.delegateFromChat({
    ...scope, sourceSessionId: 'planning-chat', requestId, dispatch: false,
    plan: { title: '渲染审计和修复', tasks },
  })
  return { ...open(), open, scope, calls, savePlan }
}

function auditAndFix(reviewRequired = false) {
  return [
    { id: 'audit', title: '审计渲染瓶颈', description: '查证瓶颈。', agentId: 'auditor',
      acceptance: '记录瓶颈与证据。', dependencies: [], readOnly: true, reviewRequired },
    { id: 'fix', title: '修复已确认的问题', description: '按审计结果修复。', agentId: 'original-worker',
      acceptance: '复测并记录结果。', dependencies: ['audit'] },
  ]
}

test('a saved draft plan uses edited agents and dispatches the successor after acceptance', async (context) => {
  for (const reviewRequired of [false, true]) {
    await context.test(reviewRequired ? 'manual acceptance' : 'automatic acceptance', async (caseContext) => {
      const initial = await fixture(caseContext)
      const requestId = 'draft-render-plan'
      const { items: [audit, fix] } = initial.savePlan(initial.execution, requestId, auditAndFix(reviewRequired))
      assert.equal(audit.planRequest.id, requestId)
      const { executionScope, ...oldPlanRequest } = audit.planRequest
      initial.work.save({ id: audit.id, planRequest: oldPlanRequest }, true)
      initial.work.save({ id: fix.id, assignee: { kind: 'agent', id: 'updated-worker' } })
      const unrelated = initial.work.save({ ...initial.scope, title: '与本组无关的草稿', status: 'backlog' })

      const { work, execution } = initial.open()
      await tick()
      assert.equal(initial.calls.length, 0)
      assert.equal(work.get(audit.id).dispatchRequestedAt, undefined)
      assert.equal(work.get(fix.id).dispatchRequestedAt, undefined)

      const input = { workspaceId: initial.scope.workspaceId, requestId }
      const result = await execution.executeWorkPlan(input)
      assert.equal(result.title, '渲染审计和修复')
      assert.deepEqual(result.queued.map(({ id }) => id).sort(), [audit.id, fix.id].sort())
      const queuedFix = work.get(fix.id)
      assert.deepEqual(queuedFix.dependencies, [audit.id])
      assert.deepEqual(queuedFix.assignee, { kind: 'agent', id: 'updated-worker' })
      assert.ok(queuedFix.dispatchRequestedAt)
      assert.equal((await execution.executeWorkPlan(input)).queued.length, 0)
      assert.equal(work.get(fix.id).dispatchRequestedAt, queuedFix.dispatchRequestedAt)

      await tick()
      assert.equal(initial.calls.length, 1)
      assert.equal(work.get(audit.id).status, 'running')
      assert.equal(work.get(fix.id).status, 'queued')
      assert.match(work.get(fix.id).queueReason, /等待前置任务完成/)
      assert.equal((await execution.executeWorkPlan(input)).queued.length, 0)

      await initial.calls[0].complete('已核实的渲染瓶颈。', audit.acceptance)
      await tick()
      if (reviewRequired) {
        assert.equal(work.get(audit.id).status, 'review')
        assert.equal(initial.calls.length, 1)
        assert.equal(work.get(fix.id).status, 'queued')
        assert.equal((await execution.executeWorkPlan(input)).queued.length, 0)
        work.save({ id: audit.id, status: 'done' })
        await tick()
      }
      assert.equal(work.get(audit.id).status, 'done')
      assert.equal(work.get(fix.id).status, 'running')
      assert.equal(initial.calls.length, 2)
      assert.match(initial.calls[1].options.instructions, /Role instructions: updated-worker/)
      assert.doesNotMatch(initial.calls[1].options.instructions, /original-worker/)
      assert.match(initial.calls[1].options.prompt, /前置任务交付[\s\S]*已核实的渲染瓶颈/)
      await initial.calls[1].complete('修复完成并复测。', fix.acceptance)
      await tick()
      assert.equal(work.get(fix.id).status, 'done')
      assert.equal((await execution.executeWorkPlan(input)).queued.length, 0)
      assert.equal(initial.calls.length, 2)
      assert.equal(work.get(unrelated.id).dispatchRequestedAt, undefined)
    })
  }
})

test('an invalid edited assignment leaves the whole draft plan unqueued', async (context) => {
  const { work, execution, scope, calls, savePlan } = await fixture(context)
  const requestId = 'invalid-assignment'
  const { items } = savePlan(execution, requestId, auditAndFix())
  work.save({ id: items[1].id, assignee: { kind: 'agent', id: 'remote-worker' } })
  await assert.rejects(async () => execution.executeWorkPlan({ workspaceId: scope.workspaceId, requestId }), /主机|环境/)
  await tick()
  for (const item of items) {
    assert.equal(work.get(item.id).status, 'backlog')
    assert.equal(work.get(item.id).dispatchRequestedAt, undefined)
  }
  assert.equal(calls.length, 0)
})

test('the plan preview shows persisted owners and dependencies and commits reassignment with dispatch', async (context) => {
  const { work, execution, scope, calls, savePlan } = await fixture(context)
  const input = { workspaceId: scope.workspaceId, requestId: 'preview-render-plan' }
  const { items: [audit, fix] } = savePlan(execution, input.requestId, auditAndFix(true))
  const readFiles = () => Promise.all([audit, fix].map(({ id }) => fs.readFile(work.filename(id), 'utf8')))
  const before = await readFiles()
  const preview = await execution.previewWorkPlan(input)
  assert.equal(preview.title, '渲染审计和修复')
  assert.equal(preview.requestId, input.requestId)
  assert.ok(preview.revision)
  const [auditRow, fixRow] = preview.items
  assert.equal(auditRow.id, audit.id)
  assert.equal(fixRow.id, fix.id)
  assert.deepEqual(auditRow.assignee, { kind: 'agent', id: 'auditor' })
  assert.deepEqual(fixRow.assignee, { kind: 'agent', id: 'original-worker' })
  assert.equal(fixRow.assigneeName, 'original-worker')
  assert.ok(auditRow.canQueue && fixRow.canQueue)
  assert.deepEqual(auditRow.prerequisites, [])
  assert.deepEqual(fixRow.prerequisites, [{ id: audit.id, number: audit.number, title: audit.title, status: 'backlog', taskCode: audit.taskCode }])
  assert.ok(fixRow.assignees.some(({ kind, id, name }) => kind === 'agent' && id === 'updated-worker' && name === 'updated-worker'))
  assert.ok(!fixRow.assignees.some(({ id }) => id === 'remote-worker'))
  assert.deepEqual(await readFiles(), before, 'opening a preview must leave both task files untouched')
  await tick()
  assert.equal(calls.length, 0)

  const assignee = { kind: 'agent', id: 'updated-worker' }
  const settings = { model: 'fixture-review-model', effort: 'high' }
  const result = await execution.executeWorkPlan({
    ...input, revision: preview.revision, assignments: [{ id: fix.id, assignee }],
    executionSettings: [{ id: fix.id, settings }],
  })
  assert.deepEqual(result.queued.map(({ id }) => id), [audit.id, fix.id])
  assert.deepEqual(work.get(fix.id).assignee, assignee)
  assert.deepEqual(work.get(fix.id).executionSettings, settings)
  assert.deepEqual(work.get(fix.id).dependencies, [audit.id])
  await tick()
  assert.equal(work.get(fix.id).status, 'queued')
  assert.equal(calls.length, 1)
  await calls[0].complete('已核实的渲染瓶颈。', audit.acceptance)
  await tick()
  assert.equal(work.get(audit.id).status, 'review')
  assert.equal(work.get(fix.id).status, 'queued')
  assert.equal(calls.length, 1)
  const active = await execution.previewWorkPlan(input)
  assert.ok(active.items.every(({ canQueue }) => !canQueue))
  work.save({ id: audit.id, status: 'done' })
  await tick()
  assert.equal(work.get(fix.id).status, 'running')
  assert.equal(calls[1].options.model, settings.model)
  assert.equal(calls[1].options.effort, settings.effort)
  assert.match(calls[1].options.instructions, /Role instructions: updated-worker/)
  assert.match(calls[1].options.prompt, /前置任务交付[\s\S]*已核实的渲染瓶颈/)
  const [handoff] = work.get(fix.id).attempts.at(-1).prerequisiteBriefings
  assert.equal(handoff.id, audit.id)
  assert.match(handoff.briefing, /已核实的渲染瓶颈/)
  assert.ok(calls[1].options.prompt.includes(handoff.briefing))
  assert.equal(handoff.session.id, 'session-run-1')
  await calls[1].complete('修复完成并复测。', fix.acceptance)
  await tick()
  assert.equal(work.get(fix.id).status, 'done')
})

test('plan dependency edits are checked as a group and survive pause and reopen', async context => {
  const { work, execution, open, scope, calls, savePlan } = await fixture(context)
  const input = { workspaceId: scope.workspaceId, requestId: 'edited-plan' }
  const { items: [audit, fix] } = savePlan(execution, input.requestId, auditAndFix(true))
  const { revision } = execution.previewWorkPlan(input)
  assert.throws(() => execution.executeWorkPlan({ ...input, revision, dependencies: [{ id: audit.id, dependencies: [fix.id] }] }), /循环/)
  assert.equal(work.get(audit.id).dispatchRequestedAt, undefined)
  execution.executeWorkPlan({ ...input, revision, dependencies: [
    { id: audit.id, dependencies: [fix.id] }, { id: fix.id, dependencies: [] },
  ], sessionModes: [{ id: fix.id, mode: 'fresh' }] })
  assert.deepEqual(work.get(audit.id).dependencies, [fix.id])
  assert.equal(work.get(fix.id).dependencies, undefined)
  await tick()
  assert.equal(calls.length, 1)
  assert.equal(work.get(fix.id).status, 'running')
  const paused = execution.setWorkPlanPaused({ ...input, paused: true })
  assert.equal(paused.started, 1)
  assert.equal(paused.waiting, 1)
  assert.equal(paused.paused, true)
  assert.equal(work.get(fix.id).status, 'running')
  await calls[0].complete('修复完成。', fix.acceptance)
  await tick()
  work.save({ id: fix.id, status: 'done' })
  const restored = open()
  await tick()
  assert.equal(calls.length, 1, 'the paused successor stays queued after restart')
  restored.execution.setWorkPlanPaused({ ...input, paused: false })
  await tick()
  assert.equal(restored.work.get(audit.id).status, 'running')
  assert.equal(calls.length, 2)
})

test('verification is scoped to the delivered attempt and specific return items flow to the same session', async context => {
  const { work, execution, scope, calls, savePlan } = await fixture(context)
  const input = { workspaceId: scope.workspaceId, requestId: 'acceptance-return-plan' }
  const { items: [audit] } = savePlan(execution, input.requestId, auditAndFix(true))
  execution.executeWorkPlan(input)
  await tick()
  await calls[0].complete('初次结果。', audit.acceptance)
  await tick()
  const [check] = work.reviewChecks(audit.id)
  assert.equal(check.verified, false)
  assert.throws(() => work.setWorkAcceptanceCheck({ id: audit.id, workspaceId: scope.workspaceId,
    criterionId: check.id, verified: true, runId: 'wrong-run' }), /交付版本已变化/)
  work.setWorkAcceptanceCheck({ id: audit.id, workspaceId: scope.workspaceId, criterionId: check.id, verified: true, runId: check.runId })
  assert.equal(work.reviewChecks(audit.id)[0].verified, true)
  assert.equal(work.get(audit.id).status, 'review')
  work.discuss({ id: audit.id, workspaceId: scope.workspaceId, entryId: 'review-return', action: 'changes_requested',
    body: '需要补充复测环境。', remainingChecks: [check.id] })
  await tick()
  assert.equal(calls[1].options.sessionId, 'session-run-1')
  assert.match(calls[1].options.prompt, /最新退回意见[\s\S]*需要补充复测环境[\s\S]*记录瓶颈与证据[\s\S]*Confirmed in the test delivery/)
  assert.equal(work.reviewChecks(audit.id)[0].verified, false)
})

test('a stale preview or invalid owner never applies partial work-plan changes', async (context) => {
  const { work, execution, scope, calls, savePlan } = await fixture(context)
  const input = { workspaceId: scope.workspaceId, requestId: 'invalid-preview-plan' }
  const { items: [audit, fix] } = savePlan(execution, input.requestId, auditAndFix())
  const { items: [outside] } = savePlan(execution, 'unrelated-plan', auditAndFix().slice(0, 1)
    .map((draft) => ({ ...draft, title: '另一份计划的独立审计' })))
  const preview = await execution.previewWorkPlan(input)
  const updatedOwner = { kind: 'agent', id: 'updated-worker' }
  work.save({ id: audit.id, assignee: updatedOwner })
  const before = [audit, fix, outside].map(({ id }) => structuredClone(work.get(id)))

  await assert.rejects(async () => execution.executeWorkPlan({
    ...input, revision: preview.revision, assignments: [{ id: fix.id, assignee: updatedOwner }],
  }), /刷新|变化|变更|过期|更新/)

  const refreshed = await execution.previewWorkPlan(input)
  assert.notEqual(refreshed.revision, preview.revision)
  await assert.rejects(async () => execution.executeWorkPlan({
    ...input, revision: refreshed.revision,
    assignments: [
      { id: audit.id, assignee: { kind: 'agent', id: 'auditor' } },
      { id: fix.id, assignee: { kind: 'agent', id: 'remote-worker' } },
    ],
  }), /Agent|负责人|主机|环境/)
  await assert.rejects(async () => execution.executeWorkPlan({
    ...input, revision: refreshed.revision, assignments: [{ id: outside.id, assignee: updatedOwner }],
  }), /计划|范围|任务/)
  await assert.rejects(async () => execution.executeWorkPlan({
    ...input, revision: refreshed.revision,
    executionSettings: [{ id: audit.id, settings: { model: 'fixture-review-model' } }, { id: fix.id, settings: { effort: 9 } }],
  }), /模型配置无效/)
  await tick()
  assert.deepEqual([audit, fix, outside].map(({ id }) => work.get(id)), before)
  assert.equal(calls.length, 0)
})

test('the persisted plan receipt includes reused cards but excludes external prerequisites', async (context) => {
  const initial = await fixture(context)
  const outside = initial.work.save({ ...initial.scope, title: '独立输入', status: 'backlog' })
  const audit = initial.work.save({ ...initial.scope, title: '已有审计卡', status: 'backlog',
    dependencies: [outside.id], assignee: { kind: 'agent', id: 'auditor' } })
  const requestId = 'saved-reuse-receipt'
  const [, fixDraft] = auditAndFix()
  const { items: [, fix] } = initial.savePlan(initial.execution, requestId, [
    { id: 'audit', existingCardId: audit.id, dependencies: [] },
    fixDraft,
  ])
  const { execution, work } = initial.open()
  const input = { workspaceId: initial.scope.workspaceId, requestId }
  await assert.rejects(async () => execution.executeWorkPlan({ ...input, workspaceId: 'other-workspace' }), /计划|工作区/)
  const result = await execution.executeWorkPlan(input)
  assert.deepEqual(result.queued.map(({ id }) => id).sort(), [audit.id, fix.id].sort())
  await tick()
  assert.deepEqual(work.get(audit.id).dependencies, [outside.id])
  assert.deepEqual(work.get(fix.id).dependencies, [audit.id])
  assert.equal(work.get(outside.id).dispatchRequestedAt, undefined)
  assert.equal(initial.calls.length, 0)
})

test('a legacy receipt containing only reused cards runs within its project after reopening', async (context) => {
  const initial = await fixture(context, { project: true })
  const first = initial.work.save({ ...initial.scope, title: '既有审计', status: 'backlog' })
  const second = initial.work.save({ ...initial.scope, title: '既有修复', status: 'backlog', dependencies: [first.id] })
  const requestId = 'legacy-reused-only'
  const plan = initial.savePlan(initial.execution, requestId, [
    { id: 'audit', existingCardId: first.id, dependencies: [] },
    { id: 'fix', existingCardId: second.id, dependencies: [] },
  ])
  assert.deepEqual(plan.items.map(({ planRequest }) => planRequest), [undefined, undefined])
  const [{ executionScope, ...legacyReceipt }] = initial.work.get(first.id).reuseReceipts
  initial.work.save({ id: first.id, reuseReceipts: [legacyReceipt] }, true)

  const { work, execution } = initial.open()
  const result = await execution.executeWorkPlan({ workspaceId: initial.scope.workspaceId, requestId })
  assert.deepEqual(result.queued.map(({ id }) => id).sort(), [first.id, second.id].sort())
  assert.deepEqual(work.get(second.id).dependencies, [first.id])
})
