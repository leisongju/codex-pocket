'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createChatShutdown } = require('./chat-shutdown.cjs');

test('quit drains pending sends before MCP, including a second quit request', async () => {
  const send = Promise.withResolvers();
  const mcp = Promise.withResolvers();
  const quit = Promise.withResolvers();
  const events = [];
  const guard = createChatShutdown({ activeRuns: () => [{ turnId: 'accepted' }],
    drainMcp() { events.push('mcp'); return mcp.promise; },
    quit() { events.push('quit'); quit.resolve(); } });
  const event = { preventDefault() { events.push('wait'); } };
  const pending = guard.submit(() => send.promise);
  assert.equal(guard.beforeQuit(event), false);
  assert.equal(guard.beforeQuit(event), false);
  assert.deepEqual(events, ['wait', 'wait']);
  await assert.rejects(guard.submit(() => assert.fail()), /正在退出/);
  send.resolve('receipt');
  assert.equal(await pending, 'receipt');
  mcp.resolve();
  await quit.promise;
  assert.deepEqual(events, ['wait', 'wait', 'mcp', 'quit']);
  assert.equal(guard.beforeQuit(event), true);
});

test('an unacknowledged turn cannot block exit indefinitely', { timeout: 2_000 }, async () => {
  const quit = Promise.withResolvers();
  const guard = createChatShutdown({ activeRuns: () => [{ turnId: null }], drainMcp() {}, quit: quit.resolve, timeoutMs: 50 });
  assert.equal(guard.beforeQuit({ preventDefault() {} }), false);
  await quit.promise;
  assert.equal(guard.beforeQuit({ preventDefault: assert.fail }), true);
});

test('exit is immediate after a failed send or when all active turns were acknowledged', async () => {
  const guard = createChatShutdown({ activeRuns: () => [{ turnId: 'running' }], drainMcp() {}, quit: assert.fail });
  await assert.rejects(guard.submit(() => { throw new Error('offline'); }), /offline/);
  assert.equal(guard.beforeQuit({ preventDefault: assert.fail }), true);
});
