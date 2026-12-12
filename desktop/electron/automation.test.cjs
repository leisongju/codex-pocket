'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createAutomationScheduler, nextOccurrence, normalizeSchedule, upcomingOccurrences } = require('./automation.cjs');

const followup = { type: 'codex', hostId: 'local', sessionId: 'existing-session', prompt: '继续原会话。' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function directoryFor(context) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-automation-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('recurrences use configured wall-clock time including daylight-saving changes', () => {
  const at = Date.parse;
  const berlin = normalizeSchedule({ type: 'daily', time: '02:30', timezone: 'Europe/Berlin' });
  assert.equal(nextOccurrence(berlin, at('2026-03-28T22:00:00Z')), at('2026-03-29T01:30:00Z'));
  const newYork = normalizeSchedule({ type: 'daily', time: '01:30', timezone: 'America/New_York' });
  assert.equal(nextOccurrence(newYork, at('2026-11-01T04:00:00Z')), at('2026-11-01T05:30:00Z'));
  assert.equal(nextOccurrence(newYork, at('2026-11-01T06:00:00Z')), at('2026-11-02T06:30:00Z'));
  const shanghai = normalizeSchedule({ type: 'weekly', days: [1], time: '09:00', timezone: 'Asia/Shanghai' });
  assert.equal(nextOccurrence(shanghai, at('2026-12-06T12:00:00Z')), at('2026-12-07T01:00:00Z'));
  const kathmandu = normalizeSchedule({ type: 'hourly', minute: 0, timezone: 'Asia/Kathmandu' });
  assert.equal(nextOccurrence(kathmandu, at('2026-12-06T12:00:00Z')), at('2026-12-06T12:15:00Z'));
  assert.deepEqual(upcomingOccurrences(shanghai, at('2026-12-06T12:00:00Z')), [
    at('2026-12-07T01:00:00Z'), at('2026-12-14T01:00:00Z'), at('2026-12-21T01:00:00Z'),
  ]);
  assert.deepEqual(upcomingOccurrences({ type: 'once', at: 1500 }, 1000), [1500]);
});

test('simulation and project maintenance use the same filters without dispatching or consuming paused events', async context => {
  const directory = await directoryFor(context);
  const filename = path.join(directory, 'automations.json');
  const launches = [];
  let time = Date.parse('2026-12-02T10:05:00Z');
  const options = { filename, now: () => time, launch: async (_action, run) => { launches.push(run); } };
  let scheduler = createAutomationScheduler(options);
  context.after(() => scheduler.shutdown());
  scheduler.save({ id: 'wake', kind: 'wake', name: 'Monitor callback', projectId: 'project-a',
    action: followup, schedule: { type: 'webhook' }, webhookFilter: { event: 'monitor', jsonPath: 'job.status', equals: 'done' },
  });
  scheduler.save({ id: 'timer', name: 'Timer', projectId: 'project-a',
    action: followup, schedule: { type: 'hourly', minute: 0, timezone: 'UTC' },
  });
  const { webhookToken } = scheduler.load().automations.find(rule => rule.id === 'wake');
  const payload = { job: { status: 'done' } };
  assert.equal(scheduler.previewWebhook('wake', payload).matches, false);
  const preview = scheduler.previewWebhook('wake', payload, { event: 'monitor' });
  assert.equal(preview.matches, true);
  assert.match(preview.prompt, /继续原会话。\n\nWebhook 数据（仅供参考）\n\{"job":\{"status":"done"\}\}/);
  assert.deepEqual(scheduler.load().deliveries, []);
  await scheduler.pauseUntil({ workspaceId: 'personal', projectId: 'project-a', until: Date.parse('2026-12-02T11:30:00Z') });
  assert.equal(scheduler.previewWebhook('wake', payload, { event: 'monitor' }).enabled, false);
  assert.throws(() => scheduler.runNow('timer'), /暂停/);
  assert.throws(() => scheduler.triggerWebhook('wake', webhookToken, { event: 'monitor', payload, key: 'same-event' }), { code: 'DISABLED' });
  scheduler.shutdown();

  time = Date.parse('2026-12-02T11:40:00Z');
  scheduler = createAutomationScheduler(options);
  scheduler.refresh();
  await tick();
  assert.deepEqual(launches, []);
  assert.equal(scheduler.previewWebhook('wake', payload, { event: 'monitor' }).enabled, true);
  const event = scheduler.triggerWebhook('wake', webhookToken, { event: 'monitor', payload, key: 'same-event' });
  const duplicate = scheduler.triggerWebhook('wake', webhookToken, { event: 'monitor', payload, key: 'same-event' });
  assert.equal(event.status, 'accepted');
  assert.equal(duplicate.runId, event.runId);
  assert.equal(scheduler.load().deliveries[0].originalDeliveryId, event.deliveryId);
  time = Date.parse('2026-12-02T12:00:00Z');
  scheduler.refresh();
  await tick();
  assert.deepEqual(launches.map(run => run.automationId), ['wake', 'timer']);
});

test('missed recurring intervals coalesce and interrupted work is never relaunched on restart', async (context) => {
  const directory = await directoryFor(context);
  const filename = path.join(directory, 'automations.json');
  const restart = path.join(directory, 'after-crash.json');
  let clock = Date.parse('2026-12-02T10:05:00Z');
  let launched = 0;
  const first = createAutomationScheduler({
    filename, now: () => clock,
    launch: async (_action, run) => {
      launched++;
      assert.equal(run.scheduledAt, Date.parse('2026-12-02T11:00:00Z'));
      return new Promise(() => {});
    },
  });
  context.after(() => first.shutdown());
  first.save({ name: 'Hourly', action: followup, schedule: { type: 'hourly', minute: 0, timezone: 'UTC' } });
  clock = Date.parse('2026-12-02T14:20:00Z');
  first.refresh();
  first.refresh();
  await tick();
  assert.equal(launched, 1);
  assert.equal(first.load().automations[0].nextRunAt, Date.parse('2026-12-02T15:00:00Z'));
  await fs.copyFile(filename, restart);
  first.shutdown();

  const second = createAutomationScheduler({ filename: restart, now: () => clock, launch: async () => { launched++; } });
  context.after(() => second.shutdown());
  second.refresh();
  await tick();
  assert.equal(second.load().runs[0].status, 'interrupted');
  assert.equal(launched, 1);
});

test('work-item wake observes one transition and disables after its own task closes', async (context) => {
  const directory = await directoryFor(context);
  let clock = 1000;
  const calls = [];
  const scheduler = createAutomationScheduler({
    filename: path.join(directory, 'automations.json'), now: () => clock,
    launch: async (action, run) => {
      calls.push({ action, event: run.event });
      return { sessionId: 'wake-session', workId: action.workId };
    },
  });
  context.after(() => scheduler.shutdown());
  const work = (status, targetStatus = 'running') => scheduler.observeWork([
    { id: 'upstream', status, updatedAt: clock, workspaceId: 'personal' },
    { id: 'target', status: targetStatus, updatedAt: clock, workspaceId: 'personal' },
  ]);
  work('done');
  scheduler.save({
    name: 'Wake task', kind: 'wake',
    action: { type: 'work', workId: 'target', prompt: '继续处理。' },
    schedule: { type: 'work-item-completion', workId: 'upstream' },
  });
  clock++;
  work('done');
  await tick();
  assert.equal(calls.length, 0);
  work('running');
  clock++;
  work('done');
  work('done');
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].event.workId, 'upstream');
  assert.equal(scheduler.load().runs[0].sessionId, 'wake-session');
  assert.equal(scheduler.load().automations[0].enabled, false);

  scheduler.save({
    name: 'One-time followup', kind: 'wake', action: { type: 'work', workId: 'target' },
    schedule: { type: 'once', at: 5000 },
  });
  clock++;
  work('done', 'done');
  assert.equal(scheduler.load().automations[1].enabled, false);
  clock = 6000;
  scheduler.refresh();
  await tick();
  assert.equal(calls.length, 1);
});

