'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createCodexRuntime } = require('./codex.cjs');
const { contextFor } = require('./codex-delegation.cjs');
const { describeItem } = require('./codex-presentation.cjs');

const schema = { type: 'object', properties: { plan: { type: 'object' }, dispatch: { type: 'boolean' } }, required: ['plan', 'dispatch'] };
const args = { plan: { title: 'Render review', tasks: [] }, dispatch: true };
const output = { title: args.plan.title, items: [{ number: 17, title: 'Compare reference frames' }] };
const host = 'render-host';
const cwd = '/remote/blender';
const prompt = '把这个目标拆一下，分给几个 Agent 做';

test('context adds legacy format instructions only when the native board tool is unavailable', () => {
  const delegation = { instructions: 'Delegate when authorized.', legacyInstructions: 'Use the legacy plan heading.', fallback: false };
  const context = (toolAvailable) => contextFor(delegation, { toolAvailable }).additionalContext['codex-pocket-work-board'].value;
  assert.equal(context(true), delegation.instructions);
  assert.equal(context(false), delegation.instructions + '\n\n' + delegation.legacyInstructions);
  assert.deepEqual(contextFor({ fallback: false }, { toolAvailable: false }), {});
});

function fixture(context, handle) {
  const requests = [];
  const messages = [];
  const events = [];
  let notify;
  let resolveTurn;
  const started = new Promise((resolve) => { resolveTurn = resolve; });
  const thread = (id) => ({ id, cwd, status: { type: 'idle' } });
  const publish = (method, params, id) => notify({ method, params, ...(id != null ? { id } : {}) }, connection);
  const connection = {
    mode: 'shared',
    async request(method, params) {
      requests.push({ method, params });
      if (method === 'thread/start') return { thread: thread('fresh') };
      if (method === 'thread/fork') return { thread: thread('task-branch') };
      if (method === 'thread/read' || method === 'thread/resume') return { thread: thread(params.threadId) };
      if (method === 'turn/start') {
        const turn = { id: 'first-turn', status: 'inProgress', items: [] };
        setImmediate(() => {
          publish('turn/started', { threadId: params.threadId, turn });
          resolveTurn({ turn, params });
        });
        return { turn };
      }
      if (method === 'thread/queue/add') return { queuedSubmission: { id: 'queued-one' } };
      if (method === 'thread/queue/start') return { turn: { id: 'queued-turn' } };
      assert.fail('Unexpected method: ' + method);
    },
    send(value) { messages.push(value); },
    close() {},
  };
  const runtime = createCodexRuntime({
    onEvent: (event) => events.push(event),
    connect: async (_host, listener) => { notify = listener; return connection; },
  });
  context.after(() => runtime.shutdown());
  const start = (sessionId, ancestry) => runtime.startRun({
    host, cwd, sessionId, prompt, workDelegation: { schema, instructions: 'Run in the rendering project.', handle },
    ...ancestry,
  });
  const userToolCall = (id, threadId, turnId, callId = 'call-id', input = args) => publish('item/tool/call', {
    threadId, turnId, callId, namespace: null, tool: 'pocket_delegate_work', arguments: input,
  }, id);
  return { runtime, start, started, requests, messages, events, publish, userToolCall };
}

