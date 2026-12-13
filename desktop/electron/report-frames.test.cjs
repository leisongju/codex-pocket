'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { createArtifactStore } = require('./artifact-store.cjs');
const { createReportFrames } = require('./report-frames.cjs');
const { scriptImages, reportImageRequest } = require('../src/reportImages.ts');

const source = { host: 'example', cacheHost: 'host', id: 'session', cwd: '/project', path: 'reports/index.html' };

async function fixture(t, files = new Map()) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'report-images-'));
  const reads = [];
  const codex = {
    async fileInfo({ path }) {
      const data = files.get(path);
      if (!data) throw new Error('Missing file');
      return { path, size: data.length, modifiedAt: 10, fileIdentity: 'test' };
    },
    async streamFile({ path, offset }) {
      reads.push(path);
      const stream = Readable.from([files.get(path).subarray(offset)]);
      return { stream, completion: Promise.resolve(), cancel: () => stream.destroy() };
    },
  };
  const artifacts = createArtifactStore({ root: path.join(dir, 'cache'), staging: path.join(dir, 'tmp'), codex });
  t.after(() => { artifacts.shutdown(); return fs.rm(dir, { recursive: true, force: true }); });
  const frames = createReportFrames({ artifacts });
  return { artifacts, frames, reads, get: url => frames.serve(new Request(url)) };
}

test('report loads relative images only on request and reuses downloads across duplicates and Markdown', async t => {
  const files = new Map();
  const images = Array.from({ length: 64 }, (_, i) => 'images/' + i + '/左 眼.png');
  for (const [index, image] of images.entries()) files.set('/project/reports/' + image, Buffer.alloc(40 * 1024, index));
  const { frames, artifacts, reads, get } = await fixture(t, files);
  const markup = images.map(src => '<img src="' + src + '">').join('');
  const url = frames.stage({ markup, source, images });
  const page = await get(url);
  assert.equal(await page.text(), markup);
  assert(page.headers.get('content-security-policy').includes('img-src data: ' + url));
  assert.equal(reads.length, 0);
  const results = await Promise.all([...images, images[0], images[63]].map(async image => {
    const response = await get(url + image);
    assert.equal(response.headers.get('content-type'), 'image/png');
    return (await response.bytes())[0];
  }));
  assert.deepEqual(results, [...images.keys(), 0, 63]);
  assert.equal(reads.length, 64);
  await artifacts.prepare({ ...source, cwd: '/project/reports/', path: images[63] });
  assert.equal(reads.length, 64);
  frames.release(url);
  assert.equal((await get(url + images[0])).status, 404);
});

test('sandbox resolves only declared raster images and cannot cross report directories', async t => {
  const { frames, get, reads } = await fixture(t, new Map([['/project/reports/a.png', Buffer.from('a')]]));
  const url = frames.stage({ source, markup: 'first', images: ['a.png'] });
  const other = frames.stage({ source, markup: 'second', images: ['x.svg', 'file.png/../a.png', '.dot.png', '/a.png', 'a.css', 'foo:bar.png'] });
  for (const name of ['a.png', '../a.png', '%2e%2e/a.png', 'x.svg', '.dot.png', '/a.png', 'a.css', 'foo:bar.png', 'a%2fb.png']) {
    assert.equal((await get(other + name)).status, 404);
  }
  assert.equal(reads.length, 0);
  assert.equal(await (await get(url + 'a.png')).text(), 'a');
  assert.equal((await get(other + 'a.png')).status, 404);
  assert.equal((await frames.serve(new Request(url + 'a.png', { method: 'POST' }))).status, 404);
});

test('an interactive gallery resolves its literal image index across adjacent remote exports on demand', async t => {
  const local = '/project/reports/shots/01.png';
  const initial = '/project/first/rgb/02.png';
  const peer = '/project/other/rgb/左 眼.png';
  const markup = '<script>const index=' + JSON.stringify([local, initial, peer]) + '</script>';
  const images = [...scriptImages(markup, '/project/reports/', true)];
  assert.deepEqual(images, ['shots/01.png', initial, peer]);
  const files = new Map([local, initial, peer].map(name => [name, Buffer.from(name)]));
  const { frames, reads, get } = await fixture(t, files);
  const url = frames.stage({ markup, source, images });
  const page = await get(url);
  assert.equal(await page.text(), markup);
  assert.deepEqual(reads, []);
  const resolve = name => new URL(name, url).href;
  const siblingUrl = '../other/rgb/%E5%B7%A6%20%E7%9C%BC.png';
  assert.equal(await (await get(resolve(siblingUrl))).text(), peer);
  assert.equal(reportImageRequest(siblingUrl, '/project/reports/index.html'), peer);
  assert.deepEqual(reads, [peer]);
  assert.equal(await (await get(resolve('shots/01.png'))).text(), local);
  assert.equal(await (await get(resolve('../first/rgb/02.png'))).text(), initial);
  for (const name of ['../other/private.png', '../other/', '../', '../../first/rgb/02.png', 'rgb/02.png']) {
    assert.equal((await get(resolve(name))).status, 404);
  }
  assert.deepEqual(reads, [peer, local, initial]);
  frames.release(url);
  assert.equal((await get(url)).status, 404);
  assert.equal((await get(resolve(siblingUrl))).status, 404);
});

