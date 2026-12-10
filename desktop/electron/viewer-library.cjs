'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { artifactType } = require('../runtime/artifact-types.cjs');
const { normalizeHost, runSshScript } = require('../runtime/codex-transport.cjs');
const { resolveArtifactSource, resolveReference } = require('./artifact-store.cjs');

const directoryLimit = 2000;
const recentLimit = 120;
const byFilename = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const remoteDirectoryScript = [
  'import itertools, json, os, sys',
  'directory = os.path.realpath(sys.argv[1])',
  'limit = int(sys.argv[2])',
  'with os.scandir(directory) as entries:',
  '    candidates = list(itertools.islice(entries, limit + 1))',
  'files = []',
  'for entry in candidates[:limit]:',
  '    try:',
  '        entry.name.encode("utf-8")',
  '        if entry.name.startswith(".") or not entry.is_file(follow_symlinks=False):',
  '            continue',
  '        info = entry.stat(follow_symlinks=False)',
  '    except (OSError, UnicodeError):',
  '        continue',
  '    files.append({"name": entry.name, "size": info.st_size, "modifiedAt": int(info.st_mtime * 1000)})',
  'print(json.dumps({"directory": directory, "files": files, "truncated": len(candidates) > limit}, ensure_ascii=True))',
].join('\n');

function kindFor(filename) {
  const type = artifactType(filename);
  if (type === 'text/markdown') return 'markdown';
  if (type === 'text/html') return 'html';
  if (type === 'application/pdf') return 'pdf';
  if (type?.startsWith('image/')) return 'image';
  if (type?.startsWith('audio/')) return 'audio';
  if (type?.startsWith('video/')) return 'video';
  if (type?.startsWith('text/')) return 'text';
  return 'binary';
}

function sourceKey(source) {
  const host = source.host || '';
  const location = source.path.startsWith('data:') ? source.path : resolveReference(source.path, source.cwd, host);
  return createHash('sha256').update(JSON.stringify([host, source.cacheHost, source.id || '', location])).digest('hex');
}

function sanitizeContext(context) {
  if (!context || typeof context !== 'object') return undefined;
  const fields = ['workspaceId', 'workspaceName', 'chatTitle'];
  const result = Object.fromEntries(fields
    .filter((key) => typeof context[key] === 'string' && context[key].trim())
    .map((key) => [key, context[key].trim().slice(0, 300)]));
  return Object.keys(result).length ? result : undefined;
}

function regularSource(source) {
  if (!source || typeof source.path !== 'string' || source.path.startsWith('data:')) return;
  const host = normalizeHost(source.host) || undefined;
  const resolved = resolveReference(source.path, source.cwd, host);
  const paths = host ? path.posix : path;
  const cwd = typeof source.cwd === 'string' && paths.isAbsolute(source.cwd) && !source.cwd.includes('\0')
    ? source.cwd : paths.dirname(resolved);
  const optionalField = (value) => typeof value === 'string' && value.length <= 512 && !value.includes('\0') ? value : undefined;
  return {
    kind: kindFor(resolved), path: resolved, cwd, host,
    cacheHost: optionalField(source.cacheHost) || host || 'local',
    id: optionalField(source.id),
  };
}

async function listLocalDirectory(directory) {
  const resolved = await fsp.realpath(directory);
  const stream = await fsp.opendir(resolved);
  const candidates = [];
  let count = 0;
  for await (const entry of stream) {
    if (++count > directoryLimit) break;
    if (entry.isFile() && !entry.name.startsWith('.')) candidates.push(entry.name);
  }
  const files = [];
  for (let offset = 0; offset < candidates.length; offset += 32) {
    const entries = await Promise.all(candidates.slice(offset, offset + 32).map(async (name) => {
      const info = await fsp.lstat(path.join(resolved, name)).catch(() => null);
      if (info?.isFile()) return { name, size: info.size, modifiedAt: Math.floor(info.mtimeMs) };
    }));
    files.push(...entries.filter(Boolean));
  }
  return { directory: resolved, files, truncated: count > directoryLimit };
}

function validBookmark(value, kind) {
  if (!value || value.kind !== kind || !Number.isFinite(value.at)) return undefined;
  if (kind === 'pdf') return Number.isSafeInteger(value.page) && value.page > 0
    ? { at: value.at, kind, page: value.page } : undefined;
  if (kind === 'markdown') {
    const position = value.position;
    if (position && Number.isFinite(position.x) && Number.isFinite(position.y) &&
        JSON.stringify(position).length < 100_000) {
      return { at: value.at, kind, position, title: String(value.title || '').slice(0, 180) };
    }
  }
  if (kind === 'image') {
    const view = value.view;
    if (view && ['fit', 'fill', 'width', 'actual', 'exact'].includes(view.mode) &&
        [view.x, view.y, view.scale, view.rotation].every(Number.isFinite) && view.scale > 0) {
      return { at: value.at, kind, view: { x: view.x, y: view.y, scale: view.scale, rotation: view.rotation, mode: view.mode } };
    }
  }
}

