import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Where a contract's files are kept: the PDF the candidate was sent, the PDF
 * they signed, their drawn signature, and a manifest of hashes. Ported from
 * the CRM's services/debt/agreement-evidence-store.js; the rules are its rules.
 *
 *   <CONTRACT_EVIDENCE_DIR>/contracts/<contract id>/
 *       unsigned.pdf                written at send
 *       manifest-sent.json          written at send
 *       signing-<stamp>/            one folder per signing ATTEMPT
 *           signature.png
 *           signed.pdf
 *           manifest-signed.json
 *
 * A numeric id only. No name is ever part of a path, so a directory listing
 * is not a list of who signed.
 *
 * Why a folder per attempt: the files are written, then the transaction
 * commits. If the commit fails, the files stay (this module never deletes)
 * and the candidate tries again -- into a NEW folder, because write-once
 * would refuse the old one. The database row names the folder that won, and
 * any other is an attempt that did not complete, kept as such. The send has
 * no such problem: its id comes from a sequence and is never reused.
 *
 * ── Where ──────────────────────────────────────────────────────────────────
 *
 * CONTRACT_EVIDENCE_DIR, on the large disk, and NOT under the publicly served
 * rclone root -- the same rule, for the same reason, as CV_STORAGE_DIR. There
 * is deliberately no default: an unset variable is reported as a problem
 * rather than quietly writing evidence somewhere nobody knows about.
 *
 * THE ROOT IS NEVER CREATED HERE. Ops creates it (mode 0750, owned by the
 * service user); this module only creates folders beneath it.
 *
 * ── What it gives: tamper-EVIDENCE, not tamper-proof ───────────────────────
 *
 * Have: sha256 of every file in Postgres AND in the manifest; write-once
 * (flag 'wx': an existing file is never overwritten); files mode 0440; a
 * read-back hash check after every write; verifyStored() to prove later that
 * a file still matches.
 *
 * Do not have: immutability (the service user can chmod and rewrite; root can
 * do anything -- `immutabilityGuaranteed` is always false), and backup (this
 * folder is in no backup until ops adds it -- see the design doc).
 *
 * ── Never throws ───────────────────────────────────────────────────────────
 *
 * Signing writes inside an open DB transaction. Every failure is RETURNED as
 * { stored:false, reason }, and the signing service refuses to sign when it
 * sees one: no evidence, no signature.
 */

/** Files written at send, directly in the contract's folder. */
export const SENT_KINDS = Object.freeze(['unsigned.pdf', 'manifest-sent.json']);
/** Files written at signing, in that attempt's signing-<stamp> folder. */
export const SIGNED_KINDS = Object.freeze(['signature.png', 'signed.pdf', 'manifest-signed.json']);

const PREFIX = 'contracts';
const DIR_MODE = 0o750;
const FILE_MODE = 0o440;
const KEY_RE =
  /^contracts\/[1-9][0-9]{0,18}\/(?:(?:unsigned\.pdf|manifest-sent\.json)|signing-[0-9A-Za-z-]{10,40}\/(?:signature\.png|signed\.pdf|manifest-signed\.json))$/;

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

/** Read per call, so a test or a restart with a new env sees the current value. */
export const evidenceRootSetting = (env = process.env) => (env.CONTRACT_EVIDENCE_DIR || '').trim() || null;

/** A positive integer id as a canonical decimal string, or null. pg returns bigint as a string. */
function idString(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? String(v) : null;
  if (typeof v === 'bigint') return v > 0n ? v.toString() : null;
  if (typeof v === 'string' && /^[1-9][0-9]{0,18}$/.test(v)) return v;
  return null;
}

/**
 * The signing folder's stamp: an instant as ISO with ':' and '.' made '-'
 * (the CRM's convention), e.g. 2026-12-03T10-15-30-123Z.
 */
export function signingStamp(instant = new Date()) {
  const d = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace(/[:.]/g, '-');
}

/**
 * The key for one file of one contract, or null if any part is invalid.
 * Signing kinds need the attempt's stamp; send kinds must not have one.
 */
export function evidenceKey(contractId, kind, stamp = null) {
  const id = idString(contractId);
  if (!id) return null;
  if (SENT_KINDS.includes(kind)) return stamp ? null : `${PREFIX}/${id}/${kind}`;
  if (SIGNED_KINDS.includes(kind) && typeof stamp === 'string' && /^[0-9A-Za-z-]{10,40}$/.test(stamp)) {
    return `${PREFIX}/${id}/signing-${stamp}/${kind}`;
  }
  return null;
}

