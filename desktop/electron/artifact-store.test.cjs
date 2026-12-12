'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { transformSync } = require('esbuild');
const { artifactCacheName, createArtifactStore, resolveReference } = require('./artifact-store.cjs');
const { createDownloads } = require('./downloads.cjs');

test('an interrupted SSH download resumes the same file from the bytes already saved', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-download-resume-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const staging = path.join(directory, 'partial');
  const destination = path.join(directory, 'report.md');
  const bytes = Buffer.from('original report bytes');
  const offsets = [];
  const statuses = [];
  let metadataReads = 0;
  const downloads = createDownloads({ directory: staging, emit(event) { statuses.push(event.status); }, codex: {
    async fileInfo(options) {
      metadataReads++;
      return { path: options.path, size: bytes.length, modifiedAt: 1234, fileIdentity: 'report' };
    },
    async streamFile({ offset }) {
      offsets.push(offset);
      const first = offsets.length === 1;
      const stream = Readable.from([first ? bytes.subarray(0, 8) : bytes.subarray(offset)]);
      const completion = first ? (async () => {
        const filename = (await fs.readdir(staging)).find(name => name.endsWith('.part'));
        for (let attempt = 0; attempt < 100; attempt++) {
          if ((await fs.stat(path.join(staging, filename))).size === 8) {
            throw Object.assign(new Error('SSH disconnected'), { code: 'POCKET_REMOTE_FILE_INTERRUPTED' });
          }
          await delay(10);
        }
        assert.fail('First chunk was never saved');
      })() : Promise.resolve();
      return { stream, completion, cancel: () => stream.destroy() };
    },
  } });
  assert.equal(await downloads.start({ transferId: 'fixture', host: 'fixture', path: '/reports/report.md', destination }), true);
  assert.deepEqual(offsets, [0, 8]);
  assert.equal(metadataReads, 3);
  assert.equal(statuses.at(-1), 'completed');
  assert(!statuses.includes('failed'));
  assert.deepEqual(await fs.readFile(destination), bytes);
});

async function rendererPaths() {
  const source = await fs.readFile(path.join(__dirname, '../src/artifactPaths.ts'), 'utf8');
  const { code } = transformSync(source, { loader: 'ts', format: 'esm' });
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
}

test('Windows attachment links resolve drive paths, file URLs and backslash references', async () => {
  const { artifactDirectory, artifactFileName, isAbsoluteArtifactPath, isInlineArtifactReference, localReferencePath } = await rendererPaths();
  const cwd = String.raw`D:\workspace`;
  const windowsCases = [
    ['C:/quick/Readme.md', String.raw`C:\quick\Readme.md`],
    [String.raw`C:\reports\Results.pdf`, String.raw`C:\reports\Results.pdf`],
    ['file:///C:/reports/Activity%20log.html?preview#heading', String.raw`C:\reports\Activity log.html`],
    ['file://localhost/E:/reports/Review%20%23draft.md', String.raw`E:\reports\Review #draft.md`],
  ];
  for (const [reference, correct] of windowsCases) {
    const parsed = localReferencePath(reference, cwd);
    assert.equal(parsed, correct);
    assert.equal(resolveReference(parsed, cwd, undefined, 'win32'), correct);
    assert.equal(isAbsoluteArtifactPath(parsed), true);
    assert.equal(isInlineArtifactReference(reference), true);
  }
  assert.equal(resolveReference('file:///C:/reports/Readme%20A.md', '', undefined, 'win32'), String.raw`C:\reports\Readme A.md`);
  assert.equal(localReferencePath('file://example.invalid/C:/file.md', cwd), undefined);
  assert.equal(localReferencePath('https://example.invalid/file.md', cwd), undefined);
  assert.equal(localReferencePath('C:relative.md', cwd), undefined);
  assert.throws(() => resolveReference('C:relative.md', cwd, undefined, 'win32'), /路径无效/);
  assert.throws(() => resolveReference('file:///C:/bad%00.md', cwd, undefined, 'win32'), /路径无效/);

  const parent = artifactDirectory(String.raw`D:\workspace\output\report.md`);
  assert.equal(parent, 'D:\\workspace\\output\\');
  assert.equal(artifactDirectory(String.raw`D:\report.md`), 'D:\\');
  assert.equal(artifactFileName(String.raw`D:\workspace\output\report.md`), 'report.md');
  const relative = localReferencePath(String.raw`..\images\result.png`, parent);
  assert.equal(relative, String.raw`..\images\result.png`);
  assert.equal(resolveReference(relative, parent, undefined, 'win32'), String.raw`D:\workspace\output\..\images\result.png`);
  assert.equal(resolveReference(String.raw`\images\result.png`, parent, undefined, 'win32'), String.raw`D:\images\result.png`);
  assert.equal(isInlineArtifactReference(String.raw`.\result.png`), true);
  assert.equal(isInlineArtifactReference(String.raw`images\result.png`), true);
});

