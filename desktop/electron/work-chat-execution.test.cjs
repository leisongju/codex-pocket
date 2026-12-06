'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCodexRuntime } = require('../runtime/codex.cjs');
const { createTeamExecution } = require('./team-execution.cjs');
const { createWorkItems } = require('./work-items.cjs');

async function fixture(context) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pocket-task-chat-'));
  const local = { id: 'local', cwd: directory };
  const remote = { id: 'remote', alias: 'qa', cwd: '/project' };
  const project = { id: 'project', workspaceId: 'personal', hostId: local.id, directory,
    stageHandoffs: { running: { instructions: 'Follow the acceptance brief.' } } };
  const hosts = [local, remote];
  const state = { workspaces: [{ id: 'personal', taskPrefix: 'CP' }], projects: [project],
    agents: [], squads: [], members: [], runs: [] };
  const team = { load: () => state };
  const work = createWorkItems({ directory, getTeam: team.load, getHosts: () => hosts, events: () => {} });
  context.after(async () => { work.shutdown(); await fs.rm(directory, { recursive: true, force: true }); });
  const makeExecution = (codex) => createTeamExecution({ codex, work, team, workspace: { load: () => ({ hosts }) } });
  const createCard = (extra = {}) => {
    const task = work.save({ workspaceId: 'personal', title: 'Review render output', hostId: local.id, projectId: project.id, ...extra });
    return work.save({ id: task.id, status: 'review', runId: 'original-' + task.id, sessionId: 'worker-thread', sessionHostId: local.id,
      attempts: [{ id: 'original-' + task.id, status: 'succeeded', hostId: local.id, sessionId: 'worker-thread',
        turnId: 'first-' + task.id, directory, prompt: 'Previous prompt', startedAt: 1 }], ...extra }, true);
  };
  return { directory, work, project, makeExecution, createCard };
}

test('a read-only task keeps its sandbox on direct follow-up and blocks unscoped queue or Goal execution', async (context) => {
  const { createCard, makeExecution } = await fixture(context);
  const task = createCard({ readOnly: true });
  const chat = makeExecution({}).chatWork;
  const input = { id: task.sessionId, prompt: 'Check the result.' };
  const scope = { workspaceId: 'personal', executionWorkId: task.id };
  assert.throws(() => chat.prepare({ ...input, mode: 'queue' }, scope), /只读沙箱/);
  const direct = chat.prepare(input, scope, { direct: true });
  assert.equal(direct.readOnly, true);
  direct.release();
  assert.throws(() => chat.requireGoalAllowed({ id: task.sessionId, objective: 'Repeat the audit.' }), /只读沙箱/);
  assert.throws(() => chat.requireGoalAllowed({ id: task.sessionId, status: 'active' }), /只读沙箱/);
  assert.doesNotThrow(() => chat.requireGoalAllowed({ id: task.sessionId, status: 'paused' }));
  assert.doesNotThrow(() => chat.requireGoalAllowed({ id: 'some-other-chat', status: 'active' }));
});