test('fresh native chat exposes its board tool, correlates the turn and only writes one batch on retries', async (context) => {
  const writes = [];
  const f = fixture(context, async (plan, scope) => { writes.push({ plan, scope }); return output; });
  const run = f.start();
  const { turn, params } = await f.started;
  assert.equal(f.requests.find(({ method }) => method === 'thread/start').params.dynamicTools[0].name, 'pocket_delegate_work');
  assert.deepEqual(f.requests.find(({ method }) => method === 'thread/start').params.dynamicTools[0].inputSchema, schema);
  assert.equal(params.input[0].text, prompt);
  assert.match(params.additionalContext['codex-pocket-work-board'].value, /rendering project/);
  f.userToolCall('wrong-turn', 'fresh', 'external-turn');
  f.userToolCall('call-one', 'fresh', turn.id);
  f.userToolCall('call-retry', 'fresh', turn.id);
  f.userToolCall('second-batch', 'fresh', turn.id, 'another-call');
  await new Promise(setImmediate);
  assert.deepEqual(writes, [{ plan: args, scope: { host, cwd, sessionId: 'fresh', turnId: turn.id, rootTurnId: turn.id, callId: 'call-id', prompt } }]);
  assert.equal(f.messages.find(({ id }) => id === 'wrong-turn').result.success, false);
  for (const id of ['call-one', 'call-retry', 'second-batch']) {
    const response = f.messages.find((item) => item.id === id).result;
    assert.equal(response.success, true);
    assert.deepEqual(JSON.parse(response.contentItems[0].text), output);
  }
  f.publish('turn/completed', { threadId: 'fresh', turn: { ...turn, status: 'completed' } });
  assert.equal((await run.completion).status, 'succeeded');
  f.userToolCall('foreign', 'fresh', turn.id);
  assert.equal(f.messages.at(-1).result.success, false);
});

test('reading and posting several board entries cannot consume the report submission budget', async context => {
  const actions = [];
  const f = fixture(context, async (request) => { actions.push(request.action); return { action: request.action }; });
  const run = f.start();
  const { turn } = await f.started;
  const submit = (id, action, callId = id) => f.userToolCall(id, 'fresh', turn.id, callId, { action });
  submit('comment-one', 'comment');
  submit('comment-two', 'comment');
  for (let n = 0; n < 31; n++) submit('read-' + n, 'read');
  submit('report', 'submit_report');
  submit('retry-report', 'submit_report', 'report');
  await new Promise(setImmediate);
  assert.equal(actions.filter(action => action === 'comment').length, 2);
  assert.equal(actions.filter(action => action === 'submit_report').length, 1);
  assert.equal(f.messages.find(message => message.id === 'read-30').result.success, false);
  assert.equal(f.messages.find(message => message.id === 'report').result.success, true);
  assert.equal(f.messages.find(message => message.id === 'retry-report').result.success, true);
  f.publish('turn/completed', { threadId: 'fresh', turn: { ...turn, status: 'completed' } });
  await run.completion;
});

test('a delegated worker can inherit a saved Agent chat without sending a turn to the original thread', async context => {
  const f = fixture(context, () => output);
  const run = f.start(undefined, { forkAgentChat: 'saved-agent-chat' });
  const { turn, params } = await f.started;
  assert.equal(f.requests.find(({ method }) => method === 'thread/fork').params.threadId, 'saved-agent-chat');
  assert.equal(params.threadId, 'task-branch');
  assert.equal(f.requests.some(({ method }) => method === 'thread/start' || method === 'thread/resume'), false);
  assert.equal(f.events.find(event => event.type === 'thread').sessionId, 'task-branch');
  f.publish('turn/completed', { threadId: 'task-branch', turn: { ...turn, status: 'completed' } });
  assert.equal((await run.completion).sessionId, 'task-branch');
});

