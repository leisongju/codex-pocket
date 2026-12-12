'use strict';

const { spawn, execFile } = require('node:child_process');
const { constants } = require('node:fs');
const { access, stat } = require('node:fs/promises');
const { homedir } = require('node:os');
const path = require('node:path');
const { Duplex, Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { gunzip } = require('node:zlib');
const { clientControl, waitForControl } = require('./ssh-control.cjs');

const execFileAsync = promisify(execFile);
const gunzipAsync = promisify(gunzip);
const maxFrame = 32 * 1024 * 1024;
const sshOptions = [
  '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
  '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=2',
];

function normalizeHost(host) {
  if (host == null || host === '') return null;
  if (typeof host !== 'string' || !/^(?:[\w][\w.-]*@)?(?:[\w][\w.:-]*|\[[0-9a-fA-F:%]+\])$/.test(host)) {
    throw new Error('Enter an SSH host alias, hostname, or user@hostname.');
  }
  return host;
}

function shellWord(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

async function fileExists(filename) {
  try { return (await stat(filename)).isFile(); }
  catch { return false; }
}

function windowsEnvironment(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function windowsLocation(value, env, home) {
  if (typeof value !== 'string') return '';
  const expanded = value.trim().replace(/^"(.*)"$/, '$1')
    .replace(/%([^%]+)%/g, (token, name) => windowsEnvironment(env, name) || token)
    .replace(/^~(?=[\\/])/, home || '');
  return path.win32.isAbsolute(expanded) ? path.win32.normalize(expanded) : '';
}

function windowsDirectories(env, home, extras = []) {
  const entries = [...(windowsEnvironment(env, 'Path') || '').split(';'), ...extras];
  const unique = new Map();
  for (const candidate of entries) {
    const directory = windowsLocation(candidate, env, home);
    if (directory && !unique.has(directory.toLowerCase())) unique.set(directory.toLowerCase(), directory);
  }
  return [...unique.values()];
}

async function resolveSshExecutable({ platform = process.platform, env = process.env, exists = fileExists } = {}) {
  if (platform === 'darwin') return '/usr/bin/ssh';
  if (platform !== 'win32') return 'ssh';
  const root = windowsEnvironment(env, 'SystemRoot') || windowsEnvironment(env, 'WINDIR') || 'C:\\Windows';
  const directories = windowsDirectories(env, windowsEnvironment(env, 'USERPROFILE'), [
    path.win32.join(root, 'System32', 'OpenSSH'),
    path.win32.join(root, 'Sysnative', 'OpenSSH'),
  ]);
  for (const directory of directories) {
    const executable = path.win32.join(directory, 'ssh.exe');
    if (await exists(executable)) return executable;
  }
  throw new Error('未找到 Windows OpenSSH 客户端。请在 Windows 可选功能中启用 OpenSSH Client，或将 ssh.exe 加入 PATH。');
}

async function sshTarget(host, config = {}) {
  const sshConfig = config.sshConfigPath;
  if (!sshConfig) await waitForControl(host);
  return {
    command: await resolveSshExecutable(),
    args: [...(sshConfig ? ['-F', sshConfig] : clientControl(host)), ...sshOptions, '--', host],
  };
}

async function runSshScript(host, script, argv = [], options = {}) {
  const target = await sshTarget(normalizeHost(host), options);
  const command = ['sh', '-c', script, 'codex-pocket', ...argv].map(shellWord).join(' ');
  const { input, ...settings } = options;
  const args = [...target.args, command];
  const config = { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, ...settings };
  if (input === undefined) return (await execFileAsync(target.command, args, config)).stdout;
  return new Promise((resolve, reject) => {
    const child = execFile(target.command, args, config, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(input);
  });
}

const remoteFileGuard = [
    'file=$(realpath "$2") || exit 2',
    'if [ ! -f "$file" ]; then printf "%s\\n" "The remote path does not point to a file." >&2; exit 4; fi',
    'root=$(realpath "$1" 2>/dev/null) || root=""',
    'allowed=false',
    'if [ "$5" = referenced ]; then allowed=true; fi',
    'if [ -n "$root" ]; then case "$file" in "${root%/}/"*) allowed=true ;; esac; fi',
    'if [ "$allowed" = false ]; then',
    '  case "$file" in',
    '    *.[pP][nN][gG]|*.[jJ][pP][gG]|*.[jJ][pP][eE][gG]|*.[gG][iI][fF]|*.[wW][eE][bB][pP]|*.[bB][mM][pP])',
    '      codex_root=$(realpath "${3:-${CODEX_HOME:-$HOME/.codex}}" 2>/dev/null) || codex_root=""',
    '      pocket_root=$(realpath "$HOME/.local/state/codex-pocket" 2>/dev/null) || pocket_root=""',
    '      for entry in "$codex_root:generated_images" "$pocket_root:uploads"; do',
    '        base=${entry%:*}; subdir=${entry##*:}',
    '        [ -n "$base" ] || continue',
    '        images=$(realpath "${base%/}/$subdir" 2>/dev/null) || continue',
    '        case "$images" in "${base%/}/"*) ;; *) continue ;; esac',
    '        case "$file" in "${images%/}/"*) allowed=true; break ;; esac',
    '      done ;;',
    '  esac',
    'fi',
    'if [ "$allowed" = false ]; then printf "%s\\n" "The file is outside the selected workspace." >&2; exit 3; fi',
].join('\n');

function remoteFileInvocation({ cwd, absolute, codexHome, referencedArtifact }, operation, value = '') {
  const script = remoteFileGuard + '\n' + operation;
  return ['sh', '-c', script, 'codex-pocket-file', cwd || '', absolute, codexHome || '', String(value),
    referencedArtifact ? 'referenced' : 'workspace'];
}

async function remoteFileCommand(location, operation, value) {
  const { command, args } = await sshTarget(location.host, location.config);
  return { command, args: [...args, remoteFileInvocation(location, operation, value).map(shellWord).join(' ')] };
}

function remoteFileError(code, detail, fallback, cause) {
  const message = detail?.toString('utf8').trim().slice(0, 1200);
  if (code === 255 && /connection (?:reset|closed|timed out|refused)|broken pipe|operation timed out|timed out during banner exchange|ssh_dispatch_run_fatal:.*timeout/i.test(message || '')) {
    return Object.assign(new Error('SSH 连接中断。连接恢复后可重试此附件。', { cause: cause || new Error(message) }),
      { code: 'POCKET_REMOTE_FILE_INTERRUPTED' });
  }
  return new Error(message || fallback, { cause });
}

async function readThroughSsh(location, operation, value, options) {
  const { command, args } = await remoteFileCommand(location, operation, value);
  const waits = [350, 850, 1700, 2800];
  for (let attempt = 0; ; attempt++) {
    try {
      return (await execFileAsync(command, args, { windowsHide: true, signal: location.signal, ...options })).stdout;
    } catch (error) {
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
      location.signal?.throwIfAborted();
      const failure = remoteFileError(error.code, error.stderr, '无法读取远端文件。', error);
      if (failure.code !== 'POCKET_REMOTE_FILE_INTERRUPTED' || attempt === waits.length) throw failure;
      await delay(waits[attempt], undefined, { signal: location.signal });
    }
  }
}

async function readThroughCodex(location, operation, outputBytesCap, value) {
  const connection = location.connection;
  if (connection?.mode !== 'shared' || connection.closed) return;
  location.signal?.throwIfAborted();
  let response;
  try {
    const command = remoteFileInvocation(location, operation, value);
    command[0] = '/bin/sh';
    response = await connection.request('command/exec', { command, timeoutMs: 8000, outputBytesCap }, 10_000);
  } catch {
    // Older app servers and disconnected sessions can still use SSH.
    return;
  }
  location.signal?.throwIfAborted();
  if (typeof response?.stdout !== 'string' || !Number.isInteger(response.exitCode)) return;
  if (response.exitCode !== 0) throw remoteFileError(response.exitCode, response.stderr, '无法读取远端文件。');
  return response.stdout;
}

async function readRemoteFile(location) {
  const maxBytes = 8 * 1024 * 1024;
  let contents;
  try {
    contents = await readThroughSsh(location, 'exec head -c "$4" "$file"', maxBytes + 1, {
      encoding: 'buffer', timeout: 25_000, maxBuffer: maxBytes + 1,
    });
  } catch (error) {
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Remote previews support files up to 8 MB.');
    throw error;
  }
  if (contents.length > maxBytes) throw new Error('Remote previews support files up to 8 MB.');
  return contents;
}

async function remoteFileInfo(location) {
  const operation = [
    'LC_ALL=C TZ=UTC0; export LC_ALL TZ',
    'if [ "$(uname -s)" = Linux ]; then',
    '  exec stat -c "%s %Y %d:%i:%y:%z" "$file"',
    'else',
    '  exec stat -f "%z %m %d:%i:%.9Fm:%.9Fc" "$file"',
    'fi',
  ].join('\n');
  const stdout = await readThroughCodex(location, operation, 16_384) ??
    await readThroughSsh(location, operation, undefined, { timeout: 20_000, maxBuffer: 16_384 });
  const match = /^(\d+) (-?\d+) (\d+:\d+:.+)$/.exec(stdout.trim());
  if (!match) throw new Error('The remote file metadata could not be read.');
  const size = Number(match[1]);
  const modifiedAt = Number(match[2]) * 1000;
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(modifiedAt)) {
    throw new Error('Invalid remote file metadata.');
  }
  return { path: location.absolute, size, modifiedAt, fileIdentity: match[3] };
}

async function streamRemoteFile(location, offset, size) {
  if (Number.isSafeInteger(size) && offset <= size && size <= 1024 * 1024) {
    // A bounded read keeps small reports on the existing Codex connection.
    const encoded = await readThroughCodex(location, 'head -c "$4" "$file" | base64', Math.ceil((size + 1) * 1.4) + 512, size + 1);
    if (encoded !== undefined) {
      const contents = Buffer.from(encoded, 'base64');
      if (contents.length !== size) throw new Error('源文件大小已变化，请重新下载。');
      const stream = Readable.from([contents.subarray(offset)]);
      return { stream, completion: Promise.resolve(), cancel: () => stream.destroy() };
    }
  }
  const { command, args } = await remoteFileCommand(location, 'exec tail -c "+$4" "$file"', offset + 1);
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1200); });
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(remoteFileError(code, stderr, '远端文件传输中断。'));
    });
  });
  return { stream: child.stdout, completion, cancel: () => child.kill() };
}