export const isEvidenceKey = (key) => typeof key === 'string' && KEY_RE.test(key);

/** The root must already exist as a directory (and be writable, to write). */
async function checkRoot({ needWrite }) {
  const setting = evidenceRootSetting();
  if (!setting) return { reason: 'evidence_root_unset' };
  const root = path.resolve(setting);
  try {
    if (!(await stat(root)).isDirectory()) return { reason: 'evidence_root_missing' };
  } catch {
    return { reason: 'evidence_root_missing' };
  }
  if (needWrite) {
    try {
      await access(root, fsConstants.W_OK);
    } catch {
      return { reason: 'evidence_root_not_writable' };
    }
  }
  return { root };
}

/**
 * Null when the store is ready to write, otherwise the reason. For Settings
 * and for disabling Send: degrade loudly, before a manager tries.
 */
export async function evidenceStoreProblem() {
  return (await checkRoot({ needWrite: true })).reason ?? null;
}

const isInside = (root, full) => full !== root && full.startsWith(root + path.sep);

/** Resolve a key under the root; refuse anything that is not exactly our shape. */
function resolveKey(root, key) {
  if (!isEvidenceKey(key)) return null;
  const full = path.resolve(root, ...key.split('/'));
  return isInside(root, full) ? full : null;
}

/** Symlinks resolved on both sides, so a linked folder cannot lead outside. */
async function realInside(root, target, { allowRoot = false } = {}) {
  try {
    const [r, t] = await Promise.all([realpath(root), realpath(target)]);
    return isInside(r, t) || (allowRoot && t === r);
  } catch {
    return false;
  }
}

async function nearestExisting(root, dir) {
  let cur = dir;
  while (isInside(root, cur)) {
    try {
      await lstat(cur);
      return cur;
    } catch {
      cur = path.dirname(cur);
    }
  }
  return root;
}

const failure = (sha256, reason) => ({ stored: false, sha256, backend: 'local', immutabilityGuaranteed: false, reason });

async function writeOnce(key, buf) {
  const sha256 = sha256Hex(buf);
  const rootCheck = await checkRoot({ needWrite: true });
  if (rootCheck.reason) return failure(sha256, rootCheck.reason);
  const { root } = rootCheck;

  const full = resolveKey(root, key);
  if (!full) return failure(sha256, 'invalid_key');
  const dir = path.dirname(full);

  if (!(await realInside(root, await nearestExisting(root, dir), { allowRoot: true }))) return failure(sha256, 'invalid_key');
  try {
    await mkdir(dir, { recursive: true, mode: DIR_MODE });
  } catch (err) {
    return failure(sha256, `mkdir_failed${err?.code ? `:${err.code}` : ''}`);
  }
  if (!(await realInside(root, dir))) return failure(sha256, 'invalid_key');

  try {
    // 'wx' = O_CREAT|O_EXCL: never overwrites. A partial file after a failed
    // write is left alone -- this module never deletes -- and any retry at
    // the same key reports already_exists, which the caller must treat as a
    // failure to investigate, not as success.
    await writeFile(full, buf, { flag: 'wx', mode: FILE_MODE });
  } catch (err) {
    if (err?.code === 'EEXIST') return failure(sha256, 'already_exists');
    return failure(sha256, `write_failed${err?.code ? `:${err.code}` : ''}`);
  }

  try {
    if (sha256Hex(await readFile(full)) !== sha256) return failure(sha256, 'verify_failed');
  } catch {
    return failure(sha256, 'verify_failed');
  }
  return { stored: true, key, sha256, bytes: buf.length, backend: 'local', immutabilityGuaranteed: false };
}

/**
 * Store one file of one contract. NEVER THROWS.
 * @returns {Promise<{stored:true, key:string, sha256:string, bytes:number} | {stored:false, sha256:string|null, reason:string}>}
 */
export async function storeEvidence({ contractId, kind, body, stamp = null } = {}) {
  try {
    // Manifests go through storeManifest, which builds their content itself.
    if (typeof kind !== 'string' || kind.endsWith('.json')) return failure(null, 'invalid_kind');
    const key = evidenceKey(contractId, kind, stamp);
    if (!key) return failure(null, 'invalid_key');
    if (!Buffer.isBuffer(body) || body.length === 0) return failure(null, 'invalid_body');
    return await writeOnce(key, body);
  } catch (err) {
    return failure(null, `store_failed${err?.code ? `:${err.code}` : ''}`);
  }
}

