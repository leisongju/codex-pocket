'use strict';

const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { runSshScript } = require('../runtime/codex-transport.cjs');

const installRelay = [
  'set -eu',
  'umask 077',
  'folder="$HOME/.local/state/codex-pocket/mcp-relays/$1"',
  'mkdir -p -- "$folder"',
  'temporary=$(mktemp "$folder/.relay.XXXXXXXX")',
  'trap \'rm -f -- "$temporary"\' EXIT',
  'cat > "$temporary"',
  'mv -- "$temporary" "$folder/relay.py"',
  'exec python3 "$folder/relay.py" configure "$2"',
].join('\n');

function createWorkMcpLinks(filename, ssh = runSshScript) {
  let opening;
  let writing = Promise.resolve();
  const keyFor = ({ host, workspaceId, threadId }) => createHash('sha256')
    .update(JSON.stringify([host, workspaceId, threadId])).digest('hex');

  async function load() {
    opening ||= fs.readFile(filename, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error;
      return { id: randomUUID(), hosts: [], entries: {} };
    });
    return opening;
  }

  function update(edit) {
    const request = writing.catch(() => {}).then(async () => {
      const current = await load();
      const next = edit(current);
      if (current === next) return;
      const temporary = filename + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, filename);
        opening = Promise.resolve(next);
      } finally { await fs.rm(temporary, { force: true }); }
    });
    writing = request;
    return request;
  }

  return {
    async hosts() { return (await load()).hosts; },
    async relayPort(host, port) {
      await update(current => current.hosts.includes(host) ? current : { ...current, hosts: [...current.hosts, host] });
      const { id } = await load();
      if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('无效的 Pocket MCP 安装标识。');
      const script = await fs.readFile(path.join(__dirname, 'work-mcp-relay.py'), 'utf8');
      const result = JSON.parse(await ssh(host, installRelay, [id, String(port)], { input: script, timeout: 18_000 }));
      if (!Number.isInteger(result.port) || result.port < 1024 || result.port > 65535) throw new Error('SSH MCP 转发未返回有效端口。');
      return result.port;
    },
    async token(identity) {
      return (identity.threadId && (await load()).entries[keyFor(identity)]?.token) || randomBytes(32).toString('base64url');
    },
    remember(identity, token) {
      const key = keyFor(identity);
      return update(current => current.entries[key]?.token === token ? current : {
        ...current, entries: { ...current.entries, [key]: { ...identity, token } },
      });
    },
    async find(token) {
      if (!token) return undefined;
      return Object.values((await load()).entries).find(record => record.token === token);
    },
  };
}

module.exports = { createWorkMcpLinks };
