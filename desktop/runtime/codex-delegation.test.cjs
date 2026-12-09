'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const test = require('node:test');
const { createWorkItems } = require('../electron/work-items.cjs');
const { acceptanceCriteria, storeSubmittedReport } = require('../electron/work-acceptance.cjs');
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

function fixture(context, handle, agentAccess) {
  const requests = [];
  const messages = [];
  const events = [];
  const replyWaiters = new Map();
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
    send(value) {
      messages.push(value);
      replyWaiters.get(value.id)?.(value.result);
      replyWaiters.delete(value.id);
    },
    close() {},
  };
  const runtime = createCodexRuntime({
    onEvent: (event) => events.push(event),
    agentAccess,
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
  const reply = (id) => {
    const existing = messages.find(message => message.id === id);
    return existing ? Promise.resolve(existing.result) : new Promise(resolve => replyWaiters.set(id, resolve));
  };
  return { runtime, start, started, requests, messages, events, publish, userToolCall, reply };
}

test('attached Agent uses one MCP entry and its on-demand board call keeps turn-scoped deduplication', async (context) => {
  let call;
  const writes = [];
  const config = { 'mcp_servers.pocket': { url: 'http://127.0.0.1:23456/agent' } };
  const f = fixture(context, undefined, async (target, handler) => {
    assert.equal(target, host);
    call = handler;
    return { config, isConnected: () => true, dispose() {} };
  });
  const run = f.start(undefined, { workDelegation: {
    schema, workspaceId: 'personal', singleWorkspaceTool: true, fallback: false,
    handle(plan, turn) { writes.push({ plan, turn }); return output; },
    additionalTools: [{ toolName: 'pocket_workspace', schema: { type: 'object', properties: {} },
      handle: request => ({ described: request.area }) }],
  } });
  const { turn, params } = await f.started;
  const start = f.requests.find(request => request.method === 'thread/start').params;
  assert.deepEqual(start.config, config);
  assert.equal(start.dynamicTools, undefined);
  assert.equal(start.sandbox, 'danger-full-access');
  assert.equal(params.additionalContext, undefined);
  assert.deepEqual(await call({ area: 'board', action: 'describe' }), { described: 'board' });
  const payload = { area: 'board', action: 'create', data: args };
  assert.equal(await call(payload), output);
  assert.equal(await call(payload), output);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].turn.turnId, turn.id);
  f.publish('turn/completed', { threadId: 'fresh', turn: { ...turn, status: 'completed' } });
  await run.completion;
  await assert.rejects(call({ area: 'tasks', action: 'list' }), /权限/);
});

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

