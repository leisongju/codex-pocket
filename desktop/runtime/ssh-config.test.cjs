'use strict';

const assert = require('node:assert/strict');
const { access, mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { listSshHosts } = require('./ssh-config.cjs');

test('discovers Include aliases without evaluating Match exec', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pocket-ssh-profiles-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, 'config');
  const includeDirectory = path.join(directory, 'config.d');
  const marker = path.join(directory, 'unexpected-command');

  await mkdir(includeDirectory);
  await writeFile(configPath, [
    'Include "' + includeDirectory + '/*"',
    'Host top *.wild !negated',
    '  Port 2221',
    'Match exec "touch ' + marker + '"',
    '  HostName blocked.invalid',
    '',
  ].join('\n'));
  await writeFile(path.join(includeDirectory, 'cluster config'), [
    'Host cluster Cluster',
    '  HostName actual.invalid',
    '  User alice',
    '  Port 2225',
    'Host wildcard* !excluded',
    '',
  ].join('\n'));

  const hosts = await listSshHosts({ configPath });
  assert.deepEqual(hosts.map(({ alias }) => alias), ['cluster', 'top']);
  assert.deepEqual(hosts[0], { alias: 'cluster', hostname: 'actual.invalid', user: 'alice', port: 2225 });
  assert.equal(hosts[1].port, 2221);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('Windows Include keeps drive, UNC, wildcard and trailing path separators', () => {
  const { argumentsFor, expandInclude } = require('./ssh-config.cjs');
  const windows = path.win32;
  const home = 'D:\\Users\\Developer';
  const sshDirectory = windows.join(home, '.ssh');
  const state = {
    windows: true,
    paths: windows,
    home,
    sshDirectory,
    env: { UserProfile: home },
  };
  const values = argumentsFor('"~\\.ssh\\config.d\\*.conf" "D:\\SSH Includes\\" "\\\\server\\share\\hosts.conf" # comment', true);
  assert.deepEqual(values, ['~\\.ssh\\config.d\\*.conf', 'D:\\SSH Includes\\', '\\\\server\\share\\hosts.conf']);
  assert.equal(expandInclude(values[0], state), windows.join(sshDirectory, 'config.d', '*.conf'));
  assert.equal(expandInclude(values[1], state), 'D:\\SSH Includes');
  assert.equal(expandInclude(values[2], state), '\\\\server\\share\\hosts.conf');
  assert.equal(expandInclude('config.d\\host.conf', state), windows.join(sshDirectory, 'config.d', 'host.conf'));
  assert.equal(expandInclude('%USERPROFILE%\\.ssh\\hosts.conf', state), windows.join(sshDirectory, 'hosts.conf'));
  assert.equal(expandInclude('$' + '{USERPROFILE}/.ssh/hosts.conf', state), windows.join(sshDirectory, 'hosts.conf'));
  assert.equal(expandInclude('%d/.ssh/hosts.conf', state), windows.join(sshDirectory, 'hosts.conf'));
});