/**
 * Write the manifest for a stage ('sent' or 'signed'), listing each file's
 * outcome -- including failures, because "not stored, and why" is evidence
 * too. `extra` goes first so it can never overwrite the fixed fields.
 * NEVER THROWS.
 */
export async function storeManifest({ contractId, stage, stamp = null, entries, extra } = {}) {
  try {
    if (stage !== 'sent' && stage !== 'signed') return failure(null, 'invalid_stage');
    const key = evidenceKey(contractId, `manifest-${stage}.json`, stage === 'signed' ? stamp : null);
    if (!key) return failure(null, 'invalid_key');
    if (!Array.isArray(entries)) return failure(null, 'invalid_entries');

    const str = (v) => (typeof v === 'string' ? v : null);
    let buf;
    try {
      const doc = {
        ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}),
        manifest_version: 1,
        contract_id: idString(contractId),
        stage,
        written_at: new Date().toISOString(),
        backend: 'local',
        immutability_guaranteed: false,
        entries: entries.map((e) => ({
          kind: str(e?.kind),
          key: str(e?.key),
          sha256: str(e?.sha256),
          bytes: Number.isSafeInteger(e?.bytes) && e.bytes >= 0 ? e.bytes : null,
          stored: e?.stored === true,
          reason: str(e?.reason),
        })),
      };
      buf = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    } catch {
      return failure(null, 'manifest_serialise_failed');
    }
    return await writeOnce(key, buf);
  } catch (err) {
    return failure(null, `store_failed${err?.code ? `:${err.code}` : ''}`);
  }
}

/**
 * Read a stored file back. With expectedSha256, bytes that no longer match
 * are NOT returned (reason 'sha_mismatch'), so nothing is ever built on, or
 * sent from, a tampered file. NEVER THROWS.
 *
 * @returns {Promise<{ok:true, buffer:Buffer, sha256:string} | {ok:false, reason:string, actual?:string}>}
 */
export async function readEvidence({ key, expectedSha256 } = {}) {
  try {
    if (!isEvidenceKey(key)) return { ok: false, reason: 'bad_key' };
    const wantSha = expectedSha256 !== undefined && expectedSha256 !== null;
    if (wantSha && !(typeof expectedSha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(expectedSha256))) {
      return { ok: false, reason: 'bad_expected_sha256' };
    }
    const rootCheck = await checkRoot({ needWrite: false });
    if (rootCheck.reason) return { ok: false, reason: rootCheck.reason };
    const { root } = rootCheck;
    const full = resolveKey(root, key);
    if (!full) return { ok: false, reason: 'bad_key' };

    let st;
    try {
      st = await lstat(full);
    } catch (err) {
      return { ok: false, reason: err?.code === 'ENOENT' ? 'not_found' : `read_failed:${err?.code ?? 'unknown'}` };
    }
    if (st.isDirectory() || !(await realInside(root, full))) return { ok: false, reason: 'bad_key' };

    const buffer = await readFile(full);
    const sha256 = sha256Hex(buffer);
    if (wantSha && sha256 !== expectedSha256.toLowerCase()) return { ok: false, reason: 'sha_mismatch', actual: sha256 };
    return { ok: true, buffer, sha256 };
  } catch (err) {
    return { ok: false, reason: `read_failed${err?.code ? `:${err.code}` : ''}` };
  }
}

/**
 * Prove a stored file still matches its recorded hash. Reads the file whole
 * (contract PDFs are tens of KB) and discards the bytes. NEVER THROWS.
 * @returns {Promise<{ok:true, sha256:string} | {ok:false, reason:string, expected?:string, actual?:string}>}
 */
export async function verifyStored({ key, expectedSha256 } = {}) {
  const result = await readEvidence({ key, expectedSha256 });
  if (result.ok) return { ok: true, sha256: result.sha256 };
  if (result.reason === 'sha_mismatch') {
    return { ok: false, reason: 'hash_mismatch', expected: expectedSha256.toLowerCase(), actual: result.actual };
  }
  return { ok: false, reason: result.reason };
}