test('tracking starts at native acceptance, ties an exact prompt to the current session, and returns for review', async (context) => {
  const { directory, work, makeExecution, createCard } = await fixture(context);
  const task = createCard({ reviewRequired: true, sourceSessionId: 'planner-thread' });
  let execution;
  let notify;
  let attempt = 0;
  function publish(method, params, threadId = 'worker-thread') {
    notify({ method, params: { threadId, ...params } }, connection);
  }
  const connection = {
    mode: 'shared',
    async request(method, params) {
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { id: params.threadId, cwd: directory, status: { type: 'idle' } } };
      assert.equal(method, 'turn/start');
      assert.equal(work.get(task.id).status, 'review');
      assert.equal(params.input[0].text, '  Refine the render audit.\nKeep the prior context.  ');
      if (attempt++ === 0) {
        publish('turn/started', { turn: { id: 'other-client', status: 'inProgress' } });
        publish('turn/completed', { turn: { id: 'other-client', status: 'completed' } });
        throw new Error('Another client started first.');
      }
      const turn = { id: 'follow-up-turn', status: 'inProgress' };
      // Exercise a fast native turn finishing before the turn/start response.
      publish('turn/started', { turn });
      publish('turn/completed', { turn: { ...turn, status: 'completed',
        items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Updated audit.' }] } });
      assert.equal(work.get(task.id).status, 'review');
      return { turn };
    },
    close() {},
  };
  const codex = createCodexRuntime({ connect: async (_host, listener) => { notify = listener; return connection; },
    onExternalTurnCompleted: (event) => execution.chatWork.completedTurn(event) });
  context.after(() => codex.shutdown());
  execution = makeExecution(codex);
  const input = { sessionId: 'worker-thread', prompt: '  Refine the render audit.\nKeep the prior context.  ' };
  const scope = { workspaceId: 'personal', executionWorkId: task.id };
  assert.throws(() => execution.chatWork.prepare({ ...input, sessionId: 'planner-thread' }, scope), /绑定已变化/);
  assert.throws(() => execution.chatWork.prepare({ ...input, host: 'qa' }, scope), /绑定已变化/);
  assert.throws(() => execution.chatWork.prepare(input, { ...scope, workspaceId: 'unrelated' }), /绑定已变化/);
  assert.equal(execution.chatWork.prepare(input, { workspaceId: 'personal' }), undefined);
  const rejected = execution.chatWork.prepare(input, scope);
  assert.equal(execution.chatWork.reservations()[0].workId, task.id);
  const denied = codex.startRun({ ...input, trackWorkTurn: true }, rejected.onRun);
  assert.equal((await denied.completion).status, 'failed');
  rejected.release();
  assert.deepEqual(execution.chatWork.reservations(), []);
  assert.equal(work.get(task.id).attempts.length, 1);

  const states = [];
  const linked = execution.chatWork.prepare(input, scope);
  const accepted = codex.startRun({ ...input, trackWorkTurn: true }, (event) => {
    linked.onRun(event);
    if (event.turnAccepted) states.push(work.get(task.id).status);
  });
  assert.equal((await accepted.completion).output, 'Updated audit.');
  assert.deepEqual(states, ['running', 'review']);
  const current = work.get(task.id);
  const last = current.attempts.at(-1);
  assert.equal(current.sessionId, task.sessionId);
  assert.equal(last.sessionId, task.sessionId);
  assert.equal(last.turnId, 'follow-up-turn');
  assert.equal(last.source, 'chat-follow-up');
  assert.equal(last.prompt, input.prompt);
  assert.equal(last.status, 'succeeded');
});

test('direct task continuation uses native acceptance evidence and releases dependent cards only after a matching report', async (context) => {
  const { directory, work, makeExecution, createCard } = await fixture(context);
  const acceptance = 'Verify the render checksum.';
  const { acceptanceCriteria } = require('./work-acceptance.cjs');
  const [criterion] = acceptanceCriteria(acceptance);
  const task = createCard({ acceptance, planRequest: { separateWorkers: true } });
  const dependent = work.enqueue({ workspaceId: 'personal', title: 'Use verified render', hostId: 'local', dependencies: [task.id] });
  const checks = [
    { criterion: 'Render exists', criterionId: criterion.id, evidence: 'File present', evidenceRef: 'ls render.png', passed: true },
    { criterion: acceptance, criterionId: criterion.id, evidence: 'Render hash matches', evidenceRef: 'shasum -a 256 render.png', passed: true },
  ];
  let notify;
  let toolReply;
  const connection = { mode: 'shared', async request(method, params) {
    const thread = { id: params.threadId, cwd: directory, status: { type: 'idle' } };
    if (method === 'thread/read' || method === 'thread/resume') return { thread };
    assert.equal(method, 'turn/start');
    assert.equal(params.input[0].text, 'Re-check the render after the change.');
    assert.equal(params.outputSchema, undefined);
    assert.ok(params.additionalContext['codex-pocket-work-board'].value.includes(criterion.id));
    assert.doesNotMatch(params.additionalContext['codex-pocket-work-board'].value, /\[\[codex-pocket-delegation:/);
    const check = checks.shift();
    const turn = { id: 'verify-' + checks.length, status: 'inProgress',
      items: [{ type: 'userMessage', clientId: params.clientUserMessageId }] };
    notify({ method: 'turn/started', params: { threadId: thread.id, turn } }, connection);
    const receipt = new Promise(resolve => { toolReply = resolve; });
    notify({ id: 80, method: 'item/tool/call', params: { threadId: thread.id, turnId: turn.id, callId: 'submit-' + turn.id,
      tool: 'pocket_delegate_work', arguments: { action: 'submit_report',
        report: { outcome: 'completed', summary: 'New render audit', checks: [check], deliverables: [] } } } }, connection);
    assert.equal((await receipt).result.success, checks.length === 0);
    const output = '## Render audit\n\nThe render was checked.';
    notify({ method: 'turn/completed', params: { threadId: thread.id, turn: { ...turn, status: 'completed',
      items: [{ id: 'report-' + turn.id, type: 'agentMessage', phase: 'final_answer', text: output }] } } }, connection);
    return { turn };
  }, send(value) { toolReply(value); }, close() {} };
  const codex = createCodexRuntime({ connect: async (_host, listener) => { notify = listener; return connection; } });
  context.after(() => codex.shutdown());
  let execution = makeExecution(codex);
  const input = { sessionId: task.sessionId, prompt: 'Re-check the render after the change.' };
  const scope = { workspaceId: 'personal', executionWorkId: task.id };
  assert.equal(execution.chatWork.prepare(input, { workspaceId: 'personal' }, { direct: true }), undefined);
  for (const outcome of ['review', 'done']) {
    const linked = execution.chatWork.prepare(input, scope, { direct: true });
    const workDelegation = { schema: { type: 'object' }, fallback: false, instructions: linked.reportInstructions,
      handle(request, event) { return linked.submitReport(request.report, event); } };
    const run = codex.startRun({ ...input, workDelegation, trackWorkTurn: true }, linked.onRun);
    const final = await run.completion;
    assert.equal(final.status, 'succeeded');
    assert.equal(final.output, '## Render audit\n\nThe render was checked.');
    const latest = work.get(task.id);
    assert.equal(latest.status, outcome);
    assert.equal(!!execution.dispatchBlock(dependent), outcome !== 'done');
    const attempt = latest.attempts.at(-1);
    assert.equal(attempt.acceptanceAtStart, acceptance);
    assert.equal(attempt.reportChannel, 'tool');
    assert.deepEqual(attempt.acceptanceCriteria, [criterion]);
    assert.equal(attempt.report?.checks[0].criterionId, outcome === 'done' ? criterion.id : undefined);
  }

  execution = makeExecution({ async inspectExecution() { return { status: 'succeeded', turnId: 'queued-prose', output: 'A queue-only response.' }; } });
  const before = work.get(task.id).summary;
  const linked = execution.chatWork.prepare({ ...input, mode: 'queue' }, scope);
  assert.equal(linked.submitReport, undefined);
  linked.onQueue({ id: 'queued-message' });
  execution = makeExecution({ async inspectExecution() { return { status: 'succeeded', turnId: 'queued-prose', output: 'A queue-only response.' }; } });
  await execution.chatWork.refresh();
  const after = work.get(task.id);
  assert.equal(after.status, 'review');
  assert.equal(after.summary, before);
  assert.equal(after.attempts.at(-1).summary, 'A queue-only response.');
  assert.equal(after.attempts.at(-1).structuredReport, false);
});

test('queue tracks only its exact message, recovers after recreation, and protects shared and manually moved cards', async (context) => {
  const { directory, work, makeExecution, createCard } = await fixture(context);
  const task = createCard({ reviewRequired: true });
  const other = createCard();
  const input = { id: 'worker-thread', prompt: 'Check the next change.' };
  const scope = { workspaceId: 'personal', executionWorkId: task.id };
  const expected = { id: 'worker-thread', host: undefined, turnId: undefined, executionId: 'message-one' };
  const codex = { async inspectExecution(args) {
    assert.deepEqual(args, expected);
    return { status: 'succeeded', turnId: 'queued-turn', cwd: directory, output: 'Verified.' };
  } };
  let execution = makeExecution(codex);
  assert.equal(execution.chatWork.prepare(input, { workspaceId: 'personal' }), undefined);
  work.save({ id: other.id, status: 'running', runId: 'other-run' }, true);
  assert.throws(() => execution.chatWork.prepare(input, scope), /正在执行另一张任务卡/);
  work.save({ id: other.id, status: 'done' }, true);
  const first = execution.chatWork.prepare(input, scope);
  first.onQueue({ id: 'message-one', cwd: directory });
  first.onQueue({ id: 'message-one', submissionId: 'submission-one' });
  assert.equal(execution.chatWork.reservations()[0].workId, task.id);
  execution.chatWork.acceptedUser({ id: 'different-message', sessionId: input.id, turnId: 'wrong-turn' });
  assert.equal(work.get(task.id).pendingChatTurns.length, 1);
  assert.equal(work.get(task.id).status, 'review');
  execution = makeExecution(codex);
  await execution.chatWork.refresh();
  const afterQueue = work.get(task.id);
  assert.deepEqual(execution.chatWork.reservations(), []);
  assert.equal(afterQueue.attempts.length, 2);
  assert.equal(afterQueue.attempts.at(-1).prompt, input.prompt);
  assert.equal(afterQueue.attempts.at(-1).turnId, 'queued-turn');
  assert.equal(afterQueue.status, 'review');
  assert.equal(work.get(other.id).attempts.length, 1);

  const removed = execution.chatWork.prepare(input, scope);
  removed.onQueue({ id: 'message-two' });
  removed.onQueue({ id: 'message-two', submissionId: 'submission-two' });
  execution.chatWork.discardedSubmission({ id: 'submission-two', sessionId: input.id });
  execution.chatWork.acceptedUser({ id: 'message-two', sessionId: input.id, turnId: 'removed-turn' });
  assert.equal(work.get(task.id).attempts.length, 2);

  const late = execution.chatWork.prepare(input, scope);
  late.onQueue({ id: 'message-three' });
  work.save({ id: task.id, status: 'done' });
  execution.chatWork.acceptedUser({ id: 'message-three', sessionId: input.id, turnId: 'late-turn' });
  const final = work.get(task.id);
  assert.equal(final.status, 'done');
  assert.equal(final.pendingChatTurns.length, 0);
  assert.equal(final.attempts.length, 2);
});

test('a task follow-up reserves project capacity and ordinary chat cannot steer or replace the delivery', async (context) => {
  const { work, project, makeExecution, createCard } = await fixture(context)
  project.maxConcurrent = 1
  const task = createCard({ summary: 'Accepted delivery' })
  const other = work.save({ workspaceId: 'personal', projectId: project.id, title: 'Parallel task' })
  const input = { id: task.sessionId, prompt: 'How long did the original execution take?' }
  const discussion = { workspaceId: 'personal', hostId: 'local' }
  const continuation = { ...discussion, executionWorkId: task.id }
  const execution = makeExecution({})
  work.save({ id: other.id, status: 'running', runId: 'parallel', sessionId: 'parallel-chat', sessionHostId: 'local' }, true)
  assert.equal(execution.chatWork.prepare(input, discussion), undefined)
  assert.equal(work.get(task.id).summary, 'Accepted delivery')
  assert.equal(work.get(task.id).attempts.length, 1)
  assert.throws(() => execution.chatWork.prepare(input, continuation), /项目的并发名额/)
  assert.throws(() => execution.chatWork.prepare({ id: 'parallel-chat', mode: 'steer' }, discussion), /普通聊天请在下一轮发送/)
  assert.throws(() => execution.chatWork.prepare({ ...input, mode: 'steer', expectedTurnId: 'other' }, continuation), /使用排队/)

  work.save({ id: other.id, status: 'queued', runId: undefined }, true)
  const reserved = execution.chatWork.prepare(input, continuation)
  assert.match(execution.dispatchBlock(work.get(other.id)), /项目的并发名额/)
  reserved.onQueue({ id: 'task-revision' })
  assert.match(execution.dispatchBlock(work.get(other.id)), /项目的并发名额/)
  execution.chatWork.acceptedUser({ id: 'task-revision', sessionId: task.sessionId, turnId: 'revision-turn' })
  assert.equal(work.get(task.id).status, 'running')
  assert.equal(work.get(task.id).attempts.at(-1).turnId, 'revision-turn')
  assert.deepEqual(execution.chatWork.reservations(), [])
})

test('preview follows the running handoff without writing and an idle card can replay a successful prompt', async (context) => {
  const { directory, work, project, makeExecution, createCard } = await fixture(context);
  const draft = work.save({ workspaceId: 'personal', projectId: project.id, title: 'Review render', status: 'backlog' });
  let sent;
  const execution = makeExecution({ startRun(options) {
    sent = options;
    return { id: 'replayed-id', completion: Promise.resolve({ status: 'succeeded', sessionId: options.sessionId }) };
  } });
  const before = await fs.readFile(work.filename(draft.id), 'utf8');
  const preview = execution.previewWork({ id: draft.id, dispatchToRunning: true });
  assert.match(preview.prompt, /Follow the acceptance brief/);
  assert.equal(await fs.readFile(work.filename(draft.id), 'utf8'), before);
  assert.equal(work.get(draft.id).status, 'backlog');
  assert.equal(work.get(draft.id).dispatchRequestedAt, undefined);

  const task = createCard();
  const old = task.attempts[0];
  execution.retryAttempt({ id: task.id, attemptId: old.id });
  await execution.launchWork(task.id).completion;
  assert.equal(sent.prompt, old.prompt);
  assert.equal(sent.sessionId, old.sessionId);
  assert.equal(sent.cwd, directory);
});