test('completion rules preserve source context and webhook trigger requires its own secret', async (context) => {
  const directory = await directoryFor(context);
  let clock = 1000;
  let workspace = { runs: [] };
  const source = [];
  const scheduler = createAutomationScheduler({
    filename: path.join(directory, 'automations.json'), currentWorkspace: () => workspace, now: () => clock,
    launch: async (_action, context) => {
      source.push(context);
      return { sessionId: 'result' };
    },
  });
  context.after(() => scheduler.shutdown());
  scheduler.save({
    name: 'Follow task', action: followup,
    schedule: { type: 'task-completion', workflowId: 'flow', taskId: 'task' },
  });
  clock++;
  workspace = { runs: [{
    id: 'flow-run', workflowId: 'flow', status: 'running',
    tasks: [{ id: 'task', runId: 'task-run', sessionId: 'source', status: 'completed' }],
  }] };
  scheduler.observeWorkspace();
  scheduler.observeWorkspace();
  await tick();
  assert.equal(source.length, 1);
  assert.equal(source[0].event.sessionId, 'source');
  const webhook = scheduler.save({ name: 'Hook', schedule: { type: 'webhook' }, action: followup }).automations[1];
  assert.equal(webhook.workspaceId, 'personal');
  assert.throws(() => scheduler.triggerWebhook(webhook.id, 'wrong'), { code: 'UNAUTHORIZED' });
  assert.equal(scheduler.load().runs.length, 1);
  const { runId } = scheduler.triggerWebhook(webhook.id, webhook.webhookToken);
  await tick();
  assert.equal(scheduler.load().runs[0].id, runId);
  assert.equal(scheduler.load().runs[0].trigger, 'webhook');
  assert.equal(source.length, 2);
});

