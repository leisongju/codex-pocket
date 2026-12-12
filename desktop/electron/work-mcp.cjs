'use strict';

const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { taskCode, taskMatchesCode } = require('./task-code.cjs');
const { assistantTool, assistantSchema, assistantDescription } = require('./workspace-assistant.cjs');
const { createBoardQueues } = require('../runtime/codex-board-queue.cjs');
const { boardWriteKey } = require('../runtime/codex-delegation.cjs');
const { runSshScript } = require('../runtime/codex-transport.cjs');
const { tunnelControl } = require('../runtime/ssh-control.cjs');
const { createWorkMcpLinks } = require('./work-mcp-links.cjs');

const loopback = '127.0.0.1';
const supportedVersions = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const transportVersion = '2025-11-25';
const authRealm = 'Bearer realm="Codex Pocket"';
const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const tokenPattern = /^[a-zA-Z0-9_-]{43}$/;
const maxRequest = 64 * 1024;
const itemId = { type: 'string', description: 'Task ID or its visible number, such as CP-42.' };
const string = (description) => ({ type: 'string', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tools = [
  { name: 'list_tasks', description: 'List tasks and projects in the authorized Codex Pocket workspace.', inputSchema: schema({ query: string('Filter by task title, number, or description.'), projectId: string('Limit to this project.'), offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }), annotations: { readOnlyHint: true } },
  { name: 'read_task', description: 'Read a visible task, its comments, and delivery references.', inputSchema: schema({ task: itemId }, ['task']), annotations: { readOnlyHint: true } },
  { name: 'create_task', description: 'Save a task for planning in the authorized workspace.', inputSchema: schema({ title: string('Task title.'), description: string('Task description.'), projectId: string('Existing project ID, if applicable.'), parent: itemId, requestKey: string('Unique client key for safe retries.') }, ['title']) },
  { name: 'comment_on_task', description: 'Add a comment to a visible task in the authorized workspace.', inputSchema: schema({ task: itemId, body: string('Comment text.'), requestKey: string('Unique client key for safe retries.') }, ['task', 'body']) },
  { name: 'add_delivery', description: 'Link a file from the task working directory as a delivery.', inputSchema: schema({ task: itemId, path: string('Path relative to the task working directory.'), label: string('Optional display label.') }, ['task', 'path']) },
];
const managementTool = { name: assistantTool,
  description: assistantDescription,
  inputSchema: { ...assistantSchema, properties: { ...assistantSchema.properties, requestKey: string('Reuse this key when retrying the same write.') } } };

const summarize = (task, prefix) => ({ id: task.id, number: taskCode(task, prefix), title: task.title, status: task.status,
  ...(task.projectId ? { projectId: task.projectId } : {}), ...(task.parentId ? { parentId: task.parentId } : {}), updatedAt: task.updatedAt });

function bounded(value, length, name) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > length || value.includes('\0')) throw new Error(name + '无效。');
  return value.trim();
}

function retryId(kind, workspaceId, requestKey, taskId) {
  const key = bounded(requestKey, 128, '请求编号');
  return key ? 'mcp-' + createHash('sha256').update(JSON.stringify([kind, workspaceId, taskId, key])).digest('hex').slice(0, 40) : randomUUID();
}