// Bound the input before filtering. In particular, a truncated first line must
// never be joined to the next event or pull in a turn outside the lookback.
const rolloutScript = `root=$(realpath "$1") && file=$(realpath "$2") || exit 1
case "$file" in "$root"/sessions/*|"$root"/archived_sessions/*) ;; *) exit 1 ;; esac
[ -f "$file" ] || exit 1
if [ -n "$4" ] && command -v python3 >/dev/null 2>&1; then
  exec python3 -I -S - "$file" "$3" "$4" <<'PY'
import gzip, os, re, sys
limit = int(sys.argv[2])
matches = re.compile(sys.argv[3].encode()).search
with open(sys.argv[1], 'rb') as f:
    f.seek(max(0, os.fstat(f.fileno()).st_size - limit))
    lines = f.read(limit).split(b'\\n')
sys.stdout.buffer.write(gzip.compress(b'\\n'.join(line for line in lines if matches(line)), compresslevel=1))
PY
fi
exec tail -c "$3" "$file"`;

async function readRemoteRolloutTail({ host, codexHome, filename, config, limit, pattern = '', run = runSshScript }) {
  const stdout = await run(host, rolloutScript, [codexHome, filename, String(limit), pattern], {
    sshConfigPath: config?.sshConfigPath, encoding: 'buffer', timeout: 6000, maxBuffer: limit + 8192,
  });
  if (stdout[0] === 0x1f && stdout[1] === 0x8b) return gunzipAsync(stdout, { maxOutputLength: limit });
  if (stdout.length > limit) throw new Error('Remote rollout exceeded its read limit.');
  return stdout;
}

