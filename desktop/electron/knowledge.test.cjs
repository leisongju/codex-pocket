const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const test = require('node:test')
const { createKnowledge } = require('./knowledge.cjs')
const { createChatKnowledge } = require('./chat-knowledge.cjs')

async function fixture(t, config = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pocket-knowledge-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const root = path.join(directory, 'repo')
  await fs.mkdir(root)
  const knowledge = createKnowledge({ directory: path.join(directory, 'store'),
    getTeam: () => ({ projects: ['demo', 'other'].map(id => ({ id, hostId: 'engine', directory: root })) }),
    getHosts: () => [{ id: 'engine', alias: config.remote ? 'test-ssh' : '' }], ssh: config.ssh })
  return { directory, root, knowledge, args: { projectId: 'demo', location: 'main', relative: '说明/交接.md' } }
}

test('knowledge edits are revision-checked and prior Markdown and selected notes remain readable', async (t) => {
  const { knowledge, root, args } = await fixture(t)
  const first = await knowledge.save({ ...args, revision: null, text: '# 前情\n\n共享给 Agent' })
  assert.equal(first.absolute, path.join(root, '说明', '交接.md'))
  assert.deepEqual(await knowledge.list({ ...args, query: 'agent' }), { files: [{ relative: args.relative, snippet: '共享给 Agent', heading: '前情', line: 3 }], truncated: false })
  await knowledge.addNote({ ...args, revision: first.revision, quote: '共享给 Agent', text: '请复核' })
  const attempted = await Promise.allSettled([
    knowledge.save({ ...args, revision: first.revision, text: '新版本 A' }),
    knowledge.save({ ...args, revision: first.revision, text: '新版本 B' }),
  ])
  assert.equal(attempted.filter((value) => value.status === 'fulfilled').length, 1)
  const old = (await knowledge.history(args)).find((version) => version.id === first.revision)
  assert.equal(await knowledge.version({ ...args, ...old }), first.text)
  assert.equal((await knowledge.notes(args))[0].quote, '共享给 Agent')
  await fs.writeFile(first.absolute, '外部编辑')
  await assert.rejects(knowledge.save({ ...args, revision: first.revision, text: '覆盖' }), /其他位置修改/)
  await assert.rejects(knowledge.read({ ...args, relative: '../outside.md' }), /相对路径/)
  if (process.platform !== 'win32') {
    await fs.symlink(first.absolute, path.join(root, 'link.md'))
    await assert.rejects(knowledge.read({ ...args, relative: 'link.md' }), /普通文件/)
  }
})

test('chat import saves ordered Markdown in its project, links all parts and preserves edits after a move', async t => {
  const { directory, knowledge } = await fixture(t)
  const projects = [{ id: 'demo', workspaceId: 'personal' }, { id: 'other', workspaceId: 'private' }]
  const requests = []
  const importChat = createChatKnowledge({ directory: path.join(directory, 'chat-index'), getTeam: () => ({ projects }),
    getHosts: () => [{ id: 'engine', alias: 'fixture' }], knowledge, changed() {},
    async readThread(args) {
      assert.equal(args.host, 'fixture')
      requests.push(args.cursor)
      const text = '证据\n'.repeat(87_000)
      return { thread: { title: '验收 / 结论', cwd: '/tmp/项目 空格' }, nextCursor: !args.cursor ? 'prior' : null,
        messages: args.cursor ? [{ id: 1, role: 'user', text: '最早消息\n' + text }, { id: 2, role: 'activity', text: '内部命令' }] :
          [{ id: 3, role: 'assistant', text: '最新回复\n' + text }, { id: 4, role: 'user', text: '', images: ['image'] }],
      }
    } })
  const args = { workspaceId: 'personal', projectId: 'demo', hostId: 'engine', id: 'origin' }
  assert.throws(() => importChat({ ...args, projectId: 'other' }), /当前工作区/)
  const [first, same] = await Promise.all([importChat(args), importChat(args)])
  assert.deepEqual(first, same)
  const original = await knowledge.read(first)
  assert.match(original.text, /pocket-chat:host=engine&id=origin/)
  assert.match(original.text, /最早消息/)
  assert.doesNotMatch(original.text, /内部命令|最新回复/)
  assert.match(original.text, /pocket-doc:project=demo/)
  const parts = (await knowledge.list(first)).files.filter(file => file.relative !== first.relative)
  const last = await knowledge.read({ ...first, relative: parts.at(-1).relative })
  assert.match(last.text, /最新回复/)
  assert.match(last.text, /图片附件可在原会话中查看/)
  const target = '协作笔记.md'
  await knowledge.manage({ ...first, action: 'move', target, revision: original.revision })
  const edited = await knowledge.read({ ...first, relative: target })
  await knowledge.save({ ...first, relative: target, revision: edited.revision, text: '# 人工补充' })
  assert.equal((await importChat(args)).relative, target)
  assert.equal((await knowledge.read({ ...first, relative: target })).text, '# 人工补充')
  assert.deepEqual(requests, [undefined, 'prior'])
})

