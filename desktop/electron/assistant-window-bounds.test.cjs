'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { assistantWindowBounds } = require('./assistant-window-bounds.cjs')

const primary = { workArea: { x: 0, y: 24, width: 1200, height: 800 } }
const secondary = { workArea: { x: 1200, y: 24, width: 900, height: 600 } }
const parent = { x: 20, y: 50, width: 1100, height: 730 }
const restore = (saved, displays = [primary, secondary], match = primary) => assistantWindowBounds({
  saved, parent, screen: { getAllDisplays: () => displays, getDisplayMatching: () => match },
})

test('assistant placement restores exact bounds on another display or across an accessible seam', () => {
  const across = { x: 900, y: 50, width: 500, height: 550 }
  const other = { x: 1260, y: 80, width: 460, height: 500 }
  assert.deepEqual(restore(across), across)
  assert.deepEqual(restore(other, [primary, secondary], secondary), other)
})

test('assistant placement keeps the bottom and right resize edges visible after a display is removed', () => {
  const saved = { x: 1600, y: 680, width: 768, height: 1000 }
  assert.deepEqual(restore(saved, [primary]), { x: 432, y: 24, width: 768, height: 800 })
  const nearlyVisible = { x: 820, y: 472, width: 430, height: 430 }
  assert.deepEqual(restore(nearlyVisible, [primary]), { x: 770, y: 394, width: 430, height: 430 })
})
