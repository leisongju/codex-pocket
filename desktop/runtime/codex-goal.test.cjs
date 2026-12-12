'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createCodexRuntime } = require('./codex.cjs');

test('goal budgets preserve omitted values and support explicitly clearing the limit', async (context) => {
  const calls = [];
  const thread = { id: 'goal-thread', name: 'Existing goal', cwd: '/fixture', status: { type: 'idle' } };
  const runtime = createCodexRuntime({
    connect: async () => ({
      mode: 'shared',
      close() {},
      request: async (method, params) => {
        calls.push({ method, params });
        if (method === 'thread/start' || method === 'thread/read') return { thread };
        if (method === 'thread/goal/set') return { goal: params };
        assert.fail('Unexpected method: ' + method);
      },
    }),
  });
  context.after(() => runtime.shutdown());

  const target = { host: 'fixture', id: thread.id };
  await assert.rejects(runtime.startGoal({ host: target.host, cwd: thread.cwd, objective: 'Finish a task', tokenBudget: 0 }), /positive whole number/);
  assert.equal(calls.length, 0);
  await runtime.startGoal({ host: target.host, cwd: thread.cwd, objective: 'Finish a task', tokenBudget: 5000 });
  await runtime.setGoal({ ...target, objective: 'Finish and verify the task' });
  await runtime.setGoal({ ...target, tokenBudget: null });

  const mutations = calls.filter(call => call.method === 'thread/goal/set').map(call => call.params);
  assert.deepEqual(mutations, [
    { threadId: thread.id, origin: 'user', objective: 'Finish a task', status: 'active', tokenBudget: 5000 },
    { threadId: thread.id, origin: 'user', objective: 'Finish and verify the task' },
    { threadId: thread.id, origin: 'user', tokenBudget: null },
  ]);
});

test('pausing or clearing an unloaded goal does not resume the thread', async (context) => {
  const calls = [];
  const thread = { id: 'saved-thread', cwd: '/fixture', status: { type: 'notLoaded' } };
  const runtime = createCodexRuntime({
    connect: async () => ({
      mode: 'shared',
      close() {},
      request: async (method, params) => {
        calls.push(method);
        if (method === 'thread/read' || method === 'thread/resume') return { thread };
        if (method === 'thread/goal/set') return { goal: params };
        if (method === 'thread/goal/clear') return { cleared: true };
        assert.fail('Unexpected method: ' + method);
      },
    }),
  });
  context.after(() => runtime.shutdown());

  const target = { host: 'fixture', id: thread.id };
  await runtime.setGoal({ ...target, status: 'paused' });
  await runtime.clearGoal(target);
  assert.deepEqual(calls, ['thread/read', 'thread/goal/set', 'thread/read', 'thread/goal/clear']);

  await runtime.setGoal({ ...target, status: 'active' });
  assert.deepEqual(calls.slice(-3), ['thread/read', 'thread/resume', 'thread/goal/set']);
});
