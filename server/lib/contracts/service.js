import { pool } from '../db.js';
import { generateBookingToken, hashBookingToken, hashesMatch, tokenExpiry } from '../bookingToken.js';
import { INTERVIEW_TZ } from '../timezone.js';
import { converterProblem } from './converter.js';
import { evidenceStoreProblem, readEvidence, signingStamp, storeEvidence, storeManifest, verifyStored } from './evidenceStore.js';
import { calendarDateIn, normaliseFields } from './fields.js';
import { renderContractPdf } from './render.js';
import { parseSignatureDataUrl, signaturePresence, PRESENCE_MESSAGES } from './signature.js';
import { contractTemplate } from './templates.js';

/**
 * The contract lifecycle: preview, send, open, sign, withdraw, verify.
 *
 * ── Standalone, with a seam ────────────────────────────────────────────────
 *
 * This module knows nothing about onboarding. A caller gives it fields and
 * (optionally) an onboarding id; it tells the outside world what happened
 * through hooks, which are no-ops until onboarding registers them:
 *
 *   onSent(contract, client)       inside the send transaction
 *   onSigned(contract, client)     inside the SIGNING transaction -- so a
 *                                  stage change and a signature can never
 *                                  disagree: both commit or neither does
 *   onWithdrawn(contract, client)  inside the withdraw transaction
 *   onExpired(contract, client)    inside the expiry sweep's transaction
 *
 * A hook that throws rolls the whole operation back.
 *
 * ── Slow work outside locks ────────────────────────────────────────────────
 *
 * Rendering goes through the document converter and takes seconds. It always
 * happens BEFORE a transaction opens; the transaction then locks the row,
 * re-checks everything it read earlier, writes, and commits in milliseconds.
 * No database connection is held while a PDF is being made, so concurrent
 * signings scale with the converter, not with the pool.
 *
 * ── The signing invariants (the CRM's agreement-sign rules) ────────────────
 *
 *   · The link is the only credential. No code, no login.
 *   · Only its sha256 is stored; compared in constant time.
 *   · Expiry is checked when read AND in the UPDATE that signs.
 *   · Every reason a link fails is the same ContractUnavailableError; the
 *     route turns that into one byte-identical response. The private reason
 *     is for logs only.
 *   · The same link pressed again answers "already signed".
 *   · No evidence, no signature: files that fail to store, or an evidence
 *     row that does not insert, mean the contract is NOT signed.
 *   · The link is consumed in the transaction that signs.
 *   · The wording gate: the template must still hash to what was sent.
 */

export const CONTRACT_EXPIRY_DAYS = (() => {
  const n = Number(process.env.CONTRACT_EXPIRY_DAYS);
  return Number.isInteger(n) && n >= 1 && n <= 60 ? n : 7;
})();

/** The sentence the candidate ticks. Stored verbatim with every signature. */
export const CONSENT_TEXT =
  'I have read this Contract for Services and I agree to sign it electronically. '
  + 'I understand my drawn signature has the same effect as a handwritten one (clause 22.7).';

/** How long the success screen's download of the signed copy works. */
export const DOWNLOAD_TOKEN_HOURS = 24;

const MAX_UA = 512;
const MAX_IP = 64;
const MAX_REASON = 500;

// ── Errors ──────────────────────────────────────────────────────────────────

