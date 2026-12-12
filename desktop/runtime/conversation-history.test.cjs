'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createCodexRuntime } = require('./codex.cjs');

const prompt = id => ({ type: 'userMessage', id: id + '-u', content: [{ type: 'text', text: 'Prompt ' + id }] });
const reply = id => ({ type: 'agentMessage', id: id + '-a', phase: 'final_answer', text: 'Answer ' + id });
const summary = id => ({ id, status: 'completed', itemsView: 'summary', items: [prompt(id), reply(id)], durationMs: 5400000 });
const chat = { host: 'fixture', id: 'long-thread', conversation: true, limit: 70 };

function fixture(t, handler, status = 'idle') {
  const runtime = createCodexRuntime({ connect: async () => ({
    mode: 'shared',
    request: async (method, args) => {
      if (method === 'thread/read') {
        assert.equal(args.includeTurns, false);
        return { thread: { id: args.threadId, cwd: '/p', status: { type: status } } };
      }
      return handler(method, args);
    },
    close() {},
  }) });
  t.after(() => runtime.shutdown());
  return runtime;
}

test('scrolling past long finished turns never walks their item pages, even during concurrent reads', async t => {
  const calls = [];
  const runtime = fixture(t, (method, args) => {
    calls.push([method, args.cursor]);
    if (method === 'thread/turns/list') {
      assert.equal(args.itemsView, 'summary');
      return args.cursor ? { data: [summary('prior')], nextCursor: args.cursor }
        : { data: [summary('long'), summary('older')], nextCursor: 'page-two' };
    }
    assert.equal(method, 'thread/items/list');
    assert.equal(args.turnId, 'long');
    return { data: [{ turnId: 'long', item: reply('long') },
      { turnId: 'long', item: { type: 'agentMessage', phase: 'commentary', id: 'step', text: 'progress' } },
      { turnId: 'another', item: prompt('unrelated') }], nextCursor: 'step-two' };
  });
  const [first, duplicate] = await Promise.all([runtime.readThread(chat), runtime.readThread(chat)]);
  assert.deepEqual(duplicate, first);
  assert.deepEqual(first.messages.map(m => m.id), [
    'older-u', 'turn-history:older', 'older-a', 'long-u', 'turn-history:long', 'long-a',
  ]);
  assert.equal(first.messages[4].turnDurationMs, 5400000);
  const previous = await runtime.readThread({ ...chat, cursor: first.nextCursor });
  assert.equal(previous.messages.at(-1).text, 'Answer prior');
  assert.equal(previous.nextCursor, null);
  assert.deepEqual(calls, [['thread/turns/list', undefined], ['thread/turns/list', 'page-two']]);
  const expanded = await runtime.readRunDetails({ ...chat, turnId: 'long' });
  assert.deepEqual(expanded.messages.map(m => m.id), ['step', 'long-a']);
  assert.equal(expanded.nextCursor, 'step-two');
});

test('only a live turn loads a bounded stream, retaining its prompt when it is outside the item page', async t => {
  const runtime = fixture(t, (method, args) => {
    if (method === 'thread/turns/list') return { data: [
      { id: 'live', itemsView: 'summary', items: [prompt('live')], status: 'inProgress' }, summary('done'),
    ] };
    assert.equal(method, 'thread/items/list');
    assert.equal(args.turnId, 'live');
    assert.equal(args.limit, 70);
    return { data: [{ turnId: 'live', item: { type: 'agentMessage', id: 'delta', phase: 'commentary', text: 'running' } }],
      nextCursor: 'live-history' };
  }, 'active');
  const page = await runtime.readThread(chat);
  assert.equal(page.thread.activeTurnId, 'live');
  assert.deepEqual(page.messages.map(m => m.id), ['done-u', 'turn-history:done', 'done-a', 'live-u', 'turn-history:live', 'delta']);
  assert.equal(page.messages.at(-2).turnCursor, 'live-history');
});

test('an older page cannot replace the live turn or fetch steps for stale in-progress entries', async t => {
  const runtime = fixture(t, (method, args) => {
    assert.equal(method, 'thread/turns/list');
    if (!args.cursor) return { data: [{ ...summary('now'), status: 'inProgress', itemsView: 'full', items: [prompt('now')] }], nextCursor: 'older' };
    return { data: [
      { ...summary('stale'), status: 'inProgress', items: [prompt('stale')] },
      { ...summary('failed'), status: 'failed', items: [prompt('failed')], error: { message: 'failed test' } },
    ] };
  }, 'active');
  const first = await runtime.readThread(chat);
  const older = await runtime.readThread({ ...chat, cursor: first.nextCursor });
  assert.equal(older.thread.activeTurnId, 'now');
  assert.deepEqual(older.messages.map(item => item.id), [
    'failed-u', 'turn-history:failed', 'error-failed', 'stale-u', 'turn-history:stale',
  ]);
});

test('summary and raw history requests stay separate and transport failure never starts a full history read', async t => {
  let raw = 0;
  const runtime = fixture(t, (method, args) => {
    if (method === 'thread/turns/list' && args.itemsView === 'summary') throw new Error('SSH connection closed');
    if (method === 'thread/turns/list') return { data: [] };
    raw++;
    return { data: [{ turnId: 'one', item: prompt('one') }] };
  });
  const [summaryPage, rawPage] = await Promise.allSettled([runtime.readThread(chat), runtime.readThread({ ...chat, conversation: false })]);
  assert.equal(rawPage.value.messages[0].id, 'one-u');
  assert.match(summaryPage.reason.message, /SSH connection closed/);
  assert.equal(raw, 1);
});

test('old servers keep their item cursor and never receive a summary cursor as an item offset', async t => {
  const cursors = [];
  const runtime = fixture(t, (method, args) => {
    if (method === 'thread/turns/list') throw Object.assign(new Error('method not found'), { code: -32601 });
    cursors.push(args.cursor);
    return { data: [{ turnId: 'one', item: prompt('one') }], nextCursor: args.cursor ? null : 'raw-cursor' };
  });
  const page = await runtime.readThread(chat);
  assert.equal(page.nextCursor, 'raw-cursor');
  await runtime.readThread({ ...chat, cursor: page.nextCursor });
  await assert.rejects(runtime.readThread({ ...chat, cursor: 'turns:unavailable' }), /method not found/);
  assert.deepEqual(cursors, [undefined, 'raw-cursor']);
});
