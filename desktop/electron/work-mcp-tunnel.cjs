'use strict';

const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { tunnelControl, openingControl } = require('../runtime/ssh-control.cjs');

function tunnelError(detail) {
  const error = (message, retryable = false) => Object.assign(new Error(message), {
    code: 'POCKET_MCP_TUNNEL', retryable,
  });
  // Never expose the SSH command, host details or relay script through IPC.
  if (/host key verification failed|remote host identification has changed/i.test(detail)) {
    return error('SSH 主机身份验证失败，请检查执行环境的主机密钥。');
  }
  if (/permission denied|authentication failed|no supported authentication/i.test(detail)) {
    return error('SSH 登录被拒绝，请检查执行环境的登录凭据。');
  }
  if (/remote port forwarding failed|administratively prohibited|forwarding disabled/i.test(detail)) {
    return error('SSH 服务未允许工作台端口转发。');
  }
  if (/connection reset|kex_exchange_identification|connection closed|broken pipe/i.test(detail)) {
    return error('工作台 SSH 连接被中断。', true);
  }
  return error('工作台 SSH 连接暂不可用。', true);
}

// The retry boundary is only the transport and its idempotent relay setup.
// No Codex turn, queued message or tool call is ever retried here.
function createAgentTunnels({ relayPort, onDisconnect, launch = spawn, backoff = [400, 1000, 2200, 4200] } = {}) {
  const tunnels = new Map();
  const pending = new Map();
  const shutdown = new AbortController();

  function start(host, localPort) {
    const control = tunnelControl(host);
    let child;
    try {
      child = launch(process.platform === 'darwin' ? '/usr/bin/ssh' : 'ssh', [
        '-v', '-N', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', ...control.args,
        '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=5',
        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
        '-R', '127.0.0.1:0:127.0.0.1:' + localPort, '--', host,
      ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (error) { control.close(); throw error; }
    const tunnel = { child, control };
    tunnels.set(host, tunnel);
    tunnel.port = new Promise((resolve, reject) => {
      let log = '';
      let closed = false;
      let ready = false;
      const fail = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timeout);
        control.close();
        if (tunnels.get(host) === tunnel) {
          tunnels.delete(host);
          if (tunnel.restorable && !shutdown.signal.aborted) onDisconnect?.(host);
        }
        reject(tunnelError(log));
      };
      const timeout = setTimeout(() => { fail(); child.kill(); }, 8_000);
      child.once('error', fail);
      child.once('close', fail);
      child.stderr.on('data', chunk => {
        if (closed || ready) return;
        log = (log + chunk).slice(-4096);
        const match = /Allocated port (\d+) for remote forward/.exec(log);
        if (!match) return;
        ready = true;
        clearTimeout(timeout);
        control.ready();
        resolve(Number(match[1]));
      });
    });
    return tunnel;
  }

  async function establish(host, localPort, durable) {
    const { signal } = shutdown;
    const deadline = Date.now() + 15_000;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const tunnel = tunnels.get(host) || start(host, localPort);
        let port = await tunnel.port;
        if (durable) {
          tunnel.relay ||= relayPort(host, port).catch(error => {
            tunnel.relay = undefined;
            if (error.stderr?.includes('POCKET_FORWARD_UNAVAILABLE')) throw tunnelError('forward unavailable');
            if (error.code === 255 || error.killed || ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error.code)) {
              throw tunnelError(error.stderr || error.message);
            }
            throw error;
          });
          port = await tunnel.relay;
        }
        signal.throwIfAborted();
        if (tunnels.get(host) !== tunnel) throw tunnelError('connection closed');
        if (durable) tunnel.restorable = true;
        return { port, tunnel };
      } catch (error) {
        const wait = backoff[attempt];
        if (!error.retryable || wait === undefined || Date.now() + wait >= deadline) throw error;
        await delay(wait, undefined, { signal });
      }
    }
  }

  return {
    async connect(host, localPort, durable) {
      if (typeof host !== 'string' || !/^[A-Za-z0-9_.][A-Za-z0-9_.@:-]*$/.test(host)) throw new Error('SSH 主机名无效。');
      const key = JSON.stringify([host, durable]);
      if (!pending.has(key)) {
        const opening = establish(host, localPort, durable).finally(() => pending.delete(key));
        pending.set(key, opening);
        if (!tunnels.get(host)?.relay) openingControl(host, opening);
      }
      return pending.get(key);
    },
    connected: (host, tunnel) => !shutdown.signal.aborted && tunnels.get(host) === tunnel,
    close() {
      shutdown.abort();
      for (const { child, control } of tunnels.values()) { control.close(); child.kill(); }
      tunnels.clear();
    },
  };
}

module.exports = { createAgentTunnels };
