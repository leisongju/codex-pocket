'use strict';

const { execFile } = require('node:child_process');
const { glob, readFile, realpath, stat } = require('node:fs/promises');
const { homedir, userInfo } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { resolveSshExecutable } = require('./codex-transport.cjs');

const execFileAsync = promisify(execFile);
const maximumConfigSize = 512 * 1024;

function argumentsFor(line, windowsPath = false) {
  const values = [];
  let value = '';
  let quote = '';
  let escaped = false;
  for (const character of line) {
    if (escaped) {
      value += character;
      escaped = false;
    } else if (character === '\\' && !windowsPath) {
      escaped = true;
    } else if (quote) {
      if (character === quote) quote = '';
      else value += character;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '#') {
      break;
    } else if (/\s/.test(character)) {
      if (value) values.push(value);
      value = '';
    } else {
      value += character;
    }
  }
  if (value) values.push(value);
  return values;
}

function isHostAlias(alias) {
  return /^[a-z0-9_][a-z0-9_.:-]*$/i.test(alias);
}

function isIdentityFile(filename, paths) {
  const name = paths.basename(filename);
  return /^(?:id_.+|authorized_keys.*|known_hosts.*)$/i.test(name) ||
    /(?:key|private)(?:\.(?:old|bak))?$/i.test(name) ||
    /\.(?:pem|key|ppk|pub|p12|pfx)(?:\.(?:old|bak))?$/i.test(name);
}

function knownConfig(filename) {
  return /(?:^|[\\/])(?:config\.d|conf\.d|ssh_config\.d)(?:[\\/]|$)/i.test(filename) ||
    /(?:^|[\\/])(?:config|ssh_config)$/i.test(filename) ||
    /\.(?:conf|config|sshconfig)$/i.test(filename);
}

