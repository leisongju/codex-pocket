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

test('images can pan past either edge at every size and keep a visible grip', async () => {
  const { defaultImageView, imageGeometry } = await import('./image-viewport.js');
  const viewportWidth = 900;
  const viewportHeight = 700;
  const actual = { ...defaultImageView, mode: 'actual' };
  const cases = [
    { width: 100, height: 60, view: actual },
    { width: 2700, height: 2100, view: actual },
    { width: 4000, height: 6000, view: defaultImageView },
    { width: 12, height: 18, view: { ...actual, rotation: 90 } },
  ];
  for (const { width, height, view } of cases) {
    const lowerRight = imageGeometry(width, height, viewportWidth, viewportHeight, { ...view, x: -1000, y: -1000 });
    const upperLeft = imageGeometry(width, height, viewportWidth, viewportHeight, { ...view, x: 1000, y: 1000 });
    const gripX = Math.min(24, lowerRight.displayWidth / 2);
    const gripY = Math.min(24, lowerRight.displayHeight / 2);

    assert.ok(Math.abs(lowerRight.left + gripX - viewportWidth) < .001);
    assert.ok(Math.abs(lowerRight.top + gripY - viewportHeight) < .001);
    assert.ok(Math.abs(upperLeft.left + upperLeft.displayWidth - gripX) < .001);
    assert.ok(Math.abs(upperLeft.top + upperLeft.displayHeight - gripY) < .001);
  }
});
