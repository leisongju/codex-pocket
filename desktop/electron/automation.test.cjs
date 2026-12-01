'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createAutomationScheduler, nextOccurrence, normalizeSchedule } = require('./automation.cjs');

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
