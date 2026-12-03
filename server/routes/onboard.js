import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';

import { pool } from '../lib/db.js';
import { requireFlag } from '../lib/flags.js';
import { hashBookingToken } from '../lib/bookingToken.js';
import { verifyCaptcha, captchaMode } from '../lib/captcha.js';
import { collectsDocuments, publicOnboardingConfig } from '../lib/onboarding/roles.js';
import { bankForStorage, missingBankFields } from '../lib/onboarding/record.js';
import { DocumentError, deleteIdDocument, storeIdDocument } from '../lib/onboarding/documents.js';
import { onboardKeyReady } from '../lib/onboardCrypto.js';
import { roleBySlug } from '../lib/roles.js';

/**
 * Where a selected candidate submits their ID and bank details.
 *
 * Built on the booking router's shape, because it is the same kind of thing:
 * a tokenised page a candidate reaches from an email, personal to them,
 * rate limited, behind a flag, never cached.
 *
 * ── The token ──────────────────────────────────────────────────────────────
 *
 * Stored as a hash; the raw token exists only in the email. "No such token"
 * and "expired token" get the same answer, because telling them apart would
 * let somebody probe for valid links.
 *
 * Single use: once documents are submitted the hash is cleared, so the link
 * stops working rather than letting a second submission overwrite the first.
 * A manager asking for a resubmission mints a NEW token, which is also what
 * kills the old one — decided 2 Dec, the same rule as reissuing a booking
 * link: if the reason is that it went to the wrong address, the wrong address
 * must stop working.
 *
 * ── Nothing is written unprotected ─────────────────────────────────────────
 *
 * The bank details are encrypted, and there is no plaintext path. The gate is
 * at the point the link is MINTED (see the Selected endpoint), so a candidate
 * only ever reaches this page when the key exists. The check here is for the
 * narrow case of a key removed after a link went out: the submission is
 * refused with a retryable message, their details stay in their own hands,
 * and nothing is stored in the clear.
 */

const FIND_BY_TOKEN = `
  SELECT o.id, o.stage::text AS stage, o.doc_token_expires_at,
         o.documents_submitted_at, o.resubmit_reason, o.id_document_key,
         i.id AS interview_id,
         a.id AS applicant_id, a.full_name, a.email, a.role
    FROM recruit_onboarding o
    JOIN recruit_interviews i ON i.id = o.interview_id
    JOIN recruit_applicants a ON a.id = i.applicant_id
   WHERE o.doc_token_hash = $1
`;

/** The role's title, for the page's heading. Falls back to the enum value. */
function roleTitle(apiKey) {
  for (const slug of ['sales', 'intern', 'paralegal', 'ai-developer']) {
    const role = roleBySlug(slug);
    if (role?.apiKey === apiKey) return role.title;
  }
  return apiKey;
}

