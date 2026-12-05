'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createAutomationScheduler } = require('./automation.cjs');
const { createAutomationWebhook } = require('./automation-webhook.cjs');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const request = (url, method = 'GET') => fetch(url, {
  method, headers: { Connection: 'close' }, signal: AbortSignal.timeout(2000),
});

test('loopback webhook authenticates a scheduler run and preserves its address on restart', { timeout: 8000 }, async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-webhook-'));
  const schedulerFile = path.join(directory, 'automations.json');
  const portFile = path.join(directory, 'webhook-port');
  const launches = [];
  let scheduler;
  let webhook;
  context.after(async () => {
    webhook?.shutdown();
    scheduler?.shutdown();
    await fs.rm(directory, { recursive: true, force: true });
  });

  function start() {
    scheduler = createAutomationScheduler({
      filename: schedulerFile,
      launch: async (action, details) => {
        launches.push({ action, trigger: details.trigger, payload: details.event?.webhookPayload });
        return { sessionId: 'fixture-session' };
      },
    });
    let ready;
    const listening = new Promise((resolve) => { ready = resolve; });
    webhook = createAutomationWebhook({
      filename: portFile,
      trigger: (id, token, details) => scheduler.triggerWebhook(id, token, details),
      changed: ready,
    });
    return listening;
  }

  const firstListening = start();
  const action = { type: 'codex', hostId: 'local', prompt: 'Test fixture' };
  const draft = { id: 'example webhook', name: 'Fixture hook', action, schedule: { type: 'webhook' } };
  webhook.snapshot(scheduler.save(draft));
  await firstListening;

  const exposed = webhook.snapshot(scheduler.load()).automations[0];
  assert.equal(exposed.webhookToken, undefined);
  const url = new URL(exposed.webhookUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(await fs.readFile(portFile, 'utf8'), url.port);
  const invalidRequests = [
    request(url),
    request(new URL('/automation/%ZZ/token', url), 'POST'),
    request(new URL('/automation/example%20webhook/invalid', url), 'POST'),
    request(new URL('/automation/missing-token', url), 'POST'),
  ];
  assert.deepEqual((await Promise.all(invalidRequests)).map(({ status }) => status), [405, 404, 404, 404]);
  assert.equal(scheduler.load().runs.length, 0);

  const reply = await request(url, 'POST');
  assert.equal(reply.status, 202);
  const firstRun = await reply.json();
  await tick();
  assert.equal(scheduler.load().runs[0].id, firstRun.runId);
  assert.equal(scheduler.load().runs[0].status, 'succeeded');
  assert.deepEqual(launches, [{ action, trigger: 'webhook', payload: undefined }]);

  scheduler.save({ ...draft, enabled: false });
  assert.equal((await request(url, 'POST')).status, 409);
  assert.equal(scheduler.load().runs.length, 1);
  webhook.shutdown();
  scheduler.shutdown();
  await tick();

  const secondListening = start();
  webhook.snapshot(scheduler.load());
  await secondListening;
  assert.equal(webhook.snapshot(scheduler.load()).automations[0].webhookUrl, url.href);
  assert.equal(scheduler.load().runs[0].status, 'succeeded');
  assert.equal((await request(url, 'POST')).status, 409);
  assert.equal(launches.length, 1);

  scheduler.save({ ...draft, enabled: true, webhookFilter: { event: 'build', jsonPath: 'result.state', equals: 'passed' } });
  const post = (key, state) => fetch(url, { method: 'POST', headers: {
    Connection: 'close', 'Content-Type': 'application/json', 'Idempotency-Key': key, 'X-Pocket-Event': 'build',
  }, body: JSON.stringify({ result: { state } }), signal: AbortSignal.timeout(2000) });
  assert.equal((await (await post('ignored', 'failed')).json()).status, 'ignored');
  const accepted = await (await post('same-delivery', 'passed')).json();
  const duplicateResponse = await post('same-delivery', 'passed');
  assert.equal(duplicateResponse.status, 200);
  assert.equal((await duplicateResponse.json()).runId, accepted.runId);
  const { runId: replay } = scheduler.replayWebhook(accepted.deliveryId);
  assert.notEqual(replay, accepted.runId);
  await tick();
  assert.deepEqual(launches.slice(1).map(({ payload }) => payload), [{ result: { state: 'passed' } }, { result: { state: 'passed' } }]);
  assert.equal(scheduler.load().deliveries.find(({ runId }) => runId === replay).replayOf, accepted.deliveryId);
  webhook.shutdown();
  scheduler.shutdown();
  await tick();
  const thirdListening = start();
  webhook.snapshot(scheduler.load());
  await thirdListening;
  assert.equal((await post('same-delivery', 'passed')).status, 200);
  assert.equal(launches.length, 3);
});
