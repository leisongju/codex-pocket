'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createWorkspace } = require('../electron/workspace.cjs');
const { createCodexRuntime } = require('./codex.cjs');
const { draftWorkflowFromChat, readSuggestedWorkflow, workflowDraftSchema } = require('../dist/workflow-engine.cjs');

test('host task defaults survive connection edits and can be cleared independently', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pocket-host-defaults-'));
  const opened = [];
  t.after(async () => {
    for (const workspace of opened) workspace.shutdown();
    await rm(directory, { recursive: true, force: true });
  });
  const filename = path.join(directory, 'workspace.json');
  const open = () => {
    const workspace = createWorkspace({ directory, filename, events: () => {} });
    opened.push(workspace);
    return workspace;
  };
  const workspace = open();
  const connection = { id: 'ssh', name: 'Remote host', alias: 'remote', cwd: '/srv/project',
    maxConcurrent: 2, serializeDirectory: true };
  const defaults = { model: 'gpt-example', effort: 'high', tier: 'priority' };
  workspace.saveHost({ ...connection, workExecutionDefaults: { ...defaults, model: ' gpt-example ' } });
  const renamed = { ...connection, name: 'Renamed host' };
  workspace.saveHost(renamed);
  assert.throws(() => workspace.saveHost({ ...renamed, workExecutionDefaults: { effort: 1 } }), /模型配置无效/);
  const reopened = open();
  assert.deepEqual(reopened.load().hosts.find(({ id }) => id === 'ssh'), { ...renamed, workExecutionDefaults: defaults });
  assert.equal(Object.hasOwn(reopened.load().hosts[0], 'workExecutionDefaults'), false);
  reopened.saveHost({ ...renamed, workExecutionDefaults: undefined });
  assert.deepEqual(open().load().hosts.find(({ id }) => id === 'ssh'), renamed);
});

test('AI workflow drafts must meet their structured contract before becoming executable nodes', () => {
  const task = { id: 'audit', title: 'Audit', prompt: 'Read project files.', dependencies: [], deliverables: [],
    execution: 'codex', readOnly: true };
  const [draft] = readSuggestedWorkflow(JSON.stringify({ tasks: [task] }));
  assert.equal(draft.readOnly, undefined);
  assert.equal(draft.status, 'ready');
  assert.throws(() => readSuggestedWorkflow('1. Audit\n2. Implement'), /有效的工作流草稿/);
  assert.throws(() => readSuggestedWorkflow(JSON.stringify({ tasks: [{ ...task, dependencies: ['unknown'] }] })), /前置任务/);
  assert.throws(() => readSuggestedWorkflow(JSON.stringify({ tasks: [{ ...task, execution: 'bogus' }] })), /执行方式/);
  const overLimit = Array.from({ length: workflowDraftSchema.properties.tasks.maxItems + 1 }, (_, i) => ({ ...task, id: 'step-' + i }));
  assert.throws(() => readSuggestedWorkflow(JSON.stringify({ tasks: overLimit })), /1 到 12 个任务/);
  assert.equal(draftWorkflowFromChat({ text: '1. Audit\n2. Implement', base: {} }).tasks.length, 2);
});