function pathEntries() {
  const roots = [
    path.join(homedir(), '.local/bin'),
    path.join(homedir(), '.npm-global/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(homedir(), '.volta/bin'),
    '/Applications/Codex.app/Contents/Resources',
    '/Applications/Codex.app/Contents/Resources/bin',
  ];
  return [...new Set([...(process.env.PATH || '').split(path.delimiter), ...roots].filter(Boolean))];
}

function windowsLaunchTarget(command, binary, leadingArgs, env, directories, extra = {}) {
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'path'));
  const paths = windowsDirectories({ Path: [path.win32.dirname(command), ...directories].join(';') });
  return { command, binary, args: (args) => [...leadingArgs, ...args], env: { ...inherited, Path: paths.join(';'), ...extra } };
}

async function windowsNpmTarget(packageRoot, { arch, env, directories, exists }) {
  const launcher = path.win32.join(packageRoot, 'bin', 'codex.js');
  if (!await exists(launcher)) return null;
  const platformName = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : null;
  if (platformName) {
    const triple = platformName === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    const platformPackage = 'codex-win32-' + platformName;
    const vendors = [
      path.win32.join(path.win32.dirname(packageRoot), platformPackage, 'vendor'),
      path.win32.join(packageRoot, 'node_modules', '@openai', platformPackage, 'vendor'),
      path.win32.join(packageRoot, 'vendor'),
    ];
    for (const vendor of vendors) {
      for (const folder of ['bin', 'codex']) {
        const executable = path.win32.join(vendor, triple, folder, 'codex.exe');
        if (await exists(executable)) {
          return windowsLaunchTarget(executable, executable, [], env, directories, {
            CODEX_MANAGED_PACKAGE_ROOT: packageRoot,
            CODEX_MANAGED_BY_NPM: '1',
          });
        }
      }
    }
  }

  const prefix = path.win32.resolve(packageRoot, '..', '..', '..');
  for (const directory of [prefix, ...directories]) {
    const node = path.win32.join(directory, 'node.exe');
    if (await exists(node)) return windowsLaunchTarget(node, launcher, [launcher], env, directories);
  }
  return null;
}