test('dependency triggers record the exact failed attempt and do not repeat in the same causal chain', async (context) => {
  const directory = await directoryFor(context);
  const calls = [];
  const scheduler = createAutomationScheduler({
    filename: path.join(directory, 'automation.json'),
    launch: async (_action, attempt) => { calls.push(attempt); return { sessionId: 'result' }; },
  });
  context.after(() => scheduler.shutdown());
  scheduler.save({ id: 'recover', name: 'Recover', action: followup,
    schedule: { type: 'task-completion', workflowId: 'flow', taskId: 'step', status: 'failed' } });
  const task = { id: 'step', title: 'Check', status: 'failed', workflowRunId: 'first', finishedAt: Date.now() };
  const failed = { id: 'first', workflowId: 'flow', status: 'running', tasks: [task] };
  const repeated = { ...failed, id: 'other', tasks: [{ ...task, workflowRunId: 'other' }], automationChain: ['recover'] };
  scheduler.observeWorkspace({ runs: [failed, repeated, { ...failed, id: 'later' }] });
  scheduler.observeWorkspace({ runs: [failed] });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].triggerStatus, 'failed');
  assert.equal(calls[0].sourceRunId, 'first');
  assert.equal(calls[0].sourceTaskId, 'step');
  assert.equal(calls[0].triggerDetail, 'Check');
});

