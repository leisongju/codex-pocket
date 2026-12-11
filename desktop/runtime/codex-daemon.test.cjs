'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { restartSharedDaemon } = require('./codex-daemon.cjs');

const unmanaged = Object.assign(new Error('Command failed: ssh host ...'), {
  stderr: 'Error: app server is running but is not managed by codex app-server daemon',
});
const socketPath = '/home/codex/.codex/app-server-control/app-server-control.sock';
const target = {};
async function runUnmanaged(_target, args) {
  if (args.at(-1) === 'restart') throw unmanaged;
  assert.equal(args.at(-1), 'version');
  return JSON.stringify({ status: 'running', socketPath });
}

test('unmanaged SSH restart rechecks activity and verifies the new socket owner', async () => {
  const calls = [];
  const result = await restartSharedDaemon(target, {
    host: 'render-host', run: runUnmanaged,
    checkIdle: async () => { calls.push('idle'); },
    ssh: async (host, _command, paths, { input }) => {
      calls.push('restart');
      assert.equal(host, 'render-host');
      assert.deepEqual(paths, [socketPath]);
      assert.match(input, /SO_PEERCRED/);
      return JSON.stringify({ previousPid: 41, pid: 42 });
    },
  });
  assert.deepEqual(calls, ['idle', 'restart']);
  assert.deepEqual(result, { previousPid: 41, pid: 42 });

  await assert.rejects(restartSharedDaemon(target, {
    host: 'render-host', run: runUnmanaged,
    checkIdle: async () => { throw new Error('session busy'); },
    ssh: async () => assert.fail('Must not restart a busy service'),
  }), /session busy/);

  await assert.rejects(restartSharedDaemon(target, {
    host: 'render-host', run: runUnmanaged,
    ssh: async () => JSON.stringify({ previousPid: 41, pid: 41 }),
  }), /进程已更换/);
});

test('managed restarts use the CLI and other failures show its diagnostic', async () => {
  const ssh = async () => assert.fail('Only unmanaged SSH servers may use the fallback');
  await restartSharedDaemon(target, { host: 'render-host', ssh, run: async (_target, args) => {
    assert.deepEqual(args, ['app-server', 'daemon', 'restart']);
  } });

  await assert.rejects(restartSharedDaemon(target, { host: 'render-host', ssh, run: async () => {
    throw Object.assign(new Error('Command failed: ssh host ...'), { stderr: 'Permission denied' });
  } }), { message: 'Permission denied' });
});
