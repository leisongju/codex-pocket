'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { resolveSshExecutable, resolveWindowsCodex } = require('./codex-transport.cjs');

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