test('workspace preserves Codex sessions and releases dependents only after successful turns', { timeout: 5000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pocket-runtime-test-'));
  const filename = path.join(directory, 'workspace.json');
  const upstream = [];
  const threads = new Map();
  let failNext = true;
  const runtime = createCodexRuntime({
    connect: async (host, notify) => {
      const connection = {
        mode: 'shared',
        async request(method, params) {
          upstream.push({ method, params });
          if (method === 'thread/start') {
            const id = 'session-' + (threads.size + 1);
            const thread = { id, cwd: params.cwd, status: { type: 'idle' } };
            threads.set(id, thread);
            return { thread };
          }
          if (method === 'thread/read' || method === 'thread/resume') {
            return { thread: threads.get(params.threadId) };
          }
          if (method === 'turn/start') {
            const turn = { id: 'turn-' + upstream.length };
            const threadId = params.threadId;
            const shouldFail = failNext;
            failNext = false;
            setImmediate(() => {
              notify({ method: 'turn/started', params: { threadId, turn } }, connection);
              if (!shouldFail) {
                notify({
                  method: 'item/completed',
                  params: {
                    threadId, turnId: turn.id,
                    item: { id: 'answer-' + turn.id, type: 'agentMessage', text: 'done', phase: 'final_answer' },
                  },
                }, connection);
              }
              notify({
                method: 'turn/completed',
                params: {
                  threadId,
                  turn: {
                    ...turn,
                    status: shouldFail ? 'failed' : 'completed',
                    error: shouldFail ? { message: 'First attempt failed.' } : null,
                  },
                },
              }, connection);
            });
            return { turn };
          }
          throw new Error('Unexpected Codex method: ' + method);
        },
        close() { this.closed = true; },
      };
      return connection;
    },
  });
  let resolveTerminal;
  const workspace = createWorkspace({
    directory,
    filename,
    codex: runtime,
    events: (data) => {
      const run = data.runs[0];
      if (run && run.status !== 'running') resolveTerminal?.(run);
    },
  });

  try {
    workspace.saveWorkflow({
      id: 'test-flow',
      name: 'Temporary workflow',
      hostId: 'local',
      directory,
      concurrency: 2,
      tasks: [
        { id: 'source', title: 'Source', prompt: 'Prepare', dependencies: [], status: 'ready' },
        { id: 'dependent', title: 'Dependent', prompt: 'Collect', dependencies: ['source'], status: 'backlog' },
      ],
    });

    function execute() {
      const result = new Promise((resolve) => { resolveTerminal = resolve; });
      workspace.start({ id: 'test-flow' });
      return result;
    }

    const failed = await execute();
    assert.equal(failed.status, 'failed');
    assert.deepEqual(failed.tasks.map(({ status }) => status), ['failed', 'blocked']);
    assert.equal(upstream.filter(({ method }) => method === 'turn/start').length, 1);

    const succeeded = await execute();
    assert.equal(succeeded.status, 'succeeded');
    assert.deepEqual(succeeded.tasks.map(({ status }) => status), ['completed', 'completed']);
    assert.equal(succeeded.tasks[0].sessionId, failed.tasks[0].sessionId);
    assert.notEqual(succeeded.tasks[0].sessionId, succeeded.tasks[1].sessionId);
    assert.deepEqual(upstream.filter(({ method }) => method === 'thread/resume').map(({ params }) => params.threadId),
      [failed.tasks[0].sessionId]);
    assert.equal(succeeded.activity.dependent[0].text, 'done');

    const saved = JSON.parse(await readFile(filename, 'utf8'));
    assert.deepEqual(saved.runs.map(({ status }) => status), ['succeeded', 'failed']);
    assert.deepEqual(saved.runs[0].tasks.map(({ sessionId }) => sessionId), ['session-1', 'session-2']);
  } finally {
    workspace.shutdown();
    runtime.shutdown();
    await rm(directory, { force: true, recursive: true });
  }
});

test('SSH sends no mutation to an already active shared thread or an isolated foreign thread', { timeout: 5000 }, async () => {
  const id = 'other-session';
  for (const mode of ['shared', 'isolated']) {
    const called = [];
    const thread = { id, cwd: '/existing/project', status: { type: mode === 'shared' ? 'active' : 'notLoaded' } };
    const runtime = createCodexRuntime({
      connect: async () => ({
        mode,
        async request(method) {
          called.push(method);
          if (method === 'thread/list') return { data: [thread] };
          if (method === 'thread/read') return { thread };
          if (method === 'thread/items/list' || method === 'thread/turns/list') return { data: [] };
          throw new Error('Unexpected mutation: ' + method);
        },
        close() {},
      }),
    });
    const host = 'test-remote';
    try {
      const history = await runtime.readThread({ host, id });
      assert.equal(history.thread.access, mode === 'shared' ? 'shared' : 'queueOnly');
      const result = await runtime.startRun({ host, sessionId: id, prompt: 'Follow up' }).completion;
      assert.equal(result.status, 'failed');
      assert.match(result.error, mode === 'shared' ? /already running/ : /共享 Codex 服务未连接/);
      if (mode === 'isolated') {
        await assert.rejects(runtime.cancelThread({ host, id }), /共享 Codex 服务未连接/);
        await assert.rejects(runtime.archiveThread({ host, id }), /共享 Codex 服务未连接/);
        await assert.rejects(runtime.enqueueTurn({ host, id, prompt: 'Steer', mode: 'steer' }), /仅支持排队/);
      }
      assert.ok(called.every((method) => ['thread/read', 'thread/items/list', 'thread/turns/list'].includes(method)));
    } finally {
      runtime.shutdown();
    }
  }
});

