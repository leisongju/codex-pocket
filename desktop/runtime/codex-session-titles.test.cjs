const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCodexRuntime } = require('./codex.cjs');
const { describeThread } = require('./codex-presentation.cjs');
const { createSessionTitles, nativeTitle } = require('./codex-session-titles.cjs');

test('catalog rows preserve native sub-agent identity and compact the visible preview', () => {
  const source = { subAgent: { thread_spawn: { parent_thread_id: 'parent', agent_nickname: 'Mira', agent_role: 'reviewer' } } };
  const child = describeThread({ id: 'child', source, name: '核对结果', preview: '请核对\n\n结果。' }, 'local');
  assert.equal(child.parentThreadId, 'parent');
  assert.equal(child.agentNickname, 'Mira');
  assert.equal(child.agentRole, 'reviewer');
  assert.equal(child.preview, '请核对 结果。');
  const explicit = describeThread({ id: 'child', source, agentNickname: 'Atlas', agentRole: 'planner' }, 'local');
  assert.equal(explicit.agentNickname, 'Atlas');
  assert.equal(explicit.agentRole, 'planner');
  const regular = describeThread({ id: 'regular', source: 'cli', preview: '🌙'.repeat(200) }, 'local');
  assert.equal(regular.agentNickname, null);
  assert.equal(regular.preview, '🌙'.repeat(180));
});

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
    assert.equal(helper.sandbox, 'danger-full-access');
    const titleTurn = calls.find(({ method, params }) => method === 'turn/start' && params.threadId === 'title-helper');
    assert.equal(titleTurn.params.outputSchema.type, 'object');
    assert.equal(titleTurn.params.input[0].text, prompt);
    assert.match(helper.developerInstructions, /36 characters/);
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

test('only board continuity replaces an archived or missing worker thread before native turn submission', async () => {
  const calls = [];
  let receive;
  let mode = 'archived';
  const thread = { id: 'prior', cwd: '/workspace', name: 'Work', status: { type: 'idle' } };
  const connection = {
    mode: 'shared',
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/read') {
        if (mode === 'deleted') throw new Error('no rollout found for thread id prior');
        if (mode === 'cold' || mode === 'cold-deleted') throw new Error('thread not loaded: prior');
        if (mode === 'read-offline') throw new Error('Connection closed');
        return { thread: { ...thread, archived: mode === 'archived', status: { type: mode === 'busy' ? 'active' : 'idle' } } };
      }
      if (method === 'thread/resume') {
        if (mode === 'cold-deleted') throw new Error('no rollout found for thread id prior');
        return { thread };
      }
      if (method === 'thread/start') return { thread: { ...thread, id: 'fresh' } };
      if (method === 'turn/start') {
        if (mode === 'lost-ack') throw new Error('Connection closed');
        const turn = { id: 'completed-turn', status: 'completed' };
        setImmediate(() => receive({ method: 'turn/completed', params: { threadId: params.threadId, turn } }, connection));
        return { turn };
      }
      throw new Error('Unexpected ' + method);
    },
    close() {},
  };
  const runtime = createCodexRuntime({ async connect(_, callback) { receive = callback; return connection; } });
  const options = { host: 'fixture', cwd: '/workspace', prompt: 'Current shared briefing', instructions: 'Only my role', sessionId: 'prior' };
  try {
    for (mode of ['archived', 'deleted']) {
      calls.length = 0;
      const result = await runtime.startRun({ ...options, replaceMissingWorkThread: true }).completion;
      assert.equal(result.sessionId, 'fresh');
      assert.equal(result.status, 'succeeded');
      assert.deepEqual(calls.map(({ method }) => method), ['thread/read', 'thread/start', 'turn/start']);
      assert.equal(calls[1].params.developerInstructions, options.instructions);
      assert.equal(calls[2].params.input[0].text, options.prompt);
    }
    for (mode of ['busy', 'read-offline', 'lost-ack', 'deleted']) {
      calls.length = 0;
      const result = await runtime.startRun({ ...options, replaceMissingWorkThread: mode !== 'deleted' }).completion;
      assert.equal(result.status, 'failed');
      assert.ok(calls.every(({ method }) => method !== 'thread/start'));
      assert.equal(calls.filter(({ method }) => method === 'turn/start').length, mode === 'lost-ack' ? 1 : 0);
    }
    for (mode of ['cold', 'cold-deleted']) {
      calls.length = 0;
      const result = await runtime.startRun({ ...options, replaceMissingWorkThread: true }).completion;
      assert.equal(result.status, 'succeeded');
      assert.equal(result.sessionId, mode === 'cold' ? 'prior' : 'fresh');
      assert.equal(calls[1].method, 'thread/resume');
      assert.equal(calls.filter(({ method }) => method === 'turn/start').length, 1);
    }
    for (mode of ['cold', 'cold-deleted', 'lost-ack']) {
      calls.length = 0;
      const result = await runtime.startRun({ ...options, planning: true }).completion;
      assert.equal(result.status, mode === 'cold' ? 'succeeded' : 'failed');
      assert.equal(result.sessionId, 'prior');
      assert.equal(result.code, mode === 'cold-deleted' ? 'POCKET_THREAD_MISSING' : undefined);
      assert.deepEqual(calls.map(({ method }) => method), [
        'thread/read', 'thread/resume', ...(mode === 'cold-deleted' ? [] : ['turn/start']),
      ]);
    }
  } finally { runtime.shutdown(); }
});

const taskTitle = 'V27 斜面标签线性度诊断与斜率图';
const preview = taskTitle + '\n\nCP-15 · 卡片 ID b2d66a27-6c0d-4186-a6b9-3b37c84a1ed5\n\n开始执行';

test('a task briefing does not expose its card ID as the title', () => {
  assert.equal(nativeTitle({ name: null, preview }), taskTitle);
  assert.equal(nativeTitle({ name: null, preview: '# ' + preview }), taskTitle);
  assert.equal(nativeTitle({ name: '自定义标题', preview }), '自定义标题');
  assert.equal(nativeTitle({ preview: '编辑任务卡 · 卡片 ID 示例' }), '编辑任务卡 · 卡片 ID 示例');
});

test('the first task turn saves a native title and respects an existing name', async () => {
  const writes = [];
  const titles = createSessionTitles({ onTitle: (...fields) => writes.push(fields) });
  let name;
  const connection = {
    request(method, params) {
      if (method === 'thread/read') return { thread: { name } };
      assert.equal(method, 'thread/name/set');
      name = params.name;
    },
  };
  const parameters = { connection, host: 'wgc', sessionId: 'native-task', taskTitle };
  await titles.generate(parameters);
  await titles.generate({ ...parameters, taskTitle: '不得覆盖已保存标题' });
  assert.equal(name, taskTitle);
  assert.deepEqual(writes, [['wgc', 'native-task', taskTitle]]);
});