test('chat excerpts save only selected text with a deep link and work in restricted project libraries', async t => {
  const { directory, knowledge } = await fixture(t)
  const importChat = createChatKnowledge({ directory: path.join(directory, 'chat-index'),
    getTeam: () => ({ projects: [{ id: 'demo', workspaceId: 'personal' }] }),
    getHosts: () => [{ id: 'engine' }], knowledge, changed() {},
    readThread() { assert.fail('saving an excerpt must not fetch conversation history') },
  })
  const scope = { projectId: 'demo', location: 'library' }
  await knowledge.ranges({ ...scope, change: { type: 'only', value: true } })
  const args = { workspaceId: 'personal', projectId: 'demo', hostId: 'engine', id: 'thread-a', excerpt: {
    title: '阶段结论', text: '**仅保存此处**', messageId: 'message-3', turnId: 'turn-7', directory: '/tmp/项目 空格',
  } }
  const [result, repeat] = await Promise.all([importChat(args), importChat(args)])
  assert.deepEqual(repeat, result)
  const doc = await knowledge.read(result)
  assert.match(doc.text, /^# 阶段结论\n\n\[打开原消息\]\(pocket-chat:host=engine&id=thread-a&directory=[^&]+&message=message-3&turn=turn-7\)\n\n\*\*仅保存此处\*\*\n$/)
  assert.deepEqual((await knowledge.list(scope)).files.map(file => file.relative), [result.relative])
})

test('knowledge reads tracked Git revisions from a project subdirectory', async (t) => {
  if (spawnSync('git', ['--version']).status !== 0) return t.skip('git is unavailable')
  const { directory, knowledge, args } = await fixture(t)
  const git = (...cmd) => {
    const result = spawnSync('git', cmd, { cwd: directory, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  git('init', '--quiet')
  const file = { ...args, relative: 'doc.md' }
  const original = await knowledge.save({ ...file, revision: null, text: '# Initial\n' })
  git('add', '--', 'repo/' + file.relative)
  git('-c', 'user.name=Pocket', '-c', 'user.email=pocket@example.test', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Initial')
  await knowledge.save({ ...file, revision: original.revision, text: '# Current\n' })
  const commit = (await knowledge.history(file)).find((entry) => entry.kind === 'git')
  assert.equal(commit.label, 'Initial')
  assert.equal(await knowledge.version({ ...file, ...commit }), original.text)
})

test('SSH knowledge framing passes Markdown over stdin and round-trips the Python adapter', async (t) => {
  if (process.platform === 'win32' || spawnSync('python3', ['--version']).status !== 0) return t.skip('SSH POSIX adapter test needs Python 3')
  const calls = []
  const { knowledge, args } = await fixture(t, { remote: true, ssh: async (host, shell, [script], { input }) => {
    assert.equal(host, 'test-ssh')
    assert.equal(shell, 'exec python3 -c "$1"')
    calls.push(JSON.parse(input).operation)
    const result = spawnSync('python3', ['-c', script], { input, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  } })
  const saved = await knowledge.save({ ...args, revision: null, text: '\u4ea4\u63a5\n`$HOME`\n' })
  assert.equal(saved.host, 'test-ssh')
  assert.deepEqual(await knowledge.read(args), saved)
  assert.equal((await knowledge.list({ ...args, query: '$home' })).files.length, 1)
  assert.deepEqual(calls, ['read', 'save', 'read', 'list'])
})

test('moving a document updates links, retains discussion and resolves previous chat references', async t => {
  const { knowledge, args } = await fixture(t)
  const first = await knowledge.save({...args, text:'[index](../index.md)', revision:null})
  const index = {...args,relative:'index.md'}
  await knowledge.save({...index, text:'[report](说明/交接.md#one)\n`[example](说明/交接.md)`', revision:null})
  const note = await knowledge.addNote({...args, revision:first.revision, quote:'index', text:'复核'})
  await Promise.all(['first','second'].map(reply => knowledge.updateNote({...args,id:note.id,reply})))
  const target = 'archive/2026/report.md'
  assert.deepEqual(await knowledge.manage({...args, action:'move', target, revision:first.revision}), {warnings:[]})
  const moved = {...args,relative:target}
  assert.equal((await knowledge.read(moved)).text,'[index](../../index.md)')
  assert.equal((await knowledge.read(index)).text,'[report](archive/2026/report.md#one)\n`[example](说明/交接.md)`')
  assert.equal((await knowledge.locate(args)).relative,target)
  const resolved = await knowledge.updateNote({...moved,id:note.id,resolved:true})
  assert.equal(resolved.replies.length,2)
  assert.equal(resolved.resolved,true)
  await assert.rejects(knowledge.manage({...moved, action:'delete',revision:first.revision}),/修改/)
  await knowledge.manage({...moved, action:'delete',revision:(await knowledge.read(moved)).revision})
  await assert.rejects(knowledge.read(moved),/不存在/)
})

test('knowledge range rules and attached sources stay within their own project on local and SSH storage', async t => {
  for (const remote of [false, true]) await t.test(remote ? 'SSH adapter' : 'local', async context => {
    if (remote && (process.platform === 'win32' || spawnSync('python3', ['--version']).status !== 0)) return context.skip('needs Python 3')
    const { knowledge, directory, root, args } = await fixture(context, { remote, ssh: async (_host, _shell, [script], { input }) => {
      const result = spawnSync('python3', ['-c', script], { input, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    } })
    const relative = 'docs/kept.md'
    await fs.mkdir(path.join(root, 'docs'))
    await fs.writeFile(path.join(root, relative), '保留正文')
    const hidden = path.join(root, 'docs', 'private.md')
    await fs.writeFile(hidden, 'private')
    const list = async scope => (await knowledge.list(scope)).files.map(file => file.relative).sort()
    const change = (type, path, kind) => knowledge.ranges({ ...args, change: { type, path, kind } })
    await change('exclude', 'docs', 'directory')
    await change('include', relative, 'file')
    assert.deepEqual(await list(args), [relative])
    assert.deepEqual(await list({ ...args, projectId: 'other' }), [relative, 'docs/private.md'])
    await assert.rejects(knowledge.read({ ...args, relative: 'docs/private.md' }), /纳入范围/)
    assert.equal(await fs.readFile(hidden, 'utf8'), 'private')
    await knowledge.ranges({ ...args, change: { type: 'only', value: true } })
    await fs.writeFile(path.join(root, 'outside-allowlist.md'), 'hidden')
    assert.deepEqual(await list(args), [relative])
    const external = path.join(directory, 'images')
    await fs.mkdir(external)
    const file = path.join(external, 'render.png')
    await fs.writeFile(file, 'fixture')
    const { location } = await change('include', external, 'directory')
    assert.deepEqual(await list({ ...args, location }), ['render.png'])
    assert.equal((await knowledge.file({ ...args, location, relative: 'render.png' })).absolute, file)
    assert.equal((await knowledge.ranges({ ...args, projectId: 'other' })).sources.length, 0)
    const single = await change('include', file, 'file')
    await fs.writeFile(path.join(external, 'sibling.md'), 'sibling')
    assert.deepEqual(await list({ ...args, ...single }), ['render.png'])
    await assert.rejects(knowledge.file({ ...args, ...single, relative: 'sibling.md' }), /纳入范围/)
    await knowledge.ranges({ ...args, ...single, change: { type: 'remove-source' } })
    assert.equal(await fs.readFile(file, 'utf8'), 'fixture')
  })
})

test('batch range preview applies nested precedence and a failed batch leaves rules unchanged', async t => {
  const { knowledge, root, args } = await fixture(t)
  await fs.mkdir(path.join(root, 'examples', 'temporary'), { recursive: true })
  await fs.writeFile(path.join(root, 'examples', 'report.md'), '# Report')
  await fs.writeFile(path.join(root, 'examples', 'temporary', 'private.md'), '# Draft')
  const rules = [
    { type: 'include', path: 'examples', kind: 'directory' },
    { type: 'exclude', path: 'examples/temporary', kind: 'directory' },
  ]
  const preview = await knowledge.ranges({ ...args, change: { type: 'batch', rules, preview: true } })
  assert.deepEqual(preview.rules.map(rule => rule.include), [false, true])
  assert.deepEqual((await knowledge.ranges(args)).rules, [])
  await assert.rejects(knowledge.ranges({ ...args, change: { type: 'batch', rules: [
    ...rules, { type: 'exclude', path: 'examples/no.md', kind: 'file' },
  ] } }))
  assert.deepEqual((await knowledge.ranges(args)).rules, [])
  await knowledge.ranges({ ...args, change: { type: 'batch', rules } })
  assert.deepEqual((await knowledge.list(args)).files.map(file => file.relative), ['examples/report.md'])
})

test('chat import checks and appends newly observed messages while preserving edited Markdown', async t => {
  const { directory, knowledge } = await fixture(t)
  const messages = [{ id: 'original', role: 'user', text: '原聊天' }]
  const importer = createChatKnowledge({ directory: path.join(directory, 'chat-index'),
    getTeam: () => ({ projects: [{ id: 'demo', workspaceId: 'personal' }] }),
    getHosts: () => [{ id: 'engine' }], knowledge, changed() {},
    readThread: async () => ({ thread: { title: '会话' }, messages }),
  })
  const args = { workspaceId: 'personal', projectId: 'demo', hostId: 'engine', id: 'example' }
  const target = await importer(args)
  const initial = await knowledge.read(target)
  await knowledge.save({ ...target, revision: initial.revision, text: '# 本地编辑\n\n原文改写' })
  messages.push({ id: 'next', role: 'assistant', text: '新增结论' })
  const preview = await importer.refresh(args)
  assert.equal(preview.count, 1)
  assert.match(preview.text, /新增结论/)
  assert.doesNotMatch(preview.text, /原聊天/)
  await assert.rejects(importer.refresh({ ...args, token: 'out-of-date' }), /重新预览/)
  await importer.refresh({ ...args, token: preview.token })
  const updated = await knowledge.read(target)
  assert.match(updated.text, /本地编辑\n\n原文改写/)
  assert.match(updated.text, /新增结论/)
  assert.equal((await importer.refresh(args)).count, 0)
})
