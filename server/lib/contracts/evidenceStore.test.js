import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  evidenceKey,
  evidenceStoreProblem,
  isEvidenceKey,
  readEvidence,
  signingStamp,
  storeEvidence,
  storeManifest,
  verifyStored,
} from './evidenceStore.js';

/**
 * Against a throwaway root. Each test sets CONTRACT_EVIDENCE_DIR itself,
 * because the store reads it per call.
 */

const sha = (b) => createHash('sha256').update(b).digest('hex');
const PDF = Buffer.from('%PDF-1.7 unsigned');
const isWindows = process.platform === 'win32';

async function freshRoot() {
  const root = await mkdtemp(path.join(tmpdir(), 'fac-contract-evidence-'));
  process.env.CONTRACT_EVIDENCE_DIR = root;
  return root;
}

test.after(() => {
  delete process.env.CONTRACT_EVIDENCE_DIR;
});

// ── Keys ────────────────────────────────────────────────────────────────────

test('keys: numeric ids only, signing files only inside a stamped folder', () => {
  const stamp = signingStamp(new Date('2026-12-03T10:15:30.123Z'));
  assert.equal(stamp, '2026-12-03T10-15-30-123Z');
  assert.equal(evidenceKey(7, 'unsigned.pdf'), 'contracts/7/unsigned.pdf');
  assert.equal(evidenceKey('7', 'signed.pdf', stamp), `contracts/7/signing-${stamp}/signed.pdf`);
  assert.equal(evidenceKey(7, 'signed.pdf'), null, 'a signing file needs its attempt');
  assert.equal(evidenceKey(7, 'unsigned.pdf', stamp), null, 'a send file has no attempt');
  for (const id of [0, -1, 1.5, '01', '../1', '1/2', 'abc', null]) assert.equal(evidenceKey(id, 'unsigned.pdf'), null, String(id));
  assert.equal(evidenceKey(7, 'evil.sh'), null);
  assert.equal(evidenceKey(7, 'signed.pdf', '../../etc'), null);
});

test('only our exact key shape is ever accepted for reading', () => {
  assert.equal(isEvidenceKey('contracts/7/unsigned.pdf'), true);
  for (const bad of ['contracts/7/../8/unsigned.pdf', '/contracts/7/unsigned.pdf', 'contracts/7/unsignedXpdf',
    'contracts\\7\\unsigned.pdf', 'other/7/unsigned.pdf', 'contracts/7/signing-x/signed.pdf']) {
    assert.equal(isEvidenceKey(bad), false, bad);
  }
});

// ── The root ────────────────────────────────────────────────────────────────

test('no root configured: every write says so, nothing is written anywhere', async () => {
  delete process.env.CONTRACT_EVIDENCE_DIR;
  assert.equal(await evidenceStoreProblem(), 'evidence_root_unset');
  const r = await storeEvidence({ contractId: 1, kind: 'unsigned.pdf', body: PDF });
  assert.equal(r.stored, false);
  assert.equal(r.reason, 'evidence_root_unset');
});

test('a root that does not exist is reported, and never created', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'fac-contract-evidence-'));
  process.env.CONTRACT_EVIDENCE_DIR = path.join(parent, 'not-made');
  assert.equal(await evidenceStoreProblem(), 'evidence_root_missing');
  assert.equal((await storeEvidence({ contractId: 1, kind: 'unsigned.pdf', body: PDF })).reason, 'evidence_root_missing');
  await assert.rejects(stat(process.env.CONTRACT_EVIDENCE_DIR));
  await rm(parent, { recursive: true, force: true });
});

// ── Write once, verify, read back ───────────────────────────────────────────

test('a stored file is exactly the bytes given, hashed, and write-once', async () => {
  const root = await freshRoot();
  assert.equal(await evidenceStoreProblem(), null);

  const r = await storeEvidence({ contractId: 42, kind: 'unsigned.pdf', body: PDF });
  assert.equal(r.stored, true);
  assert.equal(r.key, 'contracts/42/unsigned.pdf');
  assert.equal(r.sha256, sha(PDF));
  assert.equal(r.immutabilityGuaranteed, false);
  assert.ok((await readFile(path.join(root, 'contracts', '42', 'unsigned.pdf'))).equals(PDF));

  const again = await storeEvidence({ contractId: 42, kind: 'unsigned.pdf', body: Buffer.from('%PDF-other') });
  assert.equal(again.stored, false);
  assert.equal(again.reason, 'already_exists');
  assert.ok((await readFile(path.join(root, 'contracts', '42', 'unsigned.pdf'))).equals(PDF), 'never overwritten');

  if (!isWindows) {
    assert.equal((await stat(path.join(root, 'contracts', '42', 'unsigned.pdf'))).mode & 0o777, 0o440);
  }
  await rm(root, { recursive: true, force: true });
});