export class ContractError extends Error {
  /** @param {string} code  machine reason @param {string} message  safe to show a manager */
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = 'ContractError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Every way a candidate's link can fail. `detail` says which, for the log;
 * it must never reach the response.
 */
export class ContractUnavailableError extends ContractError {
  constructor(detail) {
    super('unavailable', 'This link is no longer available.', detail);
    this.name = 'ContractUnavailableError';
  }
}

// ── Hooks ───────────────────────────────────────────────────────────────────

/*
 * Lifecycle hooks, each called INSIDE the transaction that made the change,
 * with (row, client) -- so whatever a listener writes commits or rolls back
 * with the contract itself, and a listener that throws undoes the change.
 *
 * Listeners are keyed: the delivery emails register as 'delivery', the
 * onboarding link as 'onboarding'. Registering a key again replaces it, so
 * mounting the router twice never sends two emails. They run in the order
 * their keys were first registered.
 */
const HOOK_NAMES = ['onSent', 'onSigned', 'onWithdrawn', 'onExpired'];
const hooks = Object.fromEntries(HOOK_NAMES.map((n) => [n, new Map()]));

/** Register lifecycle listeners under `key` (default 'default'). */
export function registerContractHooks(next = {}, { key = 'default' } = {}) {
  for (const [name, fn] of Object.entries(next)) {
    if (!HOOK_NAMES.includes(name)) throw new TypeError(`unknown contract hook: ${name}`);
    if (typeof fn !== 'function') throw new TypeError(`contract hook ${name} must be a function`);
  }
  for (const [name, fn] of Object.entries(next)) hooks[name].set(key, fn);
}

/** Remove every listener, or only those under `key`. For tests. */
export function resetContractHooks(key = null) {
  for (const map of Object.values(hooks)) {
    if (key === null) map.clear();
    else map.delete(key);
  }
}

/** Run every listener for `name`, in order. Exported for the sweeps. */
export async function runContractHook(name, row, client) {
  for (const fn of hooks[name].values()) await fn(row, client);
}

// ── Helpers ─────────────────────────────────────────────────────────────────

async function inTransaction(fn, db = pool) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const event = (client, contractId, name, actor, adminId = null, detail = null) =>
  client.query(
    `INSERT INTO recruit_contract_events (contract_id, event, actor, actor_admin_id, detail)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [contractId, name, actor, adminId, detail === null ? null : JSON.stringify(detail)],
  );

const clip = (value, max) => (value == null ? null : String(value).slice(0, max));

const isLive = (row, now) =>
  (row.status === 'sent' || row.status === 'viewed') && row.token_hash && new Date(row.token_expires_at) > now;

/** Everything that must be in place before a contract can be made. Null when ready. */
export async function contractsProblem() {
  return converterProblem() ?? (await evidenceStoreProblem());
}

const NOT_READY = Object.freeze({
  converter_unavailable: 'Contract PDFs need the document converter, which is not configured.',
  evidence_root_unset: 'CONTRACT_EVIDENCE_DIR is not set, so a contract could not be kept.',
  evidence_root_missing: 'The contract evidence folder does not exist on this server.',
  evidence_root_not_writable: 'The contract evidence folder is not writable.',
});

const notReady = (problem) =>
  new ContractError('not_ready', NOT_READY[problem] ?? 'Contracts are not available on this server.', problem);

/** Converter AND evidence store: needed to send or sign. */
async function assertReady() {
  const problem = await contractsProblem();
  if (problem) throw notReady(problem);
}

function templateOrThrow(templateKey) {
  const meta = contractTemplate(templateKey);
  if (!meta) throw new ContractError('unknown_template', 'There is no such contract template.');
  return meta;
}

// ── Preview ─────────────────────────────────────────────────────────────────

/**
 * The PDF exactly as it would be sent today. Stores nothing.
 * @returns {Promise<Buffer>}
 */
export async function previewContract({ templateKey, input, now = new Date() }) {
  templateOrThrow(templateKey);
  // A preview stores nothing, so it needs only the converter.
  if (converterProblem()) throw notReady(converterProblem());
  const fields = normaliseFields(input);
  const { pdf } = await renderContractPdf({
    templateKey,
    fields,
    companySignedDate: calendarDateIn(now, INTERVIEW_TZ),
  });
  return pdf;
}

// ── Send ────────────────────────────────────────────────────────────────────

/**
 * Freeze the fields, render and store the unsigned PDF, mint the link.
 *
 * Returns the RAW token exactly once, for the caller to email; it is never
 * stored. `inTransaction` lets the caller queue that email inside the same
 * transaction (the outbox pattern), so a contract is never recorded as sent
 * without its email being queued, or the reverse.
 *
 * @returns {Promise<{ contract: object, token: string }>}
 */
export async function sendContract({
  templateKey,
  input,
  adminId,
  onboardingId = null,
  now = new Date(),
  expiryDays = CONTRACT_EXPIRY_DAYS,
  inTransaction: alsoInTransaction = null,
}) {
  templateOrThrow(templateKey);
  if (!Number.isInteger(adminId)) throw new ContractError('invalid', 'A contract is sent by a named manager.');
  await assertReady();

  const fields = normaliseFields(input);
  const companySignedDate = calendarDateIn(now, INTERVIEW_TZ);

  // Fail fast, before any rendering, when this hire already has a live
  // contract. The unique index is the real guard; this saves a wasted render.
  if (onboardingId) {
    const { rows } = await pool.query(
      `SELECT 1 FROM recruit_contracts WHERE onboarding_id = $1 AND status IN ('sent', 'viewed') LIMIT 1`,
      [onboardingId],
    );
    if (rows.length) throw new ContractError('live_contract_exists', 'This candidate already has a contract waiting to be signed. Withdraw it first.');
  }

  // The id comes first, because the evidence folder is named after it. A
  // sequence never hands out the same number twice, so if anything below
  // fails the files left under this id can never collide with a later send.
  const { rows: idRows } = await pool.query(`SELECT nextval(pg_get_serial_sequence('recruit_contracts', 'id')) AS id`);
  const contractId = String(idRows[0].id);

  const rendered = await renderContractPdf({ templateKey, fields, companySignedDate, fileName: `contract-${contractId}.docx` });

  const unsigned = await storeEvidence({ contractId, kind: 'unsigned.pdf', body: rendered.pdf });
  if (!unsigned.stored) throw new ContractError('evidence_failed', 'The contract could not be stored, so it was not sent.', unsigned.reason);
  const manifest = await storeManifest({
    contractId,
    stage: 'sent',
    entries: [{ kind: 'unsigned.pdf', ...unsigned }],
    extra: { template_key: templateKey, template_version: rendered.templateVersion, template_sha256: rendered.templateSha256 },
  });
  if (!manifest.stored) throw new ContractError('evidence_failed', 'The contract could not be stored, so it was not sent.', manifest.reason);

  const { token, hash } = generateBookingToken();
  const expiresAt = tokenExpiry(expiryDays, now);
  // The send date is part of the document, so it is frozen with the fields.
  const frozen = { ...fields, company_signed_date: companySignedDate };

  try {
    const contract = await inTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO recruit_contracts
           (id, onboarding_id, template_key, template_version, template_sha256, fields,
            candidate_name, candidate_email, status, unsigned_pdf_key, unsigned_pdf_sha256,
            token_hash, token_expires_at, sent_by, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, 'sent', $9, $10, $11, $12, $13, $14)
         RETURNING *`,
        [
          contractId, onboardingId, templateKey, rendered.templateVersion, rendered.templateSha256,
          JSON.stringify(frozen), fields.contractor_name, fields.contractor_email,
          unsigned.key, unsigned.sha256, hash, expiresAt, adminId, now,
        ],
      );
      const row = rows[0];
      await event(client, row.id, 'sent', 'manager', adminId, { expires_at: expiresAt.toISOString() });
      // The caller's step first (onboarding approves the documents there),
      // then the listeners, which may depend on it.
      if (alsoInTransaction) await alsoInTransaction(client, row, token);
      await runContractHook('onSent', row, client);
      return row;
    });
    return { contract, token };
  } catch (err) {
    if (err?.code === '23505' && /one_live/.test(err?.constraint ?? '')) {
      throw new ContractError('live_contract_exists', 'This candidate already has a contract waiting to be signed. Withdraw it first.');
    }
    throw err;
  }
}

