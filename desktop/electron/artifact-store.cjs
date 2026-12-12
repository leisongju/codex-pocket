'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { constants, createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { fileURLToPath } = require('node:url');
const { createDownloads, identity } = require('./downloads.cjs');
const { createReportHtml } = require('./report-html.cjs');
const { artifactType } = require('../runtime/artifact-types.cjs');

const artifactScheme = 'pocket-artifact';
const maxTextPreview = 8 * 1024 * 1024;
const maxThumbnailBytes = 4 * 1024 * 1024;
const thumbnailCacheBytes = 16 * 1024 * 1024;

const digest = (value) => createHash('sha256').update(value).digest('hex');
const cacheRevision = (stat) => digest(JSON.stringify([identity(stat), stat.ctimeMs]));
const sourceRevision = (info) => digest(JSON.stringify([info.path, info.size, info.modifiedAt, info.changedAt, info.fileIdentity]));

function resolveReference(input, cwd, host, platform = process.platform) {
  if (typeof input !== 'string' || !input || input.includes('\0') || Buffer.byteLength(input) > 4096) {
    throw new Error('附件路径无效。');
  }
  const windows = !host && platform === 'win32';
  if (windows && /^file:\/\//i.test(input)) {
    const url = new URL(input);
    if (url.hostname) throw new Error('附件路径无效。');
    const source = fileURLToPath(url, { windows: true });
    if (source.includes('\0')) throw new Error('附件路径无效。');
    return source;
  }
  const paths = windows ? path.win32 : path.posix;
  const reference = windows ? input.replaceAll('/', '\\') : input;
  const rootRelative = windows && paths.parse(reference).root === '\\';
  if (paths.isAbsolute(reference) && !rootRelative) return reference;
  if (windows && /^[a-z]:/i.test(reference)) throw new Error('附件路径无效。');
  const base = windows && typeof cwd === 'string' ? cwd.replaceAll('/', '\\') : cwd;
  if (typeof base !== 'string' || !paths.isAbsolute(base) || base.includes('\0') || (windows && paths.parse(base).root === '\\')) {
    throw new Error('相对附件路径缺少会话工作目录。');
  }
  if (rootRelative) return paths.parse(base).root + reference.slice(1);
  return base + (base.endsWith(paths.sep) ? '' : paths.sep) + reference;
}

function artifactCacheName(name, platform = process.platform) {
  const safe = name.replace(/[\\/\u0000-\u001f]/g, '_');
  if (platform !== 'win32') return safe;
  const filename = safe.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '');
  const stem = filename.split('.', 1)[0].trimEnd();
  return /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])$/i.test(stem) ? '_' + filename : filename;
}

async function regularFile(filename) {
  try {
    const info = await fs.lstat(filename);
    return info.isFile() ? info : null;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function resolvedRegularFile(filename) {
  const absolute = await fs.realpath(filename).catch((error) => {
    if (error.code === 'ENOENT') throw new Error('找不到附件。请检查源文件是否仍存在。');
    throw error;
  });
  const stats = await regularFile(absolute);
  if (!stats) throw new Error('附件来源必须是普通文件。');
  return { absolute, stats };
}

async function resolveArtifactSource(filename) {
  return (await resolvedRegularFile(filename)).absolute;
}

function scopedPath(root, kind, { host, id } = {}) {
  return path.join(root, kind, ...(host ? [digest(host)] : []), ...(id ? [digest(id)] : []));
}

function scopeIncludes(scope, entry) {
  return (!scope.host || scope.host === entry.host) && (!scope.id || scope.id === entry.id);
}

async function treeStats(directory) {
  const result = { count: 0, bytes: 0 };
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return result;
    throw error;
  }
  for (const entry of entries) {
    if (/^\.codex-pocket-[\da-f-]+\.part$/i.test(entry.name)) continue;
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await treeStats(filename);
      result.count += nested.count;
      result.bytes += nested.bytes;
    } else if (entry.isFile()) {
      const info = await regularFile(filename);
      if (info) {
        result.count++;
        result.bytes += info.size;
      }
    }
  }
  return result;
}

function rangeFor(header, size) {
  if (!header) return null;
  const values = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!values || !size || (!values[1] && !values[2])) return false;
  const start = values[1] ? Number(values[1]) : Math.max(0, size - Number(values[2]));
  const end = values[1] && values[2] ? Math.min(size - 1, Number(values[2])) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start < size && end >= start ? { start, end } : false;
}

