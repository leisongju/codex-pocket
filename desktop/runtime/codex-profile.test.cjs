'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCodexRuntime } = require('./codex.cjs');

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
