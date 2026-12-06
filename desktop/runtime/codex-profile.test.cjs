'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCodexRuntime } = require('./codex.cjs');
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

test('native planning requests a read-only structured response and only named resumption updates instructions', async (context) => {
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
  await runtime.startRun({ host, cwd, prompt: 'Continue', sessionId: 'ordinary-thread' }).completion;
  const start = reads.find(({ method }) => method === 'thread/start').params;
  assert.equal(start.sandbox, 'read-only');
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
    row('event_msg', { type: 'task_complete', turn_id: 'earlier', started_at: 1000, completed_at: 1010 }),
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
