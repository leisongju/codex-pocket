'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCodexRuntime } = require('./codex.cjs');

const request = { id: 'test-thread', expectedTurnId: 'turn-1', queuedSubmissionId: 'submission-1' };

function runtimeFixture({ afterStop, active = 'turn-1', head = ['submission-1', 'submission-2'], afterTurnRead, failStart = false, beforeReorder } = {}) {
  const mutations = [];
  const runtime = createCodexRuntime({
    connect: async () => ({
      mode: 'shared',
      async request(method, params) {
        if (method === 'thread/read') return { thread: { id: request.id, status: { type: active ? 'active' : 'idle' } } };
        if (method === 'thread/queue/list') return { data: head.slice(0, params.limit).map((id) => ({ id })), nextCursor: null };
        if (method === 'thread/turns/list') {
          afterTurnRead?.(head);
          return { data: active ? [{ id: active, status: 'inProgress' }] : [] };
        }
        mutations.push([method, params]);
        if (method === 'thread/queue/reorder') {
          await beforeReorder?.();
          head.splice(0, head.length, ...params.queuedSubmissionIds);
          return {};
        }
        if (method === 'thread/queue/add') {
          head.push('new-submission');
          return { queuedSubmission: { id: 'new-submission' } };
        }
        if (method === 'turn/interrupt') {
          active = undefined;
          await afterStop?.(head, (next) => { active = next; });
          return {};
        }
        if (method === 'thread/queue/start') {
          if (failStart) throw new Error('Disconnected while starting the queued submission.');
          head.shift();
          return { turn: { id: 'turn-2' } };
        }
        throw new Error('Unexpected method: ' + method);
      },
      close() {},
    }),
  });
  return { runtime, mutations };
}

test('queue interruption starts only the confirmed submission after the confirmed turn ends', async (t) => {
  const { runtime, mutations } = runtimeFixture();
  t.after(() => runtime.shutdown());
  assert.deepEqual(await runtime.interruptAndStartQueued(request), { status: 'started', turnId: 'turn-2' });
  assert.deepEqual(mutations, [
    ['turn/interrupt', { threadId: 'test-thread', turnId: 'turn-1' }],
    ['thread/queue/start', { threadId: 'test-thread', queuedSubmissionId: 'submission-1' }],
  ]);
});

test('stale turn or head from another window causes no mutation', async (t) => {
  const cases = [
    { settings: { active: 'turn-next' }, reason: /轮次已变化/ },
    { settings: { head: ['submission-2'] }, reason: /队首消息已变化/ },
    { settings: { afterTurnRead: (head) => head.shift() }, reason: /队首消息已变化/ },
  ];
  for (const { settings, reason } of cases) {
    const { runtime, mutations } = runtimeFixture(settings);
    t.after(() => runtime.shutdown());
    await assert.rejects(runtime.interruptAndStartQueued(request), reason);
    assert.deepEqual(mutations, []);
  }
});

test('daemon consumption and uncertain submissions are never re-sent', async (t) => {
  const alreadyConsumed = runtimeFixture({ afterStop: (head) => head.shift() });
  const uncertain = runtimeFixture({ failStart: true });
  const activeLater = runtimeFixture({ afterStop: (_head, setActive) => setActive('turn-unrelated') });
  for (const { runtime } of [alreadyConsumed, uncertain, activeLater]) t.after(() => runtime.shutdown());

  assert.equal((await alreadyConsumed.runtime.interruptAndStartQueued(request)).status, 'left');
  assert.deepEqual(alreadyConsumed.mutations.map(([method]) => method), ['turn/interrupt']);
  assert.equal((await uncertain.runtime.interruptAndStartQueued(request)).status, 'uncertain');
  assert.deepEqual(uncertain.mutations.map(([method]) => method), ['turn/interrupt', 'thread/queue/start']);
  assert.equal((await activeLater.runtime.interruptAndStartQueued(request)).status, 'queued');
  assert.deepEqual(activeLater.mutations.map(([method]) => method), ['turn/interrupt']);
});

test('parallel window operations cannot mutate the same queue while confirming its head', async (t) => {
  let release;
  let markStopped;
  const stopped = new Promise((resolve) => { markStopped = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  const { runtime } = runtimeFixture({ afterStop: () => { markStopped(); return hold; } });
  t.after(() => runtime.shutdown());
  const first = runtime.interruptAndStartQueued(request);
  await stopped;
  await assert.rejects(runtime.interruptAndStartQueued(request), /正在处理/);
  await assert.rejects(runtime.deleteQueued(request), /正在处理/);
  await assert.rejects(runtime.promoteQueued(request), /正在处理/);
  release();
  assert.equal((await first).status, 'started');
});

test('native reorder preserves queue identities and rejects stale and competing mutations', async (t) => {
  let release;
  let markReordering;
  const reordering = new Promise((resolve) => { markReordering = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  const head = ['submission-1', 'submission-2', 'submission-3'];
  const { runtime, mutations } = runtimeFixture({ head, beforeReorder: () => { markReordering(); return hold; } });
  t.after(() => runtime.shutdown());
  const expectedSubmissionIds = [...head];
  const queuedSubmissionIds = ['submission-3', 'submission-1', 'submission-2'];
  const reorder = { id: request.id, expectedSubmissionIds, queuedSubmissionIds };

  await assert.rejects(runtime.reorderQueued({ ...reorder, expectedSubmissionIds: [...queuedSubmissionIds] }), /排队顺序已变化/);
  assert.deepEqual(mutations, []);
  const move = runtime.reorderQueued(reorder);
  await reordering;
  try {
    await assert.rejects(runtime.deleteQueued(request), /正在处理/);
    await assert.rejects(runtime.promoteQueued(request), /正在处理/);
    await assert.rejects(runtime.interruptAndStartQueued(request), /正在处理/);
  } finally {
    release();
  }
  await move;
  assert.deepEqual(head, queuedSubmissionIds);
  assert.deepEqual(mutations, [['thread/queue/reorder', { threadId: request.id, queuedSubmissionIds }]]);
});

test('sending to an idle conversation keeps existing queued messages ahead of a new submission', async (t) => {
  const queued = runtimeFixture({ active: null });
  const empty = runtimeFixture({ active: null, head: [] });
  for (const { runtime } of [queued, empty]) t.after(() => runtime.shutdown());
  const send = { id: request.id, prompt: 'next message' };
  assert.equal((await queued.runtime.enqueueTurn(send)).status, 'queued');
  assert.deepEqual(queued.mutations.map(([method]) => method), ['thread/queue/add']);
  assert.equal((await empty.runtime.enqueueTurn(send)).status, 'started');
  assert.deepEqual(empty.mutations.map(([method]) => method), ['thread/queue/add', 'thread/queue/start']);
});