// ── Withdraw ────────────────────────────────────────────────────────────────

export async function withdrawContract({ contractId, adminId, reason = '' }) {
  if (!Number.isInteger(adminId)) throw new ContractError('invalid', 'A contract is withdrawn by a named manager.');
  const why = String(reason ?? '').trim().slice(0, MAX_REASON) || null;
  return inTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM recruit_contracts WHERE id = $1 FOR UPDATE', [contractId]);
    const row = rows[0];
    if (!row) throw new ContractError('not_found', 'There is no such contract.');
    if (row.status !== 'sent' && row.status !== 'viewed') {
      throw new ContractError('not_live', `This contract is ${row.status} and cannot be withdrawn.`);
    }
    const { rows: updated } = await client.query(
      `UPDATE recruit_contracts
          SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = $2,
              withdraw_reason = $3, token_hash = NULL
        WHERE id = $1
        RETURNING *`,
      [contractId, adminId, why],
    );
    await event(client, contractId, 'withdrawn', 'manager', adminId, why ? { reason: why } : null);
    await runContractHook('onWithdrawn', updated[0], client);
    return updated[0];
  });
}

// ── A new link for the same contract ────────────────────────────────────────

/**
 * Replace the link: a new token, a fresh expiry, and the old link dead the
 * moment this commits. The contract itself -- fields, PDF, template -- is
 * unchanged, so the candidate signs exactly what was sent.
 *
 * This is what "Resend" does. The raw token is never stored, so an email
 * can only ever carry a link minted for it; re-sending the old one is not
 * possible by design.
 *
 * Allowed while the contract is unsigned and not withdrawn, including when
 * its link has run out: the document has not changed, and the wording gate
 * still applies at signing.
 *
 * @returns {Promise<{ contract: object, token: string }>}
 */
