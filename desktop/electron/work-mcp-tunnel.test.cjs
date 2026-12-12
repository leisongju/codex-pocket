'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { writeFileSync } = require('node:fs');
const { createAgentTunnels } = require('./work-mcp-tunnel.cjs');
const { commandFor } = require('../runtime/codex-transport.cjs');

function fixture(t, responses, options = {}) {
  const children = [];
  const links = createAgentTunnels({
    launch(_command, args) {
      const child = Object.assign(new EventEmitter(), { args, stderr: new EventEmitter(), kill() { this.emit('close'); } });
      children.push(child);
      const response = responses.shift();
      setImmediate(() => {
        if (typeof response === 'number') {
          if (args.includes('-S')) writeFileSync(args[args.indexOf('-S') + 1], '');
          child.stderr.emit('data', 'Allocated po');
          child.stderr.emit('data', 'rt ' + response + ' for remote forward to 127.0.0.1:41005\n');
        } else {
          child.stderr.emit('data', response || 'Connection reset by peer');
          child.emit('close', 255);
        }
      });
      return child;
    },
    backoff: [1, 1, 1],
    ...options,
  });
  t.after(() => links.close());
  return { children, links };
}

test('a burst of sends and startup reads share one retry sequence and one relay', async t => {
  const routes = [];
  const { children, links } = fixture(t, ['kex_exchange_identification: Connection reset', 'broken pipe', 54001], {
    relayPort: async (host, port) => { routes.push([host, port]); return 40000; },
  });
  const requests = Array.from({ length: 32 }, () => links.connect('fixture', 41005, true));
  const read = commandFor('fixture');
  const custom = await commandFor('fixture', { sshConfigPath: '/other' });
  assert(!custom.args([]).includes('-S'));
  const results = await Promise.all(requests);
  assert.equal(children.length, 3);
  assert.deepEqual(routes, [['fixture', 54001]]);
  assert(results.every(r => r.tunnel === results[0].tunnel && r.port === 40000));
  if (process.platform === 'darwin') assert((await read).args([]).includes(children.at(-1).args[children.at(-1).args.indexOf('-S') + 1]));
});

test('retry a failed relay health check without replacing an authenticated SSH master', async t => {
  let checks = 0;
  const { children, links } = fixture(t, [54002], { relayPort: async () => {
    if (!checks++) throw Object.assign(new Error('Do not leak the script'), { stderr: 'POCKET_FORWARD_UNAVAILABLE' });
    return 40001;
  } });
  assert.equal((await links.connect('remote', 41005, true)).port, 40001);
  assert.equal(checks, 2);
  assert.equal(children.length, 1);
});

test('disconnect invalidates the lease, requests repair once and ignores late close events', async t => {
  const dropped = [];
  const { children, links } = fixture(t, [54101, 54102], {
    relayPort: async () => 40200, onDisconnect: host => dropped.push(host),
  });
  const a = await links.connect('host-a', 41005, true);
  children[0].emit('error', new Error('connection lost'));
  assert(!links.connected('host-a', a.tunnel));
  const b = await links.connect('host-a', 41005, true);
  children[0].emit('close', 255);
  assert.equal(a.port, b.port);
  assert(links.connected('host-a', b.tunnel));
  links.close();
  assert.deepEqual(dropped, ['host-a']);
});

test('authentication failures fail immediately, network failures stop at the retry budget, and a later send can recover', async t => {
  for (const detail of ['Permission denied', 'Host key verification failed', 'remote port forwarding failed']) {
    const { children, links } = fixture(t, [detail + ' private-host-data']);
    await assert.rejects(links.connect('host-b', 41005, false), e => e.code === 'POCKET_MCP_TUNNEL' && !e.retryable && !e.message.includes('private'));
    assert.equal(children.length, 1);
  }
  const { children, links } = fixture(t, ['', '', '', '', 54100]);
  await assert.rejects(links.connect('host-b', 41005, false), { code: 'POCKET_MCP_TUNNEL', retryable: true });
  assert.equal(children.length, 4);
  assert.equal((await links.connect('host-b', 41005, false)).port, 54100);
});

test('shutdown interrupts the backoff and never spawns another ssh process', async t => {
  const { children, links } = fixture(t, ['Connection reset', 54210], { backoff: [5000] });
  const pending = links.connect('host-c', 41005, false);
  await new Promise(setImmediate);
  links.close();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(children.length, 1);
});
