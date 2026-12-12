'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCodexRuntime } = require('./codex.cjs');
const { describeItem } = require('./codex-presentation.cjs');
const { readRolloutProfile } = require('./codex-thread-profile.cjs');

test('unavailable SSH history falls back to a read-only native read and identifies missing threads', async (context) => {
  const seen = [];
  const runtime = createCodexRuntime({ connect: async (host) => {
    assert.equal(host, 'fixture');
    return {
      mode: 'shared',
      async request(method, params) {
        seen.push([method, params]);
        if (params.threadId === 'offline-thread') throw new Error('SSH connection closed');
        if (method === 'thread/items/list') {
          throw Object.assign(new Error('thread not loaded: ' + params.threadId), { code: -32600 });
        }
        assert.equal(method, 'thread/read');
        if (params.threadId === 'missing-thread') {
          throw Object.assign(new Error('thread not loaded: ' + params.threadId), { code: -32600 });
        }
        return { thread: { id: params.threadId, cwd: '/project', status: { type: 'idle' }, turns: [] } };
      },
      close() {},
    };
  } });
  context.after(() => runtime.shutdown());

  await assert.rejects(runtime.readThread({ host: 'fixture', id: 'missing-thread' }),
    /\[POCKET_THREAD_UNAVAILABLE\].*thread not loaded/);
  assert.ok(seen.some(([method, params]) => method === 'thread/read' && params.includeTurns));
  await assert.rejects(runtime.readThread({ host: 'fixture', id: 'offline-thread' }), /^Error: SSH connection closed$/);
  const fallback = await runtime.readThread({ host: 'fixture', id: 'existing-thread' });
  assert.equal(fallback.thread.id, 'existing-thread');
  assert.deepEqual(fallback.messages, []);
});

test('timed history items retain their clocks and use native whole-turn elapsed time', async (context) => {
  const id = 'timed-history';
  const events = [];
  let notify;
  const connection = {
    mode: 'shared',
    async request(method, params) {
      if (method === 'thread/read') return { thread: { id, status: { type: 'active' } } };
      if (method === 'thread/items/list') return { data: [
        { turnId: 'active-turn', startedAtMs: 1300_000,
          item: { type: 'plan', id: 'next-plan', text: 'Next plan' } },
        { turnId: 'finished-turn', startedAtMs: 1200_000, completedAtMs: 1202_000,
          item: { type: 'agentMessage', id: 'reply', text: 'Finished', phase: 'final_answer' } },
        { turnId: 'finished-turn', startedAtMs: 1000_000, item: { type: 'userMessage', id: 'prompt', content: [] } },
      ] };
      assert.equal(method, 'thread/turns/list');
      assert.equal(params.itemsView, 'notLoaded');
      return { data: [
        { id: 'active-turn', status: 'inProgress', startedAt: 1300 },
        { id: 'finished-turn', status: 'completed', startedAt: 1000, completedAt: 1203, durationMs: 202_917 },
      ] };
    },
    close() {},
  };
  const runtime = createCodexRuntime({ onEvent: (event) => events.push(event),
    connect: async (_host, listener) => { notify = listener; return connection; } });
  context.after(() => runtime.shutdown());
  const snapshot = await runtime.readThread({ id });
  const [, reply, plan] = snapshot.messages;
  assert.equal(reply.completedAt, 1202_000);
  assert.equal(reply.turnStartedAt, 1000_000);
  assert.equal(reply.turnCompletedAt, 1203_000);
  assert.equal(reply.turnDurationMs, 202_917);
  assert.equal(snapshot.thread.activeTurnId, 'active-turn');
  assert.equal(plan.turnStartedAt, 1300_000);
  assert.equal(plan.turnCompletedAt, null);

  notify({ method: 'turn/completed', params: { threadId: id,
    turn: { id: 'active-turn', status: 'completed', completedAt: 1305, durationMs: 4985 } } }, connection);
  assert.deepEqual(events.at(-1), { type: 'sessionChanged', method: 'turn/completed', sessionId: id, host: null,
    turnId: 'active-turn', turnStartedAt: null, turnCompletedAt: 1305_000, turnDurationMs: 4985,
    params: { status: 'completed' } });
});