export async function reissueContractLink({
  contractId,
  adminId,
  now = new Date(),
  expiryDays = CONTRACT_EXPIRY_DAYS,
  inTransaction: alsoInTransaction = null,
}) {
  if (!Number.isInteger(adminId)) throw new ContractError('invalid', 'A link is issued by a named manager.');
  const { token, hash } = generateBookingToken();
  const expiresAt = tokenExpiry(expiryDays, now);
  const contract = await inTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM recruit_contracts WHERE id = $1 FOR UPDATE', [contractId]);
    const row = rows[0];
    if (!row) throw new ContractError('not_found', 'There is no such contract.');
    if (row.status !== 'sent' && row.status !== 'viewed') {
      throw new ContractError('not_live', `This contract is ${row.status}, so it cannot be sent again. Send a new one instead.`);
    }
    const { rows: updated } = await client.query(
      `UPDATE recruit_contracts
          SET token_hash = $2, token_expires_at = $3, reminder_sent_at = NULL
        WHERE id = $1
        RETURNING *`,
      [contractId, hash, expiresAt],
    );
    await event(client, contractId, 'link_reissued', 'manager', adminId, { expires_at: expiresAt.toISOString() });
    if (alsoInTransaction) await alsoInTransaction(client, updated[0], token);
    return updated[0];
  });
  return { contract, token };
}

// ── The candidate's link ────────────────────────────────────────────────────

/** A used link answers "already signed" rather than "unavailable". */
async function signedByToken(hash) {
  const { rows } = await pool.query(
    `SELECT c.id, c.signed_at
       FROM recruit_contract_evidence e
       JOIN recruit_contracts c ON c.id = e.contract_id
      WHERE e.token_sha256 = $1 AND c.status = 'signed'`,
    [hash],
  );
  return rows[0] ?? null;
}

/** What the signing page may show. Nothing about other contracts, no keys. */
const candidateView = (row) => ({
  contractId: String(row.id),
  status: row.status,
  candidateName: row.candidate_name,
  // Frozen at send, so the page names the firm exactly as the PDF does.
  companyName: row.fields?.company_name ?? null,
  commencementDate: row.fields?.commencement_date ?? null,
  templateKey: row.template_key,
  expiresAt: row.token_expires_at,
  signedAt: row.signed_at ?? null,
  consentText: CONSENT_TEXT,
});

/**
 * Resolve a link for the signing page, recording the first open.
 *
 * @returns {Promise<{ view: object, row: object } | { alreadySigned: object }>}
 * @throws {ContractUnavailableError}
 */
