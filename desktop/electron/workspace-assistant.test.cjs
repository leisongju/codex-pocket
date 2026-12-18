'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { assistantChats, createWorkspaceAssistant, withWorkspaceTool } = require('./workspace-assistant.cjs')
const { createLocalTeam } = require('./local-team.cjs')
const { createWorkItems } = require('./work-items.cjs')
const { createWorkspace } = require('./workspace.cjs')
const { createAutomationScheduler } = require('./automation.cjs')
const { createKnowledge } = require('./knowledge.cjs')

test('workspace operations persist into the actual board, scheduler, workflow and knowledge stores', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pocket-assistant-'))
  const home = { id: 'local', name: 'Local', cwd: root, alias: '' }
  const team = createLocalTeam({ filename: path.join(root, 'team.json'), hosts: () => [home], emit() {} })
  const workspace = createWorkspace({ directory: path.join(root, 'flows'), filename: path.join(root, 'workspace.json'),
    codex: {}, events() {}, resolveProject: id => team.load().projects.find(project => project.id === id) })
  workspace.saveHost(home)
  const privateId = 'another-workspace'
  team.save({ kind: 'workspace', record: { id: privateId, name: 'Other workspace', taskPrefix: 'OTH' } })
  const work = createWorkItems({ directory: path.join(root, 'work'), getTeam: team.load, getHosts: () => [home], events() {} })
  const launches = []
  const automations = createAutomationScheduler({ filename: path.join(root, 'auto.json'), currentWorkspace: workspace.load,
    launch(_action, run) { launches.push(run.automation.id); return { completion: Promise.resolve({ status: 'succeeded' }) } } })
  const knowledge = createKnowledge({ directory: path.join(root, 'knowledge'), getTeam: team.load, getHosts: () => [home] })
  const docsChanged = []
  const assistant = createWorkspaceAssistant({ team, workspace, work, automations, knowledge, startWorkflow: workspace.start,
    execution: { enqueueWork: work.enqueue }, onKnowledgeChanged: event => docsChanged.push(event) })
  context.after(async () => { automations.shutdown(); work.shutdown(); workspace.shutdown(); team.shutdown(); await fs.rm(root, { recursive: true, force: true }) })
  const base = { workspaceId: 'personal', home }
  const access = assistant.forChat(base)
  const dedicated = assistant.forChat({ ...base, dedicated: true })
  assert.equal(access.requireNativeTool, false)
  assert.equal(access.instructions, undefined)
  assert.equal(dedicated.requireNativeTool, true)
  assert.equal(dedicated.instructions, undefined)
  const call = (area, action, data = {}, id) => access.handle({ area, action, id, data })
  const project = await call('projects', 'create', { name: '渲染组', goal: '对比两个基线' })
  const developer = await call('agents', 'create', { name: '开发工程师', projectId: project.id, role: '修复' })
  assert.equal(developer.projectId, project.id)
  const tester = await call('agents', 'create', { name: '验收工程师', projectId: project.id })
  assert.equal((await call('agents', 'reorder', { targetId: developer.id }, tester.id))[0].id, tester.id)
  const upstream = call('tasks', 'create', { title: '先验证现状', projectId: project.id, workspaceId: privateId })
  const downstream = call('tasks', 'create', { title: '后续修复', projectId: project.id })
  const focused = assistant.forChat({ ...base, location: { taskId: downstream.id } })
  focused.handle({ area: 'tasks', action: 'update', data: { dependencies: [upstream.code], assignee: { kind: 'agent', id: developer.id } } })
  assert.deepEqual(work.get(downstream.id).dependencies, [upstream.id])
  assert.equal(work.get(downstream.id).assignee.id, developer.id)
  assert.equal(work.get(upstream.id).workspaceId, 'personal')
  const queued = focused.handle({ area: 'tasks', action: 'queue' })
  assert.equal(queued.status, 'queued')
  assert.ok(work.get(downstream.id).dispatchRequestedAt)
  call('tasks', 'withdraw', {}, downstream.code)
  call('tasks', 'trash', {}, downstream.code)
  assert.equal(call('tasks', 'read', {}, downstream.code).trashed, true)
  call('tasks', 'restore', {}, downstream.code)
  assert.ok(work.get(downstream.id))
  const privateTask = work.save({ workspaceId: privateId, title: 'Private task' })
  assert.throws(() => call('tasks', 'read', {}, privateTask.id), /当前工作区/)
  assert.throws(() => call('tasks', 'update', { dependencies: [privateTask.id] }, upstream.code), /当前工作区/)
  const localAgent = assistant.forChat({ ...base, internal: true })
  assert.equal(localAgent.handle({ area: 'tasks', action: 'read', id: privateTask.id, data: { workspaceId: privateId } }).title, privateTask.title)
  assert.equal(localAgent.handle({ area: 'tasks', action: 'update_many', data: { ids: [upstream.code], patch: { priority: 'urgent' } } }).items[0].priority, 'urgent')
  const retired = call('tasks', 'create', { title: '临时卡片' })
  call('tasks', 'trash', {}, retired.id)
  assert.equal(call('tasks', 'purge', {}, retired.id).removed, true)
  assert.equal(work.get(retired.id), undefined)
  const flow = await call('workflows', 'create', { name: '渲染验证', projectId: project.id, tasks: [
    { id: 'verify', title: '验证', prompt: '读取输入', dependencies: [] },
    { id: 'summarize', title: '汇总', prompt: '列出结论', dependencies: ['verify'] },
  ] })
  await call('workflows', 'update', { concurrency: 2 }, flow.id)
  const savedFlow = await call('workflows', 'read', {}, flow.id)
  assert.equal(savedFlow.concurrency, 2)
  assert.deepEqual(savedFlow.tasks[1].dependencies, ['verify'])
  const auto = await call('automations', 'create', { name: '每日验证', schedule: { type: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
    action: { type: 'workflow', workflowId: flow.id } })
  assert.equal(auto.enabled, false)
  await call('automations', 'enable', {}, auto.id)
  assert.equal((await call('automations', 'read', {}, auto.id)).enabled, true)
  await call('automations', 'run', {}, auto.id)
  await new Promise(setImmediate)
  assert.deepEqual(launches, [auto.id])
  await call('automations', 'pause', {}, auto.id)
  assert.equal((await call('automations', 'read', {}, auto.id)).enabled, false)
  assert.equal((await call('automations', 'remove', {}, auto.id)).removed, true)
  await assert.rejects(call('automations', 'read', {}, auto.id), /当前工作区/)
  const doc = await call('knowledge', 'create', { projectId: project.id, relative: 'plan.md', text: '# 草稿' })
  const args = { projectId: project.id, location: 'library', relative: 'plan.md' }
  const docAccess = assistant.forChat({ ...base, location: { projectId: project.id, document: args } })
  assert.equal((await docAccess.handle({ area: 'knowledge', action: 'read' })).text, '# 草稿')
  await docAccess.handle({ area: 'knowledge', action: 'update', data: { text: '# 定稿', revision: doc.revision } })
  assert.equal((await knowledge.read(args)).text, '# 定稿')
  await assert.rejects(call('knowledge', 'update', { ...args, revision: doc.revision, text: '旧版本' }), /已在其他位置修改/)
  assert.equal(docsChanged.length, 2)

  const wrapped = withWorkspaceTool({ handle: () => '原计划工具' }, localAgent)
  const oldCall = (args) => wrapped.handle({ action: 'people', query: 'pocket-workspace:' + JSON.stringify(args) })
  assert.equal(wrapped.handle({ action: 'create' }), '原计划工具')
  assert.equal(oldCall({ area: 'tasks', action: 'read', id: upstream.code }).title, '先验证现状')
  assert.equal(oldCall({ area: 'tasks', action: 'queue', id: upstream.code }).status, 'queued')
  assert.ok(work.get(upstream.id).dispatchRequestedAt)
})