test('Windows host preserves SSH POSIX paths and uses valid native cache filenames', async () => {
  const { artifactDirectory, artifactFileName, localReferencePath } = await rendererPaths();
  const cwd = '/home/user/project';
  assert.equal(localReferencePath('file:///home/user/QA%20Result.md', cwd, 'wgc'), '/home/user/QA Result.md');
  assert.equal(localReferencePath('file:///C:/literal/docs.md', cwd, 'wgc'), '/C:/literal/docs.md');
  assert.equal(localReferencePath(String.raw`C:\not-remote\data.md`, cwd, 'wgc'), undefined);
  const backslash = String.raw`../reports/Odd\report.pdf`;
  const parsed = localReferencePath(backslash, cwd, 'wgc');
  assert.equal(parsed, backslash);
  assert.equal(resolveReference(parsed, cwd, 'wgc', 'win32'), cwd + '/' + backslash);
  assert.equal(artifactDirectory(cwd + '/' + backslash, 'wgc'), cwd + '/../reports/');
  assert.equal(artifactFileName(cwd + '/' + backslash, 'wgc'), String.raw`Odd\report.pdf`);
  assert.equal(localReferencePath('/Users/local/Report.pdf', '/Users/local/Pocket'), '/Users/local/Report.pdf');
  assert.equal(resolveReference('../readme.md', '/Users/local/Pocket', undefined, 'darwin'), '/Users/local/Pocket/../readme.md');
  assert.equal(artifactCacheName('Q1: draft?.pdf', 'win32'), 'Q1_ draft_.pdf');
  assert.equal(artifactCacheName('AUX.html', 'win32'), '_AUX.html');
  assert.equal(artifactCacheName('Q1: draft?.pdf', 'darwin'), 'Q1: draft?.pdf');
});

test('attachment prefetch and open share transferred bytes across restart', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-artifact-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const args = { cacheHost: 'fixture:remote', id: 'thread', host: 'fixture', cwd: '/remote/project', path: '../report.pdf' };
  const bytes = Buffer.from('%PDF-1.4\nTest');
  let online = true;
  let transfers = 0;
  const codex = {
    async fileInfo(options) {
      assert.equal(options.referencedArtifact, true);
      assert.equal(options.path, '/remote/project/../report.pdf');
      if (!online) throw new Error('SSH is offline');
      return { path: options.path, size: bytes.length, modifiedAt: 10, fileIdentity: 'fixture' };
    },
    async streamFile({ offset }) {
      transfers++;
      const stream = Readable.from([bytes.subarray(offset)]);
      return { stream, completion: Promise.resolve(), cancel: () => stream.destroy() };
    },
  };
  const options = { root: path.join(directory, 'cache'), staging: path.join(directory, 'partial'), codex };
  const store = createArtifactStore(options);
  const [prefetched, opened] = await Promise.all([store.prefetch([args]), store.prepare(args)]);
  assert.deepEqual(prefetched, { ready: 1, failed: 0 });
  assert.equal(transfers, 1);
  const range = await store.serve(new Request(opened.url, { headers: { Range: 'bytes=0-3' } }));
  assert.equal(range.status, 206);
  assert.equal(await range.text(), '%PDF');
  store.shutdown();

  online = false;
  const reopened = createArtifactStore(options);
  const offline = await reopened.prepare(args);
  const response = await reopened.serve(new Request(offline.url));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(transfers, 1);
  const scope = { host: args.cacheHost, id: args.id };
  assert.deepEqual((await reopened.stats(scope)).files, { count: 1, bytes: bytes.length });
  await reopened.clear(scope);
  assert.equal((await reopened.serve(new Request(offline.url))).status, 404);
  assert.equal((await reopened.stats(scope)).files.count, 0);
  reopened.shutdown();
});