function createViewerLibrary({ recentPath, ssh = runSshScript } = {}) {
  let recent = [];
  if (recentPath) {
    try {
      const decoded = JSON.parse(fs.readFileSync(recentPath, 'utf8'));
      if (Array.isArray(decoded)) recent = decoded.slice(0, recentLimit).flatMap((entry) => {
        try {
          const source = regularSource(entry.source);
          return source && Number.isSafeInteger(entry.openedAt)
            ? [{ source, context: sanitizeContext(entry.context), openedAt: entry.openedAt,
              ...(entry.bookmark ? { bookmark: validBookmark(entry.bookmark, source.kind) } : {}) }]
            : [];
        } catch { return []; }
      });
    } catch { /* Start with a fresh list if there is no readable history. */ }
  }

  function store(entries) {
    recent = entries;
    if (!recentPath) return;
    const temporary = recentPath + '.tmp';
    try {
      fs.mkdirSync(path.dirname(recentPath), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(entries), { mode: 0o600 });
      fs.renameSync(temporary, recentPath);
    } catch (error) {
      console.warn('Could not save recently viewed files:', error.message);
    }
  }

  function recordRecent(source, context) {
    const saved = regularSource(source);
    if (!saved) return;
    const key = sourceKey(saved);
    const prior = recent.find((entry) => sourceKey(entry.source) === key);
    store([{ source: saved, context: sanitizeContext(context) || prior?.context, openedAt: Date.now(),
      ...(prior?.bookmark ? { bookmark: prior.bookmark } : {}) },
      ...recent.filter((entry) => sourceKey(entry.source) !== key)].slice(0, recentLimit));
  }

  function bookmarkFor(source, supplied) {
    const saved = regularSource(source);
    if (!saved) {
      if (supplied) throw new Error('会话内嵌图片没有可保存的文件位置。');
      return undefined;
    }
    const key = sourceKey(saved);
    if (!supplied) return recent.find(entry => sourceKey(entry.source) === key)?.bookmark;
    const bookmark = validBookmark({ ...supplied, at: Date.now() }, saved.kind);
    if (!bookmark) throw new Error('阅读位置不可用。');
    recordRecent(saved);
    recent[0].bookmark = bookmark;
    store(recent);
    return bookmark;
  }

  async function localSources(paths) {
    if (!Array.isArray(paths)) throw new Error('请选择文件。');
    const unique = [...new Set(paths)].slice(0, 500);
    if (!unique.length) return [];
    const resolved = [];
    for (let offset = 0; offset < unique.length; offset += 32) {
      const batch = await Promise.all(unique.slice(offset, offset + 32).map(async (filename) => {
        if (typeof filename !== 'string' || filename.includes('\0') || !path.isAbsolute(filename)) return;
        try { return regularSource({ path: await resolveArtifactSource(filename), cacheHost: 'local' }); }
        catch { /* Invalid paths or folders are ignored during a multiple-file selection. */ }
      }));
      resolved.push(...batch.filter(Boolean));
    }
    if (!resolved.length) throw new Error('请选择可以读取的普通文件。');
    return [...new Map(resolved.map((source) => [source.path, source])).values()];
  }

  async function listDirectory(source, sort = 'name') {
    const current = regularSource(source);
    if (!current) throw new Error('这张图片来自聊天消息，没有文件目录。');
    const { host, cacheHost, id } = current;
    const paths = host ? path.posix : path;
    const cwd = paths.dirname(current.path);
    const result = host
      ? JSON.parse(await ssh(host, 'exec python3 -c "$1" "$2" "$3"', [remoteDirectoryScript, cwd, String(directoryLimit)], {
        timeout: 12_000, maxBuffer: 4 * 1024 * 1024,
      }))
      : await listLocalDirectory(cwd);
    if (!result || typeof result.directory !== 'string' || !paths.isAbsolute(result.directory) || result.directory.includes('\0') ||
        !Array.isArray(result.files)) throw new Error('无法读取文件目录。');
    const entries = result.files.slice(0, directoryLimit).flatMap(({ name, size, modifiedAt }) => {
      if (typeof name !== 'string' || name.startsWith('.') || name.includes('\0') || paths.basename(name) !== name ||
          !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(modifiedAt)) return [];
      const reference = paths.join(result.directory, name);
      return [{ name, size, modifiedAt, path: reference, cwd: result.directory, host, cacheHost, id, kind: kindFor(reference) }];
    });
    entries.sort((left, right) => (sort === 'modified' ? right.modifiedAt - left.modifiedAt : 0) || byFilename.compare(left.name, right.name));
    return { directory: result.directory, entries, truncated: Boolean(result.truncated) };
  }

  return { listDirectory, recordRecent, bookmarkFor, listRecent: () => recent.slice(), clearRecent: () => store([]), localSources };
}

module.exports = { createViewerLibrary, kindFor, sourceKey };
