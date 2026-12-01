const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createLocalTeam } = require('./local-team.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createWorkItems } = require('./work-items.cjs')

test('Markdown tasks follow native Codex state and preserve links and workspace assignments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-team-test-'))
  const host = { id: 'wgc-test', name: 'SSH 测试', alias: 'wgc-test', cwd: '/remote/project' }
  const workspace = { load: () => ({ hosts: [host] }) }
  const hosts = () => workspace.load().hosts
  const team = createLocalTeam({ filename: path.join(root, 'team.json'), hosts, emit: () => {} })
  const directory = path.join(root, 'work')
  const work = createWorkItems({ directory, getTeam: team.load, getHosts: hosts, projectForDirectory: team.projectForDirectory, events: () => {} })
  try {
    team.save({ kind: 'workspace', record: { ...team.load().workspaces[0], context: '使用当前项目约定。' } })
    team.save({ kind: 'agent', record: { id: 'agent-1', workspaceId: 'personal', hostId: host.id,
      name: '验证', instructions: '记录验证结果。', directory: host.cwd } })
    const item = work.save({ workspaceId: 'personal', title: '复核文档', description: '核对 **Markdown**。',
      assignee: { kind: 'agent', id: 'agent-1' }, status: 'claimed', hostId: host.id, directory: host.cwd, linkCurrentProject: true })
    const sameProject = work.save({ workspaceId: 'personal', title: '记录改动', hostId: host.id, directory: host.cwd + '/', linkCurrentProject: true })
    assert.ok(item.projectId)
    assert.equal(sameProject.projectId, item.projectId)
    assert.deepEqual(team.load().projects.map(({ name, directory }) => [name, directory]), [['project', host.cwd]])
    let finish
    const codex = {
      startRun(options, onEvent) {
        assert.equal(options.host, host.alias)
        assert.equal(options.cwd, host.cwd)
        assert.match(options.prompt, /使用当前项目约定/)
        assert.match(options.prompt, /记录验证结果/)
        assert.match(options.prompt, /核对 \*\*Markdown\*\*/)
        queueMicrotask(() => onEvent({ type: 'thread', runId: 'run-1', sessionId: 'session-1' }))
        return { id: 'run-1', completion: new Promise((resolve) => { finish = resolve }) }
      },
    }
    const execution = createTeamExecution({ codex, team, work, workspace })
    const run = execution.launchWork(item.id, undefined, 'wakeup-1')
    assert.equal(work.get(item.id).status, 'running')
    assert.throws(() => execution.launchWork(item.id), /正在运行/)
    assert.equal((await run.opened).sessionId, 'session-1')
    finish({ status: 'succeeded', sessionId: 'session-1' })
    assert.equal((await run.completion).status, 'succeeded')
    const saved = work.get(item.id)
    assert.equal(saved.status, 'done')
    assert.equal(saved.automationId, 'wakeup-1')
    assert.equal(saved.sessionHostId, host.id)
    assert.equal(team.load().runs[0].status, 'succeeded')
    assert.match(fs.readFileSync(work.filename(item.id), 'utf8'), /# 复核文档\n[\s\S]+核对 \*\*Markdown\*\*。/)
    const reopened = createWorkItems({ directory, getTeam: team.load, getHosts: hosts, events: () => {} })
    try { assert.deepEqual(JSON.parse(JSON.stringify(reopened.get(item.id))), JSON.parse(JSON.stringify(saved))) }
    finally { reopened.shutdown() }
  } finally {
    work.shutdown()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
