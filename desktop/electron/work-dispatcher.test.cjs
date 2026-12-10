'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createTeamExecution } = require('./team-execution.cjs');
const { createWorkDispatcher } = require('./work-dispatcher.cjs');
const { createWorkItems } = require('./work-items.cjs');

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('opt-in canonical directory serialization holds paths through aliases', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-canonical-queue-'));
  const project = path.join(directory, 'project');
  const alias = path.join(directory, 'same-project');
  await fs.mkdir(project);
  await fs.symlink(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const host = { id: 'local', cwd: project, serializeDirectory: true };
  const data = { workspaces: [{ id: 'personal', taskPrefix: 'CP' }], projects: [], agents: [], squads: [], members: [], runs: [] };
  const work = createWorkItems({ directory: path.join(directory, 'work'), getTeam: () => data, getHosts: () => [host], events: () => {} });
  context.after(async () => { work.shutdown(); await fs.rm(directory, { recursive: true, force: true }); });
  const launches = [];
  const execution = createTeamExecution({ work, team: { load: () => data }, workspace: { load: () => ({ hosts: [host] }) },
    codex: { startRun(options, emit) {
      const id = 'run-' + launches.length;
      let finish;
      const completion = new Promise((resolve) => { finish = resolve; });
      launches.push({ options, finish });
      queueMicrotask(() => emit({ type: 'thread', runId: id, sessionId: 'session-' + id }));
      return { id, completion };
    } },
  });
  const first = work.save({ workspaceId: 'personal', title: 'Real path', hostId: host.id, directory: project });
  const second = work.enqueue({ workspaceId: 'personal', title: 'Alias path', hostId: host.id, directory: alias });
  const running = execution.launchWork(first.id);
  await running.opened;
  const deferred = await execution.launchWork(second.id).completion;
  assert.equal(deferred.code, 'POCKET_DIRECTORY_BUSY');
  assert.equal(work.get(second.id).status, 'queued');
  assert.ok(work.get(second.id).dispatchRequestedAt);
  assert.equal(launches.length, 1);
  launches[0].finish({ status: 'succeeded' });
  await running.completion;
  const admitted = execution.launchWork(second.id);
  await admitted.opened;
  assert.equal(launches.length, 2);
  assert.equal(launches[1].options.cwd, launches[0].options.cwd);
  launches[1].finish({ status: 'succeeded' });
  await admitted.completion;
});

