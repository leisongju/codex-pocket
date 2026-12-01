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