export async function openContractByToken(token, { now = new Date() } = {}) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw new ContractUnavailableError('malformed');
  const hash = hashBookingToken(token);

  const { rows } = await pool.query('SELECT * FROM recruit_contracts WHERE token_hash = $1', [hash]);
  const row = rows[0];
  if (!row || !hashesMatch(row.token_hash, hash)) {
    const done = await signedByToken(hash);
    if (done) return { alreadySigned: { contractId: String(done.id), signedAt: done.signed_at } };
    throw new ContractUnavailableError(row ? 'hash_mismatch' : 'no_such_link');
  }
  if (!isLive(row, now)) throw new ContractUnavailableError(`not_live:${row.status}`);

  if (row.status === 'sent') {
    // One statement: the status moves and the event is written together, and
    // two tabs opening at once record one "viewed", not two.
    const { rows: viewed } = await pool.query(
      `WITH moved AS (
         UPDATE recruit_contracts
            SET status = 'viewed', first_viewed_at = now()
          WHERE id = $1 AND status = 'sent' AND token_hash = $2 AND token_expires_at > now()
          RETURNING id, first_viewed_at
       )
       INSERT INTO recruit_contract_events (contract_id, event, actor)
       SELECT id, 'viewed', 'candidate' FROM moved
       RETURNING created_at AS first_viewed_at`,
      [row.id, hash],
    );
    if (viewed.length) {
      row.status = 'viewed';
      row.first_viewed_at = viewed[0].first_viewed_at;
    }
  }
  return { view: candidateView(row), row };
}

/**
 * Sign. Everything slow happens first; the transaction is short.
 *
 * @param {object} args
 * @param {string} args.token
 * @param {string} args.signatureImage   PNG data URL from the pad
 * @param {boolean} args.consent         the tick box; must be true
 * @param {string|null} [args.clientIp]
 * @param {string|null} [args.userAgent]
 * @returns {Promise<{ signed: object } | { alreadySigned: object }>}
 */