test('concurrent history reads share requests and refresh turn timings at completion', async (context) => {
  const id = 'history-polling';
  const calls = new Map();
  let notify;
  let finished = false;
  const connection = {
    mode: 'shared',
    async request(method) {
      calls.set(method, (calls.get(method) ?? 0) + 1);
      if (method === 'thread/read') return { thread: { id, status: { type: finished ? 'idle' : 'active' } } };
      if (method === 'thread/items/list') {
        await new Promise(setImmediate);
        return { data: [{ turnId: 'native-turn', item: { id: 'native-message', type: 'agentMessage', text: finished ? 'Final' : 'Working' } }] };
      }
      assert.equal(method, 'thread/turns/list');
      return { data: [{ id: 'native-turn', status: finished ? 'completed' : 'inProgress', startedAt: 1000,
        ...(finished ? { completedAt: 1005, durationMs: 4900 } : {}) }] };
    },
    close() {},
  };
  const runtime = createCodexRuntime({ connect: async (_host, listener) => { notify = listener; return connection; } });
  context.after(() => runtime.shutdown());
  const opening = await Promise.all(Array.from({ length: 6 }, () => runtime.readThread({ id })));
  assert.equal(opening.every(page => page.messages[0].turnStartedAt === 1_000_000), true);
  assert.equal(calls.get('thread/read'), 1);
  assert.equal(calls.get('thread/items/list'), 1);
  assert.equal(calls.get('thread/turns/list'), 1);
  await runtime.readThread({ id });
  assert.equal(calls.get('thread/items/list'), 2);
  assert.equal(calls.get('thread/turns/list'), 1);

  finished = true;
  notify({ method: 'turn/completed', params: { threadId: id, turn: {
    id: 'native-turn', status: 'completed', completedAt: 1005, durationMs: 4900,
  } } }, connection);
  const settled = await runtime.readThread({ id });
  assert.equal(settled.messages[0].text, 'Final');
  assert.equal(settled.messages[0].turnCompletedAt, 1_005_000);
  assert.equal(settled.messages[0].turnDurationMs, 4900);
  assert.equal(settled.thread.activeTurnId, null);
  assert.equal(calls.get('thread/turns/list'), 2);
});

