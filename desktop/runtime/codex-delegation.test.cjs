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

test('work context carries task instructions only, without a tool schema or fallback format', () => {
  const delegation = { instructions: 'Delegate when authorized.', legacyInstructions: 'Use the legacy plan heading.', fallback: false };
  const context = (toolAvailable) => contextFor(delegation, { toolAvailable }).additionalContext['codex-pocket-work-board'].value;
  assert.equal(context(true), delegation.instructions);
  assert.equal(context(false), delegation.instructions);
  assert.deepEqual(contextFor({ fallback: false }, { toolAvailable: false }), {});
});

function fixture(context, handle, agentAccess, { active = false, cannotUnsubscribe = false, endpoint, alreadyUnsubscribed = false } = {}) {
  const requests = [];
  const messages = [];
  const events = [];
  const replyWaiters = new Map();
  let notify;
  let resolveTurn;
  let mcpConfig;
  let unloaded;
  const started = new Promise((resolve) => { resolveTurn = resolve; });
  const thread = (id) => ({ id, cwd, status: { type: active ? 'active' : 'idle' } });
  const publish = (method, params, id) => notify({ method, params, ...(id != null ? { id } : {}) }, connection);
  const connection = {
    mode: 'shared',
    async request(method, params) {
      requests.push({ method, params });
      if (method === 'thread/start') return { thread: thread('fresh') };
      if (method === 'thread/fork') return { thread: thread('task-branch') };
      if (method === 'thread/read') return { thread: { ...thread(params.threadId), ...(unloaded && { status: { type: 'notLoaded' } }) } };
      if (method === 'thread/resume') {
        if (unloaded) mcpConfig = params.config?.['mcp_servers.pocket'];
        unloaded = false;
        return { thread: thread(params.threadId) };
      }
      if (method === 'thread/unsubscribe') {
        if (cannotUnsubscribe) throw Object.assign(new Error('Method not found'), { code: -32601 });
        unloaded = true;
        return { status: alreadyUnsubscribed ? 'notSubscribed' : 'unsubscribed' };
      }
      if (method === 'mcpServerStatus/list') return { data: mcpConfig ? [{ httpOrigin: new URL(mcpConfig.url).origin,
        tools: { pocket_workspace: {} } }] : [] };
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
    agentEndpoint: endpoint && (async () => endpoint),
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
  assert.deepEqual(start.config, { ...config, thread_unload_delay_secs: 1 });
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

test('already-recorded board tools still correlate calls to their original turns and deduplicate writes', async (context) => {
  const writes = [];
  const f = fixture(context, async (plan, scope) => { writes.push({ plan, scope }); return output; });
  const run = f.start();
  const { turn, params } = await f.started;
  assert.equal(f.requests.find(({ method }) => method === 'thread/start').params.dynamicTools, undefined);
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

test('saved Agent chats can use planning and workspace management through one native MCP tool', async context => {
  const calls = [];
  let mcp;
  const f = fixture(context, () => {}, async (_, call) => {
    mcp = call;
    return { config: { 'mcp_servers.pocket': { url: 'http://127.0.0.1:23456/agent' } }, isConnected: () => true, dispose() {} };
  });
  const run = f.start(undefined, { workDelegation: {
    schema, workspaceId: 'personal', singleWorkspaceTool: true, handle(input) { calls.push(['plan', input]); return output; },
    instructions: 'Plan with the board.',
    additionalTools: [{ toolName: 'pocket_workspace', schema: { type: 'object', properties: { area: { type: 'string' } } },
      handle(input) { calls.push(['workspace', input]); return { id: input.data.name }; } }],
  } });
  const { turn } = await f.started;
  assert.equal(f.requests.find(({ method }) => method === 'thread/start').params.dynamicTools, undefined);
  assert.equal(await mcp({ area: 'board', action: 'create', data: args }), output);
  for (const area of ['automations', 'workflows']) assert.deepEqual(await mcp({ action: 'create', area, data: { name: area } }), { id: area });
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

test('a loaded legacy thread reconnects with the native tool and without prompt instructions for tools', async (context) => {
  let mcp;
  const config = { 'mcp_servers.pocket': { url: 'http://127.0.0.1:23456/agent' } };
  const f = fixture(context, undefined, async (_, call) => {
    mcp = call;
    return { config, isConnected: () => true, dispose() {} };
  });
  const run = f.start('existing', { workDelegation: { toolName: 'pocket_workspace', schema, workspaceId: 'personal', handle: () => output } });
  const { turn, params } = await f.started;
  assert.deepEqual(f.requests.filter(({ method }) => method === 'thread/resume').map(({ params }) => params),
    Array(2).fill({ threadId: 'existing', excludeTurns: true, approvalPolicy: 'never', sandbox: 'danger-full-access',
      config: { ...config, thread_unload_delay_secs: 1 } }));
  assert.equal(f.requests.some(({ method }) => method === 'thread/start'), false);
  assert.equal(params.input[0].text, prompt);
  assert.equal(params.additionalContext, undefined);
  assert.equal(await mcp({ area: 'tasks', action: 'update' }), output);
  const plain = '我会安排这两项。';
  const itemId = 'reply';
  const item = { id: itemId, type: 'agentMessage', phase: 'final_answer', text: plain };
  f.publish('item/completed', { threadId: 'existing', turnId: turn.id, item });
  const finished = { threadId: 'existing', turn: { ...turn, status: 'completed', items: [item] } };
  f.publish('turn/completed', finished);
  f.publish('turn/completed', finished);
  const result = await run.completion;
  assert.equal(result.status, 'succeeded');
  assert.equal(result.output, plain);
  assert.equal(result.sessionId, 'existing');
  assert.equal(describeItem(item).text, plain);
});

test('a warm idle thread without Pocket MCP still receives an ordinary message on its original chat', async context => {
  const config = { 'mcp_servers.pocket': { url: 'http://127.0.0.1:23456/agent' } };
  const f = fixture(context, undefined, async () => ({ config, isConnected: () => true, dispose() {} }), { cannotUnsubscribe: true });
  const workDelegation = { toolName: 'pocket_workspace', schema, workspaceId: 'personal', handle: () => output };
  const run = f.start('existing', { workDelegation });
  const { turn, params } = await f.started;
  assert.equal(params.threadId, 'existing');
  assert.equal(params.input[0].text, prompt);
  assert.equal(f.requests.filter(({ method }) => method === 'turn/start').length, 1);
  assert(!f.requests.some(({ method }) => method === 'thread/start' || method === 'thread/fork'));
  assert(f.events.some(event => event.method === 'thread/pocket-tools/unavailable' && event.sessionId === 'existing'));
  f.publish('turn/completed', { threadId: 'existing', turn: { ...turn, status: 'completed' } });
  assert.equal((await run.completion).sessionId, 'existing');

  const strict = f.start('existing', { trackWorkTurn: true, workDelegation: { ...workDelegation, requireNativeTool: true } });
  const result = await strict.completion;
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'POCKET_MCP_REBIND_REQUIRED');
  assert.equal(result.beforeTurn, true);
  assert.equal(f.requests.filter(({ method }) => method === 'turn/start').length, 1);
});

test('a linked SSH attempt attaches MCP before using the original thread and durable report path', async context => {
  const config = { 'mcp_servers.pocket': { url: 'http://127.0.0.1:23456/agent' } };
  const f = fixture(context, undefined, async () => ({ config, isConnected: () => true, dispose() {} }), { alreadyUnsubscribed: true });
  const instructions = 'Save the acceptance report on the execution host.';
  const run = f.start('existing', { trackWorkTurn: true, workDelegation: {
    toolName: 'pocket_workspace', schema, workspaceId: 'personal', instructions, handle: () => output,
  } });
  const { turn, params } = await f.started;
  assert.equal(params.threadId, 'existing');
  assert.equal(params.additionalContext['codex-pocket-work-board'].value, instructions);
  assert(!f.requests.some(({ method }) => method === 'thread/start' || method === 'thread/fork'));
  assert(f.requests.findIndex(({ method }) => method === 'thread/unsubscribe') <
    f.requests.findIndex(({ method }) => method === 'thread/resume'));
  assert(f.events.some(event => event.sendStage === 'workspace' && !event.turnAccepted));
  f.publish('turn/completed', { threadId: 'existing', turn: { ...turn, status: 'completed' } });
  assert.equal((await run.completion).status, 'succeeded');
});

test('the built-in workspace agent sends on its prepared original thread', async context => {
  const config = { 'mcp_servers.pocket': { url: 'http://127.0.0.1:23456/agent' } };
  const f = fixture(context, undefined, async () => ({ config, isConnected: () => true, dispose() {} }));
  const workDelegation = { toolName: 'pocket_workspace', schema, workspaceId: 'personal', requireNativeTool: true, handle: () => output };
  const options = { host, id: 'existing', workDelegation };
  assert.equal(await f.runtime.prepareAgentChat(options), false);
  assert.equal(await f.runtime.prepareAgentChat(options), true);
  const calls = f.requests.length;
  const run = f.start('existing', { workDelegation, planning: true });
  const { turn, params } = await f.started;
  assert.equal(params.threadId, 'existing');
  assert.deepEqual(f.requests.slice(calls).map(({ method }) => method), ['thread/read', 'mcpServerStatus/list', 'turn/start']);
  f.publish('turn/completed', { threadId: 'existing', turn: { ...turn, status: 'completed' } });
  assert.equal((await run.completion).turnAccepted, true);
});

test('an active legacy thread cannot accept linked work before MCP is available', async context => {
  const endpoint = 'http://127.0.0.1:23456/agent';
  const f = fixture(context, undefined, async () => assert.fail('Do not replace a live MCP lease'), { active: true, endpoint });
  for (const mode of ['queue', 'steer']) {
    await assert.rejects(f.runtime.enqueueTurn({ id: 'existing', host, prompt, mode, linkedChat: {},
      workDelegation: { toolName: 'pocket_workspace', schema, workspaceId: 'personal', handle: () => output } }),
    { code: 'POCKET_MCP_REBIND_REQUIRED' });
  }
  assert(f.requests.some(({ method }) => method === 'mcpServerStatus/list'));
  assert(!f.requests.some(({ method }) => method === 'thread/queue/add' || method === 'turn/steer'));
});

test('opening an existing chat attaches native tools without sending a turn', async context => {
  const config = { 'mcp_servers.pocket': { url: 'http://127.0.0.1:23456/agent' } };
  let leases = 0;
  const f = fixture(context, undefined, async () => {
    leases++;
    return { config, isConnected: () => true, dispose() {} };
  });
  const workDelegation = { toolName: 'pocket_workspace', schema, workspaceId: 'personal', handle: () => output };
  const options = { host, id: 'existing', workDelegation };
  assert.deepEqual(await Promise.all([f.runtime.prepareAgentChat(options), f.runtime.prepareAgentChat(options)]), [false, false]);
  assert.equal(f.requests.filter(({ method }) => method === 'thread/unsubscribe').length, 1);
  assert(!f.requests.some(({ method }) => method === 'thread/resume'), 'Do not keep the old thread loaded');
  assert.equal(await f.runtime.prepareAgentChat(options), true);
  assert.equal(leases, 1);
  assert(!f.requests.some(({ method }) => method === 'thread/start' || method === 'thread/fork' || method === 'turn/start'));
  const resumeCount = f.requests.filter(({ method }) => method === 'thread/resume').length;
  const run = f.start('existing', { workDelegation, trackWorkTurn: true });
  const { turn, params } = await f.started;
  assert.equal(leases, 1);
  assert.equal(params.threadId, 'existing');
  assert.equal(f.requests.filter(({ method }) => method === 'thread/resume').length, resumeCount);
  f.publish('turn/completed', { threadId: 'existing', turn: { ...turn, status: 'completed' } });
  assert.equal((await run.completion).sessionId, 'existing');
});

test('restart checks every page of shared sessions before restarting only the selected host', async context => {
  const remoteRestarts = [];
  const closed = [];
  let connected = 0;
  let active = true;
  const runtime = createCodexRuntime({
    async connect(alias) {
      connected++;
      return {
        mode: 'shared',
        target: { binary: '/usr/bin/false', alias },
        async request(method, params) {
          if (method === 'thread/loaded/list') return params.cursor ? { data: ['second'] } : { data: ['first'], nextCursor: 'next' };
          if (method === 'thread/read') return { thread: { id: params.threadId,
            status: { type: params.threadId === 'second' && active ? 'active' : 'idle' } } };
          assert.fail('Unexpected method: ' + method);
        },
        close() { this.closed = true; closed.push(alias); },
      };
    },
    async restartDaemon(target) {
      remoteRestarts.push(target.alias);
      const queued = runtime.startRun({ host: target.alias, prompt }).completion;
      assert.equal((await queued).code, 'POCKET_OFFLINE_BEFORE_SUBMISSION');
    },
  });
  context.after(() => runtime.shutdown());
  assert((await runtime.status({ host: 'other-host' })).available);
  await assert.rejects(runtime.restartBackend({ host }), /有会话正在运行/);
  assert.deepEqual(remoteRestarts, []);
  assert.deepEqual(closed, []);
  active = false;
  assert((await runtime.restartBackend({ host })).available);
  assert.deepEqual(remoteRestarts, [host]);
  assert.deepEqual(closed, [host]);
  assert.equal(connected, 3);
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

test('linked chat waits for a reconnect shared with prewarming and sends exactly once on the original thread', { timeout: 5000 }, async context => {
  const gate = Promise.withResolvers();
  let leases = 0;
  const workDelegation = { toolName: 'pocket_workspace', schema, workspaceId: 'personal', handle: () => output };
  const f = fixture(context, undefined, async () => {
    leases++;
    await gate.promise;
    return { config: { 'mcp_servers.pocket': { url: 'http://127.0.0.1:23456/agent' } }, isConnected: () => true, dispose() {} };
  });
  const preparing = f.runtime.prepareAgentChat({ host, id: 'existing', workDelegation });
  const run = f.start('existing', { trackWorkTurn: true, workDelegation });
  await new Promise(resolve => setTimeout(resolve, 720));
  assert(f.events.some(e => e.sendStage === 'workspace'));
  assert(!f.requests.some(({method}) => method === 'turn/start'));
  assert.throws(() => f.start('existing', { trackWorkTurn: true, workDelegation }), { code: 'POCKET_SESSION_BUSY' });
  gate.resolve();
  await preparing;
  const { turn, params } = await f.started;
  assert.equal(leases, 1);
  assert.equal(params.threadId, 'existing');
  assert.equal(params.clientUserMessageId, run.id);
  assert.equal(f.requests.filter(r => r.method === 'turn/start').length, 1);
  f.publish('turn/completed', { threadId: params.threadId, turn: { ...turn, status: 'completed' } });
  assert.equal((await run.completion).turnAccepted, true);
});

test('cancel during a workbench reconnect cannot submit a delayed task message', async context => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = fixture(context, undefined, async () => {
    started.resolve();
    await gate.promise;
    return { config: { 'mcp_servers.pocket': { url: 'http://127.0.0.1:23456/agent' } }, isConnected: () => true, dispose() {} };
  });
  const run = f.start('existing', { trackWorkTurn: true, workDelegation: {
    toolName: 'pocket_workspace', schema, workspaceId: 'personal', handle: () => output,
  } });
  await started.promise;
  await f.runtime.cancelRun(run.id);
  gate.resolve();
  const result = await run.completion;
  assert.equal(result.status, 'canceled');
  assert.equal(result.beforeTurn, true);
  assert.deepEqual(f.requests.map(r => r.method), ['thread/read']);
});

test('unavailable MCP never silently turns a linked message into untracked chat', async context => {
  const f = fixture(context, undefined, async () => {
    throw Object.assign(new Error('工作台 SSH 连接被中断。'), { code: 'POCKET_MCP_TUNNEL', retryable: true });
  });
  const run = f.start('existing', { trackWorkTurn: true, workDelegation: {
    toolName: 'pocket_workspace', schema, workspaceId: 'personal', handle: () => output,
  } });
  const result = await run.completion;
  assert.equal(result.beforeTurn, true);
  assert.equal(result.code, 'POCKET_OFFLINE_BEFORE_SUBMISSION');
  assert(!result.turnAccepted && !result.connectionLost);
  assert.deepEqual(f.requests.map(r => r.method), ['thread/read']);
});

test('retry a reset establishing the Codex proxy but never replay a lost turn/start acknowledgement', async context => {
  let attempts = 0;
  let starts = 0;
  const runtime = createCodexRuntime({ connect: async () => {
    if (++attempts === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    return { mode: 'shared', close() {}, async request(method) {
      if (method === 'thread/start') return { thread: { id: 'fresh', cwd, status: { type: 'idle' } } };
      assert.equal(method, 'turn/start');
      starts++;
      throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    } };
  } });
  context.after(() => runtime.shutdown());
  const result = await runtime.startRun({ host, cwd, prompt }).completion;
  assert.equal(result.connectionLost, true);
  assert.equal(attempts, 2);
  assert.equal(starts, 1);
});
