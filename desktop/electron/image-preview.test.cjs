'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { createArtifactStore } = require('./artifact-store.cjs');
const { createImagePreview } = require('./image-preview.cjs');

function pngHeader(width, height, firstChunk = 'IDAT') {
  const bytes = Buffer.alloc(45);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes.write(firstChunk, 37);
  return bytes;
}

test('image previews share remote bytes and bounded native thumbnails with managed cache lifetime', async (context) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pocket-image-preview-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'large.png': pngHeader(4800, 3200),
    'small.png': pngHeader(300, 180),
    'animated.png': pngHeader(4800, 3200, 'acTL'),
    'animated.gif': Buffer.from('GIF89a'),
    'animated.webp': Buffer.from('RIFF0000WEBP'),
    'unsupported.png': pngHeader(5000, 4500),
  };
  const source = { host: 'remote', cwd: '/workspace', cacheHost: 'fixture:remote', id: 'chat' };
  const args = (name) => ({ ...source, path: name });
  const transfers = [];
  const artifacts = createArtifactStore({
    root: path.join(directory, 'cache'),
    staging: path.join(directory, 'staging'),
    codex: {
      async fileInfo({ path: filename }) {
        return { path: filename, size: files[path.posix.basename(filename)].length, modifiedAt: 1 };
      },
      async streamFile({ path: filename, offset }) {
        const name = path.posix.basename(filename);
        transfers.push(name);
        const stream = Readable.from([files[name].subarray(offset)]);
        return { stream, completion: Promise.resolve(), cancel: () => stream.destroy() };
      },
    },
  });
  context.after(() => artifacts.shutdown());
  const generated = [];
  const nativeImage = {
    async createThumbnailFromPath(filename, dimensions) {
      const name = path.basename(filename);
      generated.push(name);
      if (name === 'unsupported.png') throw new Error('No Quick Look representation');
      return {
        isEmpty: () => false,
        resize(size) {
          assert.deepEqual(size, dimensions);
          assert.ok(size.width <= 1792 && size.height <= 1792 && size.width * size.height <= 1_000_000);
          return { toPNG: () => pngHeader(size.width, size.height) };
        },
      };
    },
  };
  const preview = createImagePreview({ artifacts, nativeImage, platform: 'darwin' });
  const [first, second, prefetched] = await Promise.all([
    preview.prepare(args('large.png'), { width: 850, height: 630 }),
    preview.prepare(args('large.png'), { width: 865, height: 640 }),
    artifacts.prefetch([args('large.png')]),
  ]);
  assert.deepEqual(first, second);
  assert.deepEqual(prefetched, { ready: 1, failed: 0 });
  assert.deepEqual(transfers, ['large.png']);
  assert.deepEqual(generated, ['large.png']);
  assert.match(first.url, /\?preview=896x597$/);
  const thumbnail = await artifacts.serve(new Request(first.url));
  assert.equal(thumbnail.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await thumbnail.arrayBuffer()), pngHeader(896, 597));
  const original = await artifacts.prepare(args('large.png'));
  assert.deepEqual(Buffer.from(await (await artifacts.serve(new Request(original.url))).arrayBuffer()), files['large.png']);
  assert.equal((await artifacts.stats({ host: source.cacheHost, id: source.id })).images.count, 1);
  assert.deepEqual(await preview.prepare(args('large.png'), { width: 870, height: 639 }), first);
  assert.deepEqual(generated, ['large.png']);

  for (const name of ['small.png', 'animated.png', 'animated.gif', 'animated.webp', 'unsupported.png']) {
    assert.equal((await preview.prepare(args(name))).url, (await artifacts.prepare(args(name))).url);
  }
  assert.deepEqual(generated, ['large.png', 'unsupported.png']);

  const windows = createImagePreview({ artifacts, nativeImage, platform: 'win32' });
  assert.equal((await windows.prepare(args('large.png'))).url, original.url);
  assert.deepEqual(generated, ['large.png', 'unsupported.png']);
  files['large.png'] = pngHeader(500, 400);
  const replaced = await preview.prepare({ ...args('large.png'), refresh: true });
  assert.equal(replaced.width, 500);
  assert.equal(replaced.height, 400);
  assert.notEqual(replaced.url, first.url);
  await artifacts.clear({ host: source.cacheHost, id: source.id });
  assert.equal((await artifacts.serve(new Request(first.url))).status, 404);
  assert.equal((await artifacts.serve(new Request(original.url))).status, 404);
});