test('a history refresh triggered by a Codex event bypasses an older in-flight page', async (context) => {
  const id = 'refresh-history';
  let notify;
  let begin;
  let release;
  const begun = new Promise(resolve => { begin = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  let reads = 0;
  const connection = {
    mode: 'shared',
    async request(method) {
      if (method === 'thread/read') return { thread: { id } };
      assert.equal(method, 'thread/items/list');
      const text = ++reads === 1 ? 'Old page' : 'New page';
      if (reads === 1) { begin(); await blocked; }
      return { data: [{ item: { id: 'message', type: 'agentMessage', text } }] };
    },
    close() {},
  };
  const runtime = createCodexRuntime({ connect: async (_host, listener) => { notify = listener; return connection; } });
  context.after(() => { release(); runtime.shutdown(); });
  const oldPage = runtime.readThread({ id });
  await begun;
  notify({ method: 'thread/status/changed', params: { threadId: id, status: { type: 'idle' } } }, connection);
  assert.equal((await runtime.readThread({ id })).messages[0].text, 'New page');
  release();
  assert.equal((await oldPage).messages[0].text, 'Old page');
  assert.equal(reads, 2);
});

test('concurrent callers share the native model catalog without reusing a completed snapshot', async (context) => {
  let refreshes = 0;
  let requests = 0;
  const runtime = createCodexRuntime({ connect: async () => ({
    mode: 'shared',
    async request(method, params) {
      assert.equal(method, 'model/list');
      requests++;
      await new Promise(setImmediate);
      if (params.cursor) return { data: [{ model: 'next-model' }] };
      return { data: [{ model: 'revision-' + ++refreshes }, { model: 'hidden', hidden: true }], nextCursor: 'next' };
    },
    close() {},
  }) });
  context.after(() => runtime.shutdown());
  const first = await Promise.all(Array.from({ length: 4 }, () => runtime.listModels()));
  assert.deepEqual(first.map(models => models.map(model => model.model)), Array(4).fill(['revision-1', 'next-model']));
  assert.equal(requests, 2);
  for (let i = 0; i < 12; i++) assert.deepEqual(await runtime.listModels({ allowCached: true }), first[0]);
  assert.equal(requests, 2, 'rapid tab switches can reuse the same connection catalog');
  assert.deepEqual((await runtime.listModels()).map(model => model.model), ['revision-2', 'next-model']);
  assert.equal(requests, 4);
  assert.equal((await runtime.listModels({ host: 'other', allowCached: true }))[0].model, 'revision-3');
});

test('native completion preserves the observed start and exposes duration even without a final item', async (context) => {
  const id = 'timed-run';
  let notify;
  let acknowledge;
  const acknowledged = new Promise((resolve) => { acknowledge = resolve; });
  const turn = { id: 'timed-turn', status: 'inProgress', startedAt: 1000 };
  const connection = {
    mode: 'shared',
    async request(method) {
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { id, status: { type: 'idle' } } };
      assert.equal(method, 'turn/start');
      return { turn };
    },
    close() {},
  };
  const runtime = createCodexRuntime({
    connect: async (_host, listener) => { notify = listener; return connection; },
    onEvent: (event) => { if (event.type === 'status' && event.status === 'running' && event.turnId) acknowledge(event); },
  });
  context.after(() => runtime.shutdown());
  const run = runtime.startRun({ sessionId: id, prompt: 'Run fixture' });
  assert.equal((await acknowledged).turnStartedAt, 1000_000);
  assert.equal(runtime.activeRuns()[0].turnId, turn.id);
  notify({ method: 'turn/completed', params: { threadId: id,
    turn: { id: turn.id, status: 'interrupted', completedAt: 1003, durationMs: 2950,
      items: [{ id: 'progress', type: 'agentMessage', phase: 'commentary', text: 'Running fixture' }] } } }, connection);
  const result = await run.completion;
  assert.equal(result.status, 'canceled');
  assert.equal(result.itemId, 'progress');
  assert.equal(result.phase, 'commentary');
  assert.equal(result.turnStartedAt, 1000_000);
  assert.equal(result.turnCompletedAt, 1003_000);
  assert.equal(result.turnDurationMs, 2950);
});

test('activities retain native command and agent metadata for short timeline summaries', () => {
  const command = describeItem({ id: 'command', type: 'commandExecution', command: 'fixture raw command', aggregatedOutput: 'fixture output',
    commandActions: [{ type: 'search', path: 'src', query: 'summary', command: 'fixture search' },
      { type: 'read', name: 'app.js', path: 'src/app.js' }, { type: 'unknown', command: 'unclassified' }] });
  assert.deepEqual(command.commandActions, [
    { type: 'search' }, { type: 'read' }, { type: 'unknown' },
  ]);
  assert.equal(command.text, 'fixture raw command');
  assert.equal(command.detail, 'fixture output');
  const agent = describeItem({ id: 'agent', type: 'subAgentActivity', agentThreadId: 'child', agentPath: '/main/Mira', kind: 'completed' });
  assert.equal(agent.agentAction, 'completed');
  assert.equal(agent.status, 'completed');
  assert.equal(agent.nativeAgents[0].name, 'Mira');
  const handoff = describeItem({ id: 'handoff', type: 'collabAgentToolCall', tool: 'sendMessage',
    receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } }, prompt: 'Raw private instruction' });
  assert.equal(handoff.agentAction, 'sendMessage');
  assert.equal(handoff.nativeAgents[0].status, 'running');
  assert.doesNotMatch(handoff.text, /Raw private instruction/);
});