test('a long native turn drains 42 ordinary operations while independently saving reports and deduplicating writes', { timeout: 15_000 }, async context => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pocket-board-queue-'));
  const work = createWorkItems({ directory, getTeam: () => ({ workspaces: [{ id: 'personal' }], projects: [], members: [] }),
    getHosts: () => [], events() {} });
  context.after(() => { work.shutdown(); rmSync(directory, { recursive: true, force: true }); });
  const [criterion] = acceptanceCriteria('记录对照样本。');
  const card = work.save({ workspaceId: 'personal', title: '长任务看板验收', status: 'running', acceptance: criterion.criterion,
    attempts: [{ id: 'attempt', status: 'running', reportChannel: 'tool' }] }, true);
  const boardStarts = [];
  const reports = [];
  let active = 0;
  let peak = 0;
  let release;
  let full;
  const holdBoard = new Promise(resolve => { release = resolve; });
  const fullBoard = new Promise(resolve => { full = resolve; });
  const f = fixture(context, async (request, { callId }) => {
    const current = work.get(card.id);
    if (request.action === 'submit_report') {
      reports.push(request.report.summary);
      return storeSubmittedReport(work, current, current.attempts[0], request.report);
    }
    boardStarts.push(performance.now());
    peak = Math.max(peak, ++active);
    if (active === 4) full();
    try {
      await holdBoard;
      if (request.action === 'comment') work.discuss({ id: card.id, workspaceId: card.workspaceId, entryId: callId,
        action: 'comment', body: request.body });
      return { action: request.action };
    } finally {
      active--;
    }
  });
  const run = f.start();
  const { turn } = await f.started;
  function submit(id, input, callId = id) {
    f.userToolCall(id, 'fresh', turn.id, callId, input);
    return f.reply(id);
  }
  const first = { action: 'comment', cardId: card.id, body: '保留原始输入。' };
  const ordinary = [
    submit('comment-one', first),
    submit('comment-one-retry', first, 'comment-one'),
    submit('comment-one-new-call', { body: first.body, cardId: card.id, action: 'comment' }),
    submit('comment-two', { ...first, body: '基线已复核。' }),
    ...Array.from({ length: 40 }, (_, index) => submit('read-' + index, { action: 'read', cardId: card.id })),
  ];
  await fullBoard;
  const report = { action: 'submit_report', report: { outcome: 'completed', summary: '初次验收',
    checks: [{ criterionId: criterion.id, criterion: criterion.criterion, passed: true, evidence: '已复核', evidenceRef: 'results.md' }] } };
  try {
    assert((await submit('report', report)).success);
    assert((await submit('retry-report', report)).success);
    assert.deepEqual(reports, ['初次验收']);
    assert.equal(boardStarts.length, 4);
    assert(!f.messages.some(message => message.id === 'read-39'));
  } finally {
    release();
  }
  const revisions = Array.from({ length: 9 }, (_, index) => submit('report-revision-' + index,
    { ...report, report: { ...report.report, summary: '验收修订 ' + index } }));
  assert((await Promise.all([...ordinary, ...revisions])).every(reply => reply.success));
  assert.deepEqual(work.get(card.id).comments.map(comment => comment.body), ['保留原始输入。', '基线已复核。']);
  assert.equal(work.get(card.id).attempts[0].submittedReport.summary, '验收修订 8');
  assert.equal(reports.length, 10);
  assert.equal(peak, 4);
  assert.equal(boardStarts.length, 42);
  assert(boardStarts.at(-1) - boardStarts[0] >= 5_000, 'calls must be paced after the initial queue forms');
  f.publish('turn/completed', { threadId: 'fresh', turn: { ...turn, status: 'completed' } });
  assert.equal((await run.completion).status, 'succeeded');
});

test('interrupting a native turn discards board writes still waiting for admission', async context => {
  const writes = [];
  const f = fixture(context, (request) => { writes.push(request.body); return { saved: true }; });
  const run = f.start();
  const { turn } = await f.started;
  f.userToolCall('first', 'fresh', turn.id, 'first', { action: 'comment', body: 'first' });
  f.userToolCall('waiting', 'fresh', turn.id, 'waiting', { action: 'comment', body: 'waiting' });
  f.publish('turn/completed', { threadId: 'fresh', turn: { ...turn, status: 'interrupted' } });
  assert.equal((await run.completion).status, 'canceled');
  assert.equal((await f.reply('waiting')).success, false);
  assert.deepEqual(writes, []);
});

test('saved Agent chats can use both work planning and named workspace management tools in one turn', async context => {
  const calls = [];
  const f = fixture(context, () => {});
  const run = f.start(undefined, { workDelegation: {
    schema, handle(input) { calls.push(['plan', input]); return output; },
    instructions: 'Plan with the board.',
    additionalTools: [{ toolName: 'pocket_workspace', schema: { type: 'object', properties: { area: { type: 'string' } } },
      handle(input) { calls.push(['workspace', input]); return { id: input.data.name }; } }],
  } });
  const { turn } = await f.started;
  assert.deepEqual(f.requests.find(({ method }) => method === 'thread/start').params.dynamicTools.map(tool => tool.name),
    ['pocket_delegate_work', 'pocket_workspace']);
  f.userToolCall('plan-one', 'fresh', turn.id, 'plan-one', args);
  for (const area of ['automations', 'workflows']) f.publish('item/tool/call', {
    threadId: 'fresh', turnId: turn.id, tool: 'pocket_workspace', callId: area,
    arguments: { action: 'create', area, data: { name: area } },
  }, area);
  assert((await Promise.all(['plan-one', 'automations', 'workflows'].map(f.reply))).every(reply => reply.success));
  assert.deepEqual(calls.map(([kind, request]) => [kind, request.area]), [['plan', undefined], ['workspace', 'automations'], ['workspace', 'workflows']]);
  f.publish('turn/completed', { threadId: 'fresh', turn: { ...turn, status: 'completed' } });
  assert.equal((await run.completion).status, 'succeeded');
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
