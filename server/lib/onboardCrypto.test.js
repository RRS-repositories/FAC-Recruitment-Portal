import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decryptField,
  encryptField,
  onboardKeyProblem,
  onboardKeyReady,
} from './onboardCrypto.js';

/**
 * Encryption for onboarding data.
 *
 * The property this module exists for is the one in the first test: without a
 * key it REFUSES rather than falling back. Everything else is round-tripping
 * and the failure modes that must not be mistaken for an empty field.
 */

const KEY = { ONBOARD_ENCRYPTION_KEY: 'a-long-enough-test-passphrase-for-onboarding' };
const OTHER_KEY = { ONBOARD_ENCRYPTION_KEY: 'a-different-long-enough-test-passphrase-xyz' };

// ── The refusal ─────────────────────────────────────────────────────────────

test('with no key, nothing is encrypted and nothing is written in the clear', () => {
  for (const env of [{}, { ONBOARD_ENCRYPTION_KEY: '' }, { ONBOARD_ENCRYPTION_KEY: '   ' }]) {
    assert.equal(onboardKeyReady(env), false);
    assert.throws(() => encryptField('12345678', env), /ONBOARD_ENCRYPTION_KEY/);
    // Not a null return, not a plaintext passthrough: a throw, so a caller
    // cannot accidentally store the value unprotected.
    assert.throws(() => decryptField('v1.a.b.c', env), /ONBOARD_ENCRYPTION_KEY/);
  }
});

test('a short passphrase is refused rather than hashed into a weak key', () => {
  const env = { ONBOARD_ENCRYPTION_KEY: 'too-short' };
  assert.equal(onboardKeyReady(env), false);
  assert.match(onboardKeyProblem(env), /at least 24 characters/);
  assert.throws(() => encryptField('x', env));
});

test('the problem is reported in words a manager can act on', () => {
  assert.match(onboardKeyProblem({}), /is not set/);
  assert.equal(onboardKeyProblem(KEY), null, 'no problem when the key is usable');
  assert.equal(onboardKeyReady(KEY), true);
});

// ── Fields ──────────────────────────────────────────────────────────────────

test('a field round-trips', () => {
  for (const value of ['12345678', '0000', 'Thandi Nkosi', 'GB29 NWBK 6016 1331 9268 19', '汉字 test']) {
    assert.equal(decryptField(encryptField(value, KEY), KEY), value);
  }
});

test('ciphertext does not contain the plaintext, and differs every time', () => {
  const a = encryptField('12345678', KEY);
  const b = encryptField('12345678', KEY);
  assert.doesNotMatch(a, /12345678/);
  // A fresh IV per call, so two identical account numbers do not produce
  // identical columns — which would otherwise say "these two are the same"
  // to anybody reading the table.
  assert.notEqual(a, b);
  assert.equal(decryptField(a, KEY), decryptField(b, KEY));
});

test('an empty or absent field is null, not encrypted emptiness', () => {
  // "They gave us no branch code" and "here is an encrypted empty string" are
  // different facts and only the first is true.
  for (const value of [null, undefined, '']) {
    assert.equal(encryptField(value, KEY), null);
  }
  assert.equal(decryptField(null, KEY), null);
  assert.equal(decryptField('', KEY), null);
});

test('the stored format is versioned, so a later key change can read it', () => {
  const stored = encryptField('12345678', KEY);
  assert.match(stored, /^v1\./);
  assert.equal(stored.split('.').length, 4);
});

// ── The failure modes that must not look like an empty field ────────────────

test('a tampered value throws rather than returning plausible rubbish', () => {
  const stored = encryptField('12345678', KEY);
  const parts = stored.split('.');
  // Flip a character in the ciphertext. GCM authenticates, so this must fail
  // rather than decrypt to something.
  const body = Buffer.from(parts[3], 'base64url');
  body[0] ^= 0xff;
  parts[3] = body.toString('base64url');
  assert.throws(() => decryptField(parts.join('.'), KEY));
});

test('the wrong key throws — it does not read as blank', () => {
  const stored = encryptField('12345678', KEY);
  assert.throws(() => decryptField(stored, OTHER_KEY));
});

test('a value that is not in the format throws with a code', () => {
  for (const bad of ['plaintext', 'v2.a.b.c', 'v1.only.three']) {
    assert.throws(() => decryptField(bad, KEY), (error) => error.code === 'ONBOARD_FORMAT');
  }
});

/*
 * Masking was removed on 2 Dec 2026: the manager portal shows the full, correct
 * details, because a manager setting up a salary payment needs all of it. The
 * protection is that the pipeline LIST does not carry bank details at all, so
 * only one candidate's details are ever in one response.
 */