test('native planning defaults to YOLO and only named resumption updates instructions', async (context) => {
  const reads = [];
  let notify;
  const host = 'fixture';
  const cwd = '/project';
  const thread = (id) => ({ id, cwd, status: { type: 'idle' } });
  const connection = {
    mode: 'shared',
    async request(method, params) {
      reads.push({ method, params });
      if (method === 'thread/start') return { thread: thread('plan-thread') };
      if (method === 'thread/read' || method === 'thread/resume') return { thread: thread(params.threadId) };
      if (method === 'turn/start') {
        const turn = { id: 'turn-' + params.threadId, status: 'inProgress', items: [] };
        setImmediate(() => {
          notify({ method: 'turn/started', params: { threadId: params.threadId, turn } }, connection);
          notify({ method: 'turn/completed', params: { threadId: params.threadId, turn: { ...turn, status: 'completed' } } }, connection);
        });
        return { turn };
      }
      assert.fail('Unexpected method ' + method);
    },
    close() {},
  };
  const runtime = createCodexRuntime({ connect: async (_host, listener) => { notify = listener; return connection; } });
  context.after(() => runtime.shutdown());
  const outputSchema = { type: 'object', required: ['title'], properties: { title: { type: 'string' } }, additionalProperties: false };
  await runtime.startRun({ host, cwd, prompt: 'Make a plan', planning: true, instructions: 'Planning role.', outputSchema }).completion;
  await runtime.startRun({ host, cwd, prompt: 'Continue', sessionId: 'named-thread', instructions: 'Updated role.' }).completion;
  await runtime.startRun({ host, cwd, prompt: 'Only audit', sessionId: 'ordinary-thread', readOnly: true }).completion;
  const start = reads.find(({ method }) => method === 'thread/start').params;
  assert.equal(start.sandbox, 'danger-full-access');
  assert.equal(start.approvalPolicy, 'never');
  assert.equal(start.developerInstructions, 'Planning role.');
  assert.deepEqual(reads.find(({ method }) => method === 'turn/start').params.outputSchema, outputSchema);
  assert.deepEqual(reads.filter(({ method }) => method === 'thread/resume').map(({ params }) => params), [
    { threadId: 'named-thread', excludeTurns: true, approvalPolicy: 'never', sandbox: 'danger-full-access', developerInstructions: 'Updated role.' },
    { threadId: 'ordinary-thread', excludeTurns: true, approvalPolicy: 'never', sandbox: 'danger-full-access' },
  ]);
});

test('offline preflight is distinct from an unknown submission acknowledgement', async (context) => {
  const host = 'fixture';
  const id = 'native-thread';
  const offline = createCodexRuntime({ connect: async () => { throw new Error('SSH connection timed out'); } });
  context.after(() => offline.shutdown());
  const failed = await offline.startRun({ host, cwd: '/remote/project', prompt: 'Fixture' }).completion;
  assert.equal(failed.code, 'POCKET_OFFLINE_BEFORE_SUBMISSION');
  assert.equal(failed.connectionLost, undefined);

  const submitted = createCodexRuntime({ connect: async () => ({
    mode: 'shared',
    async request(method, params) {
      if (method === 'thread/start') {
        assert.equal(params.developerInstructions, 'Follow this role.');
        return { thread: { id, cwd: '/remote/project' } };
      }
      if (method === 'turn/start') {
        assert.ok(params.clientUserMessageId);
        assert.deepEqual(params.input.at(-1), { type: 'skill', name: 'test', path: '/remote/project/SKILL.md' });
        throw new Error('Codex request timed out: turn/start');
      }
      assert.fail('Unexpected method ' + method);
    },
    close() {},
  }) });
  context.after(() => submitted.shutdown());
  const unknown = await submitted.startRun({ host, cwd: '/remote/project', prompt: 'Fixture', instructions: 'Follow this role.',
    skills: [{ name: 'test', path: '/remote/project/SKILL.md' }] }).completion;
  assert.equal(unknown.status, 'failed');
  assert.equal(unknown.code, undefined);
  assert.equal(unknown.connectionLost, true);
  assert.equal(unknown.sessionId, id);
});

test('editing queued input preserves Skills and the confirmed backup until the draft is saved', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-queue-edit-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const args = { id: 'fixture-thread', host: 'fixture', queuedSubmissionId: 'queued-one' };
  const skill = { name: 'fixtures', path: '/fixture/SKILL.md' };
  const entry = { id: args.queuedSubmissionId, clientUserMessageId: 'message-one',
    input: [{ type: 'text', text: 'Edit safely', text_elements: [] }, { type: 'skill', ...skill }] };
  let native = [entry];
  let deleted = 0;
  const runtime = createCodexRuntime({ getConfig: () => ({ queueRecoveryDirectory: directory }), connect: async () => ({
    mode: 'shared',
    async request(method) {
      if (method === 'thread/queue/list') return { data: native };
      if (method === 'thread/items/list') return { data: [] };
      if (method === 'thread/queue/delete') { deleted++; native = []; return { deleted: true }; }
      assert.fail('Unexpected method ' + method);
    },
    close() {},
  }) });
  context.after(() => runtime.shutdown());
  const result = await runtime.editQueued(args);
  assert.deepEqual(result, { status: 'edited', editId: entry.id, text: 'Edit safely', images: [], skills: [skill] });
  const held = (await runtime.listQueue(args)).items[0];
  assert.equal(held.editable, true);
  assert.equal(held.uncertain, true);
  assert.deepEqual(await runtime.editQueued({ ...args, queuedSubmissionId: held.id }), result);
  assert.equal(deleted, 1);
  assert.equal(await runtime.ackQueuedEdit({ ...args, editId: result.editId }), true);
  assert.deepEqual((await runtime.listQueue(args)).items, []);
});

