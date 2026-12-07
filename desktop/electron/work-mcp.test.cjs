const assert = require('node:assert/strict');
const { request } = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createWorkMcp } = require('./work-mcp.cjs');
const { createWorkItems } = require('./work-items.cjs');
const { createWorkspaceAssistant } = require('./workspace-assistant.cjs');

test('standalone Codex uses workspace-scoped tools with idempotent writes and revocable credentials', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pocket-mcp-'));
  const workspaces = [{ id: 'personal', name: 'Personal', taskPrefix: 'CP' }, { id: 'private', name: 'Private', taskPrefix: 'PX' }];
  const projects = [{ id: 'home', workspaceId: 'personal', name: 'Test project', hostId: 'local', directory: folder }];
  const team = { workspaces, projects, agents: [], squads: [], members: [] };
  const hosts = [{ id: 'local', name: 'Local', alias: '', cwd: folder }, { id: 'remote', name: 'Fixture SSH', alias: 'fixture-ssh', cwd: '/tmp' }];
  const work = createWorkItems({ directory: path.join(folder, 'work'), getTeam: () => team, getHosts: () => hosts,
    projectForDirectory: () => undefined, events: () => {} });
  const assistant = createWorkspaceAssistant({ work, team: { load: () => team }, workspace: { load: () => ({ hosts, workflows: [] }) },
    automations: { load: () => ({ automations: [] }) } });
  const config = { filename: path.join(folder, 'mcp.json'), work, getTeam: () => team, getHosts: () => hosts,
    workspaceAccess: workspaceId => assistant.forChat({ workspaceId, home: hosts[0] }) };
  let connector = createWorkMcp(config);
  let port;
  let token;
  const rpc = (method, params = {}, headers = {}, auth = token, includeID = true) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...(includeID ? { id: 1 } : {}), method, params });
    const client = request({ hostname: '127.0.0.1', port, agent: false, path: '/mcp', method: 'POST', headers: {
      'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + auth } : {}), ...headers,
    } }, (response) => {
      let result = '';
      response.on('data', (chunk) => { result += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: result ? JSON.parse(result) : undefined }));
    });
    client.on('error', reject);
    client.end(body);
  });
  const call = async (name, data) => {
    const result = await rpc('tools/call', { name, arguments: data });
    assert.equal(result.status, 200);
    const content = result.body.result;
    return content.isError ? { error: content.content[0].text } : JSON.parse(content.content[0].text);
  };
  const configure = (action, workspaceId = 'personal') => connector.configure({ workspaceId, action });
  try {
    work.save({ id: 'private-task', workspaceId: 'private', title: 'Secret project', status: 'backlog' });
    await connector.start();
    assert.equal(connector.status({ workspaceId: 'personal' }).enabled, false);
    const enabled = await configure('enable');
    port = enabled.port;
    const readConfig = async () => JSON.parse(await fs.readFile(config.filename, 'utf8'));
    token = (await readConfig()).token;
    if (process.platform !== 'win32') assert.equal((await fs.stat(config.filename)).mode & 0o777, 0o600);
    assert.equal((await rpc('tools/list', {}, {}, '')).status, 401);
    assert.equal((await rpc('tools/list', {}, { Host: 'other.test:' + port })).status, 403);
    assert.equal((await rpc('tools/list', {}, { Origin: 'https://other.test' })).status, 403);
    assert.equal((await rpc('tools/list', {}, { Host: '127.0.0.1:22001' })).body.result.tools.length, 5);
    assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).body.result.protocolVersion, '2025-06-18');
    assert.equal((await rpc('notifications/initialized', {}, {}, token, false)).status, 202);
    assert.match(connector.commands({ workspaceId: 'personal' }).local, /--bearer-token-env-var CODEX_POCKET_/);
    const ssh = connector.commands({ workspaceId: 'personal', hostId: 'remote', remotePort: 22001 });
    assert.ok(ssh.tunnel.endsWith(':127.0.0.1:' + port + ' fixture-ssh'));
    assert.ok(ssh.remote.includes('127.0.0.1:22001/mcp'));
    assert.equal(connector.status({ workspaceId: 'private' }).occupied, true);
    await assert.rejects(configure('disable', 'private'), /当前接入/);
    assert.deepEqual((await call('list_tasks', {})).tasks, []);
    assert.match((await call('read_task', { task: 'private-task' })).error, /无此任务/);
    assert.match((await call('create_task', { title: 'bad', workspaceId: 'private' })).error, /参数无效/);
    const created = await call('create_task', { title: 'Fixture', description: 'Local work', projectId: 'home', requestKey: 'key-1' });
    assert.equal(created.task.number, 'TP-1');
    assert.equal(created.task.status, 'backlog');
    assert.equal((await call('create_task', { title: 'Fixture', description: 'Local work', projectId: 'home', requestKey: 'key-1' })).reused, true);
    const comment = { task: created.task.number, body: 'Fixture comment', requestKey: 'comment-1' };
    await call('comment_on_task', comment);
    await call('comment_on_task', comment);
    assert.match((await call('add_delivery', { task: created.task.id, path: '../other' })).error, /相对路径/);
    assert.equal((await call('add_delivery', { task: created.task.id, path: 'report.md' })).reused, false);
    assert.equal((await call('add_delivery', { task: created.task.id, path: 'report.md' })).reused, true);
    const record = (await call('read_task', { task: created.task.number.toLowerCase() })).task;
    assert.equal(record.commentCount, 1);
    assert.equal(record.deliverables[0].path, 'report.md');
    const query = { area: 'tasks', action: 'describe' };
    assert.match((await call('pocket_workspace', query)).error, /授权管理/);
    assert.equal((await configure('manage')).management, true);
    assert.match((await call('pocket_workspace', query)).update, /修改/);
    assert((await rpc('tools/list')).body.result.tools.some(tool => tool.name === 'pocket_workspace'));
    const patch = { area: 'tasks', action: 'update', id: created.task.id, requestKey: 'priority-update', data: { priority: 'high' } };
    assert.equal((await call('pocket_workspace', patch)).priority, 'high');
    assert.equal((await call('pocket_workspace', patch)).priority, 'high');
    assert.match((await call('pocket_workspace', { ...patch, data: { priority: 'urgent' } })).error, /请求编号已用于其他/);
    assert.match((await call('pocket_workspace', { ...patch, requestKey: 'other-update', id: 'private-task' })).error, /当前工作区/);
    await configure('rotate');
    assert.equal((await rpc('tools/list')).status, 401);
    token = (await readConfig()).token;
    assert.equal((await rpc('tools/list')).status, 200);
    connector.shutdown();
    connector = createWorkMcp(config);
    await connector.start();
    assert.equal(connector.status({ workspaceId: 'personal' }).port, port);
    assert.equal((await rpc('tools/list')).status, 200);
    assert.equal(connector.status({ workspaceId: 'personal' }).management, true);
    assert.equal((await configure('unmanage')).management, false);
    assert.match((await call('pocket_workspace', query)).error, /授权管理/);
    assert.equal((await call('read_task', { task: created.task.id })).task.id, created.task.id);
    await configure('disable');
    await assert.rejects(rpc('tools/list'), /ECONNREFUSED/);
    await assert.rejects(fs.stat(config.filename), /ENOENT/);
  } finally {
    connector.shutdown();
    work.shutdown();
    await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
});
