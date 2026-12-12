'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { remoteFileInfo, resolveSshExecutable, resolveWindowsCodex, streamRemoteFile } = require('./codex-transport.cjs');

const win = path.win32;
const home = 'C:\\Users\\Developer';
const roaming = win.join(home, 'AppData', 'Roaming');
const prefix = win.join(roaming, 'npm');
const packageRoot = win.join(prefix, 'node_modules', '@openai', 'codex');
const wrapper = win.join(packageRoot, 'bin', 'codex.js');
const node = 'C:\\Program Files\\nodejs\\node.exe';
const windowsEnv = { USERPROFILE: home, APPDATA: roaming, ProgramFiles: 'C:\\Program Files' };

function knownFiles(...names) {
  const files = new Set(names.map((name) => win.normalize(name).toLowerCase()));
  return async (name) => files.has(win.normalize(name).toLowerCase());
}

test('small remote files reuse the shared Codex connection with bounded guarded reads', async () => {
  const contents = Buffer.from([0, 10, 42, 255]);
  const location = { host: 'fixture', absolute: "/reports/it's a report.md", referencedArtifact: true };
  const calls = [];
  location.connection = { mode: 'shared', async request(method, params) {
    assert.equal(method, 'command/exec');
    assert.equal(params.command[5], location.absolute);
    assert.match(params.command[2], /realpath/);
    calls.push(params);
    return { exitCode: 0, stdout: calls.length === 1 ? '4 1780000000 2:123:time\n' : contents.toString('base64') };
  } };
  const info = await remoteFileInfo(location);
  assert.equal(info.size, contents.length);
  const source = await streamRemoteFile(location, 1, info.size);
  const chunks = [];
  for await (const chunk of source.stream) chunks.push(chunk);
  await source.completion;
  assert.deepEqual(Buffer.concat(chunks), contents.subarray(1));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].command[7], '5');
  assert(calls[1].outputBytesCap < 1024);
});

test('Windows resolves a native Codex executable and passes arguments without shell quoting', async () => {
  const codex = 'C:\\Program Files\\Codex CLI\\codex.exe';
  const target = await resolveWindowsCodex({
    env: { ...windowsEnv, Path: '".\\relative";"C:\\Program Files\\Codex CLI";C:\\Tools\\', PATH: 'ignored' },
    exists: knownFiles(codex),
  });
  assert.equal(target.command, codex);
  assert.equal(target.binary, codex);
  assert.deepEqual(target.args(['--message', 'A & B; "quoted"']), ['--message', 'A & B; "quoted"']);
  assert.equal(Object.keys(target.env).filter((name) => /^path$/i.test(name)).length, 1);
  assert.equal(target.env.Path.split(';')[0], win.dirname(codex));
  assert.ok(!target.env.Path.includes('relative'));
});

test('Windows resolves the official npm wrapper without launching a .cmd shim', async () => {
  const shim = win.join(prefix, 'codex.cmd');
  const checked = [];
  const known = knownFiles(wrapper, shim, node);
  const environment = { ...windowsEnv, Path: win.dirname(node) };
  const exists = async (filename) => { checked.push(filename); return known(filename); };
  const target = await resolveWindowsCodex({ env: environment, arch: 'x64', exists });
  assert.equal(target.command, node);
  assert.equal(target.binary, wrapper);
  assert.deepEqual(target.args(['app-server', 'proxy']), [wrapper, 'app-server', 'proxy']);
  assert.ok(!checked.some((filename) => filename.endsWith('.cmd')));
  const explicit = await resolveWindowsCodex({ env: environment, codexPath: shim, arch: 'x64', exists });
  assert.equal(explicit.command, node);
  const explicitWrapper = await resolveWindowsCodex({ env: environment, codexPath: wrapper, arch: 'x64', exists });
  assert.equal(explicitWrapper.command, node);
  await assert.rejects(resolveWindowsCodex({ env: environment, codexPath: 'C:\\other\\untrusted.cmd', exists }), /codex\.exe/);
});

test('Windows prefers the correct npm native binary when its package is installed', async () => {
  const binary = win.join(prefix, 'node_modules', '@openai', 'codex-win32-arm64', 'vendor',
    'aarch64-pc-windows-msvc', 'bin', 'codex.exe');
  const target = await resolveWindowsCodex({ env: windowsEnv, arch: 'arm64', exists: knownFiles(wrapper, binary, node) });
  assert.equal(target.command, binary);
  assert.equal(target.env.CODEX_MANAGED_PACKAGE_ROOT, packageRoot);
  assert.equal(target.env.CODEX_MANAGED_BY_NPM, '1');
  assert.deepEqual(target.args(['--version']), ['--version']);
});

test('Windows OpenSSH resolves PATH before the System32 client', async () => {
  const alternate = 'C:\\Program Files\\Git\\usr\\bin\\ssh.exe';
  const system = 'D:\\Windows\\System32\\OpenSSH\\ssh.exe';
  const env = { ...windowsEnv, WINDIR: 'D:\\Windows', Path: 'C:\\Program Files\\Git\\usr\\bin;' };
  assert.equal(await resolveSshExecutable({ platform: 'win32', env, exists: knownFiles(alternate, system) }), alternate);
  assert.equal(await resolveSshExecutable({ platform: 'win32', env, exists: knownFiles(system) }), system);
  await assert.rejects(resolveSshExecutable({ platform: 'win32', env, exists: knownFiles() }), /OpenSSH Client/);
  assert.equal(await resolveSshExecutable({ platform: 'darwin', env, exists: knownFiles() }), '/usr/bin/ssh');
});

test('macOS only shares a ready Pocket tunnel for the pinned SSH alias and default config', { skip: process.platform !== 'darwin' }, async scope => {
  const fs = require('node:fs');
  const { commandFor } = require('./codex-transport.cjs');
  const { tunnelControl } = require('./ssh-control.cjs');
  const args = async (host, config) => (await commandFor(host, config)).args(['--version']);
  const first = tunnelControl('one');
  const second = tunnelControl('one');
  scope.after(() => { first.close(); second.close(); });
  const socket = first.args.at(-1);
  assert.equal(fs.statSync(path.dirname(socket)).mode & 0o777, 0o700);
  assert.ok(!(await args('one')).includes('-S'));
  fs.writeFileSync(socket, '');
  first.ready();
  assert.ok((await args('one')).includes(socket));
  assert.ok(!(await args('other')).includes('-S'));
  assert.ok(!(await args('one', { sshConfigPath: '/custom/config' })).includes('-S'));
  fs.writeFileSync(second.args.at(-1), '');
  second.ready();
  first.close();
  assert.ok(!fs.existsSync(path.dirname(socket)));
  assert.ok((await args('one')).includes(second.args.at(-1)));
  second.close();
  assert.ok(!(await args('one')).includes('-S'));
});