export async function signContract({ token, signatureImage, consent, clientIp = null, userAgent = null, now = new Date() }) {
  // The link first: a dead link is "unavailable" whatever else is wrong.
  const opened = await openContractByToken(token, { now });
  if (opened.alreadySigned) return opened;
  const { row } = opened;
  const hash = row.token_hash;

  if (consent !== true) throw new ContractError('consent_required', 'Please confirm you agree to sign electronically.');

  // The CRM's input rule, then its presence gate.
  let signature;
  try {
    signature = parseSignatureDataUrl(signatureImage);
  } catch (err) {
    throw new ContractError('signature_invalid', 'The signature could not be read. Please sign again.', err.code);
  }
  const presence = signaturePresence(signature.png);
  if (!presence.usable) {
    throw new ContractError('signature_rejected', PRESENCE_MESSAGES[presence.reason] ?? 'Please sign again.', presence.reason);
  }
  if (presence.undetermined) {
    // Allowed, as in the CRM -- but never silently.
    console.warn(`[fac-recruit] contract ${row.id}: signature presence undetermined (${presence.reason})`);
  }

  await assertReady();

  // Render from the FROZEN fields, under the wording gate.
  const signedDate = calendarDateIn(now, INTERVIEW_TZ);
  const { company_signed_date: companySignedDate, ...fields } = row.fields;
  let rendered;
  try {
    rendered = await renderContractPdf({
      templateKey: row.template_key,
      fields,
      companySignedDate,
      contractorSignedDate: signedDate,
      signaturePng: signature.png,
      expectedTemplateSha256: row.template_sha256,
      fileName: `contract-${row.id}-signed.docx`,
    });
  } catch (err) {
    if (err?.reason === 'template_changed') {
      throw new ContractError('template_changed', 'This contract can no longer be signed. Please ask for it to be sent again.');
    }
    throw err;
  }

  // Evidence, into this attempt's own folder.
  const stamp = signingStamp(now);
  const sig = await storeEvidence({ contractId: row.id, kind: 'signature.png', body: signature.png, stamp });
  const doc = sig.stored ? await storeEvidence({ contractId: row.id, kind: 'signed.pdf', body: rendered.pdf, stamp }) : null;
  const manifest = doc?.stored
    ? await storeManifest({
      contractId: row.id,
      stage: 'signed',
      stamp,
      entries: [{ kind: 'signature.png', ...sig }, { kind: 'signed.pdf', ...doc }],
      extra: {
        template_version: row.template_version,
        template_sha256: row.template_sha256,
        unsigned_sha256: row.unsigned_pdf_sha256,
        token_sha256: hash,
        signed_at: now.toISOString(),
      },
    })
    : null;
  if (!sig.stored || !doc?.stored || !manifest?.stored) {
    const reason = !sig.stored ? sig.reason : !doc.stored ? doc.reason : manifest.reason;
    console.error(`[fac-recruit] contract ${row.id}: evidence not stored (${reason}); NOT signed`);
    throw new ContractError('evidence_failed', 'We could not record your signature just now. Please try again in a few minutes.', reason);
  }

  // The candidate's copy is downloaded through its own short-lived token,
  // minted here and written by the statement that signs: the signing link is
  // consumed by then, and must never double as a download link.
  const download = generateBookingToken();
  const downloadExpires = new Date(now.getTime() + DOWNLOAD_TOKEN_HOURS * 3_600_000);

  // Short transaction: lock, re-check, write, consume, commit.
  const result = await inTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM recruit_contracts WHERE id = $1 FOR UPDATE', [row.id]);
    const locked = rows[0];
    if (locked?.status === 'signed') return { already: locked };
    if (!locked || !locked.token_hash || !hashesMatch(locked.token_hash, hash) || !isLive(locked, now)) {
      throw new ContractUnavailableError(`changed_while_signing:${locked?.status ?? 'gone'}`);
    }

    const { rows: evidence } = await client.query(
      `INSERT INTO recruit_contract_evidence
         (contract_id, signed_at, client_ip, user_agent, token_sha256, sent_to_email, sent_at,
          template_version, template_sha256, unsigned_sha256, document_sha256, document_key,
          signature_sha256, signature_key, consent_text, meta)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb)
       RETURNING id`,
      [
        locked.id, now, clip(clientIp, MAX_IP), clip(userAgent, MAX_UA), hash, locked.candidate_email, locked.sent_at,
        locked.template_version, locked.template_sha256, locked.unsigned_pdf_sha256, doc.sha256, doc.key,
        sig.sha256, sig.key, CONSENT_TEXT,
        JSON.stringify({
          stamp,
          manifest: { key: manifest.key, sha256: manifest.sha256 },
          presence: { reason: presence.reason, undetermined: presence.undetermined, signals: presence.signals },
          immutability_guaranteed: false,
        }),
      ],
    );
    // No evidence, no signature.
    if (evidence.length !== 1) throw new ContractError('evidence_failed', 'We could not record your signature just now. Please try again.');

    // Expiry and the link are checked again in the statement that signs.
    const { rows: signedRows } = await client.query(
      `UPDATE recruit_contracts
          SET status = 'signed', signed_at = $2, signed_pdf_key = $3, signed_pdf_sha256 = $4, token_hash = NULL,
              download_token_hash = $6, download_token_expires_at = $7
        WHERE id = $1 AND token_hash = $5 AND token_expires_at > now() AND status IN ('sent', 'viewed')
        RETURNING *`,
      [locked.id, now, doc.key, doc.sha256, hash, download.hash, downloadExpires],
    );
    if (signedRows.length !== 1) throw new ContractUnavailableError('expired_while_signing');

    await event(client, locked.id, 'signed', 'candidate', null, { evidence_id: String(evidence[0].id) });
    await runContractHook('onSigned', signedRows[0], client);
    return { signed: signedRows[0] };
  });

  if (result.already) return { alreadySigned: { contractId: String(result.already.id), signedAt: result.already.signed_at } };
  return { signed: result.signed, downloadToken: download.token, downloadExpiresAt: downloadExpires };
}

// ── What the candidate may download ─────────────────────────────────────────