test('a task message with a lost receipt stays in recovery until its native message ID is observed', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-send-receipt-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const id = 'receipt-fixture';
  const sessionId = 'fixture-thread';
  const host = 'fixture';
  let accepted = false;
  const runtime = createCodexRuntime({ getConfig: () => ({ queueRecoveryDirectory: directory }), connect: async () => ({
    mode: 'shared',
    async request(method) {
      if (method === 'thread/queue/list') return { data: [] };
      if (method === 'thread/items/list') return { data: accepted ? [{ item: { type: 'userMessage', clientUserMessageId: id } }] : [] };
      assert.fail('Must not resubmit: ' + method);
    },
    close() {},
  }) });
  context.after(() => runtime.shutdown());
  assert(await runtime.retainUnconfirmedTurn({ id, sessionId, host, prompt: 'Receipt test' }));
  const pending = (await runtime.listQueue({ id: sessionId, host })).items;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, 'held:' + id);
  assert.equal(pending[0].uncertain, true);
  accepted = true;
  assert.deepEqual((await runtime.listQueue({ id: sessionId, host })).items, []);
  accepted = false;
  assert.deepEqual((await runtime.listQueue({ id: sessionId, host })).items, []);
});

test('rollout token accounting uses the full exact turn and omits truncated turns', () => {
  const event = (type, payload) => JSON.stringify({ type: 'event_msg', payload: { type, ...payload } });
  const token = (total, last) => event('token_count', { info: {
    total_token_usage: { total_tokens: total, input_tokens: total - 5 },
    last_token_usage: { total_tokens: last, input_tokens: last - 2 },
  } });
  const result = readRolloutProfile(Buffer.from([
    token(40, 8), event('task_complete', { turn_id: 'truncated' }),
    event('task_started', { turn_id: 'tracked' }), token(48, 8), token(61, 13), event('task_complete', { turn_id: 'tracked' }),
  ].join('\n')));
  assert.deepEqual(result.turnUsages.get('tracked'), { totalTokens: 21, inputTokens: 19 });
  assert.equal(result.turnUsages.has('truncated'), false);
});

test('rollout recovers a literal board plan only from the completed requested turn', () => {
  const event = (type, turn_id) => JSON.stringify({ type: 'event_msg', payload: { type, turn_id } });
  const call = (input) => JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input } });
  const plan = { tasks: [{ title: '验收', description: '结果: "对照"' }] };
  const literal = call('text(await tools.pocket_delegate_work({action:"create", plan:' + JSON.stringify(plan) + '}))');
  const read = (...rows) => readRolloutProfile(Buffer.from(rows.join('\n')), 'requested').planningPlan;
  const start = event('task_started', 'requested');
  const end = event('task_complete', 'requested');
  assert.deepEqual(read(start, literal, end, event('task_started', 'other'), literal, event('task_complete', 'other')), plan);
  assert.equal(read(literal, end), undefined);
  assert.equal(read(start, end, event('task_started', 'other'), literal, event('task_complete', 'other')), undefined);
  assert.equal(read(start, literal, event('turn_aborted', 'requested')), undefined);
  assert.equal(read(start, call('text(await tools.pocket_delegate_work({action:"create", plan:{tasks:[buildCard()]}}))'), end), undefined);
});

