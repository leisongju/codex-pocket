const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCodexRuntime } = require('./codex.cjs');
const { describeThread } = require('./codex-presentation.cjs');
const { createSessionTitles, nativeTitle, sessionTitlePrompt } = require('./codex-session-titles.cjs');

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

const taskTitle = 'V27 斜面标签线性度诊断与斜率图';
const preview = taskTitle + '\n\nCP-15 · 卡片 ID b2d66a27-6c0d-4186-a6b9-3b37c84a1ed5\n\n开始执行';
for (const [kind, options, source] of [
  ['chat', { prompt: '完整原始提示词'.repeat(20) + '，检查 Blender 渲染输出，记录检查结果。' }, null],
  ['board', { prompt: '执行简报', trackWorkTurn: true, titleText: 'CP-21B · 完成全部 Blender 写实场景建模、渲染与逐眼验收' },
    '完成全部 Blender 写实场景建模、渲染与逐眼验收'],
  ['briefing', { prompt: preview, trackWorkTurn: true }, taskTitle],
  ['workflow', { prompt: '工作流的完整上下文', titleText: '检查渲染' }, '检查渲染'],
  ['goal', { objective: '检查十景的渲染输出' }, '检查十景的渲染输出'],
]) test('a new ' + kind + ' gets a native title from an ephemeral structured turn', async () => {
  const expected = '检查渲染输出';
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
      if (method === 'thread/goal/set') return { goal: params };
      if (method === 'thread/name/set') { existingName = params.name; return {}; }
      if (method === 'thread/list') return { data: [{ ...visible, name: existingName }], nextCursor: null };
      if (method === 'thread/unsubscribe') return {};
      if (method === 'turn/start') {
        const threadId = params.threadId;
        const turn = { id: threadId + '-turn', status: 'completed' };
        if (threadId === 'title-helper') {
          completeTitle = () => {
            send('item/completed', { threadId, turnId: turn.id, item: {
              id: 'title', type: 'agentMessage', text: JSON.stringify({ title: expected }),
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
    const args = { host: 'renderer-test', cwd: visible.cwd, ...options };
    const start = async () => {
      if (kind === 'goal') {
        const result = await runtime.startGoal(args);
        assert.equal(result.goal.objective, options.objective);
        await new Promise((resolve) => setImmediate(resolve));
      } else {
        const run = await runtime.startRun(args).completion;
        assert.equal(run.status, 'succeeded');
      }
    };
    await start();
    assert.ok(completeTitle);
    assert.equal(existingName, undefined);
    completeTitle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(existingName, expected);
    assert.ok(events.some(({ method, sessionId }) => method === 'thread/name/updated' && sessionId === 'visible'));
    assert.ok(events.every(({ sessionId }) => sessionId !== 'title-helper'));
    const helper = calls.find(({ method, params }) => method === 'thread/start' && params.ephemeral)?.params;
    assert.deepEqual(helper.config.mcp_servers, { example: { enabled: false } });
    assert.equal(helper.sandbox, 'danger-full-access');
    const titleTurn = calls.find(({ method, params }) => method === 'turn/start' && params.threadId === 'title-helper');
    assert.equal(titleTurn.params.outputSchema.type, 'object');
    assert.equal(titleTurn.params.input[0].text, source || args.prompt);
    assert.match(helper.developerInstructions, /Omit task numbers/);
    assert.doesNotMatch(helper.developerInstructions, /Pocket adds|CP-\d+/);
    assert.equal((await runtime.listThreads({ host: 'renderer-test' })).threads[0].title, expected);
    existingName = undefined;
    await start();
    await runtime.renameThread({ host: 'renderer-test', id: visible.id, title: '手动设置的名称' });
    completeTitle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(existingName, '手动设置的名称');
    assert.deepEqual(calls.filter(({ method }) => method === 'thread/name/set').map(({ params }) => params.name), [expected, '手动设置的名称']);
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

test('a task briefing does not expose its card ID as the title', () => {
  assert.equal(nativeTitle({ name: null, preview }), taskTitle);
  assert.equal(nativeTitle({ name: null, preview: '# ' + preview }), taskTitle);
  assert.equal(nativeTitle({ preview: 'CP-21B · 卡片 ID abc-123\r\n\r\n多场景验收' }), '多场景验收');
  assert.equal(nativeTitle({ preview: '渲染验证\n\n#7 · 卡片 ID abc-123' }), '渲染验证');
  assert.equal(nativeTitle({ preview: 'CP-15 · ' + preview }), taskTitle);
  assert.equal(nativeTitle({ preview: 'CP-15：' + preview }), taskTitle);
  assert.equal(nativeTitle({ preview: 'CP-15 · 卡片 ID abc' }), '未命名会话');
  assert.equal(nativeTitle({ preview: 'GPT-4 模型检查\n\nCP-15 · 卡片 ID abc' }), 'GPT-4 模型检查');
  assert.equal(nativeTitle({ name: 'CP-15 · 自定义标题', preview }), 'CP-15 · 自定义标题');
  assert.equal(nativeTitle({ preview: '编辑任务卡 · 卡片 ID 示例' }), '编辑任务卡 · 卡片 ID 示例');
});

test('only the subject of a task briefing reaches the ordinary chat title generator', () => {
  const prompt = '继续核查';
  assert.equal(sessionTitlePrompt({ newThread: false, prompt }), undefined);
  assert.equal(sessionTitlePrompt({ newThread: false, preview, prompt }), taskTitle);
  assert.equal(sessionTitlePrompt({ newThread: true, prompt: preview, titleText: 'CP-15：' + taskTitle }), taskTitle);
  assert.equal(sessionTitlePrompt({ newThread: true, prompt: '#7 · 卡片 ID abc\n\n#7 渲染验证' }), '渲染验证');
  assert.equal(sessionTitlePrompt({ newThread: true, prompt: 'GPT-4 性能如何' }), 'GPT-4 性能如何');
  assert.equal(sessionTitlePrompt({ newThread: true, prompt: 'CP-15 · 卡片 ID abc' }), '');
});

async function generateTitle(outputs, { names = [] } = {}) {
  const writes = [];
  const calls = [];
  const titles = createSessionTitles({ onTitle: (...fields) => writes.push(fields) });
  const connection = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/read') return { thread: { name: names.shift() } };
      if (method === 'config/read') return { config: {} };
      if (method === 'thread/start') return { thread: { id: 'helper' } };
      if (method === 'turn/start') {
        const threadId = params.threadId;
        const turn = { id: 'turn-' + outputs.length, status: 'completed' };
        const title = outputs.shift();
        if (title instanceof Error) throw title;
        setImmediate(() => {
          const item = { type: 'agentMessage', text: JSON.stringify({ title }) };
          titles.handle('wgc', { method: 'item/completed', params: { threadId, turnId: turn.id, item } }, connection);
          titles.handle('wgc', { method: 'turn/completed', params: { threadId, turn } }, connection);
        });
        return { turn };
      }
      return {};
    },
  };
  await titles.generate({ connection, host: 'wgc', sessionId: 'target', prompt: taskTitle });
  const saved = calls.filter(c => c.method === 'thread/name/set').map(c => c.params.name);
  assert.deepEqual(writes, saved.map(name => ['wgc', 'target', name]));
  return { saved, calls: calls.map(c => c.method) };
}

test('automatic titles omit the label and never replace pre-existing or concurrently set names', async () => {
  const short = '纹理泄露与多样场景';
  const named = await generateTitle(['“CP-21B · ' + short + '”']);
  assert.deepEqual(named.saved, [short]);
  const existing = await generateTitle([short], { names: ['用户保留的完整名称'.repeat(10)] });
  assert.deepEqual(existing.calls, ['thread/read']);
  const renamed = await generateTitle([short], { names: [null, '另一个设备已改名'] });
  assert.deepEqual(renamed.saved, []);
});

test('oversized output gets one rewrite in the same helper, never a persisted ellipsis', async () => {
  const long = '传感器采样、噪声与读出退化研究及实拍验证'.repeat(3);
  const short = 'RAW 传感器退化仿真';
  const { saved, calls } = await generateTitle([long, short]);
  assert.deepEqual(saved, [short]);
  assert.equal(calls.filter(m => m === 'thread/start').length, 1);
  assert.equal(calls.filter(m => m === 'turn/start').length, 2);
  assert.equal(calls.filter(m => m === 'thread/unsubscribe').length, 1);
  assert.equal(calls.includes('turn/interrupt'), false);
  for (const invalid of ['不完整…', '截断...', 'CP-21 · ', '卡片 ID 123', long, '', null]) {
    const result = await generateTitle([invalid, invalid]);
    assert.deepEqual(result.saved, []);
    assert.equal(result.calls.filter(m => m === 'turn/start').length, 2);
  }
  const failed = await generateTitle([new Error('offline')]);
  assert.deepEqual(failed.saved, []);
  assert.equal(failed.calls.filter(m => m === 'turn/start').length, 1);
});
