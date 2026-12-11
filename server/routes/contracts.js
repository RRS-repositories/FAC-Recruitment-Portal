import { Router } from 'express';
import rateLimit from 'express-rate-limit';

import { requireAdmin, requireRole } from '../lib/adminAuth.js';
import { isEnabled } from '../lib/flags.js';
import { mailMode } from '../lib/mailer.js';
import { converterProblem } from '../lib/contracts/converter.js';
import { queueContractEmail } from '../lib/contracts/emails.js';
import { evidenceStoreProblem } from '../lib/contracts/evidenceStore.js';
import { ContractFieldError, FIELD_SPECS } from '../lib/contracts/fields.js';
import { LIST_FILTERS, getContract, listContracts, readContractPdf, recordManagerEvent } from '../lib/contracts/records.js';
import {
  CONTRACT_EXPIRY_DAYS,
  ContractError,
  previewContract,
  reissueContractLink,
  sendContract,
  verifyContract,
  withdrawContract,
} from '../lib/contracts/service.js';
import { getContractDefaults, getContractSettings, setContractSettings } from '../lib/contracts/settings.js';
import { roleKeys } from '../lib/interviewGuests.js';
import { CONTRACT_TEMPLATES, contractTemplate } from '../lib/contracts/templates.js';
import { contractUrl } from '../templates/contracts.js';

/**
 * The manager's side of contracts: settings, preview, send, track, withdraw,
 * resend, download. Mounted at /admin/contracts, AHEAD of the main admin
 * router, with its own sign-in check -- it does not rely on another router
 * having run first.
 *
 * Standalone: nothing here reads or writes onboarding. Connecting to the
 * onboarding screen is a later phase and adds callers, not changes.
 *
 * ── Who ────────────────────────────────────────────────────────────────────
 *
 * Any signed-in manager may send, withdraw and resend. Changing the contract
 * settings (signatory, company, default terms) is for administrators.
 *
 * Sending needs a named database account. The bootstrap login from the
 * environment has no account id, and a contract must record which person
 * sent it, so that login is refused here with a reason rather than recorded
 * as nobody.
 */

const STATUS = {
  invalid: 400,
  consent_required: 400,
  unknown_template: 400,
  not_found: 404,
  live_contract_exists: 409,
  not_live: 409,
  stage_changed: 409,
  no_template: 409,
  not_ready: 503,
  evidence_failed: 503,
};

export function fail(res, err, fallback) {
  if (err instanceof ContractFieldError) {
    return res.status(400).json({ ok: false, error: 'Some details need correcting.', fields: err.messages, detail: err.message });
  }
  if (err instanceof ContractError) {
    return res.status(STATUS[err.code] ?? 400).json({ ok: false, error: err.message, code: err.code });
  }
  if (err?.reason?.startsWith?.('converter_')) {
    console.error('[fac-recruit] contract conversion failed:', err.message);
    return res.status(502).json({ ok: false, error: 'The contract PDF could not be produced just now. Please try again shortly.', code: err.reason });
  }
  console.error(`[fac-recruit] ${fallback}:`, err?.message ?? err);
  return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' });
}

/** The signed-in person's account id, or a 403 explaining why there is none. */
export function namedAdmin(req, res) {
  if (Number.isInteger(req.admin?.id)) return req.admin.id;
  res.status(403).json({
    ok: false,
    error: 'Contracts are sent from a named account. Sign in with your own account rather than the setup login.',
  });
  return null;
}

const templateKeyOf = (value) => (contractTemplate(value) ? value : null);

/** What the screen must warn about before anyone presses Send. */
export async function readiness() {
  const [evidence, alertsOn] = await Promise.all([evidenceStoreProblem(), isEnabled('recruitment_alerts')]);
  return {
    converter: converterProblem(),
    evidence,
    mailMode: mailMode(),
    // With notifications off the outbox cancels the email instead of sending
    // it. The contract is still made, so the manager must hand the link over
    // themselves -- the screen says so.
    emailsOn: Boolean(alertsOn),
  };
}

const sendPdf = (res, buffer, fileName, disposition = 'inline') => {
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `${disposition}; filename="${fileName}"`);
  res.set('X-Content-Type-Options', 'nosniff');
  return res.send(buffer);
};

