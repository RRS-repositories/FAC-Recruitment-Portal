import { enqueue } from '../outbox.js';
import { registerContractHooks } from './service.js';
import '../../templates/contracts.js';

/**
 * What goes out when a contract is signed.
 *
 *   · the candidate gets their signed copy, attached
 *   · the manager who sent it is told
 *
 * Both are queued INSIDE the signing transaction (the onSigned hook), so a
 * signature and its emails commit together: there is no signed contract
 * whose confirmation was lost, and no confirmation for a signature that
 * rolled back. The PDF itself is not queued -- the template reads it from the
 * evidence store when it sends, hash-checked -- so the outbox row stays small
 * and holds nothing a leaked row could reveal.
 *
 * The dedupe keys are fixed per contract (a contract is signed once), and
 * follow the `contract:<id>:<kind>` pattern the detail screen reads.
 *
 * A bootstrap (env) admin has no row, so a contract they sent has no manager
 * to tell; that is skipped rather than failing the signature.
 */

/** The listener, exported for tests. */
export async function queueSignedEmails(contract, client) {
  const signedAt = new Date(contract.signed_at).toISOString();
  await enqueue(client, {
    template: 'recruit.contract.signed',
    toEmail: contract.candidate_email,
    toName: contract.candidate_name,
    vars: { contractId: String(contract.id), candidateName: contract.candidate_name, signedAt },
    dedupeKey: `contract:${contract.id}:signed`,
  });

  if (!Number.isInteger(contract.sent_by)) return;
  const { rows } = await client.query(
    'SELECT email, full_name, username FROM recruit_admins WHERE id = $1 AND active',
    [contract.sent_by],
  );
  const manager = rows[0];
  if (!manager?.email) return;
  await enqueue(client, {
    template: 'recruit.contract.signed.manager',
    toEmail: manager.email,
    toName: manager.full_name ?? null,
    vars: {
      candidateName: contract.candidate_name,
      signedAt,
      managerName: manager.full_name || manager.username || '',
    },
    dedupeKey: `contract:${contract.id}:signed-manager`,
  });
}

/** Idempotent: registering again replaces the 'delivery' listeners. */
export function registerContractDelivery() {
  registerContractHooks({ onSigned: queueSignedEmails }, { key: 'delivery' });
}
