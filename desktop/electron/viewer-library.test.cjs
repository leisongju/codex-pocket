'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createViewerLibrary, sourceKey } = require('./viewer-library.cjs');

test('folder browsing lists ordinary files in natural order and keeps workspace context in recents', async (t) => {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(tmpdir(), 'pocket-viewer-library-')));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'results');
  const recentPath = path.join(root, 'state', 'recent.json');
  await fsp.mkdir(path.join(directory, 'subfolder'), { recursive: true });
  await fsp.writeFile(path.join(directory, '2 preview.PNG'), 'test');
  await fsp.writeFile(path.join(directory, '10 文档.md'), '# Test');
  await fsp.writeFile(path.join(directory, '.hidden.txt'), 'hidden');
  if (process.platform !== 'win32') await fsp.symlink(path.join(directory, '2 preview.PNG'), path.join(directory, 'link.png'));
  const library = createViewerLibrary({ recentPath });
  const [source] = await library.localSources([path.join(directory, '2 preview.PNG'), directory, 'relative.txt']);
  assert.equal(source.kind, 'image');
  const selected = { ...source, path: path.join('results', '2 preview.PNG'), cwd: root, id: 'thread-1' };
  const { entries, truncated } = await library.listDirectory(selected);
  assert.deepEqual(entries.map(({ name, kind, size, id }) => [name, kind, size, id]), [
    ['2 preview.PNG', 'image', 4, 'thread-1'], ['10 文档.md', 'markdown', 6, 'thread-1'],
  ]);
  assert.equal(truncated, false);
  const context = { workspaceId: 'research', workspaceName: '研究', chatTitle: '阅读报告' };
  library.recordRecent(selected, context);
  const bookmark = library.bookmarkFor(selected, { kind: 'image',
    view: { mode: 'exact', scale: .8, x: .2, y: .5, rotation: 0 } });
  library.recordRecent({ ...selected, path: source.path });
  const [restored] = createViewerLibrary({ recentPath }).listRecent();
  assert.equal(library.listRecent().length, 1);
  assert.equal(sourceKey(restored.source), sourceKey(selected));
  assert.equal(restored.source.cwd, root);
  assert.deepEqual(restored.context, context);
  assert.deepEqual(restored.bookmark, bookmark);
  library.clearRecent();
  assert.deepEqual(createViewerLibrary({ recentPath }).listRecent(), []);
});

test('SSH folder lookup takes a path as an argument and preserves filenames and scope', async () => {
  const library = createViewerLibrary({
    ssh: async (alias, command, [program, directory, limit]) => {
      assert.equal(alias, 'research');
      assert.equal(command, 'exec python3 -c "$1" "$2" "$3"');
      assert.equal(directory, "/mnt/project/agent's outputs");
      assert.equal(Number(limit), 2000);
      assert.match(program, /follow_symlinks=False/);
      assert.doesNotMatch(program, /agent's outputs/);
      return JSON.stringify({ directory, truncated: false, files: [
        { name: 'file #1.png', size: 503, modifiedAt: 10 },
        { name: '../escape.png', size: 100, modifiedAt: 100 },
        { name: 'latest data.log', size: 100, modifiedAt: 20 },
      ] });
    },
  });
  const source = { host: 'research', cacheHost: 'fixture', id: 'thread', cwd: '/mnt/project', path: "agent's outputs/result.md" };
  const { entries } = await library.listDirectory(source, 'modified');
  assert.deepEqual(entries.map(({ name }) => name), ['latest data.log', 'file #1.png']);
  assert.equal(entries[1].path, "/mnt/project/agent's outputs/file #1.png");
  assert.equal(entries[1].host, 'research');
  assert.equal(entries[1].cacheHost, 'fixture');
});
