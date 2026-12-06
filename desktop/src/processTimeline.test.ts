import assert from 'node:assert/strict'
import test from 'node:test'
import { buildProcessTimeline } from './processTimeline.ts'

test('adjacent structured tool actions condense without reordering or losing original evidence', () => {
  const messages = [
    { id: 'reason', role: 'activity', kind: 'reasoning' },
    {
      id: 'look', role: 'activity', kind: 'commandExecution',
      commandActions: [{ type: 'read' }, { type: 'listFiles' }, { type: 'search' }],
    },
    { id: 'web', role: 'activity', kind: 'webSearch' },
    { id: 'execute', role: 'activity', kind: 'commandExecution', status: 'inProgress', commandActions: [{ type: 'unknown' }] },
    { id: 'edit', role: 'activity', kind: 'fileChange' },
    { id: 'error', role: 'activity', kind: 'error' },
  ]
  const rows = buildProcessTimeline(messages)
  assert.equal(rows.length, 1)
  const group = rows[0]
  assert.ok(group.kind === 'actions')
  assert.equal(group.running, true)
  assert.deepEqual(group.actions, ['read', 'list', 'search', 'command', 'file', 'error'])
  assert.deepEqual(group.messages, messages)
})

test('commentary, plans, inline images and agent updates remain visible between action rows', () => {
  const messages = [
    { id: 'plan', role: 'activity', kind: 'plan' },
    { id: 'one', role: 'activity', kind: 'commandExecution' },
    { id: 'agent', role: 'activity', kind: 'subAgentActivity' },
    { id: 'update', role: 'assistant' },
    { id: 'image', role: 'activity', kind: 'dynamicToolCall', images: ['attachment'] },
    { id: 'two', role: 'activity', kind: 'mcpToolCall' },
  ]
  const rows = buildProcessTimeline(messages)
  assert.deepEqual(rows.map(row => row.kind), ['message', 'actions', 'message', 'message', 'message', 'actions'])
  assert.deepEqual(rows.flatMap(row => row.kind === 'actions' ? row.messages : [row.message]), messages)
})

test('trace-only activity remains drillable without treating reasoning and compaction as actions', () => {
  const messages = [
    { id: 'one', role: 'activity', kind: 'reasoning' },
    { id: 'two', role: 'activity', kind: 'contextCompaction', status: 'running', completedAt: 3_000 },
  ]
  const [row] = buildProcessTimeline(messages)
  assert.ok(row.kind === 'actions')
  assert.deepEqual(row.actions, [])
  assert.deepEqual(row.messages, messages)
  assert.equal(row.running, false)
})