test('project groups can be read, changed and cleared without replacing a project or changing its execution directory', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pocket-project-group-'))
  const home = { id: 'remote', alias: 'server', cwd: '/home/demo' }
  const options = { filename: path.join(root, 'team.json'), hosts: () => [home], emit() {} }
  let team = createLocalTeam(options)
  context.after(async () => { team.shutdown(); await fs.rm(root, { recursive: true, force: true }) })
  const projects = () => createWorkspaceAssistant({
    team, workspace: { load: () => ({ hosts: [home], workflows: [] }) },
    automations: { load: () => ({ automations: [] }) }, work: { allItems: () => [] },
  }).forChat({ workspaceId: 'personal', home, dedicated: true })
  const call = (action, data = {}, id, query) => projects().handle({ area: 'projects', action, data, id, query })
  assert.match(call('describe').update, /folder/)
  const directory = '/mnt/data/demo'
  const project = await call('create', { name: 'Demo', directory, folder: '  光学  ', color: '#887bc4' })
  assert.equal(project.folder, '光学')
  assert.equal((await call('list', {}, undefined, '光学')).matches[0].folder, '光学')
  assert.equal((await call('update', { goal: '验证' }, project.id)).folder, '光学')
  await assert.rejects(call('update', { folder: directory }, project.id), /项目目录/)
  await assert.rejects(call('update', { folder: {} }, project.id), /项目分组/)
  assert.equal((await call('read', {}, project.id)).folder, '光学')
  const file = team.projectPath(project.id)
  const saved = team.load().projects[0]
  team.shutdown()
  // Reproduce a project created with a path in both fields by an older client.
  await fs.writeFile(file, team.projectMarkdown({ ...saved, folder: directory }))
  team = createLocalTeam(options)
  assert.equal((await call('read', {}, project.id)).folder, directory)
  assert.equal((await call('read', {}, project.id)).goal, '验证')
  assert.equal((await call('update', { folder: '镜头' }, project.id)).folder, '镜头')
  const cleared = await call('update', { folder: '' }, project.id)
  assert.equal(cleared.folder, undefined)
  assert.equal(cleared.id, project.id)
  assert.equal(cleared.directory, directory)
  assert.equal(cleared.hostId, home.id)
  assert.equal(await fs.readFile(file, 'utf8'), team.projectMarkdown({ ...saved, folder: undefined }))
  assert.equal(team.load().projects.length, 1)
})

test('workspace assistant bindings reopen by workspace and environment', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pocket-assistant-chats-'))
  context.after(() => fs.rm(root, { recursive: true, force: true }))
  const filename = path.join(root, 'chats.json')
  const local = { hostId: 'local', sessionId: 'shared-thread-id', directory: root }
  const remote = { hostId: 'remote', sessionId: 'shared-thread-id', directory: '/project' }
  assistantChats(filename).save('personal', local)
  assistantChats(filename).save('other', remote)
  const reopened = assistantChats(filename)
  assert.deepEqual(reopened.get('personal'), local)
  assert.deepEqual(reopened.get('other'), remote)
  assert.equal(reopened.find('remote', 'shared-thread-id'), 'other')
  assert.equal(reopened.find('local', 'shared-thread-id'), 'personal')
})