test('legacy sessions keep their current thread and accept a private final plan without revealing it in chat', async (context) => {
  const writes = [];
  const f = fixture(context, async (plan, scope) => { writes.push({ plan, scope }); return output; });
  const run = f.start('existing');
  const { turn, params } = await f.started;
  assert.deepEqual(f.requests.find(({ method }) => method === 'thread/resume').params, { threadId: 'existing', excludeTurns: true, approvalPolicy: 'never', sandbox: 'danger-full-access' });
  assert.equal(f.requests.some(({ method }) => method === 'thread/start'), false);
  assert.equal(params.input[0].text, prompt);
  const contextText = params.additionalContext['codex-pocket-work-board'].value;
  const header = /\[\[codex-pocket-delegation:[a-f0-9-]+\]\]/.exec(contextText)[0];
  const plain = '我会安排这两项。';
  const privateTail = '\n' + header + '\n' + JSON.stringify(args) + '\n[[/codex-pocket-delegation]]';
  const itemId = 'reply';
  for (const delta of [plain, privateTail.slice(0, 6), privateTail.slice(6, 40), privateTail.slice(40)]) {
    f.publish('item/agentMessage/delta', { threadId: 'existing', turnId: turn.id, itemId, delta });
  }
  const item = { id: itemId, type: 'agentMessage', phase: 'final_answer', text: plain + privateTail };
  f.publish('item/completed', { threadId: 'existing', turnId: turn.id, item });
  assert.equal(writes.length, 0);
  const finished = { threadId: 'existing', turn: { ...turn, status: 'completed', items: [item] } };
  f.publish('turn/completed', finished);
  f.publish('turn/completed', finished);
  const result = await run.completion;
  assert.equal(result.status, 'succeeded');
  assert.equal(result.output, plain);
  assert.deepEqual(writes, [{ plan: args, scope: { host, cwd, sessionId: 'existing', turnId: turn.id, rootTurnId: turn.id, callId: run.id, prompt } }]);
  assert.ok(f.events.filter(({ type }) => type === 'message').every(({ text }) => !text.includes('codex-pocket-delegation')));
  assert.equal(describeItem(item).text, plain);
  assert.match(f.events.find(({ type, item: eventItem }) => type === 'activity' && eventItem.label === 'Codex Pocket 任务看板').item.text, /已创建 1 张任务卡/);
});

test('a trailer copied from an earlier turn or emitted by an interrupted turn creates no work', async (context) => {
  const f = fixture(context, async () => assert.fail('A copied trailer must not create tasks'));
  const run = f.start('existing');
  const { turn } = await f.started;
  const item = { id: 'reply', type: 'agentMessage', phase: 'final_answer',
    text: 'Ordinary text\n[[codex-pocket-delegation:cb905409-df2f-45bd-8819-eb1cdef0d56d]]\n' + JSON.stringify(args) + '\n[[/codex-pocket-delegation]]' };
  f.publish('turn/completed', { threadId: 'existing', turn: { ...turn, status: 'completed', items: [item] } });
  assert.equal((await run.completion).status, 'succeeded');
});

test('native queue keeps tool access tied to the Pocket-originated user message', async (context) => {
  const writes = [];
  const f = fixture(context, async (plan, scope) => { writes.push({ plan, scope }); return output; });
  await f.runtime.enqueueTurn({ id: 'existing', host, prompt, workDelegation: { schema, handle: async (plan, scope) => {
    writes.push({ plan, scope }); return output;
  } } });
  const { clientUserMessageId } = f.requests.find(({ method }) => method === 'thread/queue/add').params;
  const turnId = 'queued-turn';
  f.userToolCall('not-yet-linked', 'existing', turnId);
  f.publish('item/started', { threadId: 'existing', turnId, item: { id: 'native-user', type: 'userMessage', clientId: clientUserMessageId } });
  f.userToolCall('queued-owner', 'existing', turnId);
  await new Promise(setImmediate);
  f.publish('turn/completed', { threadId: 'existing', turn: { id: turnId, status: 'completed', items: [] } });
  f.userToolCall('owner-finished', 'existing', turnId);
  assert.equal(f.messages.find(({ id }) => id === 'queued-owner').result.success, true);
  assert.equal(f.messages.find(({ id }) => id === 'not-yet-linked').result.success, false);
  assert.equal(f.messages.find(({ id }) => id === 'owner-finished').result.success, false);
  assert.deepEqual(writes, [{ plan: args, scope: { host, cwd, sessionId: 'existing', turnId, rootTurnId: turnId, callId: 'call-id', prompt } }]);
});

test('delegated worker turns carry native ancestry without changing the chat input', async (context) => {
  const f = fixture(context, async () => output);
  const ancestry = { parentTurnId: 'source-turn', rootTurnId: 'root-turn' };
  const run = f.start('existing', ancestry);
  const { turn, params } = await f.started;
  assert.equal(params.parentTurnId, ancestry.parentTurnId);
  assert.equal(params.rootTurnId, ancestry.rootTurnId);
  assert.equal(params.input[0].text, prompt);
  f.publish('turn/completed', { threadId: 'existing', turn: { ...turn, status: 'completed' } });
  await run.completion;
});