/**
 * The contract as sent, for the signing page to show. Same link rules as
 * opening it: a dead link is unavailable, and opening records "viewed".
 *
 * @returns {Promise<{ buffer: Buffer, fileName: string }>}
 * @throws {ContractUnavailableError}
 */
export async function readContractForCandidate(token, { now = new Date() } = {}) {
  const opened = await openContractByToken(token, { now });
  if (opened.alreadySigned) throw new ContractUnavailableError('already_signed');
  const { row } = opened;
  const read = await readEvidence({ key: row.unsigned_pdf_key, expectedSha256: row.unsigned_pdf_sha256 });
  if (!read.ok) {
    // Bytes that no longer match their hash are never shown to anyone.
    console.error(`[fac-recruit] contract ${row.id}: unsigned PDF refused (${read.reason})`);
    throw new ContractError('evidence_failed', 'The contract cannot be shown just now. Please try again later.', read.reason);
  }
  return { buffer: read.buffer, fileName: 'contract-for-services.pdf' };
}

/**
 * The signed copy, through the download token minted at signing.
 *
 * @returns {Promise<{ buffer: Buffer, fileName: string }>}
 * @throws {ContractUnavailableError}
 */
export async function readSignedCopy(downloadToken, { now = new Date() } = {}) {
  if (typeof downloadToken !== 'string' || downloadToken.length < 20 || downloadToken.length > 100) {
    throw new ContractUnavailableError('malformed');
  }
  const hash = hashBookingToken(downloadToken);
  const { rows } = await pool.query(
    `SELECT id, download_token_hash, download_token_expires_at, signed_pdf_key, signed_pdf_sha256
       FROM recruit_contracts
      WHERE download_token_hash = $1 AND status = 'signed'`,
    [hash],
  );
  const row = rows[0];
  if (!row || !hashesMatch(row.download_token_hash, hash) || !(new Date(row.download_token_expires_at) > now)) {
    throw new ContractUnavailableError('download_unavailable');
  }
  const read = await readEvidence({ key: row.signed_pdf_key, expectedSha256: row.signed_pdf_sha256 });
  if (!read.ok) {
    console.error(`[fac-recruit] contract ${row.id}: signed PDF refused (${read.reason})`);
    throw new ContractError('evidence_failed', 'Your copy cannot be downloaded just now. We will email it to you.', read.reason);
  }
  return { buffer: read.buffer, fileName: 'contract-for-services-signed.pdf' };
}

// ── Verify ──────────────────────────────────────────────────────────────────

/**
 * Re-hash every stored file against what the database recorded. Read-only.
 * @returns {Promise<{ contractId: string, ok: boolean, files: Array<{ kind: string, key: string, ok: boolean, reason?: string }> }>}
 */
export async function verifyContract(contractId) {
  const { rows } = await pool.query(
    `SELECT c.id, c.unsigned_pdf_key, c.unsigned_pdf_sha256, c.signed_pdf_key, c.signed_pdf_sha256,
            e.signature_key, e.signature_sha256
       FROM recruit_contracts c
       LEFT JOIN recruit_contract_evidence e ON e.contract_id = c.id
      WHERE c.id = $1`,
    [contractId],
  );
  const row = rows[0];
  if (!row) throw new ContractError('not_found', 'There is no such contract.');

  const wanted = [{ kind: 'unsigned.pdf', key: row.unsigned_pdf_key, sha: row.unsigned_pdf_sha256 }];
  if (row.signed_pdf_key) wanted.push({ kind: 'signed.pdf', key: row.signed_pdf_key, sha: row.signed_pdf_sha256 });
  if (row.signature_key) wanted.push({ kind: 'signature.png', key: row.signature_key, sha: row.signature_sha256 });

  const files = await Promise.all(wanted.map(async ({ kind, key, sha }) => {
    const result = await verifyStored({ key, expectedSha256: sha });
    return result.ok ? { kind, key, ok: true } : { kind, key, ok: false, reason: result.reason };
  }));
  return { contractId: String(row.id), ok: files.every((f) => f.ok), files };
}
