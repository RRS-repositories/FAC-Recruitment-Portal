import test from 'node:test';
import assert from 'node:assert/strict';

import { blankPng, dataUrl, encodePng, signaturePng } from './fixtures/png.js';
import {
  SIGNATURE_MAX_BYTES,
  SignatureError,
  decodePng,
  parseSignatureDataUrl,
  signaturePresence,
} from './signature.js';

// ── The CRM's input rule ────────────────────────────────────────────────────

test('a PNG data URL is accepted and hashed', () => {
  const png = signaturePng();
  const { png: out, sha256 } = parseSignatureDataUrl(dataUrl(png));
  assert.ok(out.equals(png));
  assert.match(sha256, /^[0-9a-f]{64}$/);
});

test('anything that is not a PNG data URL is refused', () => {
  const bad = [
    undefined,
    '',
    'data:image/jpeg;base64,/9j/4AAQ',
    'data:image/png,rawtext',
    `data:image/png;base64,${Buffer.alloc(200, 1).toString('base64')}`, // right size, wrong magic
    'data:image/png;base64,not*base64!',
    `data:image/png;base64,${Buffer.alloc(20).toString('base64')}`, // too small
  ];
  for (const value of bad) assert.throws(() => parseSignatureDataUrl(value), SignatureError, String(value).slice(0, 30));
});

test('an oversized image is refused before it is decoded', () => {
  const huge = `data:image/png;base64,${'A'.repeat(Math.ceil((SIGNATURE_MAX_BYTES * 4) / 3) + 100)}`;
  assert.throws(() => parseSignatureDataUrl(huge), (e) => e.code === 'too_large');
});

// ── Decoding ────────────────────────────────────────────────────────────────

for (const filter of [0, 1, 2, 3, 4]) {
  test(`the decoder undoes PNG filter ${filter} exactly`, () => {
    const pixel = (x, y) => [(x * 7 + y) & 255, (x * 3) & 255, (y * 5) & 255, (x + y) & 255];
    const img = decodePng(encodePng(23, 11, pixel, { filter }));
    assert.equal(img.width, 23);
    for (let y = 0; y < 11; y++) {
      for (let x = 0; x < 23; x++) {
        const at = (y * 23 + x) * 4;
        assert.deepEqual([...img.pixels.subarray(at, at + 4)], pixel(x, y), `pixel ${x},${y}`);
      }
    }
  });
}

test('a decompression bomb is refused by its declared size', () => {
  const png = blankPng(10, 10);
  png.writeUInt32BE(5000, 16); // claim 5000×10 while carrying 10×10
  assert.ok(decodePng(png).unsupported);
});

// ── The presence gate (the CRM's thresholds) ────────────────────────────────

test('a drawn signature is usable', () => {
  const v = signaturePresence(signaturePng());
  assert.equal(v.usable, true);
  assert.equal(v.undetermined, false);
  assert.equal(v.reason, 'ink_present');
});

test('a blank pad is refused, transparent or white', () => {
  assert.equal(signaturePresence(blankPng()).reason, 'blank');
  assert.equal(signaturePresence(blankPng(600, 180, [255, 255, 255, 255])).reason, 'blank');
});

test('a single dot is refused as too small', () => {
  const dot = encodePng(600, 180, (x, y) => (x >= 300 && x < 330 && y >= 80 && y < 100 ? [0, 0, 0, 255] : [0, 0, 0, 0]));
  assert.equal(signaturePresence(dot).reason, 'too_small');
});

test('a tiny image is refused', () => {
  assert.equal(signaturePresence(signaturePng({ width: 30, height: 15 })).reason, 'tiny');
});

test('light ink on a transparent pad (a dark-mode phone) still counts', () => {
  assert.equal(signaturePresence(signaturePng({ ink: [245, 245, 245, 255] })).usable, true);
});

test('dark ink on a white pad counts', () => {
  assert.equal(signaturePresence(signaturePng({ background: [255, 255, 255, 255] })).reason, 'ink_present');
});

test('a format it cannot read fails OPEN, and says so', () => {
  const png = signaturePng();
  png[24] = 16; // claim 16-bit depth
  const v = signaturePresence(png);
  assert.equal(v.usable, true);
  assert.equal(v.undetermined, true);
  assert.match(v.reason, /^undecodable:/);
});