test('script literals do not authorize arbitrary relative traversal, external URLs or local sibling files', async t => {
  const script = [
    'const urls = ["./gallery/a%20b.jpg?v=2", \'shots/c.webp\', "/project/reports/d.avif"];',
    'const ignored = ["../private/a.png", "/project/other/../a.png", "/project/.hidden/b.png",',
    '"/project/reports/%2e%2e/read.png", "/project/private.png", "/other/x.png",',
    '"https://example.org/remote.png", "//example.org/icon.png", "file:///other.png", "data:image/png;base64,AA==", "x.svg"];',
  ].join('\n');
  const dir = '/project/reports/';
  assert.deepEqual([...scriptImages(script, dir, true)], ['gallery/a b.jpg', 'shots/c.webp', 'd.avif']);
  assert.deepEqual([...scriptImages('"/project/other/a.png"', dir, false)], []);
  assert.equal(reportImageRequest('../../private/a.png', dir + 'index.html'), undefined);
  const { frames, reads, get } = await fixture(t);
  const images = ['/project/other/a.png', '../private/b.png', '/project/../c.png', '/project/.hidden/a.png', '/outside/a.png'];
  const url = frames.stage({ markup: '', source: { ...source, host: undefined }, images });
  for (const name of ['../other/a.png', '../private/b.png', '../.hidden/a.png', '/outside/a.png']) {
    assert.equal((await get(new URL(name, url).href)).status, 404);
  }
  assert.deepEqual(reads, []);
});

test('missing images can be retried without refreshing working images or missing old dot-prefixed caches', async t => {
  const files = new Map([['/project/reports/./a.png', Buffer.from('cached')]]);
  const { artifacts, frames, get, reads } = await fixture(t, files);
  await artifacts.prepare({ ...source, path: '/project/reports/./a.png' });
  files.clear();
  const page = { source, markup: 'report', images: ['a.png', 'b.png'] };
  const first = frames.stage(page);
  assert.equal(await (await get(first + 'a.png')).text(), 'cached');
  assert.equal((await get(first + 'b.png')).status, 404);
  files.set('/project/reports/b.png', Buffer.from('recovered'));
  const next = frames.stage({ ...page, retry: ['b.png'] });
  assert.equal(await (await get(next + 'a.png')).text(), 'cached');
  assert.equal(await (await get(next + 'b.png')).text(), 'recovered');
  assert.deepEqual(reads, ['/project/reports/./a.png', '/project/reports/b.png']);
});

test('large self-contained reports round-trip their embedded bytes offline, even across chunk boundaries', async t => {
  const header = '<img src="data:image/png;base64,';
  const start = ' '.repeat(32 * 1024 - header.length + 8);
  const text = start + header + 'aBc0+/Zx'.repeat(1200000) + '"><p>离线图</p>';
  const files = new Map([['/project/reports/index.html', Buffer.from(text)]]);
  const { artifacts, frames, reads, get } = await fixture(t, files);
  await artifacts.acquire(source);
  files.clear();
  const file = await artifacts.prepare({ ...source, reportPreview: true });
  assert(file.revision && file.text.length < 256 * 1024);
  const url = frames.stage({ markup: file.text, revision: file.revision, source, images: [] });
  assert.equal(await (await get(url)).text(), text);
  assert.deepEqual(reads, ['/project/reports/index.html']);
});

test('closing a report while loading drops queued transfers and invalidates late responses', async () => {
  const gate = Promise.withResolvers();
  let starts = 0;
  const frames = createReportFrames({ artifacts: {
    reportBody: text => () => text,
    async cachedRecord() { return true; },
    async prepare() { starts++; await gate.promise; return { url: 'pocket-artifact://cache/a' }; },
  } });
  const images = Array.from({ length: 40 }, (_, i) => i + '.png');
  const url = frames.stage({ markup: '', source, images });
  const jobs = images.map(name => frames.serve(new Request(url + name)));
  await new Promise(setImmediate);
  assert.equal(starts, 3);
  frames.release(url);
  gate.resolve();
  for (const result of await Promise.all(jobs)) assert.equal(result.status, 404);
  assert.equal(starts, 3);
});