test('a linked workflow reserves the hosts of unfinished prerequisites and respects SSH board ownership', { timeout: 5000 }, async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pocket-workflow-ownership-'));
  const starts = [];
  let reserved = true;
  const codex = {
    startRun(options) {
      const id = 'run-' + (starts.length + 1);
      const completion = new Promise((finish) => starts.push({ options, finish }));
      return { id, completion };
    },
  };
  const workspace = createWorkspace({ directory, filename: path.join(directory, 'workspace.json'), codex,
    events() {}, resolveAgent: () => ({ id: 'remote-agent', workspaceId: 'personal', hostId: 'remote', directory: '/srv/work' }),
    remoteOwnsHost: (id) => reserved && id === 'remote',
  });
  context.after(async () => { workspace.shutdown(); await rm(directory, { force: true, recursive: true }); });
  workspace.saveHost({ id: 'remote', name: 'Fixture', alias: 'ssh-fixture', cwd: '/srv/work' });
  workspace.saveWorkflow({ id: 'mixed-hosts', name: 'Mixed', hostId: 'local', directory, concurrency: 1, tasks: [
    { id: 'prepare', title: 'Prepare', prompt: 'Prepare', agentId: 'remote-agent', dependencies: [], status: 'ready' },
    { id: 'finish', title: 'Finish', prompt: 'Finish', dependencies: ['prepare'], status: 'backlog' },
  ] });
  const options = { id: 'mixed-hosts', taskId: 'finish', workId: 'fixture-card' };
  assert.throws(() => workspace.start(options), /SSH 看板队列接管/);
  assert.throws(() => workspace.saveHost({ id: 'remote', name: 'Fixture', alias: 'other-fixture', cwd: '/srv/work' }), /SSH 看板队列接管/);
  assert.throws(() => workspace.removeHost('remote'), /SSH 看板队列接管/);
  assert.equal(starts.length, 0);
  reserved = false;
  const { id } = workspace.start(options);
  assert.equal(workspace.runningOnHost('remote'), true);
  assert.equal(workspace.runningOnHost('local'), true);
  assert.equal(starts[0].options.host, 'ssh-fixture');
  starts[0].finish({ status: 'succeeded' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts[1].options.host, undefined);
  starts[1].finish({ status: 'succeeded' });
  const result = await workspace.waitRun(id);
  assert.equal(result.status, 'succeeded');
  assert.equal(workspace.runningOnHost('remote'), false);
});

test('legacy read-only steps run with normal Agent permissions after Markdown loading', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pocket-workflow-readonly-'));
  const filename = path.join(directory, 'workspace.json');
  const starts = [];
  const options = { directory, filename, events() {}, resolveAgent: () => ({
    id: 'auditor', workspaceId: 'personal', hostId: 'local', instructions: 'Agent role details.',
  }), codex: {
    startRun(input) {
      starts.push(input);
      return { id: 'audit-run', completion: Promise.resolve({ status: 'succeeded', output: 'Done' }) };
    },
  } };
  let workspace = createWorkspace(options);
  context.after(async () => { workspace.shutdown(); await rm(directory, { force: true, recursive: true }); });
  const example = workspace.load().workflows.find(({ id }) => id === 'delivery-check');
  assert.ok(example.tasks.every(({ readOnly }) => readOnly === undefined));
  workspace.saveHost({ id: 'remote', name: 'Fixture', alias: 'ssh-fixture', cwd: '/srv/work' });
  workspace.saveWorkflow({ id: 'permission-flow', name: 'Permissions', hostId: 'remote', directory: '/srv/work', concurrency: 1,
    tasks: [{ id: 'check', title: 'Review the source', prompt: 'Inspect files.', dependencies: [], status: 'ready', agentId: 'auditor',
      hostId: 'remote', readOnly: true }] });
  workspace.shutdown();
  workspace = createWorkspace(options);
  assert.equal(workspace.remotePlan('permission-flow').tasks[0].readOnly, undefined);
  const run = await workspace.waitRun(workspace.start({ id: 'permission-flow' }).id);
  assert.equal(run.status, 'succeeded');
  assert.equal(starts[0].readOnly, undefined);
  assert.equal(starts[0].titleText, 'Review the source');
  assert.equal(starts[0].instructions, 'Agent role details.');
  assert.equal(starts[0].prompt, 'Inspect files.');
});