test('native profile uses rollout history on opening, then live units and settings', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-thread-profile-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sessions = path.join(directory, 'sessions');
  const filename = path.join(sessions, 'migrated-history.jsonl');
  await fs.mkdir(sessions);
  const row = (type, payload) => JSON.stringify({ type, payload, timestamp: '2026-12-02T10:00:00Z' });
  await fs.writeFile(filename, [
    row('event_msg', { type: 'task_started', turn_id: 'earlier', started_at: 1000 }),
    row('turn_context', { turn_id: 'earlier', model: 'stored-model', effort: 'medium' }),
    row('event_msg', { type: 'token_count', info: { last_token_usage: { total_tokens: 20 }, model_context_window: 250 } }),
    row('event_msg', { type: 'task_complete', turn_id: 'earlier', started_at: 1000, completed_at: 1010, duration_ms: 9955 }),
  ].join('\n') + '\n');

  const id = 'session-test';
  const events = [];
  let profileReads = 0;
  let notify;
  const thread = { id, cwd: directory, path: filename, updatedAt: 1000, status: { type: 'idle' }, model: 'stored-model' };
  const connection = {
    mode: 'shared',
    info: { codexHome: directory },
    async request(method, params) {
      if (method === 'thread/read') return { thread };
      if (method === 'thread/items/list') return { data: [
        { item: { id: 'message', type: 'agentMessage', text: 'Test' }, turnId: 'earlier' },
      ] };
      if (method === 'thread/turns/list') return { data: [] };
      if (method === 'thread/settings/update') {
        assert.deepEqual(params, { threadId: id, model: 'native-model', effort: 'high', serviceTier: 'fast' });
        notify({
          method: 'thread/settings/updated',
          params: { threadId: id, threadSettings: { model: 'native-model', effort: 'high', serviceTier: 'fast' } },
        }, connection);
        return {};
      }
      throw new Error('Unexpected native method: ' + method);
    },
    close() {},
  };
  const runtime = createCodexRuntime({
    onEvent: (event) => events.push(event),
    getConfig: () => { profileReads++; return {}; },
    connect: async (_host, listener) => { notify = listener; return connection; },
  });
  context.after(() => runtime.shutdown());

  const cached = await runtime.readThread({ id, cursor: 'older' });
  assert.equal(cached.thread.contextUsage, null);
  assert.equal(profileReads, 0);
  const opened = await runtime.readThread({ id });
  assert.deepEqual(opened.thread.contextUsage, { used: 20, capacity: 250 });
  assert.equal(opened.thread.effort, 'medium');
  assert.equal(opened.thread.tier, null);
  assert.equal(opened.messages[0].turnStartedAt, 1_000_000);
  assert.equal(opened.messages[0].turnCompletedAt, 1_010_000);
  assert.equal(opened.messages[0].turnDurationMs, 9955);
  assert.equal(profileReads, 1);
  assert.deepEqual((await runtime.readThread({ id })).thread.contextUsage, opened.thread.contextUsage);
  assert.equal(profileReads, 1);

  notify({ method: 'thread/tokenUsage/updated', params: { threadId: id, turnId: 'next',
    tokenUsage: { total: { totalTokens: 2000 }, last: { totalTokens: 30 }, modelContextWindow: 300 } } }, connection);
  assert.deepEqual(events.at(-1).contextUsage, { used: 30, capacity: 300 });
  assert.deepEqual((await runtime.readThread({ id })).thread.contextUsage, { used: 30, capacity: 300 });
  const settings = await runtime.updateThreadSettings({ id, model: 'native-model', effort: 'high', tier: 'fast' });
  assert.deepEqual(settings, { model: 'native-model', effort: 'high', tier: 'fast' });
  assert.deepEqual(events.at(-1).settings, settings);
  thread.status = { type: 'active' };
  await assert.rejects(runtime.updateThreadSettings({ id, effort: 'low' }), /current Codex turn finishes/);
});

test('an active transcript opens before rollout metadata and receives the profile separately', { timeout: 3000 }, async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-deferred-history-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sessions = path.join(directory, 'sessions');
  const filename = path.join(sessions, 'thread.jsonl');
  await fs.mkdir(sessions);
  await fs.writeFile(filename, JSON.stringify({ type: 'turn_context', payload: { turn_id: 'active', model: 'from-rollout' } }) + '\n');
  const thread = { id: 'chat', cwd: directory, path: filename, updatedAt: 1000, status: { type: 'active' } };
  const connection = {
    mode: 'shared', info: { codexHome: directory },
    async request(method) {
      if (method === 'thread/read') return { thread };
      if (method === 'thread/items/list') return { data: [{ turnId: 'active', item: { id: 'message', type: 'agentMessage', text: 'Already visible' } }] };
      if (method === 'thread/turns/list') return { data: [{ id: 'active', status: 'inProgress', startedAt: 1000 }] };
      throw new Error('Unexpected native method: ' + method);
    },
    close() {},
  };
  let finishConfig;
  const configuration = new Promise(resolve => { finishConfig = resolve; });
  let publishProfile;
  const profileUpdate = new Promise(resolve => { publishProfile = resolve; });
  const runtime = createCodexRuntime({ connect: async () => connection, getConfig: () => configuration, onEvent: publishProfile });
  context.after(() => { finishConfig({}); runtime.shutdown(); });
  const page = await runtime.readThread({ id: thread.id, deferProfile: true });
  assert.equal(page.messages[0].text, 'Already visible');
  assert.equal(page.thread.activeTurnId, 'active');
  assert.equal(page.thread.model, null);
  finishConfig({});
  const event = await profileUpdate;
  assert.equal(event.method, 'thread/history-profile/updated');
  assert.equal(event.sessionId, thread.id);
  assert.equal(event.settings.model, 'from-rollout');
});