function expandInclude(argument, state) {
  const { windows, paths, home, sshDirectory, env = process.env } = state;
  const environmentValue = (name) => {
    if (!windows) return env[name];
    const key = Object.keys(env).find((entry) => entry.toLowerCase() === name.toLowerCase());
    return key ? env[key] : undefined;
  };
  let unresolved = (windows ? /^~[^\\/]/ : /^~[^/]/).test(argument);
  const withEnvironment = windows ? argument.replace(/%([a-z_][a-z0-9_]*)%/gi, (token, variable) => {
    const value = environmentValue(variable);
    if (value !== undefined) return value;
    unresolved = true;
    return token;
  }) : argument;
  const expanded = withEnvironment.replace(/\$\{([a-z_][a-z0-9_]*)\}|%./gi, (token, variable) => {
    if (variable && environmentValue(variable) !== undefined) return environmentValue(variable);
    if (token === '%d') return home;
    if (token === '%%') return '%';
    unresolved = true;
    return token;
  });
  if (unresolved) return null;
  const withHome = expanded.replace(windows ? /^~[\\/]/ : /^~\//, home + paths.sep);
  return paths.resolve(sshDirectory, withHome);
}

async function collect(filename, state, parents = new Set()) {
  if (parents.size >= 16 || isIdentityFile(filename, state.paths)) {
    state.native = false;
    return [];
  }
  let actual;
  try {
    actual = await realpath(filename);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    state.native = false;
    if (!parents.size) throw error;
    return [];
  }
  const key = state.windows ? actual.toLowerCase() : actual;
  if (parents.has(key) || isIdentityFile(actual, state.paths)) {
    state.native = false;
    return [];
  }
  let contents;
  try {
    const info = await stat(actual);
    if (!info.isFile() || info.size > maximumConfigSize) {
      state.native = false;
      return [];
    }
    contents = await readFile(actual, 'utf8');
  } catch (error) {
    state.native = false;
    if (!parents.size && error.code !== 'ENOENT') throw error;
    return [];
  }

  const lineage = new Set([...parents, key]);
  const directives = [];
  for (const line of contents.split(/\r?\n/)) {
    const match = /^\s*([a-z]+)(?:\s*=\s*|\s+)(.*)$/i.exec(line);
    if (!match) continue;
    const keyword = match[1].toLowerCase();
    if (!['host', 'include', 'match', 'hostname', 'user', 'port'].includes(keyword)) continue;
    const values = argumentsFor(match[2], state.windows && ['include', 'user'].includes(keyword));
    if (keyword === 'host') {
      for (const alias of values.filter(isHostAlias)) {
        if (!state.aliases.has(alias.toLowerCase())) state.aliases.set(alias.toLowerCase(), alias);
      }
    }
    if (keyword === 'match' && values.some((value) => /^!?exec$/i.test(value))) state.native = false;
    if (keyword !== 'include') {
      directives.push({ keyword, values });
      continue;
    }

    const includes = [];
    for (const argument of values) {
      const filename = expandInclude(argument, state);
      if (!filename) {
        state.native = false;
        continue;
      }
      if (!/[?*\[]/.test(filename)) {
        includes.push(await collect(filename, state, lineage));
        continue;
      }
      const files = [];
      const pattern = state.windows ? filename.replaceAll('\\', '/') : filename;
      for await (const candidate of glob(pattern)) files.push(candidate);
      for (const candidate of files.sort()) {
        if (!knownConfig(candidate)) {
          state.native = false;
          continue;
        }
        includes.push(await collect(candidate, state, lineage));
      }
    }
    directives.push({ keyword, includes });
  }
  return directives;
}

function hostMatches(pattern, alias) {
  const wildcard = [...pattern].map((character) => {
    if (character === '*') return '.*';
    if (character === '?') return '.';
    return character.replace(/[\\^$+?.()|{}\[\]]/g, '\\$&');
  }).join('');
  return new RegExp('^' + wildcard + '$', 'i').test(alias);
}

function resolveOptions(alias, directives, options = {}) {
  let applies = true;
  for (const { keyword, values, includes } of directives) {
    if (keyword === 'host') {
      applies = values.some((value) => !value.startsWith('!') && hostMatches(value, alias)) &&
        !values.some((value) => value.startsWith('!') && hostMatches(value.slice(1), alias));
    } else if (keyword === 'match') {
      applies = values.length === 1 && values[0].toLowerCase() === 'all';
    } else if (applies && keyword === 'include') {
      for (const included of includes) resolveOptions(alias, included, options);
    } else if (applies && values?.[0]) {
      options[keyword] ??= values[0];
    }
  }
  return options;
}

function mergeNativeOptions(alias, configured, native, defaultUser = userInfo().username) {
  const merged = { ...configured };
  const hostname = configured.hostname?.replaceAll('%h', alias);
  const aliasName = alias.toLowerCase();
  const nativeUsesAlias = !native.hostname || native.hostname.toLowerCase() === aliasName;
  const unresolved = nativeUsesAlias && Boolean(hostname && hostname.toLowerCase() !== aliasName);
  const defaults = { hostname: aliasName, user: defaultUser.toLowerCase(), port: '22' };
  for (const key of ['hostname', 'user', 'port']) {
    const value = native[key];
    if (!value) continue;
    if (configured[key] && nativeUsesAlias && (unresolved || value.toLowerCase() === defaults[key])) continue;
    merged[key] = value;
  }
  return merged;
}

function hostDetails(alias, options) {
  const port = Number(options.port);
  return {
    alias,
    hostname: options.hostname?.replaceAll('%h', alias) || alias,
    user: options.user || userInfo().username,
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 22,
  };
}

async function nativeOptions(executable, configPath, alias) {
  try {
    const { stdout } = await execFileAsync(executable,
      ['-G', '-F', configPath, '-o', 'CanonicalizeHostname=no', '--', alias],
      { timeout: 3500, maxBuffer: 64 * 1024, windowsHide: true });
    return Object.fromEntries([...stdout.matchAll(/^(hostname|user|port) ([^\r\n]+)$/gm)]
      .map(([, keyword, value]) => [keyword, value.trim()]));
  } catch {
    return {};
  }
}

async function listSshHosts({ configPath } = {}) {
  const windows = process.platform === 'win32';
  const home = windows ? process.env.USERPROFILE || homedir() : homedir();
  const sshDirectory = path.join(home, '.ssh');
  const filename = configPath ? path.resolve(configPath) : path.join(sshDirectory, 'config');
  const state = { home, sshDirectory, aliases: new Map(), native: true, windows, paths: path };
  const directives = await collect(filename, state);
  const aliases = [...state.aliases.values()];
  const executable = state.native && aliases.length ? await resolveSshExecutable().catch(() => null) : null;
  const hosts = [];
  for (let offset = 0; offset < aliases.length; offset += 6) {
    const batch = aliases.slice(offset, offset + 6);
    hosts.push(...await Promise.all(batch.map(async (alias) => {
      const options = resolveOptions(alias, directives);
      const effective = executable ? mergeNativeOptions(alias, options, await nativeOptions(executable, filename, alias)) : options;
      return hostDetails(alias, effective);
    })));
  }
  return hosts;
}

module.exports = { listSshHosts, argumentsFor, expandInclude, mergeNativeOptions };
