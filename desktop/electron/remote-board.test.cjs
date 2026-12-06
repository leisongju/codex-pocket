'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { createRemoteBoard } = require('./remote-board.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createWorkItems } = require('./work-items.cjs')
const { createLocalTeam, publicTeamSnapshot } = require('./local-team.cjs')

test('SSH handoff retains one queue across lost acknowledgement, restart and completed receipt', async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-ssh-board-'))
  const host = { id: 'linux', alias: 'ssh-fixture', cwd: '/srv/board' }
  const workspace = { load: () => ({ hosts: [host] }) }
  const team = createLocalTeam({ filename: path.join(root, 'team.json'), hosts: () => [host], emit() {} })
  let work = openCards()
  let board
  let uploads = 0
  let installed = false
  let remoteCards = {}
  function openCards() {
    return createWorkItems({ directory: path.join(root, 'cards'), getTeam: team.load, getHosts: () => [host], events() {} })
  }
  const codex = { activeRuns: () => [], startRun() { throw new Error('Desktop must not launch delegated cards') } }
  let execution = openExecution()
  function openExecution() {
    return createTeamExecution({ codex, team, workspace, work, remoteOwnsCard: (id) => board?.owned(id), remoteOwnsHost: (id) => board?.ownsHost(id) })
  }
  function openBoard() {
    return createRemoteBoard({ root: path.join(root, 'board'), work, plan: execution.planRemoteBoard, apply: execution.applyRemoteBoard,
      async runSsh(alias, _script, args, options) {
        assert.equal(alias, host.alias)
        const operation = args.at(-2)
        if (operation === 'put') {
          uploads++
          const batch = JSON.parse(options.input).batch
          assert.deepEqual(batch.cards.map(({ id }) => id), ['build', 'verify'])
          assert.deepEqual(batch.cards[1].dependencies, ['build'])
          assert.deepEqual(batch.cards[1].requiredCheckKeys, ['checkinput', 'checkoutcome'])
          assert.ok(batch.cards[1].schema.properties.checks)
          assert.deepEqual(batch.cards[0].environment, { POCKET_FIXTURE: 'role-specific' })
          assert.doesNotMatch(batch.cards[0].prompt + batch.cards[0].instructions, /role-specific/)
          assert.doesNotMatch(batch.cards[0].prompt + batch.cards[0].instructions, /legacy-fixture|按需读取 Skill/)
          assert.doesNotMatch(fs.readFileSync(work.filename('build'), 'utf8'), /role-specific/)
          remoteCards = Object.fromEntries(batch.cards.map((card) => [card.id, {
            status: 'queued', executionId: card.executionId,
          }]))
          installed = true
          throw new Error('SSH disconnected after remote install')
        }
        if (operation === 'status') return JSON.stringify({ installed, cards: remoteCards })
        if (operation === 'cancel') return JSON.stringify({ installed, cards: remoteCards })
        throw new Error('Unexpected remote operation ' + operation)
      },
    })
  }
  board = openBoard()
  context.after(() => {
    board.shutdown(); work.shutdown(); team.shutdown(); fs.rmSync(root, { recursive: true, force: true })
  })
  team.save({ kind: 'agent', record: { id: 'builder', workspaceId: 'personal', name: 'Builder', hostId: host.id, directory: host.cwd,
    skills: [{ name: 'legacy-fixture', path: '/srv/skills/legacy-fixture/SKILL.md' }],
    environment: [{ name: 'POCKET_FIXTURE', value: 'role-specific' }] } })
  assert.doesNotMatch(JSON.stringify(publicTeamSnapshot(team.load())), /role-specific/)
  assert.deepEqual(publicTeamSnapshot(team.load()).agents[0].environmentNames, ['POCKET_FIXTURE'])
  assert.deepEqual(team.readAgentEnvironment({ id: 'builder', workspaceId: 'personal' }).entries,
    [{ name: 'POCKET_FIXTURE', value: 'role-specific' }])
  assert.throws(() => team.readAgentEnvironment({ id: 'builder', workspaceId: 'another' }), /找不到/)
  work.save({ id: 'build', workspaceId: 'personal', title: 'Build outcome', hostId: host.id, status: 'queued', assignee: { kind: 'agent', id: 'builder' } })
  work.save({ id: 'verify', workspaceId: 'personal', title: 'Verify outcome', hostId: host.id, status: 'queued', dependencies: ['build'],
    acceptance: '- Check input\n- Check outcome' })
  await assert.rejects(board.send({ workspaceId: 'personal', ids: ['verify'] }), /前置|依赖/)
  await assert.rejects(board.send({ workspaceId: 'personal', ids: ['verify', 'build'] }), /连接恢复后/)
  const key = board.list('personal')[0].key
  assert.equal(execution.dispatchBlock(work.get('build')), '任务由 SSH 常驻队列执行')
  assert.throws(() => work.save({ id: 'build', title: 'Edited during SSH ownership' }), /撤回/)

  work.shutdown()
  board.shutdown()
  work = openCards()
  execution = openExecution()
  board = openBoard()
  assert.equal(board.list('personal')[0].key, key)
  assert.equal(execution.dispatchBlock(work.get('verify')), '任务由 SSH 常驻队列执行')
  remoteCards.build = { ...remoteCards.build, status: 'done', sessionId: 'ssh-build-thread', turnId: 'ssh-build-turn', output: 'Build completed' }
  remoteCards.verify = { ...remoteCards.verify, status: 'review', sessionId: 'ssh-check-thread', turnId: 'ssh-check-turn', directory: '/srv/worktree',
    output: JSON.stringify({ outcome: 'completed', summary: 'Verify completed',
      checks: [{ criterion: 'Check input', evidence: 'saved input version', passed: true }], deliverables: [{ path: 'evidence.md' }] }) }
  // Recovery reads the earlier remote results before honoring a stop request.
  await board.cancel({ workspaceId: 'personal', key })
  assert.equal(uploads, 1)
  assert.equal(work.get('build').status, 'done')
  assert.equal(work.get('build').sessionId, 'ssh-build-thread')
  assert.equal(work.get('build').summary, 'Build completed')
  assert.equal(work.get('verify').status, 'review')
  assert.equal(work.get('verify').remoteBoard, undefined)
  assert.equal(work.get('verify').attempts.length, 1)
  assert.equal(work.get('verify').attempts[0].report.deliverables[0].directory, '/srv/worktree')
  assert.equal(work.get('verify').attempts[0].acceptanceAtStart, '- Check input\n- Check outcome')
  assert.equal(board.owned('build'), undefined)
  assert.equal(board.ownsHost(host.id), false)
})
