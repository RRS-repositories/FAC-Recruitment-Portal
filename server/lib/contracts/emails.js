import { enqueue } from '../outbox.js';
import { CONTRACT_EXPIRY_DAYS } from './service.js';
import '../../templates/contracts.js';

/**
 * Queue a contract email inside the caller's transaction -- the outbox rule:
 * the contract and its email commit together or not at all.
 *
 * Dedupe keys are `contract:<id>:<kind>`, which is also how the contract's
 * detail screen finds its emails to show their delivery state. A reissued
 * link gets one per minute, so a double click queues one email, not two,
 * while a genuine second resend later still goes.
 *
 * `applicantId` is null for a standalone contract; when onboarding sends
 * one, it passes the applicant so the email also appears in their history.
 */
export function queueContractEmail(client, { contract, token, reissued = false, applicantId = null, now = new Date() }) {
  const kind = reissued ? `link-${now.toISOString().slice(0, 16)}` : 'sent';
  return enqueue(client, {
    template: reissued ? 'recruit.contract.link' : 'recruit.contract.sent',
    toEmail: contract.candidate_email,
    toName: contract.candidate_name,
    applicantId,
    vars: {
      candidateName: contract.candidate_name,
      token,
      expiryDays: CONTRACT_EXPIRY_DAYS,
    },
    dedupeKey: `contract:${contract.id}:${kind}`,
  });
}