test('settings for a running chat apply to the expected turn and retain future defaults if unsupported', async (context) => {
  const calls = [];
  let updateStatus = 'applied';
  const connection = {
    mode: 'shared',
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/read') return { thread: { id: 'chat', status: { type: 'active' } } };
      if (method === 'thread/settings/update') return {};
      if (method === 'turn/settings/update') {
        if (!updateStatus) throw new Error('Method not found');
        return { status: updateStatus };
      }
      throw new Error('Unexpected native method: ' + method);
    },
    close() {},
  };
  const runtime = createCodexRuntime({ connect: async () => connection });
  context.after(() => runtime.shutdown());
  const args = { id: 'chat', expectedTurnId: 'original-turn', model: 'chosen-model', effort: 'high', tier: 'default' };
  assert.equal((await runtime.updateThreadSettings(args)).activeTurnUpdate, 'applied');
  assert.deepEqual(calls.at(-2).params, { threadId: 'chat', model: 'chosen-model', effort: 'high', serviceTier: 'default' });
  assert.deepEqual(calls.at(-1).params, { threadId: 'chat', turnId: 'original-turn', model: 'chosen-model', effort: 'high', serviceTier: null });
  updateStatus = 'targetUnavailable';
  assert.equal((await runtime.updateThreadSettings(args)).activeTurnUpdate, 'unavailable');
  updateStatus = undefined;
  const result = await runtime.updateThreadSettings({ ...args, effort: 'low' });
  assert.equal(result.activeTurnUpdate, 'futureOnly');
  assert.equal(result.effort, 'low');
});

test('active queue promotion holds the exact original input if steering acknowledgement is lost', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-promote-queue-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const host = 'fixture';
  const id = 'session-test';
  const queuedSubmissionId = 'native-queue';
  const entry = {
    id: queuedSubmissionId, clientUserMessageId: 'native-message',
    input: [{ type: 'text', text: 'Keep original request' }, { type: 'localImage', path: '/tmp/example.png' }],
  };
  const args = { id, host, queuedSubmissionId };
  let pending = true;
  let accepted = false;
  let steals = 0;
  let attempts = 0;
  const config = { queueRecoveryDirectory: directory };
  const open = () => createCodexRuntime({
    getConfig: () => config,
    connect: async () => ({
      mode: 'shared',
      async request(method, params) {
        if (method === 'thread/read') return { thread: { id, status: { type: 'active' } } };
        if (method === 'thread/queue/list') return { data: pending ? [entry] : [] };
        if (method === 'thread/turns/list') return { data: [{ id: 'turn-1', status: 'inProgress' }] };
        if (method === 'thread/queue/delete') {
          steals++;
          assert.equal(params.queuedSubmissionId, queuedSubmissionId);
          pending = false;
          return { deleted: true };
        }
        if (method === 'turn/steer') {
          attempts++;
          assert.deepEqual(params, { threadId: id, expectedTurnId: 'turn-1',
            input: entry.input, clientUserMessageId: entry.clientUserMessageId });
          throw new Error('SSH disconnected before acknowledgement.');
        }
        if (method === 'thread/items/list') return { data: accepted ? [
          { item: { type: 'userMessage', clientId: entry.clientUserMessageId } },
        ] : [] };
        throw new Error('Unexpected Codex method: ' + method);
      },
      close() {},
    }),
  });
  const runtime = open();
  context.after(() => runtime.shutdown());
  await assert.rejects(runtime.promoteQueued({ ...args, expectedTurnId: 'some-other-turn' }), /仍在队列/);
  assert.equal(steals, 0);
  assert.equal((await runtime.promoteQueued({ ...args, expectedTurnId: 'turn-1' })).status, 'uncertain');
  assert.equal(steals, 1);
  assert.equal(attempts, 1);
  runtime.shutdown();
  const reopened = open();
  context.after(() => reopened.shutdown());
  assert.deepEqual((await reopened.listQueue(args)).items, [{
    id: 'held:native-queue', text: 'Keep original request', attachmentCount: 1, uncertain: true,
  }]);
  await assert.rejects(reopened.promoteQueued({ ...args, queuedSubmissionId: 'held:native-queue' }), /避免重复/);
  assert.equal(attempts, 1);
  accepted = true;
  assert.deepEqual((await reopened.listQueue(args)).items, []);
});