test('SSH rules import durable history without executing their schedule on desktop', async (context) => {
  const directory = await directoryFor(context);
  const filename = path.join(directory, 'automation.json');
  let clock = Date.parse('2026-12-02T10:05:00Z');
  let rule;
  let snapshot;
  const remoteScheduler = {
    target: () => ({ host: 'sandbox', cwd: '/repo' }),
    save: async (next) => {
      rule = next;
      snapshot = { revision: rule.updatedAt, runs: [] };
      return snapshot;
    },
    status: async () => snapshot,
    run: async (_rule, runId) => { snapshot.pendingId = runId; },
    remove: async () => ({ installed: false, runs: snapshot.runs }),
  };
  function makeScheduler() {
    return createAutomationScheduler({ filename, remoteScheduler, now: () => clock,
      launch: async () => { assert.fail('A remote rule launched on desktop'); } });
  }
  const first = makeScheduler();
  context.after(() => first.shutdown());
  const created = await first.save({ name: 'Remote', runner: 'ssh',
    schedule: { type: 'hourly', minute: 0, timezone: 'UTC' },
    action: { ...followup, hostId: 'example', cwd: '/repo' } });
  assert.equal(created.automations[0].runner, 'ssh');
  assert.equal(created.automations[0].remoteError, undefined);
  clock = Date.parse('2026-12-02T11:05:00Z');
  first.refresh();
  assert.deepEqual(first.load().runs, []);
  const { runId } = await first.runNow(rule.id);
  first.shutdown();

  snapshot.runs = [
    { id: runId, startedAt: clock, trigger: 'manual', status: 'succeeded', sessionId: 'remote-session' },
    { id: 'timed', startedAt: clock - 500, trigger: 'schedule', status: 'succeeded' },
  ];
  delete snapshot.pendingId;
  const second = makeScheduler();
  context.after(() => second.shutdown());
  assert.equal(second.load().runs[0].status, 'queued');
  await second.refreshRemote();
  assert.equal(second.load().runs.length, 2);
  assert.equal(second.load().runs[0].status, 'succeeded');
  assert.equal(second.load().runs[0].hostId, 'example');
  assert.equal(second.load().runs[0].sessionId, 'remote-session');
  assert.equal(second.load().automations[0].nextRunAt, Date.parse('2026-12-02T12:00:00Z'));
  await second.remove(rule.id);
  assert.equal(second.load().automations.length, 0);
});

test('work-backed automations keep one queued task and reconnect to its exact run after restart', async (context) => {
  const directory = await directoryFor(context);
  const filename = path.join(directory, 'automation.json');
  const tasks = new Map();
  let scheduler;
  let launches = 0;
  const start = () => createAutomationScheduler({ filename, launch: async (_action, run) => {
    launches++;
    const id = run.id;
    tasks.set(id, { id, automationRunId: id, automationId: run.automationId, status: 'queued',
      dispatchRequestedAt: Date.now(), workspaceId: 'personal' });
    scheduler.observeWork([...tasks.values()]);
    return { status: 'queued', workId: id };
  } });
  scheduler = start();
  context.after(() => scheduler.shutdown());
  scheduler.save({ id: 'work-rule', name: 'Create task', action: followup, schedule: { type: 'manual' }, execution: 'task' });
  const { runId } = scheduler.runNow('work-rule');
  await tick();
  assert.equal(scheduler.load().runs[0].status, 'queued');
  assert.equal(scheduler.load().runs[0].workId, runId);
  assert.equal(launches, 1);
  scheduler.shutdown();
  scheduler = start();
  scheduler.observeWork([...tasks.values()]);
  await tick();
  assert.equal(launches, 1);
  const item = tasks.get(runId);
  scheduler.observeWork([{ ...item, status: 'running', sessionId: 'codex-thread', dispatchRequestedAt: undefined, startedAt: Date.now() }]);
  assert.equal(scheduler.load().runs[0].status, 'running');
  scheduler.observeWork([{ ...item, status: 'review', sessionId: 'codex-thread' }]);
  assert.equal(scheduler.load().runs[0].status, 'succeeded');
  assert.equal(scheduler.load().runs[0].sessionId, 'codex-thread');
});

