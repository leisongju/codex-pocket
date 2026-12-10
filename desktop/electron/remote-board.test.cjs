'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const { createRemoteBoard } = require('./remote-board.cjs')
const { createTeamExecution } = require('./team-execution.cjs')
const { createWorkItems } = require('./work-items.cjs')
const { createLocalTeam, publicTeamSnapshot } = require('./local-team.cjs')

test('SSH handoff reads a legacy reservation after lost acknowledgement and restart', async (context) => {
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
          assert.equal(batch.cards[1].reportChannel, 'file')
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
  const receiptPath = path.join(root, 'board', key + '.json')
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'))
  delete receipt.version
  for (const card of receipt.cards) {
    delete card.acceptanceCriteria
    delete card.reportChannel
  }
  fs.writeFileSync(receiptPath, JSON.stringify(receipt))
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

test('SSH dependency waits across restart and resumes once the exact attempt is approved', async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-ssh-review-'))
  const host = { id: 'remote', alias: 'ssh-fixture', cwd: '/srv/board' }
  const workspace = { load: () => ({ hosts: [host] }) }
  const team = createLocalTeam({ filename: path.join(root, 'team.json'), hosts: () => [host], emit() {} })
  const work = createWorkItems({ directory: path.join(root, 'cards'), getTeam: team.load, getHosts: () => [host], events() {} })
  const codex = { activeRuns: () => [] }
  const execution = createTeamExecution({ codex, team, workspace, work })
  let uploads = 0
  let installed = false
  const cards = {}
  const approved = {}
  let original
  const approvals = []
  const oldSession = '64c42696-7e73-48a3-8d0a-a95c42be59fb'

  function openBoard() {
    return createRemoteBoard({ root: path.join(root, 'board'), work, plan: execution.planRemoteBoard, apply: execution.applyRemoteBoard,
      async runSsh(alias, _script, args, options) {
        assert.equal(alias, host.alias)
        const operation = args.at(-2)
        if (operation === 'put') {
          uploads++
          installed = true
          const { batch } = JSON.parse(options.input)
          assert.equal(batch.version, 2)
          original = batch.cards[0]
          assert.equal(original.resumeSessionId, oldSession)
          assert.equal(original.resumeDirectory, host.cwd)
          assert.deepEqual(original.acceptanceCriteria.map(({ key }) => key), ['checkinput'])
          for (const card of batch.cards) cards[card.id] = { executionId: card.executionId, status: 'queued' }
          Object.assign(cards.build, { status: 'review', sessionId: oldSession, turnId: 'reviewed-turn',
            output: '## Result for review\n\nI checked the input.',
            report: { outcome: 'completed', summary: 'Internal acceptance note', deliverables: [],
              checks: [{ criterion: 'Check input', criterionId: original.acceptanceCriteria[0].id, passed: true,
                evidence: 'Verified input', evidenceRef: 'README.md:10' }] } })
          Object.assign(cards.verify, { waitingFor: ['build'], waitingReason: 'review' })
        } else if (operation === 'approve') {
          const [receipt] = JSON.parse(options.input)
          approvals.push(receipt)
          approved[receipt.id] = receipt.executionId
          Object.assign(cards.verify, { status: 'done', sessionId: 'verification-thread', turnId: 'verification-turn',
            output: 'Checked approved result.', waitingFor: undefined, waitingReason: undefined })
          throw new Error('SSH disconnected after the approval was saved')
        } else assert.equal(operation, 'status')
        return JSON.stringify({ installed, cards, approved })
      },
    })
  }

  let board = openBoard()
  context.after(() => { board.shutdown(); work.shutdown(); team.shutdown(); fs.rmSync(root, { recursive: true, force: true }) })
  work.save({ id: 'build', workspaceId: 'personal', title: 'Review an existing result', hostId: host.id,
    directory: host.cwd, status: 'queued', acceptance: '- Check input', sourceSessionId: oldSession, sourceHostId: host.id, reuseSourceSession: true })
  work.save({ id: 'verify', workspaceId: 'personal', title: 'Use the approved result', status: 'queued', hostId: host.id, dependencies: ['build'] })
  await board.send({ workspaceId: 'personal', ids: ['verify', 'build'] })
  assert.equal(work.get('build').status, 'review')
  assert.match(work.get('build').summary, /^## Result for review/)
  assert.equal(work.get('build').attempts[0].report.checks[0].evidenceRef, 'README.md:10')
  assert.equal(work.get('verify').status, 'queued')
  assert.match(work.get('verify').queueReason, /等待前置任务验收/)
  assert.equal(board.list('personal')[0].cards[1].waitingReason, 'review')
  assert.ok(board.ownsHost(host.id))
  assert.ok(board.ownsHost('same-ssh-profile', 'SSH-FIXTURE'))

  board.shutdown()
  board = openBoard()
  const reviewed = work.get('build')
  work.save({ id: reviewed.id, status: 'done', runId: 'other-run',
    attempts: [...reviewed.attempts, { ...reviewed.attempts[0], id: 'other-run', turnId: 'unrelated-turn' }] }, true)
  board.schedule()
  await new Promise(resolve => setImmediate(resolve))
  // The existing thread alone is insufficient: the reviewed execution must match.
  work.save({ id: reviewed.id, runId: undefined, attempts: reviewed.attempts.map(attempt => ({ ...attempt, turnId: 'unrelated-turn' })) }, true)
  board.schedule()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(approvals, [])

  work.save({ id: reviewed.id, attempts: reviewed.attempts }, true)
  board.schedule()
  await new Promise(resolve => setImmediate(resolve))
  board.schedule()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(approvals, [{ id: 'build', executionId: original.executionId, sessionId: oldSession, turnId: 'reviewed-turn' }])
  assert.equal(uploads, 1)
  assert.equal(work.get('verify').status, 'done')
  assert.equal(work.get('verify').attempts[0].turnId, 'verification-turn')
  assert.equal(work.get('verify').attempts[0].hostId, host.id)
  assert.equal(board.list('personal')[0].status, 'complete')
  assert.equal(board.ownsHost(host.id), false)
  board.schedule()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(approvals.length, 1)
})

test('Linux runner persists the review gate without blocking independent cards and resumes the matched Codex turn', { skip: process.platform === 'win32' }, (context) => {
  const python = spawnSync('python3', ['--version'])
  if (python.error?.code === 'ENOENT') return context.skip('Python 3 is not installed')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-ssh-python-'))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const script = String.raw`
import json
from pathlib import Path
import sys
from types import ModuleType

module_dir = Path(sys.argv[1])
root = Path(sys.argv[2])
Path.home = classmethod(lambda cls: root)
support = ModuleType('scheduler_support')
sys.modules[support.__name__] = support
exec(compile((module_dir / 'remote-scheduler.py').read_text(), 'remote-scheduler.py', 'exec'), support.__dict__)
runner = ModuleType('remote_board')
exec(compile((module_dir / 'remote-board.py').read_text(), 'remote-board.py', 'exec'), runner.__dict__)
runner.verify_background = lambda: None
runner.locate_codex = lambda: ('fixture-codex', '/fixture')
system_calls = []
runner.systemctl = lambda *args, **kwargs: system_calls.append(args)
session = '64c42696-7e73-48a3-8d0a-a95c42be59fb'

def card(id, dependencies=()):
    return dict(id=id, title=id, directory=str(root), dependencies=list(dependencies), executionId=id + '-run')

executions = []
real_execute = runner.execute_card
def execute(_batch, item, prereqs, _state, execution_found, cancel_requested=None):
    executions.append(item['id'])
    execution_found(sessionId=session, turnId=item['id'] + '-turn')
    if item['id'] == 'stop-me':
        board.cancel_card(dict(id=item['id'], executionId=item['executionId']))
        assert cancel_requested()
        return dict(status='canceled')
    if item['id'] == 'reviewed':
        return dict(status='review', output='Awaiting signoff')
    if prereqs:
        assert prereqs[0][1]['output'] == 'Awaiting signoff'
    return dict(status='done')
runner.execute_card = execute

board = runner.BoardRun('a' * 32)
cards = [card('reviewed'), card('dependent', ['reviewed']), card('later', ['dependent']), card('independent')]
board.put({'version': 2, 'cards': cards}, '', '')
board.run()
state = board.status()['cards']
assert executions == ['reviewed', 'independent'], executions
assert state['dependent']['status'] == 'queued' and state['dependent']['waitingReason'] == 'review'
assert state['later']['waitingReason'] == 'dependency'
assert ('disable', '--now', board.timer) not in system_calls
try:
    board.approve([dict(id='reviewed', executionId='reviewed-run', sessionId=session, turnId='wrong-turn')])
except ValueError:
    pass
else:
    raise AssertionError('Accepted an approval for a different turn')
board = runner.BoardRun('a' * 32)
board.run()
assert executions == ['reviewed', 'independent']
receipt = dict(id='reviewed', executionId='reviewed-run', sessionId=session, turnId='reviewed-turn')
board.approve([receipt])
board.approve([receipt])
board.run()
assert executions == ['reviewed', 'independent', 'dependent', 'later']
assert board.status()['cards']['dependent']['status'] == 'done'
assert ('disable', '--now', board.timer) in system_calls

legacy = runner.BoardRun('b' * 32)
legacy.put({'cards': cards}, '', '')
legacy_file = legacy.directory / 'batch.json'
legacy_config = support.read_json(legacy_file, {})
legacy_config.pop('version')
support.write_json(legacy_file, legacy_config)
legacy.run()
assert legacy.status()['cards']['dependent']['status'] == 'blocked'

board = runner.BoardRun('c' * 32)
board.put({'version': 2, 'cards': [card('stop-me'), card('next'), card('prerequisite', ['stop-me'])]}, '', '')
try:
    board.cancel_card(dict(id='next', executionId='another-run'))
except ValueError:
    pass
else:
    raise AssertionError('Canceled a different execution')
board.run()
stopped = board.status()['cards']
assert stopped['stop-me']['status'] == 'canceled'
assert stopped['next']['status'] == 'done'
assert stopped['prerequisite']['status'] == 'blocked'

criterion = dict(id='acceptance-fixture', key='checkinput')
check = dict(criterion='Check input', evidence='Matching content', passed=True)
rule = dict(acceptance='- Check input', requiredCheckKeys=['checkinput'], acceptanceCriteria=[criterion])
assert not runner.covers_acceptance(rule, [dict(check, criterion='Check other data')])
assert not runner.covers_acceptance(rule, [dict(check, criterionId=None)])
assert not runner.covers_acceptance(rule, [dict(check, criterionId=criterion['id'])])
assert runner.covers_acceptance(rule, [check])
assert runner.covers_acceptance(rule, [dict(check, criterionId=criterion['id'], evidenceRef='result.json')])

home = root / '.codex'
directory = home / 'sessions' / '2026' / '01' / '01'
directory.mkdir(parents=True)
rollout = directory / ('rollout-saved-' + session + '.jsonl')
def log_event(kind, **payload):
    with rollout.open('a') as output:
        output.write(json.dumps(dict(type=kind, payload=payload)) + '\n')
log_event('turn_context', turn_id='old-turn')
log_event('event_msg', type='user_message', message='Fixture prompt')

class Codex:
    def __init__(self, argv, cwd, env, stdin, **_options):
        assert argv[:4] == ['fixture-codex', 'exec', '--dangerously-bypass-approvals-and-sandbox', 'resume']
        assert argv[-3:] == ['--', session, '-']
        assert cwd == root
        log_event('turn_context', turn_id='exact-new-turn')
        log_event('event_msg', type='user_message', message=stdin.read())
        log_event('turn_context', turn_id='unrelated-turn')
        log_event('event_msg', type='user_message', message='Different prompt')
        self.stdout = map(json.dumps, [dict(type='thread.started', thread_id=session), dict(type='turn.started'),
            dict(type='item.completed', item=dict(type='agent_message', text='Done.')), dict(type='turn.completed')])
    def __enter__(self):
        return self
    def __exit__(self, *_args):
        return False
    def wait(self):
        return 0

runner.subprocess.Popen = Codex
observed = {}
result = real_execute(dict(codex='fixture-codex', path='/fixture', codexHome=str(home)),
    dict(card('continued'), resumeSessionId=session, resumeDirectory=str(root), instructions='', prompt='Fixture prompt'),
    [], {}, lambda **fields: observed.update(fields))
assert observed['sessionId'] == session
assert result['turnId'] == 'exact-new-turn', result
assert result['status'] == 'done'

schema = dict(type='object', properties={'outcome': {'type': 'string'}})
modern_criterion = dict(id='acceptance-0123456789abcdef', key='checkinput')
modern_report = dict(outcome='completed', summary='Checked the input.', deliverables=[],
    checks=[dict(check, criterionId=modern_criterion['id'], evidenceRef='README.md:10')])
markdown = '# Completed\n\n- Checked the input.'
calls = []
reply = markdown
side_report = modern_report
report_destination = None
channel = 'file'
class MarkdownCodex:
    def __init__(self, argv, cwd, env, stdin, **_options):
        global report_destination
        prompt = stdin.read()
        assert argv[:2] == ['fixture-codex', 'exec']
        assert cwd == root
        calls.append(argv)
        assert argv[2] == '--dangerously-bypass-approvals-and-sandbox'
        if channel == 'schema':
            assert '--output-schema' in argv
            assert 'task-report.json' not in prompt
        elif channel == 'file':
            assert '--output-schema' not in argv
            report_destination = Path(prompt.split('将验收回执写入 ')[1].split('。')[0])
            assert report_destination.parent.joinpath('schema.json').is_file()
            if side_report is not None:
                report_destination.write_text(json.dumps(side_report))
        else:
            assert '--output-schema' not in argv
            assert prompt == 'Check input', prompt
        self.stdout = map(json.dumps, [dict(type='thread.started', thread_id=session),
            dict(type='turn.started', turn_id='markdown-turn'),
            dict(type='item.completed', item=dict(type='command_execution', aggregated_output='Intermediate tool output')),
            dict(type='item.completed', item=dict(type='agent_message', text=reply)),
            dict(type='turn.completed', turn_id='markdown-turn')])
    def __enter__(self):
        return self
    def __exit__(self, *_args):
        return False
    def wait(self):
        return 0

runner.subprocess.Popen = MarkdownCodex
report_card = dict(card('markdown'), instructions='', prompt='Check input', schema=schema,
    acceptance='Check input', acceptanceCriteria=[modern_criterion])
def invoke(card):
    return real_execute(dict(codex='fixture-codex', path='/fixture', codexHome=str(home)),
        card, [], {}, lambda **fields: None)
result = invoke(dict(report_card, reportChannel='file'))
assert result['status'] == 'done' and result['output'] == markdown and result['report'] == modern_report, result
assert not report_destination.exists(), report_destination

side_report = dict(modern_report, checks=[dict(modern_report['checks'][0], evidenceRef=None)])
result = invoke(dict(report_card, reportChannel='file'))
assert result['status'] == 'review' and result['output'] == markdown and result['report'] == side_report

side_report = None
reply = json.dumps(modern_report)
result = invoke(dict(report_card, reportChannel='file'))
assert result['status'] == 'review' and 'report' not in result

channel = 'schema'
result = invoke(report_card)
assert result['status'] == 'done' and result['output'] == modern_report['summary'] and result['report'] == modern_report

result = invoke(dict(report_card, readOnly=True))
assert result['status'] == 'done' and result['output'] == modern_report['summary'] and result['report'] == modern_report
assert 'resume' not in calls[-1]
result = invoke(dict(report_card, readOnly=True, resumeSessionId=session, resumeDirectory=str(root)))
assert calls[-1][3] == 'resume' and calls[-1][-3:] == ['--', session, '-']
assert result['status'] == 'done' and result['output'] == modern_report['summary'] and result['report'] == modern_report

reply = 'Invalid receipt'
result = invoke(dict(report_card, readOnly=True))
assert result['status'] == 'review' and result['output'] == '' and 'report' not in result

channel = 'none'
result = invoke(dict(card('plain'), instructions='', prompt='Check input', reportChannel='file'))
assert result['status'] == 'done' and result['output'] == reply
`
  const result = spawnSync('python3', ['-c', script, __dirname, root], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
})