test('two signing attempts land in two folders, so a retry is never blocked', async () => {
  const root = await freshRoot();
  const a = signingStamp(new Date('2026-12-03T10:00:00.000Z'));
  const b = signingStamp(new Date('2026-12-03T10:00:05.000Z'));
  assert.equal((await storeEvidence({ contractId: 5, kind: 'signed.pdf', body: PDF, stamp: a })).stored, true);
  assert.equal((await storeEvidence({ contractId: 5, kind: 'signed.pdf', body: PDF, stamp: b })).stored, true);
  await rm(root, { recursive: true, force: true });
});

test('verify: matches, then proves tampering', async () => {
  const root = await freshRoot();
  const r = await storeEvidence({ contractId: 9, kind: 'unsigned.pdf', body: PDF });
  assert.deepEqual(await verifyStored({ key: r.key, expectedSha256: r.sha256 }), { ok: true, sha256: r.sha256 });

  const file = path.join(root, 'contracts', '9', 'unsigned.pdf');
  await chmod(file, 0o640);
  await writeFile(file, '%PDF-tampered');
  const v = await verifyStored({ key: r.key, expectedSha256: r.sha256 });
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'hash_mismatch');
  assert.equal(v.expected, r.sha256);

  const read = await readEvidence({ key: r.key, expectedSha256: r.sha256 });
  assert.equal(read.ok, false, 'tampered bytes are never handed out');
  assert.equal(read.reason, 'sha_mismatch');
  await rm(root, { recursive: true, force: true });
});

test('read: missing file, bad key and bad hash are distinct answers', async () => {
  const root = await freshRoot();
  assert.equal((await readEvidence({ key: 'contracts/1/unsigned.pdf' })).reason, 'not_found');
  assert.equal((await readEvidence({ key: '../../etc/passwd' })).reason, 'bad_key');
  assert.equal((await readEvidence({ key: 'contracts/1/unsigned.pdf', expectedSha256: 'zz' })).reason, 'bad_expected_sha256');
  await rm(root, { recursive: true, force: true });
});

test('a folder symlinked out of the root is refused', { skip: isWindows && 'symlinks need privileges on Windows' }, async () => {
  const root = await freshRoot();
  const outside = await mkdtemp(path.join(tmpdir(), 'fac-outside-'));
  await mkdir(path.join(root, 'contracts'));
  const { symlink } = await import('node:fs/promises');
  await symlink(outside, path.join(root, 'contracts', '3'));
  const r = await storeEvidence({ contractId: 3, kind: 'unsigned.pdf', body: PDF });
  assert.equal(r.stored, false);
  assert.equal(r.reason, 'invalid_key');
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

// ── Manifest ────────────────────────────────────────────────────────────────

test('the manifest lists outcomes, including failures, and cannot be overridden by extra', async () => {
  const root = await freshRoot();
  const stamp = signingStamp(new Date('2026-12-03T10:00:00.000Z'));
  const m = await storeManifest({
    contractId: 11,
    stage: 'signed',
    stamp,
    entries: [{ kind: 'signed.pdf', key: 'k', sha256: 'a'.repeat(64), bytes: 10, stored: true }, { kind: 'signature.png', stored: false, reason: 'write_failed' }],
    extra: { stage: 'forged', template_version: 'v1' },
  });
  assert.equal(m.stored, true);
  const doc = JSON.parse(await readFile(path.join(root, ...m.key.split('/')), 'utf8'));
  assert.equal(doc.stage, 'signed');
  assert.equal(doc.contract_id, '11');
  assert.equal(doc.template_version, 'v1');
  assert.equal(doc.immutability_guaranteed, false);
  assert.equal(doc.entries[1].reason, 'write_failed');
  await rm(root, { recursive: true, force: true });
});

test('manifests go through storeManifest only, and nothing ever throws', async () => {
  await freshRoot();
  assert.equal((await storeEvidence({ contractId: 1, kind: 'manifest-sent.json', body: PDF })).reason, 'invalid_kind');
  assert.equal((await storeEvidence()).stored, false);
  assert.equal((await storeManifest()).stored, false);
  assert.equal((await readEvidence()).ok, false);
  assert.equal((await verifyStored()).ok, false);
});
