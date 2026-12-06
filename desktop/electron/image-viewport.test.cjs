'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('a fitted portrait can move horizontally and vertically without changing its scale', async () => {
  const { defaultImageView, imageGeometry } = await import('./image-viewport.js');
  const centered = imageGeometry(4000, 6000, 900, 700, defaultImageView);
  const panned = imageGeometry(4000, 6000, 900, 700, { ...defaultImageView, x: .7, y: .6 });

  assert.equal(centered.top, 10);
  assert.equal(panned.scale, centered.scale);
  assert.ok(panned.left < centered.left - 50);
  assert.ok(panned.top < centered.top - 50);
});

test('extreme pans keep small pictures visible and preserve the edges of large pictures', async () => {
  const { defaultImageView, imageGeometry } = await import('./image-viewport.js');
  const view = { ...defaultImageView, mode: 'actual', x: -1000, y: 1000 };
  const small = imageGeometry(100, 60, 900, 700, view);
  const large = imageGeometry(2700, 2100, 900, 700, view);

  assert.equal(small.left, 800);
  assert.equal(small.top, 0);
  assert.ok(Math.abs(large.left) < .001);
  assert.ok(Math.abs(large.top + large.displayHeight - 700) < .001);
});