test('browser tab has an independent interactive report and reuses Pocket images across exports', async t => {
  const { createBrowserReports } = require('./browser-reports.cjs');
  const sibling = '/project/earlier/rgb/侧 视.png';
  const files = new Map([['/project/reports/a.png', Buffer.from('hero')], [sibling, Buffer.from('peer')]]);
  const { artifacts, frames, reads, get } = await fixture(t, files);
  const urls = [];
  const browser = createBrowserReports({ artifacts, openExternal: url => urls.push(new URL(url)) });
  t.after(() => browser.clear());
  const report = { source, markup: '<form id="filters"></form><img src="a.png"><script>init()</script>', images: ['a.png', sibling] };
  const pane = frames.stage(report);
  assert.equal(await (await get(pane + 'a.png')).text(), 'hero');
  await Promise.all([browser.open(report), browser.open({ ...report, source: { ...source, id: 'different' }, images: [] })]);
  const [url, other] = urls;
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.origin, other.origin);
  assert.notEqual(url.pathname, other.pathname);
  frames.release(pane);
  const page = await fetch(url);
  assert.equal(await page.text(), report.markup);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  const policy = page.headers.get('content-security-policy');
  assert(policy.includes('sandbox allow-scripts;'));
  assert(policy.includes("frame-ancestors 'none'"));
  assert(policy.includes('img-src data: ' + new URL('../', url).href));
  assert(!policy.includes('pocket-artifact'));
  assert.deepEqual(reads, ['/project/reports/a.png']);
  const photo = await fetch(new URL('a.png?v=4', url));
  assert.equal(photo.headers.get('content-type'), 'image/png');
  assert.equal(photo.headers.get('access-control-allow-origin'), null);
  assert.equal(await photo.text(), 'hero');
  assert.equal(await (await fetch(new URL('../earlier/rgb/侧 视.png', url))).text(), 'peer');
  assert.deepEqual(reads, ['/project/reports/a.png', sibling]);
  assert.equal(await (await fetch(url)).text(), report.markup);
  browser.clear({ host: source.cacheHost, id: source.id });
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await fetch(other)).status, 200);
});

test('browser listener rejects unknown routes, other hosts, methods and Pocket-only frames', async t => {
  const { createBrowserReports } = require('./browser-reports.cjs');
  const { artifacts, frames, reads } = await fixture(t);
  let address;
  const browser = createBrowserReports({ artifacts, openExternal: url => { address = new URL(url); } });
  t.after(() => browser.clear());
  const report = { source, markup: 'report', images: ['only.png'] };
  await assert.rejects(browser.open({ ...report, source: { ...source, host: undefined } }));
  await browser.open(report);
  const pane = new URL(frames.stage(report));
  for (const path of ['/', pane.pathname, 'extra.jpg', '../another.png', 'missing.html', 'x%2Fonly.png', '.env']) {
    assert.equal((await fetch(new URL(path, address))).status, 404);
  }
  assert.equal((await fetch(address, { method: 'POST' })).status, 404);
  await new Promise((resolve, reject) => {
    require('node:http').get(address, { headers: { Host: 'other.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  }).then(status => assert.equal(status, 404));
  assert.deepEqual(reads, []);
});

test('browser reports shut down on open failure, idle expiry, or clearing the last scope and can reopen', async t => {
  const { createBrowserReports } = require('./browser-reports.cjs');
  const { artifacts } = await fixture(t);
  let url;
  const browser = createBrowserReports({ artifacts, idleMs: 150, openExternal: target => {
    const fail = !url;
    url = target;
    if (fail) throw new Error('Cannot launch');
  } });
  t.after(() => browser.clear());
  const report = { source, markup: 'report', images: ['photo.png'] };
  await assert.rejects(browser.open(report), /无法在浏览器/);
  await assert.rejects(fetch(url));
  await browser.open(report);
  assert.equal(await (await fetch(url)).text(), 'report');
  await new Promise(resolve => setTimeout(resolve, 240));
  await assert.rejects(fetch(url));
  await browser.open(report);
  assert.equal(await (await fetch(url)).text(), 'report');
  browser.clear({ host: source.cacheHost });
  await assert.rejects(fetch(url));
});