function callTool({ workspace, work, getTeam }, name, args = {}) {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error('未知的工作区操作。');
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key))) throw new Error('工作区操作参数无效。');
  const { id: workspaceId, taskPrefix: prefix } = workspace;
  const projects = getTeam().projects.filter((project) => project.workspaceId === workspaceId && !project.archivedAt);
  const items = work.load().items.filter((item) => item.workspaceId === workspaceId && !item.archivedAt && !item.trashedAt);
  const lookup = (value) => {
    const key = bounded(value, 128, '任务编号').toLowerCase();
    const item = items.find((item) => item.id.toLowerCase() === key || taskMatchesCode(item, key, prefix));
    if (!item) throw new Error('当前授权工作区中无此任务。');
    return item;
  };
  const projectId = bounded(args.projectId, 128, '项目编号');
  if (projectId && !projects.some(({ id }) => id === projectId)) throw new Error('当前授权工作区中无此项目。');

  if (name === 'list_tasks') {
    const query = bounded(args.query, 250, '搜索文本').toLowerCase();
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50) ||
        args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) throw new Error('分页参数无效。');
    const offset = args.offset ?? 0;
    const limit = args.limit ?? 25;
    const matches = items.filter((item) => (!projectId || item.projectId === projectId) &&
      (!query || taskMatchesCode(item, query, prefix) || [item.title, item.description, taskCode(item, prefix), item.legacyTaskCode]
        .some((text) => text?.toLowerCase().includes(query))))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return { workspace: workspace.name, tasks: matches.slice(offset, offset + limit).map((item) => summarize(item, prefix)),
      nextOffset: matches.length > offset + limit ? offset + limit : null,
      projects: projects.slice(0, 100).map(({ id, name }) => ({ id, name })) };
  }
  if (name === 'create_task') {
    const title = bounded(args.title, 180, '任务标题');
    if (!title || /[\r\n]/.test(title)) throw new Error('请输入单行任务标题。');
    const description = bounded(args.description, 24000, '任务描述');
    const parent = args.parent ? lookup(args.parent) : undefined;
    if (projectId && parent?.projectId && parent.projectId !== projectId) throw new Error('子任务应与父任务属于同一个项目。');
    const targetProject = projectId || parent?.projectId;
    const id = retryId('create', workspaceId, args.requestKey);
    const previous = work.get(id);
    if (previous) {
      if (previous.workspaceId !== workspaceId || previous.title !== title || (previous.description || '') !== description ||
          previous.projectId !== targetProject || previous.parentId !== parent?.id || previous.archivedAt || previous.trashedAt) throw new Error('此请求编号已用于其他任务或该任务已经变更。');
      return { task: summarize(previous, prefix), reused: true };
    }
    return { task: summarize(work.save({ id, workspaceId, title, description, projectId: targetProject, parentId: parent?.id, status: 'backlog' }), prefix), reused: false };
  }
  const item = lookup(args.task);
  if (name === 'read_task') return { task: { ...summarize(item, prefix), description: item.description, acceptance: item.acceptance,
    summary: item.summary, commentCount: item.comments?.length || 0, comments: item.comments?.slice(-40),
    deliverables: item.deliverables?.map(({ path, label, version }) => ({ path, label, version })) } };
  if (name === 'comment_on_task') {
    const body = bounded(args.body, 12000, '评论');
    const id = retryId('comment', workspaceId, args.requestKey, item.id);
    const updated = work.discuss({ workspaceId, id: item.id, entryId: id, action: 'comment', body });
    return { task: summarize(updated, prefix), commentId: id };
  }
  const relative = bounded(args.path, 3000, '交付路径').replaceAll('\\', '/');
  const label = bounded(args.label, 250, '交付名称') || undefined;
  if (!relative || relative.split('/').some((part) => !part || part === '..' || part === '.') || /[\r\n:]/.test(relative)) {
    throw new Error('请输入任务工作目录下的相对路径。');
  }
  const project = projects.find(({ id }) => id === item.projectId);
  const attempt = item.attempts?.find(({ id }) => id === item.runId);
  const directory = attempt?.directory || item.directory || project?.directory;
  const hostId = item.sessionHostId || attempt?.hostId || item.hostId || project?.hostId;
  if (!directory || !hostId) throw new Error('该任务尚未设置工作目录。');
  const reference = { path: relative, label, hostId, directory, sessionId: item.sessionId };
  if (item.deliverables?.some((entry) => entry.path === relative && entry.hostId === hostId && entry.directory === directory && !entry.version)) {
    return { task: summarize(item, prefix), delivery: reference, reused: true };
  }
  return { task: summarize(work.updateDelivery({ workspaceId, id: item.id, reference }), prefix), delivery: reference, reused: false };
}

function send(response, status, value) {
  response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    ...(value === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
    ...(status === 401 ? { 'WWW-Authenticate': authRealm } : {}),
  });
  response.end(value === undefined ? undefined : JSON.stringify(value));
}