function createArtifactStore({ root, staging, codex }) {
  const reportHtml = createReportHtml();
  const downloaders = new Map();
  const pending = new Map();
  const tokens = new Map();
  const fileTokens = new Map();
  const thumbnails = new Map();
  const rendering = new Map();
  const watchingMarkdown = new Map();
  const remoteMarkdownSourceChecks = new Map();
  const markdownVersions = new Map();
  const scheduled = new Set();
  const clearing = new Set();
  let thumbnailBytes = 0;
  let prefetchChain = Promise.resolve();
  let closed = false;

  function downloader(record) {
    const directory = scopedPath(staging, record.kind, record);
    if (!downloaders.has(directory)) {
      const engine = createDownloads({
        codex: {
          fileInfo: (options) => codex.fileInfo({ ...options, ...referenceFlags(options.path) }),
          streamFile: (options) => codex.streamFile({ ...options, ...referenceFlags(options.path) }),
        },
        directory,
        emit: () => {},
      });
      downloaders.set(directory, { engine, host: record.host, id: record.id });
    }
    return downloaders.get(directory).engine;
  }

  function entry({ path: input, cwd, host: sourceHost, cacheHost, id } = {}) {
    if (!cacheHost || typeof cacheHost !== 'string' || cacheHost.length > 8192 ||
        (id && (typeof id !== 'string' || id.length > 8192))) {
      throw new Error('附件缺少缓存所属的会话环境。');
    }
    const source = resolveReference(input, cwd, sourceHost);
    const mime = artifactType(source) || 'application/octet-stream';
    const name = (sourceHost ? path.posix : path).basename(source);
    const localName = artifactCacheName(name);
    const kind = mime.startsWith('image/') ? 'image' : 'file';
    const scoped = { host: cacheHost, id: id || 'shared' };
    const filename = path.join(scopedPath(root, kind, scoped), digest(sourceHost + '\0' + source), localName);
    return { ...scoped, source, sourceHost, cwd, filename, name, mime, kind };
  }

  function markdownReceipt(record) {
    return path.join(scopedPath(root, 'markdown-version', record), digest(record.sourceHost + '\0' + record.source) + '.json');
  }

  function rememberMarkdownVersion(record, receipt) {
    markdownVersions.delete(record.filename);
    markdownVersions.set(record.filename, { host: record.host, id: record.id, receipt });
    if (markdownVersions.size > 256) markdownVersions.delete(markdownVersions.keys().next().value);
  }

  async function recordMarkdownVersion(record, origin, cached) {
    const destination = markdownReceipt(record);
    const temporary = destination + '.' + randomUUID() + '.tmp';
    try {
      const receipt = { source: sourceRevision(origin), cache: cacheRevision(cached) };
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, destination);
      rememberMarkdownVersion(record, receipt);
    } catch { /* Keep the downloaded preview available if its revision receipt cannot be written. */ }
    finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
  }

  function acquire(args, prefetchOnly = false) {
    if (closed) throw new Error('附件缓存已关闭。');
    const record = entry(args);
    if ([...clearing].some((scope) => scopeIncludes(scope, record))) throw new Error('正在清理此会话的附件缓存，请稍后再试。');
    const existing = pending.get(record.filename);
    if (existing) {
      if (args.refresh && !existing.refresh) return existing.task.catch(() => {}).then(() => acquire(args, prefetchOnly));
      if (!prefetchOnly && existing.prefetchOnly) {
        // Promote a pending metadata check. A skipped transfer can also be
        // finishing cleanup, in which case retry it as an explicit open.
        existing.promoted = true;
        return existing.task.then(record => record ?? acquire(args));
      }
      return existing.task;
    }
    const transfer = { ...record, transferId: randomUUID(), cancelled: false, refresh: args.refresh === true, prefetchOnly };
    const stored = (stats) => ({ ...record, size: stats.size, ...(record.kind === 'image' && { revision: cacheRevision(stats) }) });
    const task = (async () => {
      const cached = await regularFile(record.filename);
      if (transfer.cancelled) throw new Error('本次附件缓存已取消。');
      if (cached && !transfer.refresh) return stored(cached);

      const source = record.sourceHost ? record.source : await resolveArtifactSource(record.source);
      await fs.mkdir(path.dirname(record.filename), { recursive: true, mode: 0o700 });
      if (transfer.cancelled) throw new Error('本次附件缓存已取消。');
      transfer.downloader = downloader(record);
      let downloadedFrom;
      const saved = await transfer.downloader.start({
        host: record.sourceHost, path: source, cwd: record.cwd, destination: record.filename,
        transferId: transfer.transferId,
        shouldTransfer: ({ size }) => !prefetchOnly || transfer.promoted || !record.sourceHost || size <= maxTextPreview,
        onSaved: (metadata) => { downloadedFrom = metadata; },
      });
      if (saved === null && !transfer.cancelled) return null;
      if (!saved || transfer.cancelled) throw new Error('本次附件缓存已取消。');
      const info = await regularFile(record.filename);
      if (!info) throw new Error('附件未完整保存。');
      if (cached) invalidate(record);
      if (record.mime === 'text/markdown' && downloadedFrom) await recordMarkdownVersion(record, downloadedFrom, info);
      return stored(info);
    })().finally(() => pending.delete(record.filename));
    pending.set(record.filename, Object.assign(transfer, { task }));
    return task;
  }

  function cacheUrl(record) {
    let token = fileTokens.get(record.filename);
    if (!token) {
      token = randomUUID();
      fileTokens.set(record.filename, token);
      tokens.set(token, record);
    }
    return artifactScheme + '://cache/' + token + '/' + encodeURIComponent(record.name);
  }

  function removeThumbnail(key) {
    const thumbnail = thumbnails.get(key);
    if (!thumbnail) return;
    thumbnailBytes -= thumbnail.data.length;
    thumbnails.delete(key);
  }

  function invalidate(record) {
    const token = fileTokens.get(record.filename);
    if (!token) return;
    fileTokens.delete(record.filename);
    tokens.delete(token);
    for (const key of thumbnails.keys()) {
      if (key.startsWith(token + ':')) removeThumbnail(key);
    }
  }

  async function cachedRecord(args) {
    const record = entry(args);
    const cached = await regularFile(record.filename);
    if (cached) return { ...record, size: cached.size, cachedAt: cached.mtimeMs };
  }

  async function info(args) {
    const record = entry(args);
    const cached = await regularFile(record.filename);
    let original;
    let deadline;
    try {
      if (record.sourceHost) {
        const metadata = codex.fileInfo({ path: record.source, host: record.sourceHost, cwd: record.cwd, referencedFile: true });
        const wait = new Promise((resolve) => { deadline = setTimeout(resolve, cached ? 1200 : 5400); });
        original = await Promise.race([metadata, wait]);
      } else {
        original = (await resolvedRegularFile(record.source)).stats;
      }
    } catch { /* Let the info panel display any available cached data. */ }
    finally { clearTimeout(deadline); }
    return {
      name: record.name, path: record.source, host: record.sourceHost, mime: record.mime,
      size: cached?.size ?? original?.size, modifiedAt: original?.modifiedAt ?? original?.mtimeMs,
      cachedAt: cached?.mtimeMs,
      cacheState: !record.sourceHost && original ? 'local' : cached ? 'cached' : original ? 'remote' : 'unavailable',
    };
  }

  async function imageUrl(record, variant, create) {
    if (closed || [...clearing].some((scope) => scopeIncludes(scope, record))) {
      throw new Error('附件缓存不可用。');
    }
    const original = cacheUrl(record);
    if (!variant) return original;
    const token = fileTokens.get(record.filename);
    const key = token + ':' + variant;
    const url = original + '?preview=' + encodeURIComponent(variant);
    const cached = thumbnails.get(key);
    if (cached) {
      thumbnails.delete(key);
      thumbnails.set(key, cached);
      return url;
    }
    const existing = rendering.get(key);
    if (existing) return existing;
    const task = Promise.resolve().then(create).then((thumbnail) => {
      if (!Buffer.isBuffer(thumbnail?.data) || !thumbnail.data.length || thumbnail.data.length > maxThumbnailBytes ||
          !['image/png', 'image/jpeg'].includes(thumbnail.mime) || closed || !tokens.has(token)) return original;
      thumbnails.set(key, thumbnail);
      thumbnailBytes += thumbnail.data.length;
      while (thumbnailBytes > thumbnailCacheBytes) removeThumbnail(thumbnails.keys().next().value);
      return url;
    }, () => original).finally(() => rendering.delete(key));
    rendering.set(key, task);
    return task;
  }

  async function prepare(args) {
    const reference = entry(args);
    if (reference.mime === 'application/octet-stream') {
      const cached = !args.refresh && await regularFile(reference.filename);
      if (args.refresh && await regularFile(reference.filename)) {
        const record = await acquire(args);
        return { name: record.name, path: record.source, mime: record.mime, size: record.size };
      }
      const metadata = cached || (reference.sourceHost
        ? await codex.fileInfo({ path: reference.source, host: reference.sourceHost, cwd: reference.cwd, referencedFile: true })
        : (await resolvedRegularFile(reference.source)).stats);
      return { name: reference.name, path: reference.source, mime: reference.mime, size: metadata.size };
    }
    const record = await acquire(args);
    const result = { name: record.name, path: record.source, mime: record.mime, size: record.size };
    if (!record.mime.startsWith('text/')) return { ...result, url: cacheUrl(record) };
    const handle = await fs.open(record.filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stats = await handle.stat();
      if (record.mime === 'text/html' && args.reportPreview) {
        if (stats.size > 256 * 1024 * 1024) throw new Error('HTML 报告超过 256 MiB，请用浏览器打开原文件。');
        return { ...result, ...await reportHtml.read(handle, record.filename, stats) };
      }
      const buffer = Buffer.alloc(Math.min(stats.size, maxTextPreview));
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead);
        if (!chunk.bytesRead) break;
        bytesRead += chunk.bytesRead;
      }
      return { ...result, size: stats.size, text: buffer.toString('utf8', 0, bytesRead), truncated: stats.size > bytesRead,
        ...(record.mime === 'text/markdown' && { revision: cacheRevision(stats) }) };
    } finally {
      await handle.close();
    }
  }

  async function markdownSource(record) {
    if (record.sourceHost) {
      const key = JSON.stringify([record.sourceHost, record.source, record.cwd || '']);
      let check = remoteMarkdownSourceChecks.get(key);
      if (!check) {
        check = Promise.resolve().then(() => codex.fileInfo({
          host: record.sourceHost, path: record.source, cwd: record.cwd, referencedArtifact: true,
        })).finally(() => remoteMarkdownSourceChecks.delete(key));
        remoteMarkdownSourceChecks.set(key, check);
      }
      return check;
    }
    const { absolute, stats } = await resolvedRegularFile(record.source);
    return { path: absolute, size: stats.size, modifiedAt: stats.mtimeMs, changedAt: stats.ctimeMs, fileIdentity: identity(stats) };
  }

  async function refreshMarkdownCache(record, args) {
    const cached = await regularFile(record.filename);
    if (!cached) return;
    const version = cacheRevision(cached);
    let receipt = markdownVersions.get(record.filename)?.receipt;
    if (!receipt) {
      const stored = await fs.readFile(markdownReceipt(record), 'utf8').then(JSON.parse).catch(() => null);
      receipt = markdownVersions.get(record.filename)?.receipt ?? stored;
    }
    if (receipt) rememberMarkdownVersion(record, receipt);
    // A remote attachment can be opened in an external editor using its local copy.
    // Honor those edits until the user explicitly refreshes from the source.
    if (receipt && receipt.cache !== version) return version;
    const source = await markdownSource(record);
    if (receipt?.cache === version && receipt.source === sourceRevision(source)) return version;
    // The viewer can keep its existing content if cache management removed the copy during this check.
    const current = await regularFile(record.filename);
    if (!current) return;
    if (cacheRevision(current) !== version) return cacheRevision(current);
    await acquire({ ...args, refresh: true });
    const refreshed = await regularFile(record.filename);
    return refreshed && cacheRevision(refreshed);
  }

  async function refreshMarkdown(args, knownRevision) {
    const record = entry(args);
    if (record.mime !== 'text/markdown') return null;
    let check = watchingMarkdown.get(record.filename);
    if (!check) {
      check = { revision: refreshMarkdownCache(record, args).finally(() => watchingMarkdown.delete(record.filename)) };
      watchingMarkdown.set(record.filename, check);
    }
    const revision = await check.revision;
    if (!revision || revision === knownRevision) return null;
    return check.preview ??= prepare(args);
  }

  function prefetch(list) {
    if (!Array.isArray(list)) throw new Error('附件列表无效。');
    const requests = list.map((args) => {
      const job = { args, host: args?.cacheHost, id: args?.id || 'shared', cancelled: false };
      scheduled.add(job);
      return job;
    });
    const task = prefetchChain.then(async () => {
      let ready = 0;
      let failed = 0;
      let skipped = 0;
      let offset = 0;
      const workers = Array.from({ length: Math.min(requests.length, 3) }, async () => {
        while (offset < requests.length) {
          const job = requests[offset++];
          scheduled.delete(job);
          const mime = artifactType(job.args.path);
          if (job.cancelled || closed || !mime || /^(?:audio|video)\//.test(mime)) {
            failed++;
            continue;
          }
          try {
            if (await acquire(job.args, true)) ready++;
            else skipped++;
          } catch {
            failed++;
          }
        }
      });
      await Promise.all(workers);
      return { ready, failed, ...(skipped && { skipped }) };
    });
    prefetchChain = task.catch(() => {});
    return task;
  }

  async function serve(request) {
    const url = new URL(request.url);
    const token = url.hostname === 'cache' ? url.pathname.split('/')[1] : undefined;
    const record = tokens.get(token);
    if (!record) return new Response(null, { status: 404 });
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    const info = await regularFile(record.filename).catch(() => null);
    if (!info) return new Response(null, { status: 404 });
    const variant = url.searchParams.get('preview');
    const thumbnail = variant ? thumbnails.get(token + ':' + variant) : undefined;
    const size = thumbnail?.data.length ?? info.size;
    const range = rangeFor(request.headers.get('range'), size);
    if (range === false) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
    const headers = {
      'Accept-Ranges': 'bytes', 'Content-Type': thumbnail?.mime ?? record.mime, 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(record.name),
      'Content-Length': String(range ? range.end - range.start + 1 : size),
      'Cache-Control': 'no-store',
    };
    if (thumbnail || record.mime.startsWith('image/')) headers['Access-Control-Allow-Origin'] = 'null';
    if (range) headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + size;
    let body = null;
    if (request.method !== 'HEAD' && size) {
      body = thumbnail ? (range ? thumbnail.data.subarray(range.start, range.end + 1) : thumbnail.data) :
        Readable.toWeb(createReadStream(record.filename, { flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0), ...(range || {}) }));
    }
    return new Response(body, { status: range ? 206 : 200, headers });
  }

  async function stats(scope = {}) {
    const [files, images] = await Promise.all([
      treeStats(scopedPath(root, 'file', scope)), treeStats(scopedPath(root, 'image', scope)),
    ]);
    return { files, images };
  }

  async function clear(scope = {}) {
    clearing.add(scope);
    try {
      for (const job of scheduled) {
        if (scopeIncludes(scope, job)) job.cancelled = true;
      }
      const finishing = [];
      for (const transfer of pending.values()) {
        if (!scopeIncludes(scope, transfer)) continue;
        transfer.cancelled = true;
        transfer.downloader?.cancel(transfer.transferId);
        finishing.push(transfer.task);
      }
      await Promise.allSettled(finishing);
      for (const [filename, version] of markdownVersions) {
        if (scopeIncludes(scope, version)) markdownVersions.delete(filename);
      }
      for (const record of tokens.values()) {
        if (!scopeIncludes(scope, record)) continue;
        invalidate(record);
      }
      for (const [directory, record] of downloaders) {
        if (scopeIncludes(scope, record)) downloaders.delete(directory);
      }
      const directories = [root, staging].flatMap((base) => ['file', 'image'].map((kind) => scopedPath(base, kind, scope)));
      directories.push(scopedPath(root, 'markdown-version', scope));
      await Promise.all(directories.map((directory) => fs.rm(directory, { recursive: true, force: true })));
    } finally {
      clearing.delete(scope);
    }
  }

  function shutdown() {
    closed = true;
    thumbnails.clear();
    markdownVersions.clear();
    thumbnailBytes = 0;
    for (const transfer of pending.values()) transfer.cancelled = true;
    for (const { engine } of downloaders.values()) engine.shutdown();
  }

  return { acquire, cachedRecord, clear, imageUrl, info, prefetch, prepare, refreshMarkdown, reportBody: reportHtml.body, serve, shutdown, stats };
}

function referenceFlags(source) {
  return artifactType(source) ? { referencedArtifact: true } : { referencedFile: true };
}

module.exports = { artifactCacheName, artifactScheme, artifactType, createArtifactStore, resolveArtifactSource, resolveReference };
