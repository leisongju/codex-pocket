import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeCatalogPage } from './sessionCatalog.ts'

const page = (ids: string, nextCursor: string | null) => ({
  threads: ids.split('').map(id => ({ id, title: id })), nextCursor,
})

test('loading more does not extend the first page lifetime or duplicate the cursor boundary', () => {
  const head = mergeCatalogPage(undefined, page('abc', 'first'), undefined, 100)
  const more = mergeCatalogPage(head, page('cdef', 'second'), 'first', 60_100)
  assert.deepEqual(more, { ...page('abcdef', 'second'), verifiedAt: 100, paginated: true })
  const cached = mergeCatalogPage(undefined, page('abc', 'first'), undefined)
  assert.equal(mergeCatalogPage(cached, page('def', null), 'first', 60_100).verifiedAt, undefined)
})

test('refresh inserts new and recently active chats in server order while preserving older pages', () => {
  const before = { ...page('abcdef', 'older'), paginated: true }
  const head = page('xea', 'new-first')
  head.threads[1].title = 'updated title'
  const after = mergeCatalogPage(before, head, undefined, 200)
  assert.deepEqual(after.threads.map(item => item.id), [...'xeabcdf'])
  assert.equal(after.threads[1].title, 'updated title')
  assert.equal(after.nextCursor, 'older')
  assert.equal(after.verifiedAt, 200)
  assert.deepEqual(before.threads, page('abcdef', 'older').threads)
})

test('refresh removes missing rows above the boundary and respects the end of a catalog', () => {
  const before = { ...page('abcdef', null), paginated: true }
  const after = mergeCatalogPage(before, page('acd', 'first'), undefined, 300)
  assert.deepEqual(after.threads, page('acdef', null).threads)
  assert.equal(after.nextCursor, null)
  const shortened = mergeCatalogPage(after, page('ac', null), undefined, 400)
  assert.deepEqual(shortened, { ...page('ac', null), verifiedAt: 400 })
})

test('a wholly new first page uses its own cursor so loading more cannot skip unseen threads', () => {
  const before = { ...page('abcdef', 'older'), paginated: true }
  const next = page('xyz', 'new-first')
  assert.deepEqual(mergeCatalogPage(before, next, undefined, 500), { ...next, verifiedAt: 500 })
})
