import { Router } from 'express';
import rateLimit from 'express-rate-limit';

import { requireAdmin } from '../lib/adminAuth.js';
import { queueContractEmail } from '../lib/contracts/emails.js';
import { approveDocuments, markHired, onboardingForContract } from '../lib/contracts/onboardingLink.js';
import { contractsForOnboarding, getContract, latestContractsFor } from '../lib/contracts/records.js';
import { ContractError, sendContract } from '../lib/contracts/service.js';
import { NO_TEMPLATE_REASON, contractTemplateForRole } from '../lib/contracts/templates.js';
import { contractUrl } from '../templates/contracts.js';
import { fail, namedAdmin, readiness } from './contracts.js';

/**
 * /admin/contracts/onboarding/:onboardingId -- a hire's contract, from their
 * onboarding record. Mounted ahead of /admin/contracts.
 *
 *   GET  /?ids=a,b,...      each hire's latest contract (the onboarding list)
 *   GET  /:id               the hire, whether a contract can be sent, and
 *                           their contracts so far
 *   POST /:id/send          { fields, approve } -- send the contract; with
 *                           approve, approve the documents in the SAME
 *                           transaction ("Approve & send contract")
 *   POST /:id/hired         contract signed -> hired
 *
 * What the candidate is called and where the contract goes come from the
 * hire's record, not the request: the email is fixed to the applicant's, so a
 * typo cannot send a contract to a stranger. Their name may be corrected
 * (legal name), as on the standalone form.
 *
 * The stage moves themselves are the contract hooks in onboardingLink.js, so
 * a send, a signature, a withdrawal and an expiry all move the hire the same
 * way whichever screen caused them.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the panel can offer, given the stage. */
function nextStep(stage) {
  if (stage === 'documents_submitted') return 'approve_and_send';
  if (stage === 'documents_approved') return 'send';
  if (stage === 'contract_signed') return 'hire';
  return null;
}

export function createOnboardingContractsRouter() {
  const router = Router();

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    next();
  });
  router.use(requireAdmin());

  router.param('onboardingId', (req, res, next, id) => {
    if (UUID.test(id)) return next();
    return res.status(404).json({ ok: false, error: 'No such onboarding record.' });
  });

  // Sending renders a PDF through the converter: the same ceiling as the
  // standalone screen.
  const sendLimiter = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `onboarding-contracts:${req.admin?.username ?? 'unknown'}`,
    message: { ok: false, error: 'That is a lot of contracts in a minute. Please wait a moment.' },
  });

  /** The onboarding list's columns: one call per page, at most 200 hires. */
  router.get('/', async (req, res) => {
    const ids = [...new Set(String(req.query.ids ?? '').split(',').map((v) => v.trim()).filter((v) => UUID.test(v)))].slice(0, 200);
    try {
      return res.json({ ok: true, contracts: await latestContractsFor(ids) });
    } catch (err) {
      return fail(res, err, 'onboarding contract list failed');
    }
  });

  router.get('/:onboardingId', async (req, res) => {
    try {
      const hire = await onboardingForContract(req.params.onboardingId);
      if (!hire) return res.status(404).json({ ok: false, error: 'No such onboarding record.' });
      const template = contractTemplateForRole(hire.role);
      const contracts = await contractsForOnboarding(hire.id);
      return res.json({
        ok: true,
        onboarding: { id: hire.id, stage: hire.stage, fullName: hire.full_name, email: hire.email },
        template: template ? { key: template.key, label: template.label } : null,
        reason: template ? null : NO_TEMPLATE_REASON,
        next: template ? nextStep(hire.stage) : null,
        contracts,
      });
    } catch (err) {
      return fail(res, err, 'onboarding contract load failed');
    }
  });

  router.post('/:onboardingId/send', sendLimiter, async (req, res) => {
    const adminId = namedAdmin(req, res);
    if (adminId === null) return undefined;
    const approve = req.body?.approve === true;
    try {
      const hire = await onboardingForContract(req.params.onboardingId);
      if (!hire) return res.status(404).json({ ok: false, error: 'No such onboarding record.' });
      const template = contractTemplateForRole(hire.role);
      if (!template) throw new ContractError('no_template', NO_TEMPLATE_REASON);

      // Checked before rendering, so a stale screen costs nothing. The hooks
      // check again inside the transaction, which is the real guard.
      const expected = approve ? 'documents_submitted' : 'documents_approved';
      if (hire.stage !== expected) {
        throw new ContractError(
          'stage_changed',
          approve
            ? 'These documents are not waiting for approval any more. Refresh the record.'
            : 'A contract can be sent once the documents are approved. Refresh the record.',
        );
      }

      const given = req.body?.fields && typeof req.body.fields === 'object' ? req.body.fields : {};
      const input = {
        ...given,
        contractor_name: String(given.contractor_name ?? '').trim() || hire.full_name,
        contractor_email: hire.email,
      };

      const { contract, token } = await sendContract({
        templateKey: template.key,
        input,
        adminId,
        onboardingId: hire.id,
        inTransaction: async (client, row, rawToken) => {
          if (approve) {
            const approved = await approveDocuments(client, { onboardingId: hire.id, admin: req.admin });
            if (!approved) {
              throw new ContractError('stage_changed', 'These documents are not waiting for approval any more. Refresh the record.');
            }
          }
          await queueContractEmail(client, { contract: row, token: rawToken, applicantId: hire.applicant_id });
        },
      });

      return res.status(201).json({
        ok: true,
        contract: await getContract(contract.id),
        link: contractUrl(token),
        readiness: await readiness(),
      });
    } catch (err) {
      return fail(res, err, 'onboarding contract send failed');
    }
  });

  router.post('/:onboardingId/hired', async (req, res) => {
    const adminId = namedAdmin(req, res);
    if (adminId === null) return undefined;
    try {
      const moved = await markHired({ onboardingId: req.params.onboardingId, admin: req.admin });
      if (!moved) {
        return res.status(409).json({ ok: false, error: 'Only a hire whose contract is signed can be marked hired. Refresh the record.' });
      }
      return res.json({ ok: true, stage: 'hired' });
    } catch (err) {
      return fail(res, err, 'mark hired failed');
    }
  });

  return router;
}

export default createOnboardingContractsRouter;
