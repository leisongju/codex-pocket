'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createWorkMcpLinks } = require('./work-mcp-links.cjs');

test('SSH tool identity survives a desktop restart with the same relay installation', async context => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pocket-mcp-links-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const filename = path.join(directory, 'links');
  const ssh = async (host, _command, [instance, bridge], { input }) => {
    calls.push({ host, instance, bridge });
    assert.match(input, /Pocket desktop is reconnecting/);
    return JSON.stringify({ port: 54001 });
  };
  const identity = { host: 'wgc', workspaceId: 'personal', threadId: 'native-thread' };
  const first = createWorkMcpLinks(filename, ssh);
  assert.equal(await first.relayPort(identity.host, 52001), 54001);
  const token = await first.token(identity);
  await first.remember(identity, token);

  const afterRestart = createWorkMcpLinks(filename, ssh);
  assert.deepEqual(await afterRestart.hosts(), [identity.host]);
  assert.equal(await afterRestart.relayPort(identity.host, 53001), 54001);
  assert.equal(await afterRestart.token(identity), token);
  assert.notEqual(await afterRestart.token({ ...identity, threadId: 'other' }), token);
  assert.deepEqual(await afterRestart.find(token), { ...identity, token });
  assert.equal(calls[0].instance, calls[1].instance);
  assert.deepEqual(calls.map(({ bridge }) => bridge), ['52001', '53001']);
});