test('JSON outside the chat directory is prefetched and opened as plain text from cache', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-json-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const args = { cacheHost: 'fixture:remote', id: 'thread', host: 'fixture',
    cwd: '/remote/project', path: '../reports/step-100000.JSON' };
  const bytes = Buffer.from('{"metric": 0.9, "label": "<script>raw</script>"}\n');
  let transfers = 0;
  let online = true;
  const transport = require('../runtime/codex-transport.cjs');
  context.mock.method(transport, 'remoteFileInfo', async (options) => {
    assert.equal(options.referencedArtifact, true);
    assert.equal(options.absolute, '/remote/project/../reports/step-100000.JSON');
    if (!online) throw new Error('SSH is offline');
    return { path: options.absolute, size: bytes.length, modifiedAt: 10, fileIdentity: 'json' };
  });
  context.mock.method(transport, 'streamRemoteFile', (_options, offset) => {
    transfers++;
    const stream = Readable.from([bytes.subarray(offset)]);
    return { stream, completion: Promise.resolve(), cancel: () => stream.destroy() };
  });
  const { createCodexRuntime } = require('../runtime/codex.cjs');
  const codex = createCodexRuntime();
  const store = createArtifactStore({
    root: path.join(directory, 'cache'), staging: path.join(directory, 'partial'), codex,
  });
  context.after(() => { store.shutdown(); codex.shutdown(); });
  assert.deepEqual(await store.prefetch([args]), { ready: 1, failed: 0 });
  online = false;
  const preview = await store.prepare(args);
  assert.equal(preview.mime, 'text/plain');
  assert.equal(preview.text, bytes.toString());
  assert.equal(preview.url, undefined);
  assert.equal(transfers, 1);
});

test('unknown remote attachments open with metadata and share a cached copy for explicit file actions', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-binary-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from([0, 10, 255]);
  const args = { cacheHost: 'remote', host: 'fixture', cwd: '/remote/project', path: '../archive.npz' };
  let online = true;
  let metadataReads = 0;
  let transfers = 0;
  const codex = {
    async fileInfo(options) {
      metadataReads++;
      assert.equal(options.referencedFile, true);
      assert.ok(online);
      return { path: options.path, size: bytes.length, modifiedAt: 10, fileIdentity: 'archive' };
    },
    async streamFile({ offset }) {
      transfers++;
      const stream = Readable.from([bytes.subarray(offset)]);
      return { stream, completion: Promise.resolve(), cancel: () => stream.destroy() };
    },
  };
  const store = createArtifactStore({ root: path.join(directory, 'cache'), staging: path.join(directory, 'partial'), codex });
  context.after(() => store.shutdown());
  await store.prefetch([args]);
  assert.equal(metadataReads, 0);
  const info = await store.prepare(args);
  assert.deepEqual(info, { name: 'archive.npz', path: '/remote/project/../archive.npz', mime: 'application/octet-stream', size: bytes.length });
  assert.equal(transfers, 0);
  const cached = await store.acquire(args);
  assert.deepEqual(await fs.readFile(cached.filename), bytes);
  online = false;
  assert.deepEqual(await store.prepare(args), info);
  assert.equal((await store.acquire(args)).filename, cached.filename);
  assert.equal(transfers, 1);
});

test('a refresh replaces cached bytes atomically and keeps the last copy when the source is offline', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-artifact-refresh-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const args = { cacheHost: 'remote', host: 'fixture', cwd: '/report', path: 'current.pdf' };
  let content = Buffer.from('%PDF-1.4 old');
  let modifiedAt = 1;
  let online = true;
  const codex = {
    async fileInfo(options) {
      if (!online) throw new Error('SSH unavailable');
      return { path: options.path, size: content.length, modifiedAt, fileIdentity: String(modifiedAt) };
    },
    async streamFile({ offset }) {
      const stream = Readable.from([content.subarray(offset)]);
      return { stream, completion: Promise.resolve(), cancel: () => stream.destroy() };
    },
  };
  const store = createArtifactStore({ root: path.join(directory, 'cache'), staging: path.join(directory, 'partial'), codex });
  context.after(() => store.shutdown());
  const old = await store.prepare(args);
  content = Buffer.from('%PDF-1.4 new');
  modifiedAt++;
  const updated = await store.prepare({ ...args, refresh: true });
  assert.notEqual(updated.url, old.url);
  assert.equal((await store.serve(new Request(old.url))).status, 404);
  assert.equal(await (await store.serve(new Request(updated.url))).text(), '%PDF-1.4 new');
  online = false;
  await assert.rejects(store.prepare({ ...args, refresh: true }), /SSH unavailable/);
  const offline = await store.prepare(args);
  assert.equal(offline.url, updated.url);
  assert.equal(await (await store.serve(new Request(offline.url))).text(), '%PDF-1.4 new');
  assert.equal((await store.info(args)).cacheState, 'cached');
});

test('Markdown follows atomic local replacement and keeps using the same cache when unchanged', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-markdown-live-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const options = { root: path.join(directory, 'cache'), staging: path.join(directory, 'partial'), codex: {} };
  const source = path.join(directory, 'live.md');
  const args = { path: source, cacheHost: 'local' };
  await fs.writeFile(source, '# Before\n');
  const store = createArtifactStore(options);
  const before = await store.prepare(args);
  assert.equal(await store.refreshMarkdown(args, before.revision), null);
  await fs.writeFile(source + '.tmp', '# After!\n');
  await fs.rename(source + '.tmp', source);
  const after = await store.refreshMarkdown(args, before.revision);
  assert.equal(after.text, '# After!\n');
  assert.notEqual(after.revision, before.revision);
  store.shutdown();
  const reopened = createArtifactStore(options);
  context.after(() => reopened.shutdown());
  assert.equal(await reopened.refreshMarkdown(args, after.revision), null);
  await reopened.clear();
  assert.equal(await reopened.refreshMarkdown(args, after.revision), null);
  assert.deepEqual((await reopened.stats()).files, { count: 0, bytes: 0 });
});