test('an observed user service reports its status and original chat without dispatching work', async (context) => {
  const directory = await directoryFor(context);
  const host = { id: 'server', alias: 'server' };
  const registration = { id: 'observer', name: 'Python monitor', observer: 'systemd', cwd: '/repo',
    entry: 'monitor.service', schedule: { type: 'manual' }, revision: 1, wakeSessionId: 'existing-chat' };
  const running = { id: 'service', status: 'running', startedAt: 1_000, sessionId: 'existing-chat', reportPath: '/repo/status.json' };
  const snapshot = { installed: true, revision: 1, registration, runs: [running] };
  const scheduler = createAutomationScheduler({
    filename: path.join(directory, 'automation.json'),
    remoteScheduler: {
      observeService: async () => snapshot,
      listScripts: async () => [registration],
      status: async () => snapshot,
      run: async () => assert.fail('An observation must not start the monitored service'),
    },
    launch: async () => assert.fail('An observation must not start Codex'),
  });
  context.after(() => scheduler.shutdown());
  await scheduler.observeService({ workspaceId: 'personal', host, service: { unit: registration.entry } });
  await scheduler.syncScripts({ workspaceId: 'personal', hosts: [host], refresh: true });
  assert.equal(scheduler.load().automations.length, 1);
  assert.equal(scheduler.load().automations[0].observer, 'systemd');
  assert.deepEqual(scheduler.load().runs.map(({ status, sessionId, reportPath }) => ({ status, sessionId, reportPath })), [
    { status: 'running', sessionId: 'existing-chat', reportPath: '/repo/status.json' },
  ]);
  await assert.rejects(async () => scheduler.runNow(registration.id), /只读取/);
  snapshot.runs = [{ ...running, status: 'succeeded', finishedAt: 2_000 }];
  await scheduler.refreshRemote();
  assert.equal(scheduler.load().runs.length, 1);
  assert.equal(scheduler.load().runs[0].status, 'succeeded');
});

test('field, descendant closure, and due-date rules observe distinct work transitions', async (context) => {
  const directory = await directoryFor(context);
  let clock = 600_000;
  let parent = { id: 'parent', title: 'Project goal', status: 'queued', priority: 'normal', dueAt: clock + 600_000 };
  let child = { id: 'child', parentId: 'parent', status: 'done' };
  let grandchild = { id: 'leaf', parentId: 'child', status: 'running' };
  const triggers = [];
  const scheduler = createAutomationScheduler({ filename: path.join(directory, 'automation.json'), now: () => clock,
    launch: async (_action, run) => { triggers.push(run.trigger); return {}; } });
  context.after(() => scheduler.shutdown());
  function observe() { scheduler.observeWork([parent, child, grandchild]); }
  observe();
  scheduler.save({ name: 'Priority change', action: followup, repeatEvents: false,
    schedule: { type: 'work-field', workId: parent.id, field: 'priority', value: 'high' } });
  scheduler.save({ name: 'End stage', action: followup, schedule: { type: 'subtasks-completion', workId: parent.id } });
  scheduler.save({ name: 'Before due', action: followup, schedule: { type: 'work-due', workId: parent.id, offsetMinutes: 1 } });
  observe();
  await tick();
  assert.deepEqual(triggers, []);
  // Hiding the only unfinished descendant cannot raise the team's completion signal.
  scheduler.observeWork({ items: [parent, child], trash: [{ ...grandchild, trashedAt: clock }] });
  scheduler.observeWork({ items: [parent, child], archived: [{ ...grandchild, archivedAt: clock }] });
  await tick();
  assert.deepEqual(triggers, []);
  clock++;
  parent = { ...parent, priority: 'high', updatedAt: clock };
  grandchild = { ...grandchild, status: 'canceled', updatedAt: clock };
  observe();
  observe();
  await tick();
  assert.deepEqual(triggers, ['work-field', 'subtasks-completion']);
  parent = { ...parent, dueAt: clock + 180_000 };
  observe();
  clock += 120_000;
  scheduler.refresh();
  await tick();
  assert.deepEqual(triggers, ['work-field', 'subtasks-completion', 'work-due']);
  assert.equal(scheduler.load().automations.find(({ name }) => name === 'Before due').enabled, false);
});