function authorized(request, state) {
  const token = request.headers.authorization?.match(/^Bearer ([a-zA-Z0-9_-]{43})$/)?.[1];
  return Boolean(state && token && timingSafeEqual(Buffer.from(state.token), Buffer.from(token)));
}

async function readRequest(request) {
  let length = 0;
  const chunks = [];
  for await (const buffer of request) {
    length += buffer.length;
    if (length > maxRequest) throw Object.assign(new Error('MCP 请求体过大。'), { tooLarge: true });
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createWorkMcp({ filename, work, getTeam, getHosts, workspaceAccess, recoverAgentCall, appVersion = '0.1.0' }) {
  let state;
  let server;
  let transition = Promise.resolve();
  let startupError;
  const requests = createBoardQueues();
  const receipts = new Map();
  const agentLeases = new Map();
  const tunnels = new Map();
  const backgroundAgents = new Map();
  const links = recoverAgentCall && createWorkMcpLinks(filename + '.agents.json');
  const liveCalls = new Set();
  let draining = false;
  let agentServer;
  let startingAgents;
  const workspaceFor = (id) => getTeam().workspaces.find((entry) => entry.id === id);
  const status = (workspaceId) => ({
    enabled: server?.listening === true && state?.workspaceId === workspaceId,
    occupied: !!state && !!workspaceFor(state.workspaceId) && state.workspaceId !== workspaceId,
    port: state?.workspaceId === workspaceId ? state.port : undefined,
    error: startupError,
  });

  function manageRequest(active, input) {
    if (!workspaceAccess) throw new Error('工作台操作暂不可用。');
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !Object.hasOwn(managementTool.inputSchema.properties, key))) throw new Error('工作台操作参数无效。');
    const { requestKey, ...args } = input;
    const requestedKey = bounded(requestKey, 128, '请求编号');
    const key = requestedKey && active.workspaceId + ':' + requestedKey;
    const hash = key && boardWriteKey(args);
    const receipt = hash && receipts.get(key);
    if (receipt) {
      if (receipt.hash !== hash) throw new Error('此请求编号已用于其他工作台操作。');
      return receipt.result;
    }
    const result = requests.add(active, false, () => {
      if (active.agent ? !workspaceFor(active.workspaceId) : state !== active) throw new Error('连接授权已变更。');
      return workspaceAccess(active.workspaceId, active.host, active.agent === true).handle(args);
    });
    if (hash) {
      receipts.set(key, { hash, result });
      void result.then(() => {
        // Retain recent completed write receipts, even across transport retries.
        if (receipts.size > 512 && receipts.get(key)?.result === result) receipts.delete(receipts.keys().next().value);
      }, () => { if (receipts.get(key)?.result === result) receipts.delete(key); });
    }
    return result;
  }

  async function handle(request, response) {
    const requestedHost = request.headers.host || '';
    if (!/^127\.0\.0\.1:[1-9]\d{3,4}$/.test(requestedHost) ||
        request.headers.origin && request.headers.origin !== 'http://' + requestedHost) {
      return send(response, 403, { error: 'Application endpoint only accepts its own loopback origin.' });
    }
    if (request.method === 'GET' && request.url === '/agent-health') return send(response, draining ? 503 : 204);
    const agentRoute = request.url === '/agent';
    if (request.url !== '/mcp' && !agentRoute) return send(response, 404);
    const token = agentRoute && request.headers.authorization?.match(/^Bearer ([a-zA-Z0-9_-]{43})$/)?.[1];
    const lease = token && agentLeases.get(token);
    const recovered = !lease && links && await links.find(token);
    if (agentRoute ? !lease && !recovered : !authorized(request, state)) return send(response, 401, { error: 'Bearer token required.' });
    if (request.method !== 'POST') return send(response, 405);
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) return send(response, 415);
    let packet;
    try { packet = await readRequest(request); }
    catch (error) { if (!response.destroyed) send(response, error.tooLarge ? 413 : 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: error.tooLarge ? error.message : 'Invalid JSON.' } }); return; }
    const active = state;
    const workspace = active && workspaceFor(active.workspaceId);
    if (agentRoute ? lease && agentLeases.get(token) !== lease : !workspace || !authorized(request, active)) {
      return send(response, 401, { error: 'Connection authorization changed.' });
    }
    if (!packet || packet.jsonrpc !== '2.0' || typeof packet.method !== 'string') {
      return send(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } });
    }
    if (!Object.hasOwn(packet, 'id')) return send(response, 202);
    const reply = (result) => send(response, 200, { jsonrpc: '2.0', id: packet.id, result });
    if (packet.method === 'initialize') return reply({
      protocolVersion: supportedVersions.has(packet.params?.protocolVersion) ? packet.params.protocolVersion : transportVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'codex-pocket-workspace', version: appVersion },
    });
    if (packet.method === 'ping') return reply({});
    if (packet.method === 'tools/list') return reply({ tools: agentRoute ? [{ ...managementTool, inputSchema: assistantSchema }]
      : workspaceAccess ? [managementTool] : tools });
    if (packet.method === 'tools/call') {
      try {
        if (draining && agentRoute) {
          response.setHeader('X-Pocket-Not-Dispatched', '1');
          return send(response, 503);
        }
        const { name, arguments: args } = packet.params || {};
        if (agentRoute && name !== assistantTool) throw new Error('未知的 Pocket 工作台工具。');
        const pending = lease ? Promise.resolve().then(() => lease.call(args || {}))
          : recovered ? requests.add(recovered, args?.area === 'board' && args?.action === 'submit_report', () => recoverAgentCall(recovered, args || {}))
            : Promise.resolve(name === assistantTool ? manageRequest(active, args) : callTool({ workspace, work, getTeam }, name, args));
        liveCalls.add(pending);
        const result = await pending.finally(() => liveCalls.delete(pending));
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] });
      } catch (error) { return reply({ content: [{ type: 'text', text: error.message }], isError: true }); }
    }
    return send(response, 200, { jsonrpc: '2.0', id: packet.id, error: { code: -32601, message: 'Method not found.' } });
  }

  async function createListener(port) {
    const candidate = createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 10000 }, (request, response) => {
      void handle(request, response).catch(() => { if (!response.headersSent && !response.destroyed) send(response, 500); });
    });
    candidate.maxConnections = 32;
    await new Promise((resolve, reject) => {
      candidate.once('error', reject);
      candidate.listen(port, loopback, () => {
        candidate.removeListener('error', reject);
        candidate.on('error', () => { startupError = '端口连接发生错误。'; });
        resolve();
      });
    });
    return candidate;
  }

  async function listen(port) {
    server = await createListener(port);
    return server.address().port;
  }

  function remotePort(host, localPort) {
    const existing = tunnels.get(host);
    if (existing) return existing.port;
    if (typeof host !== 'string' || !/^[A-Za-z0-9_.][A-Za-z0-9_.@:-]*$/.test(host)) throw new Error('SSH 主机名无效。');
    const control = tunnelControl(host);
    const child = spawn(process.platform === 'darwin' ? '/usr/bin/ssh' : 'ssh', [
      '-v', '-N', '-o', 'BatchMode=yes', ...control.args,
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=5',
      '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=2',
      '-R', loopback + ':0:' + loopback + ':' + localPort, '--', host,
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const tunnel = { child, control };
    tunnel.port = new Promise((resolve, reject) => {
      let last = '';
      const fail = () => {
        control.close();
        if (tunnels.get(host) === tunnel) tunnels.delete(host);
        reject(new Error('无法为 Agent 接入 Pocket 的 SSH 转发。'));
      };
      const timeout = setTimeout(() => { fail(); child.kill(); }, 8_000);
      child.on('error', () => { clearTimeout(timeout); fail(); });
      child.on('close', () => { clearTimeout(timeout); fail(); });
      child.stderr.on('data', chunk => {
        last = (last + chunk).slice(-2048);
        const match = /Allocated port (\d+) for remote forward/.exec(last);
        if (match) { clearTimeout(timeout); control.ready(); resolve(Number(match[1])); }
      });
    });
    tunnels.set(host, tunnel);
    return tunnel.port;
  }

  async function agentPort(host, durable) {
    startingAgents ||= createListener(0).then(listener => (agentServer = listener)).catch(error => {
      startingAgents = undefined;
      throw error;
    });
    const localPort = (await startingAgents).address().port;
    const port = host ? await remotePort(host, localPort) : localPort;
    const tunnel = host && tunnels.get(host);
    if (!tunnel || !durable) return { port, tunnel };
    tunnel.relay ||= links.relayPort(host, port).catch(error => {
      tunnel.relay = undefined;
      throw error;
    });
    return { port: await tunnel.relay, tunnel };
  }

  async function restoreAgentLinks() {
    if (!links || draining) return;
    const configured = new Set(getHosts().map(({ alias }) => alias));
    const restorable = (await links.hosts()).filter(host => configured.has(host));
    await Promise.allSettled(restorable.map(host => agentPort(host, true)));
  }

  async function agentEndpoint(host, workspaceId) {
    const { port } = await agentPort(host, !!(links && host && workspaceId));
    return 'http://' + loopback + ':' + port + '/agent';
  }

  async function agentAccess(host, call, identity) {
    const durable = !!(links && host && identity?.workspaceId);
    const { port, tunnel } = await agentPort(host, durable);
    const token = durable ? await links.token({ ...identity, host }) : randomBytes(32).toString('base64url');
    const url = 'http://' + loopback + ':' + port + '/agent';
    const record = { call };
    agentLeases.set(token, record);
    return {
      config: { 'mcp_servers.pocket': {
        url,
        http_headers: { Authorization: 'Bearer ' + token },
        startup_timeout_sec: 5, tool_timeout_sec: 240,
      } },
      isConnected: () => agentServer?.listening === true && (!host || tunnels.get(host) === tunnel),
      bind(threadId) {
        if (durable) return links.remember({ workspaceId: identity.workspaceId, host, threadId,
          ...(identity.background && { background: true }) }, token);
      },
      dispose() {
        if (agentLeases.get(token) === record) agentLeases.delete(token);
      },
    };
  }

  async function syncBackgroundAgent(workspaceId, host) {
    if (!workspaceAccess || !host?.alias || !workspaceFor(workspaceId)) return;
    const key = createHash('sha256').update(workspaceId).digest('hex').slice(0, 32);
    const slot = host.alias + ':' + key;
    const previous = backgroundAgents.get(slot);
    if (previous) {
      const lease = await previous;
      if (lease.isConnected()) return;
      lease.dispose();
      if (backgroundAgents.get(slot) !== previous) return;
    }
    const pending = (async () => {
      const access = { workspaceId, host, agent: true };
      const threadId = 'background:' + workspaceId;
      const lease = await agentAccess(host.alias, (args) => manageRequest(access, args), { workspaceId, threadId, background: true });
      await lease.bind(threadId);
      const { url, http_headers: headers } = lease.config['mcp_servers.pocket'];
      try {
        await runSshScript(host.alias, 'umask 077; dir="$HOME/.local/state/codex-pocket/agent-access"; mkdir -p -- "$dir" && tmp=$(mktemp "$dir/.lease.XXXXXXXX") && cat > "$tmp" && mv -- "$tmp" "$dir/$1.json"', [key], {
          input: JSON.stringify({ url, token: headers.Authorization.slice(7) }),
        });
      } catch (error) { lease.dispose(); throw error; }
      return lease;
    })();
    backgroundAgents.set(slot, pending);
    try { await pending; }
    catch (error) {
      if (backgroundAgents.get(slot) === pending) backgroundAgents.delete(slot);
      throw error;
    }
  }

  function close() {
    const previous = server;
    server = undefined;
    if (!previous) return Promise.resolve();
    const stopped = new Promise((resolve) => previous.close(resolve));
    previous.closeAllConnections();
    return stopped;
  }

  async function persist(next) {
    const temporary = filename + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, filename);
    } finally { await fs.rm(temporary, { force: true }); }
  }

  async function start() {
    try {
      const saved = JSON.parse(await fs.readFile(filename, 'utf8'));
      if (!workspaceFor(saved.workspaceId) || !tokenPattern.test(saved.token || '') || !Number.isInteger(saved.port) || saved.port < 1024 || saved.port > 65535) return;
      state = saved;
      await listen(saved.port);
      startupError = undefined;
    } catch (error) { if (error.code !== 'ENOENT') startupError = '无法恢复本地 Codex 接口，请关闭后重新启用。'; }
  }

  function configure({ workspaceId, action } = {}) {
    const operation = transition.catch(() => {}).then(async () => {
      if (!idPattern.test(workspaceId || '') || !workspaceFor(workspaceId)) throw new Error('请选择有效工作区。');
      if (state && !workspaceFor(state.workspaceId)) {
        await fs.rm(filename, { force: true });
        state = undefined;
        await close();
      }
      if (state && state.workspaceId !== workspaceId) throw new Error('请先前往当前接入所在工作区关闭接口。');
      const previous = state;
      if (action === 'disable') {
        await fs.rm(filename, { force: true });
        state = undefined;
        startupError = undefined;
        await close();
      } else if (action === 'enable' || action === 'rotate') {
        if (action === 'rotate' && !server?.listening) throw new Error('请先启用 Codex 接口。');
        if (action === 'enable' && server?.listening) return status(workspaceId);
        const existingListener = !!server?.listening;
        const port = existingListener ? server.address().port : await listen(0);
        const next = { workspaceId, port, token: randomBytes(32).toString('base64url') };
        try { await persist(next); }
        catch (error) { if (!existingListener) await close(); throw error; }
        state = next;
        startupError = undefined;
      } else throw new Error('无效的接口管理操作。');
      if (previous && previous !== state) { requests.cancel(previous); receipts.clear(); }
      return status(workspaceId);
    });
    transition = operation;
    return operation;
  }

  function commands({ workspaceId, hostId, remotePort } = {}) {
    if (!server?.listening || state?.workspaceId !== workspaceId || !workspaceFor(workspaceId)) throw new Error('请先启用当前工作区的 Codex 接口。');
    const fingerprint = createHash('sha256').update(workspaceId).digest('hex').slice(0, 12);
    const name = 'pocket_' + workspaceId.replaceAll('-', '_').slice(0, 32) + '_' + fingerprint;
    const variable = 'CODEX_POCKET_' + fingerprint.toUpperCase();
    const command = (port, windows = false) =>
      (windows ? '$env:' + variable + " = '" + state.token + "'" : 'export ' + variable + "='" + state.token + "'") + '\n' +
      'codex mcp add ' + name + ' --url http://' + loopback + ':' + port + '/mcp --bearer-token-env-var ' + variable;
    if (!hostId) return { local: command(state.port, process.platform === 'win32') };
    const alias = getHosts().find(({ id }) => id === hostId)?.alias;
    if (!alias || !/^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,251}$/.test(alias)) throw new Error('请选择有效的 SSH 别名。');
    const port = remotePort ?? state.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('远端端口应在 1024 到 65535 之间。');
    return {
      tunnel: 'ssh -N -o ExitOnForwardFailure=yes -R ' + loopback + ':' + port + ':' + loopback + ':' + state.port + ' ' + alias,
      remote: command(port),
    };
  }

  return {
    start() { transition = start(); return transition; },
    status: ({ workspaceId } = {}) => status(workspaceId), configure, commands, agentAccess, agentEndpoint, syncBackgroundAgent, restoreAgentLinks,
    drain() {
      draining = true;
      if (!liveCalls.size) return;
      const timeout = AbortSignal.timeout(10_000);
      return Promise.race([Promise.allSettled(liveCalls), new Promise(resolve => timeout.addEventListener('abort', resolve, { once: true }))]);
    },
    shutdown() {
      state = undefined;
      requests.cancel();
      receipts.clear();
      agentLeases.clear();
      backgroundAgents.clear();
      for (const { child, control } of tunnels.values()) { control.close(); child.kill(); }
      tunnels.clear();
      agentServer?.close();
      agentServer?.closeAllConnections();
      void close();
    },
  };
}

module.exports = { createWorkMcp };
