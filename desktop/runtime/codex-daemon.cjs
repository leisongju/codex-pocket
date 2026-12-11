'use strict';

const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { runCodexCommand, runSshScript } = require('./codex-transport.cjs');

function restartError(error) {
  const details = error.stderr?.trim() || error.stdout?.trim();
  return new Error(details?.slice(0, 600) ||
    (error.killed ? '重启命令超时，请重新检测 Codex 服务。' : '无法执行重启命令，请检查 Codex 服务和执行环境。'), { cause: error });
}

async function restartSharedDaemon(target, { host, sshConfigPath, checkIdle, run = runCodexCommand, ssh = runSshScript } = {}) {
  try {
    await run(target, ['app-server', 'daemon', 'restart'], 45_000);
    return;
  } catch (error) {
    if (!host || !/app server is running but is not managed by codex app-server daemon/i.test(error.stderr || '')) {
      throw restartError(error);
    }
  }

  try {
    const info = JSON.parse(await run(target, ['app-server', 'daemon', 'version']));
    if (info.status !== 'running' || typeof info.socketPath !== 'string' || !path.posix.isAbsolute(info.socketPath)) {
      throw new Error('无法确认独立 Codex 服务的控制套接字。');
    }
    const script = await readFile(path.join(__dirname, 'codex-daemon-restart.py'), 'utf8');
    await checkIdle?.();
    const receipt = JSON.parse(await ssh(host,
      'PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; export PATH; exec python3 - "$1"', [info.socketPath], {
      input: script, sshConfigPath, timeout: 40_000,
    }));
    if (!Number.isSafeInteger(receipt.previousPid) || receipt.previousPid < 2 ||
        !Number.isSafeInteger(receipt.pid) || receipt.pid < 2 || receipt.previousPid === receipt.pid) {
      throw new Error('没有收到 Codex 后端进程已更换的回执。');
    }
    return receipt;
  } catch (error) {
    if (error.stderr || error.stdout || error.killed) throw restartError(error);
    throw error;
  }
}

module.exports = { restartSharedDaemon };