export function createContractsAdminRouter() {
  const router = Router();

  // No body parser here, by router.js's rule: the host application owns that.
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
  });
  router.use(requireAdmin());

  // Contract ids are bigserial. Anything else is not a contract, and is
  // answered here rather than reaching the database as a type error.
  router.param('id', (req, res, next, id) => {
    if (/^[1-9][0-9]{0,18}$/.test(id)) return next();
    return res.status(404).json({ ok: false, error: 'There is no such contract.' });
  });

  // Rendering goes through the document converter, which is the expensive
  // part. A generous ceiling per manager stops a stuck button from queueing
  // a hundred conversions.
  const renderLimiter = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `contracts:${req.admin?.username ?? 'unknown'}`,
    message: { ok: false, error: 'That is a lot of contracts in a minute. Please wait a moment.' },
  });

  /** Everything the screen needs before it can draw a form. */
  router.get('/setup', async (req, res) => {
    try {
      const templates = Object.values(CONTRACT_TEMPLATES).map((t) => ({ key: t.key, label: t.label, roles: t.roles }));
      const defaults = Object.fromEntries(
        await Promise.all(templates.map(async (t) => [t.key, await getContractDefaults(t.key)])),
      );
      return res.json({
        ok: true,
        templates,
        defaults,
        fields: Object.fromEntries(
          Object.entries(FIELD_SPECS).map(([name, s]) => [name, { source: s.source, type: s.type, max: s.max, min: s.min, optional: Boolean(s.optional) }]),
        ),
        expiryDays: CONTRACT_EXPIRY_DAYS,
        readiness: await readiness(),
        canSend: Number.isInteger(req.admin?.id),
        canEditSettings: req.admin?.role === 'administrator',
      });
    } catch (err) {
      return fail(res, err, 'contract setup load failed');
    }
  });

  router.get('/', async (req, res) => {
    try {
      const filter = LIST_FILTERS.includes(req.query.filter) ? req.query.filter : null;
      // The role chips: a role the portal knows, or every role.
      const role = roleKeys().includes(req.query.role) ? req.query.role : null;
      return res.json({ ok: true, role, ...(await listContracts({ filter, q: req.query.q, page: req.query.page, role })) });
    } catch (err) {
      return fail(res, err, 'contract list failed');
    }
  });

  router.post('/preview', renderLimiter, async (req, res) => {
    try {
      const templateKey = templateKeyOf(req.body?.templateKey);
      if (!templateKey) return res.status(400).json({ ok: false, error: 'Choose a contract template.' });
      const pdf = await previewContract({ templateKey, input: req.body?.fields ?? {} });
      return sendPdf(res, pdf, 'contract-preview.pdf');
    } catch (err) {
      return fail(res, err, 'contract preview failed');
    }
  });

  router.post('/', renderLimiter, async (req, res) => {
    const adminId = namedAdmin(req, res);
    if (adminId === null) return undefined;
    try {
      const templateKey = templateKeyOf(req.body?.templateKey);
      if (!templateKey) return res.status(400).json({ ok: false, error: 'Choose a contract template.' });
      const { contract, token } = await sendContract({
        templateKey,
        input: req.body?.fields ?? {},
        adminId,
        inTransaction: (client, row, rawToken) => queueContractEmail(client, { contract: row, token: rawToken }),
      });
      return res.status(201).json({
        ok: true,
        contract: await getContract(contract.id),
        // Shown once, on the screen that sent it. Only its hash is kept, so
        // it can never be shown again -- Resend issues a new one.
        link: contractUrl(token),
        readiness: await readiness(),
      });
    } catch (err) {
      return fail(res, err, 'contract send failed');
    }
  });

  router.get('/settings', async (req, res) => {
    try {
      const templateKey = templateKeyOf(req.query.template) ?? 'sales_sa';
      return res.json({ ok: true, templateKey, settings: await getContractSettings(templateKey) });
    } catch (err) {
      return fail(res, err, 'contract settings load failed');
    }
  });

  router.put('/settings/:section', requireRole('administrator'), async (req, res) => {
    const adminId = namedAdmin(req, res);
    if (adminId === null) return undefined;
    try {
      const { section } = req.params;
      if (!['company', 'signatory', 'terms'].includes(section)) {
        return res.status(404).json({ ok: false, error: 'There is no such contract setting.' });
      }
      const templateKey = section === 'terms' ? templateKeyOf(req.body?.templateKey) : undefined;
      if (section === 'terms' && !templateKey) return res.status(400).json({ ok: false, error: 'Choose a contract template.' });
      const { after } = await setContractSettings(section, req.body?.values ?? {}, { templateKey, adminId });
      return res.json({ ok: true, values: after, settings: await getContractSettings(templateKey ?? 'sales_sa') });
    } catch (err) {
      return fail(res, err, 'contract settings save failed');
    }
  });

  router.get('/:id', async (req, res) => {
    try {
      const contract = await getContract(req.params.id);
      if (!contract) return res.status(404).json({ ok: false, error: 'There is no such contract.' });
      return res.json({ ok: true, contract });
    } catch (err) {
      return fail(res, err, 'contract load failed');
    }
  });

  router.get('/:id/pdf', async (req, res) => {
    try {
      const which = req.query.which === 'signed' ? 'signed' : 'unsigned';
      const read = await readContractPdf(req.params.id, which);
      if (!read.ok) {
        if (read.reason === 'not_found') return res.status(404).json({ ok: false, error: 'That document is not available.' });
        // A file that no longer matches its recorded hash is never served.
        console.error(`[fac-recruit] contract ${req.params.id} ${which} PDF refused: ${read.reason}`);
        return res.status(409).json({ ok: false, error: 'The stored document did not pass its integrity check, so it was not opened.', code: read.reason });
      }
      const download = Boolean(req.query.download);
      // Who opened the document goes on its timeline. Best effort: a failed
      // note must not stop a manager reading a contract.
      await recordManagerEvent(req.params.id, 'document_opened', req.admin?.id, { which, download }).catch((err) =>
        console.error(`[fac-recruit] contract ${req.params.id}: open not recorded: ${err.message}`));
      return sendPdf(res, read.buffer, read.fileName, download ? 'attachment' : 'inline');
    } catch (err) {
      return fail(res, err, 'contract PDF read failed');
    }
  });

  /**
   * Re-hash every stored file against the hashes recorded when it was made.
   * Read-only; the check itself is recorded on the timeline, result included.
   */
  router.post('/:id/verify', renderLimiter, async (req, res) => {
    try {
      const result = await verifyContract(req.params.id);
      if (!result.ok) console.error(`[fac-recruit] contract ${req.params.id}: verification FAILED`, result.files.filter((f) => !f.ok));
      await recordManagerEvent(req.params.id, 'verified', req.admin?.id, {
        ok: result.ok,
        files: result.files.map(({ kind, ok, reason }) => (ok ? { kind, ok } : { kind, ok, reason })),
      });
      return res.json({
        ok: true,
        verification: { ...result, files: result.files.map(({ kind, ok, reason }) => ({ kind, ok, reason: reason ?? null })), checkedAt: new Date().toISOString() },
        contract: await getContract(req.params.id),
      });
    } catch (err) {
      return fail(res, err, 'contract verify failed');
    }
  });

  router.post('/:id/withdraw', async (req, res) => {
    const adminId = namedAdmin(req, res);
    if (adminId === null) return undefined;
    try {
      await withdrawContract({ contractId: req.params.id, adminId, reason: req.body?.reason ?? '' });
      return res.json({ ok: true, contract: await getContract(req.params.id) });
    } catch (err) {
      return fail(res, err, 'contract withdraw failed');
    }
  });

  router.post('/:id/resend', async (req, res) => {
    const adminId = namedAdmin(req, res);
    if (adminId === null) return undefined;
    try {
      const { token } = await reissueContractLink({
        contractId: req.params.id,
        adminId,
        inTransaction: (client, row, rawToken) => queueContractEmail(client, { contract: row, token: rawToken, reissued: true }),
      });
      return res.json({
        ok: true,
        contract: await getContract(req.params.id),
        link: contractUrl(token),
        readiness: await readiness(),
      });
    } catch (err) {
      return fail(res, err, 'contract resend failed');
    }
  });

  return router;
}

export default createContractsAdminRouter;