async function resolveWindowsCodex({ codexPath, env = process.env, home, arch = process.arch, exists = fileExists } = {}) {
  home ||= windowsEnvironment(env, 'USERPROFILE') || homedir();
  const roaming = windowsEnvironment(env, 'APPDATA');
  const local = windowsEnvironment(env, 'LOCALAPPDATA');
  const programs = windowsEnvironment(env, 'ProgramFiles');
  const directories = windowsDirectories(env, home, [
    windowsEnvironment(env, 'npm_config_prefix'),
    roaming && path.win32.join(roaming, 'npm'),
    local && path.win32.join(local, 'Microsoft', 'WinGet', 'Links'),
    programs && path.win32.join(programs, 'nodejs'),
  ]);
  const options = { arch, env, directories, exists };
  const packageIn = (directory) => path.win32.join(directory, 'node_modules', '@openai', 'codex');
  if (codexPath) {
    const explicit = windowsLocation(codexPath, env, home);
    if (!explicit) throw new Error('请使用绝对路径配置 Windows Codex CLI。');
    if (/\.exe$/i.test(explicit) && await exists(explicit)) {
      return windowsLaunchTarget(explicit, explicit, [], env, directories);
    }
    let root;
    if (/(?:^|[\\/])codex\.(?:cmd|ps1)$/i.test(explicit)) root = packageIn(path.win32.dirname(explicit));
    if (/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(explicit)) {
      root = path.win32.resolve(explicit, '..', '..');
    }
    const installed = root && await windowsNpmTarget(root, options);
    if (installed) return installed;
    throw new Error('找不到配置的 Codex。请选择 codex.exe，或安装 npm 的 @openai/codex。');
  }
  for (const directory of directories) {
    const executable = path.win32.join(directory, 'codex.exe');
    if (await exists(executable)) return windowsLaunchTarget(executable, executable, [], env, directories);
    const installed = await windowsNpmTarget(packageIn(directory), options);
    if (installed) return installed;
  }
  throw new Error('未找到 Windows Codex CLI。请安装 Codex CLI，或配置 codex.exe 的绝对路径。');
}

async function commandFor(host, config = {}) {
  if (host) {
    if (process.platform === 'darwin') {
      await access('/usr/bin/ssh', constants.X_OK);
    }
    const target = await sshTarget(host, config);
    return {
      command: target.command,
      binary: 'codex',
      args: (args) => [
        ...target.args,
        'PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; export PATH; exec ' +
          ['codex', ...args].map(shellWord).join(' '),
      ],
    };
  }
  if (process.platform === 'win32') return resolveWindowsCodex({ codexPath: config.codexPath });
  const entries = pathEntries();
  const explicit = config.codexPath?.replace(/^~(?=\/)/, homedir());
  if (explicit && !path.isAbsolute(explicit)) {
    throw new Error('Set the Codex executable using an absolute path.');
  }
  const candidates = explicit ? [explicit] : entries.map((entry) => path.join(entry, 'codex'));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return {
        command: candidate,
        binary: candidate,
        args: (args) => args,
        env: { ...process.env, PATH: [path.dirname(candidate), ...entries].join(path.delimiter) },
      };
    } catch {
      // Try the other install locations.
    }
  }
  throw new Error(explicit ? 'The configured Codex executable could not be found.' : 'Codex CLI could not be found. Install it or set its executable path in Settings.');
}

