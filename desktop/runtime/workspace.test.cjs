'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createWorkspace } = require('../electron/workspace.cjs');
const { createCodexRuntime } = require('./codex.cjs');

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
