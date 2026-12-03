import { Router } from 'express';
import rateLimit from 'express-rate-limit';

import {
  ContractError,
  ContractUnavailableError,
  openContractByToken,
  readContractForCandidate,
  readSignedCopy,
  signContract,
} from '../lib/contracts/service.js';

/**
 * The candidate's side of a contract: read it, sign it, download the copy.
 * Mounted at /contract. Public: the link's token is the only credential --
 * there is no login and no code (decided 3 Dec 2026).
 *
 * ── The rules (CONTRACT-SIGNING-FLOW.md §5, from the CRM's agreement-sign) ──
 *
 *  - Unknown, expired, withdrawn and used links get ONE answer, byte for byte,
 *    so a link cannot be probed for which of those it is. The reason goes to
 *    the server log, never to the browser, and the raw token is never logged.
 *  - A contract already signed answers "already signed" -- a double tap or a
 *    retry after a dropped connection is not an error.
 *  - The body is the signature image and the consent tick, nothing else.
 *  - Every response: no-store, nosniff, no framing, no referrer, no indexing.
 *    No referrer matters most: the token is in the URL.
 *
 * Standalone: nothing here touches onboarding. Phase 5 adds that through the
 * service's hooks, not by changing these routes.
 */

/** The one answer for every dead link. A constant, so it cannot drift. */
const UNAVAILABLE = JSON.stringify({
  ok: false,
  error: 'unavailable',
  message: 'This link is no longer available.',
});

const sendUnavailable = (res) => res.status(404).type('application/json').send(UNAVAILABLE);

const STATUS = {
  consent_required: 400,
  signature_invalid: 400,
  signature_rejected: 400,
  template_changed: 409,
  not_ready: 503,
  evidence_failed: 503,
};

function fail(res, err, what) {
  if (err instanceof ContractUnavailableError) {
    console.warn(`[fac-recruit] contract link ${what}: unavailable (${err.detail ?? 'unknown'})`);
    return sendUnavailable(res);
  }
  if (err instanceof ContractError && STATUS[err.code]) {
    if (STATUS[err.code] >= 500) console.error(`[fac-recruit] contract ${what}: ${err.code} (${err.detail ?? ''})`);
    return res.status(STATUS[err.code]).json({ ok: false, error: err.code, message: err.message });
  }
  if (err?.reason?.startsWith?.('converter_')) {
    console.error(`[fac-recruit] contract ${what}: ${err.message}`);
    return res.status(503).json({
      ok: false,
      error: 'try_again',
      message: 'We could not complete that just now. Nothing has been signed. Please try again in a few minutes.',
    });
  }
  console.error(`[fac-recruit] contract ${what} failed:`, err?.message ?? err);
  return res.status(500).json({ ok: false, error: 'try_again', message: 'Something went wrong. Nothing has been signed. Please try again.' });
}

const sendPdf = (res, { buffer, fileName }, disposition) => {
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `${disposition}; filename="${fileName}"`);
  return res.send(buffer);
};

export function createContractSignRouter() {
  const router = Router();

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  // Reading is generous: a candidate scrolls, rotates, reloads. Guessing a
  // 32-byte token is not made any easier by it.
  const readLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: Number(process.env.CONTRACT_READ_RATE_MAX || 120),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { ok: false, error: 'rate_limited', message: 'Too many requests. Please wait a few minutes and try again.' },
  });
  // Each attempt renders a document, so signing is held tighter.
  const signLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: Number(process.env.CONTRACT_SIGN_RATE_MAX || 10),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { ok: false, error: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' },
  });

  // The signed copy, ahead of /:token so "copy" is never read as a token.
  router.get('/copy/:downloadToken', readLimiter, async (req, res) => {
    try {
      return sendPdf(res, await readSignedCopy(req.params.downloadToken), 'attachment');
    } catch (err) {
      return fail(res, err, 'copy download');
    }
  });

  router.get('/:token', readLimiter, async (req, res) => {
    try {
      const opened = await openContractByToken(req.params.token);
      if (opened.alreadySigned) return res.json({ ok: true, alreadySigned: { signedAt: opened.alreadySigned.signedAt } });
      return res.json({ ok: true, contract: opened.view });
    } catch (err) {
      return fail(res, err, 'open');
    }
  });

  router.get('/:token/pdf', readLimiter, async (req, res) => {
    try {
      return sendPdf(res, await readContractForCandidate(req.params.token), req.query.download ? 'attachment' : 'inline');
    } catch (err) {
      return fail(res, err, 'pdf');
    }
  });

  router.post('/:token/sign', signLimiter, async (req, res) => {
    try {
      const result = await signContract({
        token: req.params.token,
        signatureImage: req.body?.signatureImage,
        consent: req.body?.consent === true,
        clientIp: req.ip ?? null,
        userAgent: req.get('user-agent') ?? null,
      });
      if (result.alreadySigned) return res.json({ ok: true, alreadySigned: { signedAt: result.alreadySigned.signedAt } });
      return res.json({
        ok: true,
        signedAt: result.signed.signed_at,
        // Relative to the router's mount; the client prefixes its API base.
        download: { token: result.downloadToken, expiresAt: result.downloadExpiresAt },
      });
    } catch (err) {
      return fail(res, err, 'sign');
    }
  });

  return router;
}

export default createContractSignRouter;