async function runCodexCommand(target, args, timeout = 12_000) {
  const { stdout } = await execFileAsync(target.command, target.args(args), {
    env: target.env,
    timeout,
    maxBuffer: 128 * 1024,
    windowsHide: true,
  });
  return stdout.trim();
}

function versionFor(target) {
  return runCodexCommand(target, ['--version']);
}

function websocketTransport(process, onMessage, onError) {
  const WebSocket = require('ws');
  const socket = new WebSocket('ws://localhost/', {
    createConnection: () => {
      // The CLI proxies the existing daemon's Unix socket as raw stdio bytes.
      const stream = Duplex.from({ readable: process.stdout, writable: process.stdin });
      stream.setTimeout = () => stream;
      stream.setNoDelay = () => stream;
      return stream;
    },
    handshakeTimeout: 12_000,
    perMessageDeflate: false,
    maxPayload: maxFrame,
  });
  socket.on('error', onError);
  socket.on('close', () => onError(new Error('Codex daemon disconnected.')));
  socket.on('message', (data) => onMessage(data.toString('utf8')));
  return {
    ready: new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('Codex daemon closed during connection.')));
    }),
    write: (value) => socket.send(value, (error) => { if (error) onError(error); }),
    close: () => socket.terminate(),
  };
}

function stdioTransport(process, onMessage, onError) {
  let remainder = '';
  process.stdout.setEncoding('utf8');
  process.stdout.on('data', (chunk) => {
    const lines = (remainder + chunk).split('\n');
    remainder = lines.pop();
    for (const line of lines) {
      if (Buffer.byteLength(line) > maxFrame) {
        onError(new Error('Codex app-server response exceeded the frame limit.'));
        return;
      }
      if (line.trim()) onMessage(line);
    }
    if (Buffer.byteLength(remainder) > maxFrame) {
      onError(new Error('Codex app-server response exceeded the frame limit.'));
    }
  });
  return {
    ready: Promise.resolve(),
    write: (value) => process.stdin.write(value + '\n'),
    close: () => process.stdin.end(),
  };
}

class CodexConnection {
  constructor(target, mode, notify, disconnected) {
    this.mode = mode;
    this.notify = notify;
    this.disconnected = disconnected;
    this.pending = new Map();
    this.sequence = 0;
    this.closed = false;
    this.stderr = '';
    const args = mode === 'shared' ? ['app-server', 'proxy'] : ['app-server'];
    this.process = spawn(target.command, target.args(args), {
      env: target.env,
      stdio: 'pipe',
      windowsHide: true,
    });
    this.process.stderr.setEncoding('utf8');
    this.process.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-2500); });
    this.process.on('error', (error) => this.close(error));
    this.process.stdin.on('error', (error) => this.close(error));
    this.process.stdout.on('error', (error) => this.close(error));
    this.process.once('close', () => this.close(new Error(this.stderr.trim() || 'Codex app-server disconnected.')));
    const attach = mode === 'shared' ? websocketTransport : stdioTransport;
    try {
      this.transport = attach(this.process, (line) => this.receive(line), (error) => this.close(error));
    } catch (error) {
      this.close(error);
      throw error;
    }
  }

  async initialize() {
    await this.transport.ready;
    this.info = await this.request('initialize', {
      clientInfo: { name: 'codex_pocket_desktop', title: 'Codex Pocket', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    }, 12_000);
    this.send({ method: 'initialized' });
    return this;
  }

  receive(line) {
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof value?.method === 'string') {
      this.notify(value, this);
      return;
    }
    const request = this.pending.get(value?.id);
    if (!request) return;
    this.pending.delete(value.id);
    clearTimeout(request.timer);
    if (value.error) {
      request.reject(Object.assign(new Error(value.error.message || 'Codex request failed.'), {
        code: value.error.code,
      }));
      return;
    }
    request.resolve(value.result);
  }

  send(payload) {
    if (this.closed) throw new Error('Codex app-server is disconnected.');
    this.transport.write(JSON.stringify(payload));
  }

  request(method, params, timeout = 35_000) {
    const id = 'pocket-' + ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Codex timed out while handling ' + method + '.'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close(error = new Error('Codex app-server disconnected.')) {
    if (this.closed) return;
    this.closed = true;
    this.transport?.close();
    this.process.kill();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    this.disconnected(this, error);
  }
}

module.exports = {
  CodexConnection, commandFor, normalizeHost, versionFor, runCodexCommand,
  readRemoteFile, remoteFileInfo, streamRemoteFile, readRemoteRolloutTail,
  resolveSshExecutable, resolveWindowsCodex, runSshScript,
};