test('idle refresh checks the native thread header without downloading history or turn timings', async context => {
  const calls = [];
  const runtime = createCodexRuntime({ connect: async host => ({
    mode: 'shared',
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'idle' }, updatedAt: 1234, cwd: '/repo' } };
      if (method === 'thread/items/list') return { data: [], nextCursor: null };
      throw new Error(method);
    },
    close() {},
  }) });
  context.after(() => runtime.shutdown());
  const args = { id: 'session', host: 'ssh' };
  const { thread } = await runtime.readThread(args);
  calls.length = 0;
  assert.deepEqual(await runtime.readThreadHeader(args), thread);
  assert.deepEqual(calls, [{ method: 'thread/read', params: { threadId: 'session', includeTurns: false } }]);
});

test('SSH profiles preserve usage, timings and requested plans without transferring chat contents', {
  skip: process.platform !== 'darwin',
}, async (context) => {
  const { execFile } = require('node:child_process');
  const exec = require('node:util').promisify(execFile);
  const transport = require('./codex-transport.cjs');
  const { lookupRolloutProfile } = require('./codex-thread-profile.cjs');
  const root = await fs.mkdtemp(path.join(tmpdir(), 'pocket-profile-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const filename = path.join(root, "sessions", "example's turn.jsonl");
  await fs.mkdir(path.dirname(filename));
  const turn_id = 'requested';
  const plan = { tasks: [{ title: '测试', description: '文件' }] };
  const raw = Buffer.from([
    { type: 'turn_context', payload: { model: 'outside-tail' } },
    { type: 'response_item', payload: { text: 'ignored'.repeat(310000) } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id, started_at: 1775000001 } },
    { type: 'turn_context', payload: { model: 'fixture', effort: 'high' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec',
      input: 'text(await tools.pocket_delegate_work({action:"create", plan:' + JSON.stringify(plan) + '}))' } },
    { type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: 148 }, last_token_usage: { total_tokens: 45 } } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id, duration_ms: 8000 } },
  ].map(row => JSON.stringify(row)).join('\n'));
  await fs.writeFile(filename, raw);
  const read = transport.readRemoteRolloutTail;
  let wire;
  const run = async (host, script, argv, options) => {
    assert.equal(options.sshConfigPath, '/fixture');
    wire = (await exec('/bin/sh', ['-c', script, host, ...argv], options)).stdout;
    return wire;
  };
  context.mock.method(transport, 'readRemoteRolloutTail', args => read({ ...args, run }));
  const options = { host: 'example', thread: { path: filename }, codexHome: root, config: { sshConfigPath: '/fixture' } };
  for (const planningTurnId of [undefined, turn_id]) {
    const result = await lookupRolloutProfile({ ...options, planningTurnId });
    assert.deepEqual(result, readRolloutProfile(raw.subarray(-2097152), planningTurnId));
    assert.deepEqual(result.planningPlan, planningTurnId ? plan : undefined);
    assert.ok(wire.length < 2048);
  }
  const fallback = { ...options, filename, run, limit: 100 };
  assert.deepEqual(await read(fallback), raw.subarray(-100));
  const outside = path.join(root, 'outside.jsonl');
  await fs.rename(filename, outside);
  await fs.symlink(outside, filename);
  await assert.rejects(read(fallback));
  await assert.rejects(read({ ...fallback, run: () => require('node:zlib').gzipSync(Buffer.alloc(101)) }));
});
