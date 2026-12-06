'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const test = require('node:test')
const { buildSync } = require('esbuild')

const [{ text: source }] = buildSync({
  stdin: { contents: "export * from './workInboxRecords'; export { currentExecutionChat } from './collaborationLinks'",
    resolveDir: path.join(__dirname, '../src') },
  bundle: true, write: false, platform: 'node', format: 'esm',
}).outputFiles
const records = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))

const firstTransition = { id: 'first-review', kind: 'status', at: 10, toStatus: 'review' }
const currentTransition = { id: 'second-review', kind: 'status', at: 20, toStatus: 'review' }
const item = {
  id: 'card', workspaceId: 'personal', title: 'Review the result', status: 'review', updatedAt: 25,
  hostId: 'ssh', sessionHostId: 'ssh', sessionId: 'new-thread', runId: 'new-run',
  events: [firstTransition, currentTransition],
  attempts: [
    { id: 'old-run', hostId: 'ssh', sessionId: 'old-thread', agentId: 'first-agent' },
    { id: 'new-run', hostId: 'ssh', sessionId: 'new-thread' },
  ],
}

const incomingFor = (recordsFrom, ...items) => recordsFrom({ workspaceId: 'personal', items, approvalRunIds: new Set() })

test('legacy review entries with different destinations converge on the same task and keep the latest review state', async () => {
  const { mergeRecords, recordsFrom } = await records
  const legacy = [
    { id: 'review:first-review', kind: 'review', at: 10, title: item.title, target: { type: 'work', id: item.id } },
    { id: 'review:second-review', kind: 'review', at: 20, title: item.title, target: { type: 'chat', id: 'new-thread', hostId: 'ssh', workId: item.id },
      read: true, snoozedUntil: 50 },
  ]
  const pending = incomingFor(recordsFrom, item)
  const merged = mergeRecords(legacy, pending)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].id, 'review:card')
  assert.deepEqual(merged[0].target, { type: 'review', id: item.id })
  assert.equal(merged[0].read, true)
  assert.equal(merged[0].snoozedUntil, 50)
  assert.equal(merged[0].reviewOccurrence, 'review:second-review')
  assert.deepEqual(mergeRecords(merged, pending), merged)
  assert.deepEqual(mergeRecords(legacy, [])[0].target, merged[0].target)
})

test('a new review reopens the same inbox row without merging another card of the same name', async () => {
  const { mergeRecords, recordsFrom } = await records
  const [previous] = incomingFor(recordsFrom, item)
  const next = { id: 'third-review', kind: 'status', at: 30, toStatus: 'review' }
  const newer = { ...item, events: [...item.events, next], updatedAt: 30 }
  const sameTitle = { ...item, id: 'another-card', events: [], runId: undefined }
  const merged = mergeRecords([{ ...previous, archived: true, read: true }], incomingFor(recordsFrom, newer, sameTitle))
  assert.deepEqual(merged.map(({ id }) => id), ['review:card', 'review:another-card'])
  assert.equal(merged[0].at, 30)
  assert.equal(merged[0].archived, undefined)
  assert.equal(merged[0].read, undefined)
})

test('a review opens the confirmed current execution, with no historical-chat fallback when it is detached', async () => {
  const { currentExecutionChat } = await records
  assert.deepEqual(currentExecutionChat(item), { id: 'new-thread', hostId: 'ssh', directory: '' })
  assert.deepEqual(currentExecutionChat({ ...item, sessionId: undefined }), { id: 'new-thread', hostId: 'ssh', directory: '' })
  assert.equal(currentExecutionChat({ ...item, sessionId: undefined, runId: 'unattached-run' }), undefined)
})
