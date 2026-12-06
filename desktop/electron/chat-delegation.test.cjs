const test = require('node:test')
const assert = require('node:assert/strict')
const { createChatDelegation } = require('./chat-delegation.cjs')

test('chat delegation uses the originating host and project at the matching native turn', async () => {
  const hosts = [{ id: 'remote', alias: 'render', cwd: '/projects' }]
  const projects = [
    { id: 'shared', workspaceId: 'work', hostId: 'remote', directory: '/projects' },
    { id: 'rendering', workspaceId: 'work', hostId: 'remote', directory: '/projects/rendering' },
    { id: 'other', workspaceId: 'other', hostId: 'remote', directory: '/projects/rendering/assets' },
  ]
  const scopes = []
  const requests = []
  const events = []
  const delegation = createChatDelegation({
    options: { host: 'render', workContext: { workspaceId: 'work' }, cwd: '/projects/rendering' },
    team: { load: () => ({ workspaces: [{ id: 'work' }, { id: 'other' }], agents: [], projects }) },
    workspace: { load: () => ({ hosts }) },
    execution: {
      delegationRoster(scope) { scopes.push(scope); return [{ id: 'artist', name: '图像复核' }] },
      async delegateFromChat(request) {
        requests.push(request)
        return { title: '复核工作', items: [{ id: 'review', number: 9, title: '核对图像', status: 'queued', assignee: { id: 'artist' } }] }
      },
    },
    publish: (event) => events.push(event),
  })
  assert.ok(delegation.instructions.length < 120)
  assert.equal(scopes.length, 0, 'ordinary turns do not look up a roster')
  assert.doesNotMatch(delegation.instructions, /artist|Markdown/)
  assert.doesNotMatch(JSON.stringify(delegation.schema), /submit_report/)
  const input = { plan: { title: '复核工作' }, dispatch: true }
  const turn = { host: 'render', sessionId: 'chat', turnId: 'turn-1', cwd: '/projects/rendering/assets' }
  assert.deepEqual((await delegation.handle({ action: 'people' }, turn)).people.map(({ id }) => id), ['artist'])
  assert.equal(scopes[0].projectId, 'rendering')
  await assert.rejects(delegation.handle(input, { ...turn, host: 'different' }), /无法确认/)
  await assert.rejects(delegation.handle(input, { ...turn, turnId: undefined }), /无法确认/)
  await assert.rejects(delegation.handle({ action: 'submit_report', report: {} }, turn), /没有待提交/)
  assert.equal(requests.length, 0)
  const first = await delegation.handle(input, turn)
  await delegation.handle(input, { ...turn, callId: 'different-call' })
  assert.equal(first.items[0].id, 'review')
  assert.equal(requests[0].projectId, 'rendering')
  assert.equal(requests[0].directory, '/projects/rendering/assets')
  assert.equal(requests[0].hostId, 'remote')
  assert.equal(requests[0].sourceSessionId, 'chat')
  assert.equal(requests[0].sourceTurnId, 'turn-1')
  assert.equal(requests[0].requestId, requests[1].requestId)
  assert.equal(events[0].type, 'workDelegated')
})
