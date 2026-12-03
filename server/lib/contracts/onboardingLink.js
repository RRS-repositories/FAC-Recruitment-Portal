import { pool } from '../db.js';
import { ContractError, registerContractHooks } from './service.js';

/**
 * Where contracts meet onboarding -- the last connection, made from this side
 * so that nothing in onboarding had to change for it.
 *
 * A contract sent from a hire's onboarding record carries its onboarding_id.
 * Its lifecycle moves the hire's stage, inside the contract's own
 * transaction (the contract hooks), and writes the applicant's audit trail:
 *
 *   sent                     documents_approved -> contract_sent
 *   signed                   contract_sent      -> contract_signed
 *   withdrawn / expired      contract_sent      -> documents_approved
 *                            (so the manager can send a new one)
 *
 * Sending REFUSES if the hire is not where it should be -- that is a stale
 * screen, and the contract is not made. Signing NEVER refuses because of
 * onboarding: a candidate's signature is not undone by our bookkeeping. If
 * the stage has moved on, the signature stands and the mismatch is logged.
 *
 * Standalone contracts (no onboarding_id) pass straight through.
 */

/**
 * The approve-documents statement, the same text as POST
 * /admin/onboarding/:id/approve-docs in routes/admin.js -- duplicated rather
 * than imported because that route is not a module export, and pinned equal
 * by onboardingLink.test.js so the two cannot drift.
 */
export const APPROVE_DOCUMENTS_SQL = `UPDATE recruit_onboarding o
            SET stage = 'documents_approved',
                stage_changed_at = now(),
                documents_approved_at = now(),
                documents_approved_by = $2,
                updated_at = now()
           FROM recruit_interviews i, recruit_applicants a
          WHERE o.id = $1 AND i.id = o.interview_id AND a.id = i.applicant_id
            AND o.stage = 'documents_submitted'
         RETURNING o.id, a.id AS applicant_id`;

const AUDIT_SQL = `INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
         VALUES ($1, $2, $3, $4)`;

/**
 * Approve the documents, exactly as the Approve button does, in the caller's
 * transaction. @returns the applicant id, or null when not awaiting approval.
 */
export async function approveDocuments(client, { onboardingId, admin }) {
  const { rows } = await client.query(APPROVE_DOCUMENTS_SQL, [onboardingId, admin.id ?? null]);
  if (!rows[0]) return null;
  await client.query(AUDIT_SQL, [
    rows[0].applicant_id,
    admin.email,
    'onboarding_documents_approved',
    JSON.stringify({ onboardingId, approvedBy: admin.email }),
  ]);
  return rows[0].applicant_id;
}

/**
 * Move a hire from one of `from` to `to`, and audit it, in one statement.
 * The actor is a manager's account id, or null for the candidate / system.
 * @returns the applicant id, or null when the hire was not at `from`.
 */
export async function moveStage(client, { onboardingId, from, to, action, actorAdminId = null, payload }) {
  const { rows } = await client.query(
    `WITH moved AS (
       UPDATE recruit_onboarding o
          SET stage = $2::recruit_hire_stage, stage_changed_at = now(), updated_at = now()
         FROM recruit_interviews i
        WHERE o.id = $1 AND i.id = o.interview_id AND o.stage::text = ANY($3::text[])
       RETURNING i.applicant_id
     )
     INSERT INTO recruit_audit (applicant_id, actor_email, action, payload)
     SELECT moved.applicant_id, (SELECT email FROM recruit_admins WHERE id = $4), $5, $6::jsonb FROM moved
     RETURNING applicant_id`,
    [onboardingId, to, from, actorAdminId, action, JSON.stringify(payload)],
  );
  return rows[0]?.applicant_id ?? null;
}

const contractPayload = (c, extra = {}) => ({ onboardingId: c.onboarding_id, contractId: String(c.id), ...extra });

async function onSent(contract, client) {
  if (!contract.onboarding_id) return;
  const moved = await moveStage(client, {
    onboardingId: contract.onboarding_id,
    from: ['documents_approved'],
    to: 'contract_sent',
    action: 'onboarding_contract_sent',
    actorAdminId: contract.sent_by,
    payload: contractPayload(contract),
  });
  if (!moved) {
    throw new ContractError('stage_changed', 'This hire has moved on since the page was opened. Refresh it and try again.');
  }
}

async function onSigned(contract, client) {
  if (!contract.onboarding_id) return;
  const moved = await moveStage(client, {
    onboardingId: contract.onboarding_id,
    from: ['contract_sent'],
    to: 'contract_signed',
    action: 'onboarding_contract_signed',
    payload: contractPayload(contract, { by: 'candidate' }),
  });
  if (!moved) console.warn(`[fac-recruit] contract ${contract.id} signed, but its hire was not at contract_sent; stage left as it was`);
}

const backToApproved = (action, actorOf) => async (contract, client) => {
  if (!contract.onboarding_id) return;
  await moveStage(client, {
    onboardingId: contract.onboarding_id,
    from: ['contract_sent'],
    to: 'documents_approved',
    action,
    actorAdminId: actorOf(contract),
    payload: contractPayload(contract),
  });
};

/** Idempotent: registering again replaces the 'onboarding' listeners. */
export function registerOnboardingContracts() {
  registerContractHooks(
    {
      onSent,
      onSigned,
      onWithdrawn: backToApproved('onboarding_contract_withdrawn', (c) => c.withdrawn_by),
      onExpired: backToApproved('onboarding_contract_expired', () => null),
    },
    { key: 'onboarding' },
  );
}

/** The hire a contract would be sent to: who, which role, which stage. */
export async function onboardingForContract(onboardingId, db = pool) {
  const { rows } = await db.query(
    `SELECT o.id, o.stage::text AS stage, a.id AS applicant_id, a.full_name, a.email, a.role
       FROM recruit_onboarding o
       JOIN recruit_interviews i ON i.id = o.interview_id
       JOIN recruit_applicants a ON a.id = i.applicant_id
      WHERE o.id = $1`,
    [onboardingId],
  );
  return rows[0] ?? null;
}

/** Contract signed -> hired. Only with a signed contract on record. */
export async function markHired({ onboardingId, admin }, db = pool) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT 1 FROM recruit_contracts WHERE onboarding_id = $1 AND status = 'signed' LIMIT 1`,
      [onboardingId],
    );
    const moved = rows[0]
      ? await moveStage(client, {
        onboardingId,
        from: ['contract_signed'],
        to: 'hired',
        action: 'onboarding_hired',
        actorAdminId: admin.id ?? null,
        payload: { onboardingId, by: admin.email },
      })
      : null;
    await client.query(moved ? 'COMMIT' : 'ROLLBACK');
    return Boolean(moved);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