test('only explicitly enqueued work dispatches to Codex, with restart recovery and withdrawal', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-work-queue-'));
  const team = {
    load: () => ({
      workspaces: [{ id: 'personal', taskPrefix: 'CP' }],
      projects: [], members: [], agents: [], squads: [],
    }),
  };
  let hosts = [
    { id: 'local', cwd: directory },
    { id: 'removed', cwd: '/remote', alias: 'removed' },
  ];
  const workspace = {
    load: () => ({ hosts }),
    start() { assert.fail('Ordinary work dispatch must never start a workflow DAG.'); },
  };
  let dispatcher;
  let store;
  context.after(async () => {
    dispatcher?.shutdown();
    store?.shutdown();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const openStore = () => createWorkItems({
    directory,
    getTeam: team.load,
    getHosts: () => hosts,
    events: () => dispatcher?.schedule(),
  });
  const draft = (title) => ({ workspaceId: 'personal', title, description: 'Test direct Codex dispatch.' });

  store = openStore();
  const legacy = store.save({ ...draft('Legacy draft'), dispatchRequestedAt: Date.now() });
  const saved = store.enqueue(draft('Pending across startup'));
  const missing = store.enqueue({ ...draft('Removed environment'), hostId: 'removed' });
  const former = store.enqueue(draft('Previously running'));
  store.save({ id: former.id, status: 'running', runId: 'old-run' }, true);
  assert.equal(legacy.dispatchRequestedAt, undefined);
  assert.equal(store.get(former.id).dispatchRequestedAt, undefined);
  assert.ok(readFileSync(store.filename(saved.id), 'utf8').includes('"dispatchRequestedAt"'));
  store.shutdown();

  hosts = hosts.slice(0, 1);
  store = openStore();
  const calls = [];
  const completions = new Map();
  const codex = {
    startRun(options, emit) {
      const id = 'native-' + (calls.length + 1);
      const sessionId = 'session-' + id;
      const completion = new Promise((resolve) => {
        completions.set(id, (status) => resolve({
          id, sessionId, status, ...(status === 'failed' ? { error: 'Native preflight failed.' } : {}),
        }));
      });
      calls.push({ id, options });
      queueMicrotask(() => emit({ type: 'thread', runId: id, sessionId }));
      return { id, completion };
    },
    cancelRun: async () => true,
  };
  const execution = createTeamExecution({ codex, team, work: store, workspace });
  dispatcher = createWorkDispatcher({ work: store, launchWork: execution.launchWork });
  dispatcher.schedule();

  const withdrawn = store.enqueue(draft('Withdraw before dispatch'));
  assert.equal(store.withdraw(withdrawn.id).dispatchRequestedAt, undefined);
  const edited = store.enqueue(draft('Moved out of queue'));
  assert.equal(store.save({ id: edited.id, status: 'claimed' }).dispatchRequestedAt, undefined);
  store.save({ id: edited.id, status: 'queued' });
  const second = store.enqueue(draft('Second direct task'));
  dispatcher.schedule();
  dispatcher.schedule();
  await tick();

  assert.deepEqual(calls.map(({ options }) => options.prompt.split('\n')[0]), [saved.title, second.title]);
  assert.equal(store.get(saved.id).status, 'running');
  assert.equal(store.get(second.id).status, 'running');
  assert.equal(store.get(saved.id).dispatchRequestedAt, undefined);
  assert.equal(store.get(saved.id).sessionId, 'session-native-1');
  assert.equal(store.get(legacy.id).status, 'queued');
  assert.equal(store.get(withdrawn.id).status, 'queued');
  assert.equal(store.get(edited.id).status, 'queued');
  assert.throws(() => store.withdraw(second.id), /不能撤回/);
  assert.equal(store.get(former.id).status, 'failed');
  assert.match(store.get(former.id).error, /中断/);
  assert.equal(store.get(missing.id).status, 'failed');
  assert.match(store.get(missing.id).error, /环境已移除/);

  completions.get(calls[0].id)('succeeded');
  completions.get(calls[1].id)('failed');
  await tick();
  assert.equal(store.get(saved.id).status, 'done');
  assert.equal(store.get(second.id).status, 'failed');
  assert.equal(store.get(second.id).error, 'Native preflight failed.');
  assert.equal(calls.length, 2);
});

test('Agent queue runs separate sessions for the same Agent and still waits for capacity and dependencies', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-agent-queue-'));
  const host = { id: 'shared', alias: 'fixture', cwd: '/remote/project', maxConcurrent: 2 };
  const agents = ['implementer', 'verifier', 'reporter'].map((id) => ({
    id, name: id, workspaceId: 'personal', hostId: host.id, directory: host.cwd, instructions: id + ' role.',
  }));
  const runs = new Map();
  const team = {
    load: () => ({ workspaces: [{ id: 'personal', taskPrefix: 'CP' }], projects: [], members: [], agents, squads: [],
      runs: [...runs.values()] }),
    recordRun: (run) => runs.set(run.id, { ...runs.get(run.id), ...run }),
  };
  const workspace = {
    load: () => ({ hosts: [host] }),
    start() { assert.fail('Agent queue must launch native Codex directly.'); },
  };
  let dispatcher;
  const work = createWorkItems({
    directory, getTeam: team.load, getHosts: () => [host], events: () => dispatcher?.schedule(),
  });
  context.after(async () => {
    dispatcher?.shutdown();
    work.shutdown();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const calls = [];
  const active = new Map();
  const codex = {
    activeRuns: () => [...active.values()],
    startRun(options, emit) {
      const id = 'run-' + (calls.length + 1);
      const sessionId = 'session-' + id;
      let resolve;
      const completion = new Promise((done) => { resolve = done; });
      const complete = (output) => {
        active.delete(id);
        resolve({ id, sessionId, status: 'succeeded', output });
      };
      calls.push({ options, id, complete });
      active.set(id, { id, sessionId, host: options.host });
      queueMicrotask(() => emit({ type: 'thread', runId: id, sessionId }));
      return { id, completion };
    },
  };
  const execution = createTeamExecution({ codex, team, work, workspace, onAvailable: () => dispatcher.schedule() });
  dispatcher = createWorkDispatcher({ work, launchWork: execution.launchWork, dispatchBlock: execution.dispatchBlock });
  const queue = (title, agentId, priority, more) => work.enqueue({
    workspaceId: 'personal', title, priority, assignee: { kind: 'agent', id: agentId }, ...more,
  });
  const first = queue('Implement first change', 'implementer', 'urgent', { acceptance: 'Show the validation.' });
  const parallel = queue('Implement follow-up', 'implementer', 'high');
  const independent = queue('Verify independently', 'verifier', 'normal');
  const next = queue('Report independent results', 'reporter', 'low');
  const dependent = queue('Report approved result', 'reporter', 'urgent', { dependencies: [first.id] });
  await tick();
  assert.deepEqual(calls.map(({ options }) => options.prompt.split('\n\n')[0]), [first.title, parallel.title]);
  assert.equal(work.get(first.id).status, 'running');
  assert.equal(work.get(parallel.id).status, 'running');
  assert.notEqual(work.get(first.id).sessionId, work.get(parallel.id).sessionId);
  assert.equal(work.get(independent.id).queueReason, '等待执行环境的并发名额');
  assert.equal(work.get(next.id).queueReason, '等待执行环境的并发名额');
  assert.match(work.get(dependent.id).queueReason, /等待前置任务完成 · [A-Z]+-\d+ Implement first change（进行中）/);
  assert.equal(active.size, 2);
  dispatcher.schedule();
  dispatcher.schedule();
  await tick();
  assert.equal(calls.length, 2);

  calls[0].complete('Accepted evidence goes here.');
  await tick();
  assert.equal(work.get(first.id).status, 'review');
  assert.equal(work.get(independent.id).status, 'running');
  assert.equal(work.get(dependent.id).status, 'queued');
  assert.match(calls[2].options.prompt, /Verify independently/);
  assert.equal(active.size, 2);

  calls[1].complete('Follow-up delivered.');
  await tick();
  assert.equal(work.get(next.id).status, 'running');
  assert.equal(work.get(dependent.id).status, 'queued');
  work.save({ id: first.id, status: 'done' });
  await tick();
  assert.equal(work.get(dependent.id).queueReason, '等待执行环境的并发名额');
  calls[3].complete('Reported independently.');
  await tick();
  assert.equal(work.get(dependent.id).status, 'running');
  assert.match(calls[4].options.prompt, /前置任务交付\n### Implement first change\n[\s\S]+状态 · 已完成\nAccepted evidence goes here\./);
  calls[2].complete('Verified.');
  calls[4].complete('Approved result reported.');
  await tick();
  assert.equal(active.size, 0);
  assert.equal(calls.length, 5);
  assert.equal(work.get(dependent.id).status, 'done');
});

test('planning and blocked states persist without dispatch, while an explicit start remains runnable', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-work-stages-'));
  const options = {
    directory,
    getTeam: () => ({ workspaces: [{ id: 'personal', taskPrefix: 'CP' }], projects: [], members: [], agents: [], squads: [] }),
    getHosts: () => [],
    events: () => {},
  };
  let work = createWorkItems(options);
  let dispatcher;
  context.after(async () => {
    dispatcher?.shutdown();
    work.shutdown();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const draft = (title) => ({ workspaceId: 'personal', title });
  const planned = work.enqueue(draft('Return to planning'));
  const blocked = work.enqueue(draft('Pause for information'));
  work.save({ id: planned.id, status: 'backlog' });
  work.save({ id: blocked.id, status: 'blocked' });
  const legacy = work.save({ ...draft('Legacy claimed task'), status: 'claimed' });
  const canceled = work.save({ ...draft('Canceled task'), status: 'canceled' });
  assert.match(readFileSync(work.filename(planned.id), 'utf8'), /待规划/);
  assert.match(readFileSync(work.filename(blocked.id), 'utf8'), /已阻塞/);
  work.shutdown();
  work = createWorkItems(options);
  assert.deepEqual([planned, blocked, legacy, canceled].map(({ id }) => work.get(id).status), ['backlog', 'blocked', 'claimed', 'canceled']);
  assert.equal(work.get(planned.id).dispatchRequestedAt, undefined);
  assert.equal(work.get(blocked.id).dispatchRequestedAt, undefined);

  const launches = [];
  dispatcher = createWorkDispatcher({ work, launchWork(id) {
    launches.push(id);
    work.save({ id, status: 'running', runId: 'test-native-run' }, true);
    return { completion: Promise.resolve({ status: 'succeeded' }) };
  } });
  dispatcher.schedule();
  await tick();
  assert.deepEqual(launches, []);
  work.save({ id: planned.id, status: 'queued' });
  work.enqueue({ id: blocked.id });
  dispatcher.schedule();
  await tick();
  assert.deepEqual(launches, [blocked.id]);
  assert.equal(work.get(planned.id).status, 'queued');
  assert.equal(work.get(blocked.id).status, 'running');
});

test('a running-column drop applies its handoff and queues one dependency-aware Codex run', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-board-dispatch-'));
  const host = { id: 'local', cwd: directory };
  const agents = ['prepare', 'execute'].map((id) => ({ id, name: id, workspaceId: 'personal', hostId: host.id }));
  const project = { id: 'project', workspaceId: 'personal', hostId: host.id, directory,
    customStages: [{ id: 'custom-run', status: 'running' }, { id: 'custom-queue', status: 'queued' }],
    stageHandoffs: {
      queued: { assignee: { kind: 'agent', id: 'prepare' } },
      running: { assignee: { kind: 'agent', id: 'execute' }, autoDispatch: true, instructions: 'Use the execution handoff.' },
    },
  };
  const runs = new Map();
  const team = {
    load: () => ({ workspaces: [{ id: 'personal', taskPrefix: 'CP' }], projects: [project], members: [], agents, squads: [], runs: [...runs.values()] }),
    recordRun: (run) => runs.set(run.id, { ...runs.get(run.id), ...run }),
  };
  let dispatcher;
  const work = createWorkItems({ directory, getTeam: team.load, getHosts: () => [host], events: () => dispatcher?.schedule() });
  context.after(async () => { dispatcher?.shutdown(); work.shutdown(); await fs.rm(directory, { recursive: true, force: true }); });
  const base = { workspaceId: 'personal', projectId: project.id, status: 'backlog' };
  const prerequisite = work.save({ ...base, title: 'Prerequisite' });
  const source = work.save({ ...base, title: 'Dragged card', dependencies: [prerequisite.id], workflowId: 'linked-workflow',
    sourceSessionId: 'source-thread', sourceHostId: host.id, reuseSourceSession: true });
  const launches = [];
  const execute = createTeamExecution({ work, team, workspace: { load: () => ({ hosts: [host] }), start: () => assert.fail('A board drop must launch Codex directly.') },
    codex: { startRun(options, emit) {
      launches.push(options);
      queueMicrotask(() => emit({ type: 'thread', runId: 'native', sessionId: options.sessionId }));
      return { id: 'native', completion: new Promise(() => {}) };
    } },
  });
  dispatcher = createWorkDispatcher({ work, launchWork: execute.launchWork, dispatchBlock: execute.dispatchBlock });
  const drop = { id: source.id, workspaceId: source.workspaceId, dispatchToRunning: true, customStageId: 'custom-run' };
  assert.throws(() => work.enqueue({ ...drop, customStageId: 'custom-queue' }), /进行中/);
  const pending = work.enqueue(drop);
  assert.equal(pending.status, 'queued');
  assert.equal(pending.customStageId, 'custom-run');
  assert.equal(pending.assignee.id, 'execute');
  assert.equal(pending.stageHandoff.stage, 'running');
  assert.equal(work.enqueue(drop).dispatchRequestedAt, pending.dispatchRequestedAt);
  await tick();
  assert.match(work.get(source.id).queueReason, /等待前置任务完成/);
  assert.equal(launches.length, 0);

  work.save({ id: prerequisite.id, status: 'done' });
  await tick();
  const active = work.enqueue(drop);
  assert.equal(active.status, 'running');
  assert.equal(active.customStageId, 'custom-run');
  assert.equal(active.sessionId, 'source-thread');
  assert.equal(launches.length, 1);
  assert.equal(launches[0].sessionId, 'source-thread');
});