test('Markdown probes SSH metadata once for overlapping views and shares refreshed content', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-ssh-markdown-live-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const args = { path: 'report.md', cwd: '/project', cacheHost: 'remote', host: 'fixture' };
  let bytes = Buffer.from('# Before\n');
  let version = 1;
  let transfers = 0;
  let probes = 0;
  let online = true;
  let overlapping = false;
  const codex = {
    async fileInfo({ path: source }) {
      probes++;
      if (overlapping) await new Promise(resolve => setTimeout(resolve, 30));
      if (!online) throw new Error('SSH unavailable');
      return { path: source, size: bytes.length, modifiedAt: version, fileIdentity: String(version) };
    },
    async streamFile({ offset }) {
      transfers++;
      const stream = Readable.from([bytes.subarray(offset)]);
      return { stream, completion: Promise.resolve(), cancel: () => stream.destroy() };
    },
  };
  const store = createArtifactStore({ root: path.join(directory, 'cache'), staging: path.join(directory, 'partial'), codex });
  context.after(() => store.shutdown());
  const before = await store.prepare(args);
  const sameSource = { ...args, id: 'another-thread' };
  const another = await store.prepare(sameSource);
  probes = 0;
  overlapping = true;
  assert.deepEqual(await Promise.all([store.refreshMarkdown(args, before.revision), store.refreshMarkdown(args, before.revision),
    store.refreshMarkdown(sameSource, another.revision)]), [null, null, null]);
  overlapping = false;
  assert.equal(probes, 1);
  bytes = Buffer.from('# Updated remotely\n');
  version++;
  const [one, two] = await Promise.all([store.refreshMarkdown(args, before.revision), store.refreshMarkdown(args, before.revision)]);
  assert.equal(one.text, '# Updated remotely\n');
  assert.equal(one, two);
  assert.equal(transfers, 3);
  online = false;
  await assert.rejects(store.refreshMarkdown(args, one.revision), /SSH unavailable/);
  assert.equal((await store.prepare(args)).revision, one.revision);
  const cached = await store.cachedRecord(args);
  await fs.writeFile(cached.filename, '# Edited while offline\n');
  const edited = await store.refreshMarkdown(args, one.revision);
  assert.equal(edited.text, '# Edited while offline\n');
});

test('background SSH prefetch skips large files without blocking small reports or explicit opens', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-prefetch-'));
  const source = { cacheHost: 'remote', host: 'fixture', cwd: '/remote/project', path: 'pairs.jsonl' };
  const small = { ...source, path: 'report.md' };
  const large = Buffer.alloc(8 * 1024 * 1024 + 1, 65);
  const data = name => name.endsWith('.md') ? Buffer.from('report') : large;
  const transfers = [];
  let onCheck;
  const codex = {
    async fileInfo({ path }) {
      if (onCheck) onCheck();
      return { path, size: data(path).length, modifiedAt: 10, fileIdentity: 'test' };
    },
    async streamFile({ path, offset }) {
      transfers.push(path);
      const stream = Readable.from([data(path).subarray(offset)]);
      return { stream, completion: Promise.resolve(), cancel: () => stream.destroy() };
    },
  };
  const store = createArtifactStore({ root: path.join(directory, 'cache'), staging: path.join(directory, 'staging'), codex });
  context.after(() => { store.shutdown(); return fs.rm(directory, { recursive: true, force: true }); });
  assert.deepEqual(await store.prefetch([source, small]), { ready: 1, skipped: 1, failed: 0 });
  assert.deepEqual(transfers, ['/remote/project/report.md']);
  assert.equal((await store.prepare(small)).text, 'report');
  assert.equal((await store.acquire(source)).size, large.length);
  assert.deepEqual(await store.prefetch([source]), { ready: 1, failed: 0 });
  const promoted = { ...source, path: 'more.jsonl' };
  let opens;
  onCheck = () => {
    onCheck = null;
    opens = Promise.all([store.acquire(promoted), store.acquire(promoted)]);
  };
  assert.deepEqual(await store.prefetch([promoted]), { ready: 1, failed: 0 });
  assert.deepEqual((await opens).map(item => item.size), [large.length, large.length]);
  assert.equal(transfers.length, 3);
});
