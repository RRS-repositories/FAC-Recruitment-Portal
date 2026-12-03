import test from 'node:test';
import assert from 'node:assert/strict';
import { boundingBox, inkLength, signatureQuality } from './signatureQuality.js';

/** A zig-zag across `w` pixels: a plausible signature. */
const scrawl = (w, x0 = 20, y0 = 60) =>
  [Array.from({ length: 12 }, (_, i) => ({ x: x0 + (i * w) / 11, y: y0 + (i % 2 ? 40 : 0) }))];

test('nothing drawn is "empty", with a message saying where to sign', () => {
  for (const strokes of [[], null, [[]], [[{ x: NaN, y: 1 }]]]) {
    const v = signatureQuality(strokes, 320);
    assert.equal(v.reason, 'empty');
    assert.ok(v.message);
  }
});

test('a tap, a dot and a short dash are "too small"', () => {
  assert.equal(signatureQuality([[{ x: 10, y: 10 }]], 320).reason, 'too-small');
  assert.equal(signatureQuality([[{ x: 10, y: 10 }, { x: 12, y: 11 }]], 320).reason, 'too-small');
  assert.equal(signatureQuality([[{ x: 10, y: 10 }, { x: 10, y: 120 }]], 320).reason, 'too-small', 'a vertical dash');
});

test('a real signature passes on a phone and on a desktop', () => {
  assert.equal(signatureQuality(scrawl(200), 320).ok, true);
  assert.equal(signatureQuality(scrawl(500), 900).ok, true);
});

test('the thresholds scale: what passes on a phone is too small on a wide pad', () => {
  const small = scrawl(70);
  assert.equal(signatureQuality(small, 320).ok, true);
  assert.equal(signatureQuality(small, 1200).ok, false);
});

test('an unmeasured pad falls back to a phone width instead of waving everything through', () => {
  assert.equal(signatureQuality([[{ x: 1, y: 1 }, { x: 3, y: 2 }]], 0).ok, false);
  assert.equal(signatureQuality(scrawl(200), NaN).ok, true);
});

test('helpers measure what they say', () => {
  assert.equal(inkLength([[{ x: 0, y: 0 }, { x: 3, y: 4 }], [{ x: 0, y: 0 }, { x: 0, y: 1 }]]), 6);
  assert.deepEqual(boundingBox([[{ x: 5, y: 2 }, { x: 1, y: 9 }]]), { minX: 1, minY: 2, maxX: 5, maxY: 9, width: 4, height: 7 });
});
