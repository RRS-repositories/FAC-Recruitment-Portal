import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';

/**
 * Encryption for onboarding data: the bank details.
 *
 * ── Why this is not "degrade loudly" ────────────────────────────────────────
 *
 * The portal's habit elsewhere is to carry on with a loud note when something
 * is missing: no SMTP, so write the email to disk; no model key, so skip the
 * review. That is right every time the degraded state is harmless.
 *
 * A database of unencrypted bank account numbers is not a harmless degraded
 * state, and a note on a Settings page nobody is reading is not a control. So
 * there is no fallback here at all: without a key these functions throw, and
 * `onboardKeyReady()` is what the rest of the code asks BEFORE it offers
 * anybody a form to fill in.
 *
 * The gate therefore sits at the moment a document link is sent, not at the
 * moment a candidate presses Submit. A candidate never reaches the form unless
 * their details can be encrypted, so nothing is refused after they have typed
 * it all in and nothing is written in the clear. See the Phase 0 note in
 * DEVELOPMENT-PLAN.md.
 *
 * ── The ID document is NOT encrypted ───────────────────────────────────────
 *
 * Decided 2 Dec 2026: the ID scan is stored as a plain file, the way CVs and
 * Sales voice notes already are -- outside the publicly served root, protected
 * by filesystem permissions, removed by the retention sweep. Consistent with
 * what the portal already does, and readable without a key.
 *
 * The trade-off being accepted is that a disk or backup theft exposes the
 * scans while the bank details beside them stay ciphertext. Recorded here
 * because the asymmetry is deliberate, not an oversight.
 *
 * ── Format ──────────────────────────────────────────────────────────────────
 *
 * aes-256-gcm. Stored as `v1.<iv>.<tag>.<ciphertext>`, all base64url. The
 * version prefix is there so a future key rotation or algorithm change can
 * read what this wrote instead of guessing.
 *
 * GCM, not CBC: it authenticates as well as encrypts, so a tampered or
 * truncated value fails to decrypt rather than returning plausible rubbish.
 */

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // 96 bits, the size GCM is specified for
const KEY_BYTES = 32;

/**
 * The key, derived from the environment variable.
 *
 * A passphrase of any length is hashed to exactly 32 bytes rather than
 * demanding the operator produce 32 raw bytes — the alternative is a key
 * written down wrong, and an sha256 of a long random passphrase is a fine
 * 256-bit key. A short passphrase is still refused, because hashing a weak
 * one does not make it strong.
 */
const MIN_PASSPHRASE = 24;

export function onboardKey(env = process.env) {
  const raw = env.ONBOARD_ENCRYPTION_KEY;
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  const passphrase = raw.trim();
  if (passphrase.length < MIN_PASSPHRASE) return null;
  return createHash('sha256').update(passphrase).digest().subarray(0, KEY_BYTES);
}

/**
 * Whether onboarding may be switched on at all.
 *
 * Asked by Settings (so a manager is told why the switch is refused) and by
 * the decision endpoint (so no document link is minted without it). Never
 * asked at submit time as a reason to drop data.
 */
export const onboardKeyReady = (env = process.env) => onboardKey(env) !== null;

/** Why the key is not usable, in words a manager can act on. */
export function onboardKeyProblem(env = process.env) {
  const raw = env.ONBOARD_ENCRYPTION_KEY;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return 'ONBOARD_ENCRYPTION_KEY is not set, so bank details could not be encrypted.';
  }
  if (raw.trim().length < MIN_PASSPHRASE) {
    return `ONBOARD_ENCRYPTION_KEY is too short — it needs at least ${MIN_PASSPHRASE} characters.`;
  }
  return null;
}

class MissingKeyError extends Error {
  constructor() {
    super('ONBOARD_ENCRYPTION_KEY is not usable; refusing to handle onboarding data');
    this.code = 'ONBOARD_KEY_MISSING';
  }
}

/**
 * Encrypts a string. Throws when there is no key — deliberately.
 *
 * An empty or absent value encrypts to null rather than to ciphertext: "they
 * did not give us a branch code" and "here is an encrypted empty string" are
 * different facts, and only the first is true.
 */
export function encryptField(value, env = process.env) {
  const key = onboardKey(env);
  if (!key) throw new MissingKeyError();

  if (value === null || value === undefined) return null;
  const text = String(value);
  if (text.length === 0) return null;

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), body.toString('base64url')].join('.');
}

/**
 * Decrypts what encryptField wrote.
 *
 * Returns null for null. Throws for anything that is not decryptable with
 * this key: a wrong key, a tampered value, a truncated column. Returning null
 * there would turn "somebody changed this" into "they left it blank", which is
 * the wrong answer to show a manager about a bank account.
 */
export function decryptField(stored, env = process.env) {
  if (stored === null || stored === undefined || stored === '') return null;

  const key = onboardKey(env);
  if (!key) throw new MissingKeyError();

  const parts = String(stored).split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw Object.assign(new Error('onboarding value is not in the expected format'), {
      code: 'ONBOARD_FORMAT',
    });
  }

  const [, iv, tag, body] = parts;
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
}

/*
 * There is deliberately no masking helper here.
 *
 * Decided 2 Dec 2026: the manager portal shows the FULL, correct details.
 * Managers are the people who have to act on them — set up a salary payment,
 * check a name against an ID — and a half-shown account number is useless for
 * that and invites a transcription error.
 *
 * What protects the data instead is where it is shown: the pipeline list does
 * not select the bank columns at all, so no response ever carries more than
 * one candidate's details. Decryption happens only for the one candidate a
 * manager has opened.
 */
