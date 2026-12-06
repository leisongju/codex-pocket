'use strict';

const { randomUUID } = require('node:crypto');

const demoHost = 'pocket-demo';
const demoDirectory = '/demo/codex-pocket';

function createDemoRuntime({ onEvent = () => {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const samples = [
    {
      id: 'demo-project', title: '梳理项目入口', minutesAgo: 3,
      prompt: '帮我梳理桌面端项目的主要入口和建议的验证范围。',
      reply: '我会先从 **应用入口、Codex 会话、工作流** 三部分梳理。\n\n- 应用入口负责窗口与本地设置。\n- 会话负责历史、草稿和实时回复。\n- 工作流记录任务依赖、运行状态和对应会话。\n\n首轮验证可以覆盖新建会话、续聊以及失败后重试。',
    },
    {
      id: 'demo-workflow', title: '安排并行检查', minutesAgo: 24,
      prompt: '怎样安排一个包含并行任务的交付检查工作流？',
      reply: '先建一个「了解项目」任务，再连到「检查实现」和「核对测试」。这两项可以同时运行。「汇总交付」依赖两项检查，等它们成功后启动。\n\n可以在工作台打开示例工作流查看节点和连线。',
    },
    {
      id: 'demo-history', title: '检查历史记录', minutesAgo: 61,
      prompt: '请整理会话历史的核对项目。',
      reply: '1. 选一个已有会话，确认最近一页可读。\n2. 加载更早的消息，检查当前阅读位置。\n3. 切换项目并返回，确认选中的会话与草稿仍在。',
    },
  ];
  const threads = new Map(samples.map(({ id, title, minutesAgo, prompt, reply }) => [
    id,
    {
      id, title, cwd: demoDirectory, updatedAt: now - minutesAgo * 60, host: demoHost,
      status: 'idle', messages: [
        { id: id + '-question', role: 'user', text: prompt, startedAt: (now - minutesAgo * 60 - 10) * 1000 },
        { id: id + '-answer', role: 'assistant', text: reply, completedAt: (now - minutesAgo * 60) * 1000 },
      ],
    },
  ]));
  const runs = new Map();
  const goals = new Map();

  function get(id) {
    const thread = threads.get(id);
    if (!thread) throw new Error('找不到此演示会话。');
    return thread;
  }

  function summary({ messages, archived, ...thread }) {
    return { ...thread, archived: Boolean(archived) };
  }

  function publish(run, event) {
    const payload = { runId: run.id, sessionId: run.thread.id, host: demoHost, ...event };
    onEvent(payload);
    run.onEvent?.(payload);
  }

  function finish(run, status) {
    if (!runs.delete(run.id)) return false;
    clearTimeout(run.timer);
    run.thread.status = 'idle';
    run.thread.updatedAt = Math.floor(Date.now() / 1000);
    if (run.text) run.thread.messages.push({ id: run.itemId, role: 'assistant', text: run.text });
    const result = { id: run.id, runId: run.id, sessionId: run.thread.id, host: demoHost, status, output: run.text };
    run.resolve(result);
    publish(run, { type: 'status', ...result });
    return true;
  }

  function startRun({ prompt, sessionId, cwd } = {}, handler) {
    const text = typeof prompt === 'string' ? prompt.trim() : '';
    if (!text) throw new Error('输入一条演示消息。');
    const thread = sessionId ? get(sessionId) : {
      id: randomUUID(), title: text.slice(0, 34), cwd: cwd || demoDirectory, host: demoHost,
      status: 'idle', updatedAt: Math.floor(Date.now() / 1000), messages: [],
    };
    if (thread.status === 'active') throw new Error('此演示会话正在回复。');
    threads.set(thread.id, thread);
    thread.status = 'active';
    const id = randomUUID();
    let resolve;
    const completion = new Promise((done) => { resolve = done; });
    const run = { id, thread, itemId: id + '-answer', onEvent: handler, resolve, text: '' };
    runs.set(id, run);
    thread.messages.push({ id: id + '-input', clientId: id, role: 'user', text });
    const excerpts = [
      '这是一条**离线演示回复**。\n\n',
      '我收到的消息是：\n\n> ',
      text.slice(0, 100).replace(/\s+/g, ' '),
      '\n\n你可以继续输入、切换会话或停止回复。',
    ];
    function advance(index) {
      const delta = excerpts[index];
      const final = index === excerpts.length - 1;
      run.text += delta;
      publish(run, { type: 'message', itemId: run.itemId, text: run.text, delta, final, phase: 'final_answer' });
      if (final) finish(run, 'succeeded');
      else run.timer = setTimeout(() => advance(index + 1), 160);
    }
    run.timer = setTimeout(() => {
      publish(run, { type: 'status', status: 'running' });
      publish(run, { type: 'thread', thread: summary(thread) });
      advance(0);
    }, 60);
    return { id, completion };
  }

  return {
    status: () => ({ available: true, host: demoHost, version: '离线演示', mode: 'demo' }),
    listThreads: ({ query, cwd, cursor, limit = 40, archived = false } = {}) => {
      const term = query?.trim().toLowerCase();
      const rows = [...threads.values()]
        .filter((thread) => Boolean(thread.archived) === archived && (!cwd || thread.cwd === cwd) &&
          (!term || thread.title.toLowerCase().includes(term)))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const offset = Number(cursor) || 0;
      return {
        threads: rows.slice(offset, offset + limit).map(summary),
        nextCursor: offset + limit < rows.length ? String(offset + limit) : null,
      };
    },
    readThread: ({ id, cursor, limit = 100 }) => {
      const thread = get(id);
      const end = Math.max(0, thread.messages.length - (Number(cursor) || 0));
      const start = Math.max(0, end - limit);
      return {
        thread: summary(thread), messages: thread.messages.slice(start, end),
        nextCursor: start > 0 ? String(thread.messages.length - start) : null,
      };
    },
    getCodexDefaults: () => ({ model: 'pocket-demo', effort: 'medium' }),
    listModels: () => [{
      id: 'pocket-demo', model: 'pocket-demo', displayName: '演示模型', isDefault: true, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium' }], serviceTiers: [],
    }],
    startRun,
    activeRuns: () => [...runs.values()].map(({ id, thread }) => ({
      id, runId: id, sessionId: thread.id, host: demoHost, cwd: thread.cwd, status: 'running',
    })),
    cancelRun: (id) => runs.has(id) && finish(runs.get(id), 'canceled'),
    cancelThread: ({ id }) => {
      const run = [...runs.values()].find(({ thread }) => thread.id === id);
      return run ? finish(run, 'canceled') : false;
    },
    listQueue: () => ({ items: [], nextCursor: null }),
    renameThread: ({ id, title, name }) => {
      const label = (title ?? name)?.trim();
      if (!label) throw new Error('请输入会话名称。');
      get(id).title = label;
    },
    archiveThread: ({ id }) => { get(id).archived = true; },
    unarchiveThread: ({ id }) => { get(id).archived = false; },
    deleteThread: ({ id }) => {
      if (get(id).status === 'active') throw new Error('请先结束正在执行的会话。');
      threads.delete(id);
      goals.delete(id);
    },
    getGoal: ({ id }) => goals.get(id) ?? null,
    startGoal: ({ objective, cwd, tokenBudget }) => {
      const text = objective?.trim();
      if (!text) throw new Error('请输入演示目标。');
      const id = randomUUID();
      const thread = { id, title: text.slice(0, 34), cwd: cwd || demoDirectory, host: demoHost,
        status: 'idle', updatedAt: Math.floor(Date.now() / 1000), messages: [] };
      const goal = { objective: text, status: 'active', tokenBudget: tokenBudget ?? null, tokensUsed: 0, timeUsedSeconds: 0 };
      threads.set(id, thread);
      goals.set(id, goal);
      return { thread: summary(thread), goal };
    },
    setGoal: ({ id, objective, status, tokenBudget }) => {
      get(id);
      const previous = goals.get(id);
      const next = {
        objective: objective?.trim() || previous?.objective,
        status: status || previous?.status || 'active',
        tokenBudget: tokenBudget === undefined ? previous?.tokenBudget ?? null : tokenBudget,
        tokensUsed: previous?.tokensUsed ?? 0,
        timeUsedSeconds: previous?.timeUsedSeconds ?? 0,
      };
      if (!next.objective) throw new Error('请输入演示目标。');
      goals.set(id, next);
      return next;
    },
    clearGoal: ({ id }) => goals.delete(id),
    compact: ({ id }) => {
      get(id).messages.push({
        id: randomUUID(), role: 'activity', kind: 'contextCompaction', label: '演示上下文压缩', text: '已模拟上下文压缩。',
      });
    },
    shutdown: () => { for (const run of runs.values()) finish(run, 'canceled'); },
  };
}

module.exports = { createDemoRuntime, demoHost, demoDirectory };
