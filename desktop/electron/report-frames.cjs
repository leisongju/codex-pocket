'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { artifactScheme, artifactType, resolveReference } = require('./artifact-store.cjs');

const prefix = artifactScheme + '://reports/';
const missing = () => new Response(null, { status: 404 });

// This is a manifest of literal, decoded filenames supplied by the trusted
// renderer. A request from inside the report never supplies a filesystem path.
function imageRoute(name) {
  if (typeof name !== 'string' || !name || name.length > 800 || /^[~/]/.test(name) ||
      /[:\\\x00-\x1f]/.test(name) || name.split('/').some(part => !part || part.startsWith('.')) ||
      !artifactType(name)?.startsWith('image/')) return;
  return name.split('/').map(encodeURIComponent).join('/');
}

function createReportFrames({ artifacts, idleMs, onEmpty }) {
  const frames = new Map();
  const waiting = [];
  let busy = 0;

  function remove(key) {
    clearTimeout(frames.get(key)?.timer);
    if (frames.delete(key) && !frames.size) onEmpty?.();
  }

  function clear({ host, id } = {}) {
    for (const [key, { scope }] of frames) {
      if ((!host || scope.cacheHost === host) && (!id || scope.id === id)) remove(key);
    }
  }

  function stage({ markup, source, images, revision, retry = [] }) {
    if (typeof markup !== 'string' || !Array.isArray(images) || !Array.isArray(retry)) throw new Error('报告预览参数无效。');
    const size = Buffer.byteLength(markup);
    if (size > 20 * 1024 * 1024) throw new Error('报告预览内容过大。');
    const { host, cacheHost, id } = source;
    const absolute = resolveReference(source.path, source.cwd, host);
    if (artifactType(absolute) !== 'text/html') throw new Error('报告格式无效。');
    const cwd = (host ? path.posix : path).dirname(absolute);
    // Keep one extra URL segment for joint remote galleries. Their scripts
    // resolve "../other-export/x.png" without escaping this frame's UUID.
    const parent = host && path.posix.dirname(cwd);
    const routes = new Map();
    if (parent && parent !== '/' && !path.posix.basename(cwd).startsWith('.')) {
      for (const name of images) {
        if (typeof name !== 'string' || !name.startsWith(parent + '/') || name.startsWith(cwd + '/')) continue;
        const route = imageRoute(name.slice(parent.length + 1));
        if (route?.includes('/')) routes.set(route, name);
      }
    }
    const page = routes.size ? encodeURIComponent(path.posix.basename(cwd)) + '/' : '';
    for (const name of images) {
      const route = imageRoute(name);
      if (route) routes.set(page + route, name);
    }
    const key = randomUUID();
    frames.set(key, {
      body: artifacts.reportBody(markup, revision), size, routes, page,
      timer: idleMs ? setTimeout(() => remove(key), idleMs).unref() : undefined,
      scope: { cwd, host, cacheHost, id }, retry: new Set(retry), pending: new Map(),
    });
    let total = [...frames.values()].reduce((sum, frame) => sum + frame.size, 0);
    for (const [id, frame] of frames) {
      if (total <= 96 * 1024 * 1024 && frames.size <= 128) break;
      total -= frame.size;
      remove(id);
    }
    return prefix + key + '/' + page;
  }

  function release(address) {
    if (typeof address === 'string' && address.startsWith(prefix) && address.endsWith('/')) {
      const key = address.slice(prefix.length).split('/')[0];
      const frame = frames.get(key);
      if (frame && address === prefix + key + '/' + frame.page) remove(key);
    }
  }

  async function prepareImage(key, frame, name) {
    // Limit concurrent SSH transfers across open reports. Drop queued work
    // for closed tabs without cancelling a shared Markdown/cache download.
    if (busy >= 3) await new Promise(resolve => waiting.push(resolve));
    else busy++;
    try {
      if (frames.get(key) !== frame) return;
      const args = { ...frame.scope, path: name, refresh: frame.retry.delete(name) };
      // Older previews included a literal "./" in the cache key.
      if (!args.refresh && !name.startsWith('/') && !await artifacts.cachedRecord(args) &&
          await artifacts.cachedRecord({ ...args, path: './' + name })) args.path = './' + name;
      return (await artifacts.prepare(args)).url;
    } finally {
      if (waiting.length) waiting.shift()();
      else busy--;
    }
  }

  async function serve(request) {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.protocol !== artifactScheme + ':' || url.host !== 'reports') return missing();
    return servePath(url.pathname, prefix);
  }

  async function servePath(pathname, base) {
    const [, key, ...rest] = pathname.split('/');
    const frame = frames.get(key);
    if (!frame || !rest.length) return missing();
    const route = rest.join('/');
    if (route === frame.page) {
      frame.timer?.refresh();
      return new Response(frame.body(), { headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: " + base + key + "/; font-src data:; form-action 'none'; base-uri 'none'",
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      } });
    }
    const name = frame.routes.get(route);
    if (!name) return missing();
    frame.timer?.refresh();
    if (!frame.pending.has(name)) {
      const lookup = prepareImage(key, frame, name).finally(() => frame.pending.delete(name));
      frame.pending.set(name, lookup);
    }
    try {
      const image = await frame.pending.get(name);
      if (!image || frames.get(key) !== frame) return missing();
      // Share the lookup, never the one-shot response stream.
      return await artifacts.serve(new Request(image));
    } catch { return missing(); }
  }

  return { stage, release, serve, servePath, clear };
}

module.exports = { createReportFrames };
