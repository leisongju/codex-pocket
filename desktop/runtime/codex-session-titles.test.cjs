const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCodexRuntime } = require('./codex.cjs');

test('a new Codex session gets a native title from an ephemeral structured turn', async () => {
  const calls = [];
  const events = [];
  let receive;
  let existingName;
  let completeTitle;
  const visible = { id: 'visible', cwd: '/remote/project', status: { type: 'idle' } };
  const send = (method, params) => receive({ method, params }, connection);
  const connection = {
    mode: 'shared',
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'config/read') return { config: { mcp_servers: { example: { enabled: true } } } };
      if (method === 'thread/start') return { thread: { ...visible, id: params.ephemeral ? 'title-helper' : visible.id } };
      if (method === 'thread/read') return { thread: { ...visible, name: existingName } };
      if (method === 'thread/name/set') { existingName = params.name; return {}; }
      if (method === 'thread/list') return { data: [{ ...visible, name: existingName }], nextCursor: null };
      if (method === 'thread/unsubscribe') return {};
      if (method === 'turn/start') {
        const threadId = params.threadId;
        const turn = { id: threadId + '-turn', status: 'completed' };
        if (threadId === 'title-helper') {
          completeTitle = () => {
            send('item/completed', { threadId, turnId: turn.id, item: {
              id: 'title', type: 'agentMessage', text: JSON.stringify({ title: '检查渲染输出' }),
            } });
            send('turn/completed', { threadId, turn });
          };
        } else {
          setImmediate(() => send('turn/completed', { threadId, turn }));
        }
        return { turn };
      }
      throw new Error('Unexpected ' + method);
    },
    close() { connection.closed = true; },
  };
  const runtime = createCodexRuntime({
    async connect(_host, notify) { receive = notify; return connection; },
    onEvent(event) { events.push(event); },
  });
  try {
    const prompt = '完整原始提示词'.repeat(20) + '，检查 Blender 渲染输出，记录检查结果。';
    const run = await runtime.startRun({ host: 'renderer-test', cwd: visible.cwd, prompt }).completion;
    assert.equal(run.status, 'succeeded');
    assert.ok(completeTitle);
    assert.equal(existingName, undefined);
    completeTitle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(existingName, '检查渲染输出');
    assert.ok(events.some(({ method, sessionId }) => method === 'thread/name/updated' && sessionId === 'visible'));
    assert.ok(events.every(({ sessionId }) => sessionId !== 'title-helper'));
    const helper = calls.find(({ method, params }) => method === 'thread/start' && params.ephemeral)?.params;
    assert.deepEqual(helper.config.mcp_servers, { example: { enabled: false } });
    assert.equal(helper.sandbox, 'read-only');
    const titleTurn = calls.find(({ method, params }) => method === 'turn/start' && params.threadId === 'title-helper');
    assert.equal(titleTurn.params.outputSchema.type, 'object');
    assert.equal((await runtime.listThreads({ host: 'renderer-test' })).threads[0].title, '检查渲染输出');
    existingName = undefined;
    await runtime.startRun({ host: 'renderer-test', cwd: visible.cwd, prompt }).completion;
    await runtime.renameThread({ host: 'renderer-test', id: visible.id, title: '手动设置的名称' });
    completeTitle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(existingName, '手动设置的名称');
    assert.deepEqual(calls.filter(({ method }) => method === 'thread/name/set').map(({ params }) => params.name), ['检查渲染输出', '手动设置的名称']);
  } finally { runtime.shutdown(); }
});

test('native session actions use scoped archive, restore and delete RPCs', async () => {
  const actions = [];
  let active = false;
  const runtime = createCodexRuntime({ connect: async () => ({
    mode: 'shared',
    async request(method, params) {
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: active ? 'active' : 'idle' } } };
      actions.push({ method, params });
      return method === 'thread/list' ? { data: [{ id: 'archived' }] } : {};
    },
    close() {},
  }) });
  try {
    const args = { id: 'to-manage', host: 'renderer-test' };
    active = true;
    await assert.rejects(runtime.deleteThread(args), /正在执行/);
    active = false;
    await runtime.archiveThread(args);
    await runtime.unarchiveThread(args);
    await runtime.deleteThread(args);
    assert.equal((await runtime.listThreads({ host: args.host, archived: true })).threads[0].archived, true);
    assert.deepEqual(actions.slice(0, 3), ['thread/archive', 'thread/unarchive', 'thread/delete'].map(
      (method) => ({ method, params: { threadId: args.id } }),
    ));
    assert.equal(actions[3].params.archived, true);
  } finally { runtime.shutdown(); }
});
