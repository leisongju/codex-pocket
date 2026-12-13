'use strict';

const { once } = require('node:events');
const { createServer } = require('node:http');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createReportFrames } = require('./report-frames.cjs');

// Only reports explicitly opened in a browser are reachable here. Keep a
// separate manifest so closing a Pocket pane cannot break a browser tab.
function createBrowserReports({ artifacts, openExternal, idleMs = 2 * 60 * 60 * 1000 }) {
  let listener;
  const frames = createReportFrames({ artifacts, idleMs, onEmpty: stop });

  function stop() {
    if (!listener) return;
    const { server } = listener;
    listener = undefined;
    server.close();
    server.closeAllConnections();
  }

  async function respond(request, response) {
    const host = '127.0.0.1:' + request.socket.localPort;
    request.resume();
    if (request.headers.host !== host || request.method !== 'GET' || !request.url.startsWith('/')) {
      response.writeHead(404).end();
      return;
    }
    // The route must match an opaque report ID and an exact manifest entry.
    // No paths from the HTTP client are passed to the file or SSH APIs.
    const result = await frames.servePath(request.url.split('?', 1)[0], 'http://' + host + '/');
    if (response.destroyed) return result.body?.cancel();
    const headers = Object.fromEntries(result.headers);
    delete headers['access-control-allow-origin'];
    headers['referrer-policy'] = 'no-referrer';
    headers['cache-control'] = 'no-store';
    if (headers['content-security-policy']) headers['content-security-policy'] += "; frame-ancestors 'none'";
    response.writeHead(result.status, headers);
    if (result.body) await pipeline(Readable.fromWeb(result.body), response);
    else response.end();
  }

  function listen() {
    if (listener) return listener.ready;
    const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 10000 }, (request, response) => {
      respond(request, response).catch(() => {
        if (response.headersSent) response.destroy();
        else if (!response.destroyed) response.writeHead(500).end();
      });
    });
    const ready = once(server, 'listening').then(() => 'http://127.0.0.1:' + server.address().port);
    listener = { server, ready };
    server.listen(0, '127.0.0.1').unref();
    return ready;
  }

  async function open({ source, images, markup, revision }) {
    if (!source?.host) throw new Error('缺少远程报告来源。');
    const address = frames.stage({ source, images, markup, revision });
    try {
      const origin = await listen();
      await openExternal(origin + new URL(address).pathname);
      return true;
    } catch {
      frames.release(address);
      throw new Error('无法在浏览器打开远程图册，请检查默认浏览器或在 Pocket 内预览。');
    }
  }

  return { open, clear: frames.clear };
}

module.exports = { createBrowserReports };
