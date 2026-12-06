import assert from 'node:assert/strict'
import test from 'node:test'
import { buildTurnTimeline, type TurnMessage } from './turnTimeline.ts'

test('turns keep the user and final reply visible while their process gets one live-to-completed disclosure', () => {
  const messages: TurnMessage[] = [
    { id: 'prompt', role: 'user', turnId: 'turn' },
    { id: 'progress', role: 'assistant', phase: 'commentary', turnId: 'turn' },
    { id: 'command', role: 'activity', turnId: 'turn' },
    { id: 'reply', role: 'assistant', phase: 'final_answer', turnId: 'turn', streaming: true },
  ]
  const live = buildTurnTimeline(messages.slice(0, 3), {
    activeTurnId: 'turn', turnTimes: new Map([['turn', { startedAt: 1_000 }]]),
  })
  const finished = buildTurnTimeline(messages, {
    activeTurnId: 'turn', terminalTurnIds: new Set(['turn']),
    turnTimes: new Map([['turn', { startedAt: 1_000, completedAt: 310_000, durationMs: 315_000 }]]),
  })
  assert.deepEqual(finished.map(row => row.kind), ['message', 'process', 'message'])
  const liveProcess = live[1]
  const process = finished[1]
  const reply = finished[2]
  assert.ok(process?.kind === 'process' && liveProcess?.kind === 'process' && reply?.kind === 'message')
  assert.equal(liveProcess.active, true)
  assert.equal(liveProcess.startedAt, 1_000)
  assert.equal(liveProcess.id, process.id)
  assert.equal(process.active, false)
  assert.equal(process.durationSeconds, 315)
  assert.deepEqual(process.messages.map(item => item.id), ['progress', 'command'])
  assert.equal(reply.message.id, 'reply')
  assert.equal(reply.turn?.hasProcess, true)
})

test('a paged turn retains its disclosure identity when the opening prompt and process history arrive', () => {
  const messages: TurnMessage[] = [
    { id: 'prompt', role: 'user', turnId: 'turn', startedAt: 1_000 },
    { id: 'old-step', role: 'activity', turnId: 'turn' },
    { id: 'new-step', role: 'activity', turnId: 'turn' },
    { id: 'reply', role: 'assistant', phase: 'final_answer', turnId: 'turn', completedAt: 9_000 },
  ]
  const [partial] = buildTurnTimeline(messages.slice(2))
  const [, full] = buildTurnTimeline(messages)
  assert.ok(partial?.kind === 'process' && full?.kind === 'process')
  assert.equal(partial.id, full.id)
  assert.equal(partial.durationSeconds, undefined)
  assert.equal(full.durationSeconds, 8)
})

test('steering and multiple replies stay in transcript order, with a single duration for their shared turn', () => {
  const messages: TurnMessage[] = [
    { id: 'prompt', role: 'user', turnId: 'turn', turnStartedAt: 1_000 },
    { id: 'activity1', role: 'activity', turnId: 'turn' },
    { id: 'steer', role: 'user' },
    { id: 'activity2', role: 'activity', turnId: 'turn' },
    { id: 'reply1', role: 'assistant', turnId: 'turn' },
    { id: 'reply2', role: 'assistant', turnId: 'turn', turnCompletedAt: 6_000 },
  ]
  const rows = buildTurnTimeline(messages)
  assert.deepEqual(rows.flatMap(row => row.kind === 'process' ? row.messages : [row.message]), messages)
  assert.deepEqual(rows.flatMap(row => row.kind === 'process' ? [row.durationSeconds] : []), [undefined, 5])
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length)
})

test('late activity belongs above its final reply and stays inside the same steering segment', () => {
  const messages: TurnMessage[] = [
    { id: 'prompt', role: 'user', turnId: 'turn' },
    { id: 'command', role: 'activity', turnId: 'turn' },
    { id: 'reply', role: 'assistant', phase: 'final_answer', turnId: 'turn' },
    { id: 'late-progress', role: 'assistant', phase: 'commentary', turnId: 'turn' },
    { id: 'steer', role: 'user', turnId: 'turn' },
    { id: 'steered-reply', role: 'assistant', phase: 'final_answer', turnId: 'turn' },
    { id: 'steered-late-command', role: 'activity', turnId: 'turn', turnDurationMs: 315_000 },
  ]
  const rows = buildTurnTimeline(messages)
  assert.deepEqual(rows.map(row => row.kind === 'process' ? row.messages.map(message => message.id) : row.id), [
    'prompt', ['command', 'late-progress'], 'reply', 'steer', ['steered-late-command'], 'steered-reply',
  ])
  const steered = rows[4]
  assert.ok(steered?.kind === 'process')
  assert.equal(steered.durationSeconds, 315)
})

test('timestamps on legacy messages support duration without folding replies or inheriting the wrong turn', () => {
  const rows = buildTurnTimeline([
    { id: 'prompt', role: 'user', startedAt: 1_000 },
    { id: 'reply', role: 'assistant', completedAt: 4_000 },
    { id: 'prompt2', role: 'user', startedAt: 20_000 },
    { id: 'work', role: 'activity', turnId: 'native' },
  ], { running: true })
  const reply = rows[1]
  const live = rows[3]
  assert.ok(reply?.kind === 'message' && live?.kind === 'process')
  assert.equal(reply.turn?.durationSeconds, 3)
  assert.equal(reply.turn?.hasProcess, false)
  assert.equal(live.active, true)
  assert.equal(live.startedAt, 20_000)
})

test('failed or interrupted turns close from a terminal signal even if no final reply arrives', () => {
  const rows = buildTurnTimeline([
    { id: 'work', role: 'activity', turnId: 'interrupted' },
  ], { activeTurnId: 'interrupted', terminalTurnIds: new Set(['interrupted']) })
  const [process] = rows
  assert.ok(process?.kind === 'process')
  assert.equal(process.active, false)
  assert.equal(process.durationSeconds, undefined)
})