export function createOnboardRouter() {
  const router = Router();

  const limiter = rateLimit({
    windowMs: Number(process.env.ONBOARD_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.ONBOARD_RATE_MAX || 30),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { ok: false, error: 'Too many requests. Please wait a moment and try again.' },
  });

  router.use(limiter);
  router.use(
    requireFlag(
      'recruitment_onboarding',
      'We are not collecting documents through this page yet. Please reply to our email and we will arrange it.',
    ),
  );
  // Personal to one candidate, and it changes once they submit — it must never
  // be cached by a proxy or served from the back-forward cache.
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    next();
  });

  /*
   * The upload limit here is the largest any role allows, because multer has
   * to be configured before we know which role this token belongs to. The
   * role's own, smaller limit is then enforced by storeIdDocument — so a role
   * with a 2 MB limit still refuses 3 MB, it just reads the bytes first.
   */
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  });

  /** Loads the record behind a token, or answers why it cannot be used. */
  async function loadByToken(token) {
    const { rows } = await pool.query(FIND_BY_TOKEN, [hashBookingToken(token)]);
    const row = rows[0];

    // One answer for "no such token" and "expired": telling them apart would
    // let somebody probe for valid links.
    if (!row) return { error: { status: 404, body: { ok: false, error: 'expired' } } };
    if (!row.doc_token_expires_at || new Date(row.doc_token_expires_at) < new Date()) {
      return { error: { status: 410, body: { ok: false, error: 'expired' } } };
    }
    if (row.documents_submitted_at) {
      // Not an error from the candidate's point of view — they have already
      // done this, and the page says so rather than inviting it again.
      return { error: { status: 409, body: { ok: false, error: 'already_submitted' } } };
    }
    if (!collectsDocuments(row.role)) {
      // A role whose onboarding was switched off after the link went out.
      return { error: { status: 410, body: { ok: false, error: 'expired' } } };
    }
    return { row };
  }

  /** What the page needs to render itself. */
  router.get('/:token', async (req, res) => {
    try {
      const { row, error } = await loadByToken(req.params.token);
      if (error) return res.status(error.status).json(error.body);

      return res.json({
        ok: true,
        firstName: String(row.full_name ?? '').trim().split(/\s+/)[0] || 'there',
        roleTitle: roleTitle(row.role),
        expiresAt: row.doc_token_expires_at,
        // Set when a manager asked for a resubmission, so the page can say
        // what needs correcting rather than making them guess.
        resubmitReason: row.resubmit_reason ?? null,
        captcha: captchaMode(),
        // The fields and limits come from the role, so the form and the
        // server's accepted values cannot drift apart.
        ...publicOnboardingConfig(row.role),
      });
    } catch (failure) {
      console.error('[fac-recruit] onboarding page failed:', failure.message);
      return res.status(503).json({ ok: false, error: 'Could not load that page.' });
    }
  });

  /** The submission: one ID document and the role's bank fields. */
  router.post('/:token', upload.single('idDocument'), async (req, res) => {
    const { row, error } = await loadByToken(req.params.token).catch((failure) => {
      console.error('[fac-recruit] onboarding lookup failed:', failure.message);
      return { error: { status: 503, body: { ok: false, error: 'Could not accept that right now.' } } };
    });
    if (error) return res.status(error.status).json(error.body);

    if (captchaMode() === 'on') {
      const passed = await verifyCaptcha(req.body?.captchaToken, req.ip);
      if (!passed) {
        return res.status(400).json({ ok: false, error: 'That check did not pass. Please try again.' });
      }
    }

    /*
     * The key, for the narrow case where it was removed after this link was
     * sent. Retryable on purpose: the candidate's details stay in their own
     * hands and nothing is written in the clear. This is the only place a
     * candidate can see a degraded message, and it is never a reason to drop
     * what they typed.
     */
    if (!onboardKeyReady()) {
      console.error('[fac-recruit] onboarding submission refused: no encryption key');
      return res.status(503).json({
        ok: false,
        error: 'We cannot take your details right now. Please try again shortly.',
      });
    }

    const missing = missingBankFields(row.role, req.body);
    if (missing.length > 0) {
      return res.status(422).json({ ok: false, error: 'Please complete every field.', fields: missing });
    }
    if (!req.file?.buffer?.length) {
      return res.status(422).json({ ok: false, error: 'Please attach a photo or scan of your ID.', fields: ['idDocument'] });
    }

    // The file lands on disk before the transaction, because a filesystem is
    // not in it. If the database then refuses, the orphan is deleted below —
    // the other way round would leave a row pointing at nothing.
    let stored;
    try {
      stored = await storeIdDocument({
        apiKey: row.role,
        onboardingId: row.id,
        originalName: req.file.originalname,
        buffer: req.file.buffer,
      });
    } catch (failure) {
      if (failure instanceof DocumentError) {
        return res.status(422).json({ ok: false, error: failure.message, fields: ['idDocument'] });
      }
      console.error('[fac-recruit] onboarding upload failed:', failure.message);
      return res.status(503).json({ ok: false, error: 'Could not save that file. Please try again.' });
    }

    const bank = bankForStorage(row.role, req.body);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      /*
       * The hash is cleared in the same statement, which is what makes the
       * link single use — and makes a double submit impossible rather than
       * merely unlikely: the second one matches no row.
       *
       * The WHERE repeats the conditions loadByToken checked, so a request
       * that raced another one is refused here rather than overwriting it.
       */
      const { rowCount } = await client.query(
        `UPDATE recruit_onboarding
            SET stage = 'documents_submitted',
                stage_changed_at = now(),
                documents_submitted_at = now(),
                doc_token_hash = NULL,
                resubmit_reason = NULL,
                id_document_key = $2,
                id_document_mime = $3,
                id_document_size_bytes = $4,
                bank_holder_name = $5,
                bank_name = $6,
                bank_details = $7,
                updated_at = now()
          WHERE id = $1
            AND documents_submitted_at IS NULL
            AND doc_token_hash IS NOT NULL`,
        [
          row.id,
          stored.key,
          stored.contentType,
          stored.bytes,
          bank.bankHolderName,
          bank.bankName,
          bank.bankDetails,
        ],
      );

      if (rowCount !== 1) {
        await client.query('ROLLBACK');
        await deleteIdDocument(stored.key).catch(() => {});
        return res.status(409).json({ ok: false, error: 'already_submitted' });
      }

      await client.query(
        `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
         VALUES ($1, $2, $3, $4)`,
        [
          row.applicant_id,
          // The candidate did this, not a manager. Recorded as their own
          // address rather than left blank, so the trail reads truthfully.
          row.email,
          'onboarding_documents_submitted',
          JSON.stringify({
            onboardingId: row.id,
            interviewId: row.interview_id,
            idDocumentBytes: stored.bytes,
            idDocumentType: stored.contentType,
            // The sha256 lets a later check prove the file was not swapped.
            idDocumentSha256: stored.sha256,
          }),
        ],
      );

      await client.query('COMMIT');
      return res.json({ ok: true, submitted: true });
    } catch (failure) {
      await client.query('ROLLBACK').catch(() => {});
      // The row did not change, so the file belongs to nothing.
      await deleteIdDocument(stored.key).catch(() => {});
      console.error('[fac-recruit] onboarding submission failed:', failure.message);
      return res.status(503).json({ ok: false, error: 'Could not save those details. Please try again.' });
    } finally {
      client.release();
    }
  });

  return router;
}

export default createOnboardRouter;
