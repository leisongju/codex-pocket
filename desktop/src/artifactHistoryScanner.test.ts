import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createArtifactHistoryScanner } from './artifactHistoryScanner.ts'

const scope = { id: 'history', cacheHost: 'local', cwd: '/project' }

test('attachment scans reuse verified older pages across reopened chats and shifted cursors', async () => {
  const calls: string[] = []
  const pages = {
    first: { ids: ['a', 'b'], nextCursor: 'older', ready: true },
    older: { ids: ['c', 'd'], nextCursor: 'last', ready: true },
    last: { ids: ['e'], ready: true },
    shifted: { ids: ['n', 'a'], nextCursor: 'older', ready: true },
  }
  const scanner = createArtifactHistoryScanner(async (_scope, cursor) => {
    calls.push(cursor)
    return pages[cursor as keyof typeof pages]
  })
  async function scan(cursor: string) {
    const close = scanner.start(scope, cursor)
    await setImmediate()
    close()
  }
  await scan('first')
  await scan('first')
  await scan('shifted')
  assert.deepEqual(calls, ['first', 'older', 'last', 'first', 'shifted'])

  scanner.clear({ host: 'unrelated' })
  await scan('shifted')
  assert.equal(calls.length, 6)

  scanner.clear({ host: 'local', id: scope.id })
  await scan('shifted')
  assert.deepEqual(calls.slice(-3), ['shifted', 'older', 'last'])
})

test('failed pages retry without walking a successfully prefetched tail', async () => {
  const calls: string[] = []
  let online = false
  const scanner = createArtifactHistoryScanner(async (_scope, cursor) => {
    calls.push(cursor)
    if (cursor === 'missing') return { ids: ['a'], nextCursor: 'cached', ready: online }
    if (cursor === 'cached') return { ids: ['b'], nextCursor: 'last', ready: true }
    return { ids: ['c'], ready: true }
  })
  async function scan() {
    const close = scanner.start(scope, 'missing')
    await setImmediate()
    close()
  }
  await scan()
  online = true
  await scan()
  await scan()
  assert.deepEqual(calls, ['missing', 'cached', 'last', 'missing', 'cached', 'missing'])
})

test('overlapping readers share a scan and clearing cancels it before the next page', async () => {
  const requests: string[] = []
  let deliver!: () => void
  let continued = true
  const waiting = new Promise<void>(resolve => { deliver = resolve })
  const scanner = createArtifactHistoryScanner(async (_scope, cursor, shouldContinue) => {
    requests.push(cursor)
    await waiting
    continued = shouldContinue()
    return { ids: ['a'], nextCursor: 'second', ready: true }
  })
  const closeFirst = scanner.start(scope, 'first')
  const closeSecond = scanner.start(scope, 'first')
  closeFirst()
  scanner.clear({ host: 'local' })
  deliver()
  await setImmediate()
  closeSecond()
  assert.equal(continued, false)
  assert.deepEqual(requests, ['first'])
})