test('cron and webhook triggers operate independently across saves and restarts', async context => {
  const filename = path.join(await directoryFor(context), 'automations.json')
  const start = Date.parse('2026-12-04T01:00:00Z')
  let clock = start
  const options = {filename, now: () => clock, launch: async () => ({})}
  let scheduler = createAutomationScheduler(options)
  context.after(() => scheduler.shutdown())
  const schedule = {type: 'cron', expression: '30 9 * * 1-5', timezone: 'Asia/Shanghai'}
  const {cronTimes} = require('./automation.cjs')
  assert.equal(cronTimes(schedule.expression, schedule.timezone, start).length, 5)
  assert.throws(() => cronTimes('61 2 * * *', schedule.timezone, start))
  const draft = {id:'multi', name:'Team follow-up', action:followup, schedule,
    triggers:[{schedule,enabled:true},{schedule:{type:'webhook'},enabled:false}]}
  const rule = scheduler.save(draft).automations[0]
  assert.equal(rule.nextRunAt, Date.parse('2026-12-04T01:30:00Z'))
  assert.throws(() => scheduler.triggerWebhook(rule.id,rule.webhookToken), {code:'DISABLED'})
  clock = rule.nextRunAt
  scheduler.refresh()
  await tick()
  assert.equal(scheduler.load().runs.length, 1)
  scheduler.shutdown()
  scheduler = createAutomationScheduler(options)
  const enabled = scheduler.save({...draft, triggers:[{schedule,enabled:false},{schedule:{type:'webhook'},enabled:true}]}).automations[0]
  assert.equal(enabled.nextRunAt, null)
  scheduler.triggerWebhook(enabled.id,enabled.webhookToken)
  await tick()
  assert.deepEqual(scheduler.load().runs.map(run => run.trigger).sort(), ['schedule','webhook'])
})

test('monitor reads batch per host, isolate bad rules and publish one state per changed batch', async context => {
  const filename = path.join(await directoryFor(context), 'automation.json');
  const rules = Array.from({ length: 35 }, (_, i) => ({
    id: 'monitor-' + i, runner: 'ssh', action: { type: 'script' }, updatedAt: 10,
    remoteHostAlias: i < 33 ? 'first' : 'second', schedule: { type: 'manual' },
    remoteHostId: i < 33 ? 'one' : 'two', remoteError: 'offline',
  }));
  await fs.writeFile(filename, JSON.stringify({ automations: rules, runs: [] }));
  const busy = new Set();
  const reads = [];
  let published = 0;
  const remoteScheduler = { async scriptStatuses(group) {
    const host = group[0].remoteHostAlias;
    assert.ok(group.every(rule => rule.remoteHostAlias === host));
    assert.equal(busy.has(host), false);
    busy.add(host);
    reads.push([host, group.length]);
    await tick();
    busy.delete(host);
    return group.map(rule => rule.id === 'monitor-1' ? { error: 'bad report' } : { snapshot: { revision: 10 } });
  } };
  const scheduler = createAutomationScheduler({ filename, remoteScheduler, emit: () => published++ });
  context.after(() => scheduler.shutdown());
  const pending = scheduler.refreshRemote();
  assert.deepEqual(await scheduler.refreshRemote(), []);
  assert.deepEqual(await pending, [{ hostId: 'one', error: 'bad report' }]);
  assert.deepEqual(reads, [['first', 16], ['second', 2], ['first', 16], ['first', 1]]);
  assert.equal(published, 4);
  assert.equal(scheduler.load().automations.filter(rule => rule.remoteError).length, 1);
  await scheduler.refreshRemote(new Set(['two']), true);
  assert.equal(published, 4);
  assert.equal(reads.length, 5);
});
