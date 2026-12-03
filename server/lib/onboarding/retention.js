import { pool } from '../db.js';
import { deleteIdDocument } from './documents.js';

/**
 * Deleting onboarding documents we are no longer entitled to keep.
 *
 * The second piece of code in the portal that destroys anything on purpose,
 * and it destroys the most sensitive thing the portal holds: a government ID
 * document and a bank account number. So it is written the way
 * lib/retention.js is written -- boring, and checkable before it runs:
 *
 *   · A period of 0, or no setting at all, deletes nothing.
 *   · `dryRun` reports exactly what would go without touching a byte.
 *   · Every deletion is in the audit trail BEFORE the file goes.
 *   · The onboarding row survives -- stage, decision, who decided. Answering
 *     a data-protection duty by erasing the record of how somebody was
 *     treated would be the wrong obligation entirely.
 *
 * ── What it deletes, and the clock it measures ─────────────────────────────
 *
 * One case, from the plan's table (0.1): a candidate who was NOT SELECTED.
 * Their ID document and bank details go `days` after the decision, measured
 * from `stage_changed_at` -- the moment the stage became not_selected.
 *
 * ── What it deliberately does NOT touch, and why ───────────────────────────
 *
 * The plan lists four other cases. Three cannot be implemented yet and one
 * was ruled out, so this sweep leaves them alone rather than guessing:
 *
 *   · "Submitted, then not proceeded with -- the decision to stop". There is
 *     no stop decision after documents arrive: nothing moves a record from
 *     documents_submitted back to not_selected. The clock has no start event,
 *     so inventing one here would mean deleting on inactivity instead.
 *   · "Contract sent, never signed". Those stages arrive with Phase 3.
 *   · documents_approved. Until Phase 3 exists there is nothing *after*
 *     approval, so every approved candidate sits at that stage indefinitely.
 *     Sweeping on age here would destroy the ID of somebody actively being
 *     hired, which is the one outcome worse than keeping it too long.
 *   · Hired. Ruled out of scope 2 Dec: payroll holds the details and the
 *     hand-off is manual, so there is nothing yet that records "transferred".
 *
 * Those records are COUNTED rather than quietly ignored --
 * `uncoveredRecords()` reports how many documents no rule will ever delete,
 * and Settings shows it. A retention policy with a silent gap in it is how a
 * passport scan is still on a disk three years later; a visible number is
 * something somebody can be asked about.
 */

const SETTING = 'retention.onboarding_docs_days';

/**
 * Days to keep a not-selected candidate's documents. 0 disables deletion.
 *
 * Days, not months, because the decided period is 30 days -- short enough
 * that expressing it in months would mean rounding a deletion deadline.
 *
 * A missing or nonsensical setting returns 0, and therefore deletes nothing.
 * Silence has to mean "keep", never "guess" -- the same rule the CV sweep
 * follows, and far more load-bearing here.
 */
export async function onboardingRetentionDays() {
  const { rows } = await pool.query('SELECT value FROM recruit_settings WHERE key = $1', [SETTING]);
  const value = Number(rows[0]?.value);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export async function setOnboardingRetentionDays(days) {
  // Capped at ten years: a number far larger is a typo, not a policy, and a
  // typo that keeps a passport scan for a century should not be accepted
  // silently.
  const value = Math.max(0, Math.min(3650, Math.floor(Number(days) || 0)));
  await pool.query(
    `INSERT INTO recruit_settings (key, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [SETTING, JSON.stringify(value)],
  );
  return value;
}

/*
 * What is due.
 *
 * `documents_deleted_at IS NULL` is what stops a swept row being reconsidered
 * every night -- without it, a row with nothing left to delete looks exactly
 * like work to do.
 *
 * The OR is there because the two things deleted can be absent independently:
 * a candidate may have submitted bank details and had their file already
 * removed by hand, or the reverse. Either one remaining is reason to sweep,
 * and the mark is then set once for both.
 */
const DUE = `
  SELECT o.id, o.stage_changed_at, o.id_document_key,
         (o.bank_details IS NOT NULL) AS has_bank,
         i.id AS interview_id,
         a.id AS applicant_id
    FROM recruit_onboarding o
    JOIN recruit_interviews i ON i.id = o.interview_id
    JOIN recruit_applicants a ON a.id = i.applicant_id
   WHERE o.stage = 'not_selected'
     AND o.documents_deleted_at IS NULL
     AND (o.id_document_key IS NOT NULL OR o.bank_details IS NOT NULL)
     AND o.stage_changed_at < now() - ($1 || ' days')::interval
   ORDER BY o.stage_changed_at
   LIMIT 500
`;

/** What would go, without deleting anything. */
export async function dueForOnboardingDeletion() {
  const days = await onboardingRetentionDays();
  if (days === 0) return { days, due: [] };

  const { rows } = await pool.query(DUE, [String(days)]);
  return { days, due: rows };
}

/*
 * Documents that no rule covers.
 *
 * Everything still holding an ID document or bank details at a stage this
 * sweep will never visit. Reported, not deleted -- see the header.
 */
const UNCOVERED = `
  SELECT o.stage::text AS stage, count(*)::int AS n
    FROM recruit_onboarding o
   WHERE o.documents_deleted_at IS NULL
     AND (o.id_document_key IS NOT NULL OR o.bank_details IS NOT NULL)
     AND o.stage <> 'not_selected'
   GROUP BY o.stage
   ORDER BY o.stage::text
`;

/**
 * How many candidates hold documents that nothing will ever delete, by stage.
 *
 * Shown in Settings so the gap in the policy is a number somebody can be
 * asked about rather than a silence.
 */
export async function uncoveredRecords() {
  const { rows } = await pool.query(UNCOVERED);
  return {
    total: rows.reduce((n, row) => n + row.n, 0),
    byStage: Object.fromEntries(rows.map((row) => [row.stage, row.n])),
  };
}

/**
 * Deletes the documents that are past their retention period.
 *
 * The row is marked and the audit written first, then the file removed. That
 * order is deliberate, and it is the same one the CV sweep uses: if the
 * process dies between the two, the worst case is a row saying the document
 * is gone while the file survives -- visible, and cleaned up by the next
 * sweep, because `deleteIdDocument` is asked for the key either way. The
 * other order would leave a record offering a download of nothing.
 */
export async function sweepExpiredOnboardingDocs({ dryRun = false } = {}) {
  const { days, due } = await dueForOnboardingDeletion();
  const summary = { days, considered: due.length, deleted: 0, missing: 0, banksCleared: 0, dryRun };

  if (days === 0 || due.length === 0) return summary;
  if (dryRun) return summary;

  for (const row of due) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        `UPDATE recruit_onboarding
            SET documents_deleted_at = now(),
                id_document_key = NULL,
                id_document_mime = NULL,
                id_document_size_bytes = NULL,
                bank_details = NULL,
                bank_holder_name = NULL,
                bank_name = NULL,
                updated_at = now()
          WHERE id = $1`,
        [row.id],
      );

      // Written before the file goes, so the record of the deletion cannot be
      // lost by a crash a moment later. `actor_email` stays null: this is the
      // system acting on a policy, not a person making a decision.
      //
      // The payload says WHAT was deleted but never any of it -- no account
      // number, no holder name. An audit row recording the data it was
      // written to justify destroying would defeat the whole exercise.
      await client.query(
        `INSERT INTO recruit_audit (applicant_id, action, payload)
         VALUES ($1, 'onboarding_documents_deleted', $2)`,
        [
          row.applicant_id,
          JSON.stringify({
            reason: 'retention',
            days,
            onboardingId: row.id,
            interviewId: row.interview_id,
            hadIdDocument: Boolean(row.id_document_key),
            hadBankDetails: row.has_bank === true,
          }),
        ],
      );

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`[fac-recruit] onboarding retention: could not mark ${row.id}:`, error.message);
      client.release();
      continue;
    }
    client.release();

    if (row.has_bank === true) summary.banksCleared += 1;

    if (row.id_document_key) {
      if (await deleteIdDocument(row.id_document_key)) summary.deleted += 1;
      else summary.missing += 1;
    }
  }

  console.log(
    `[fac-recruit] onboarding retention: deleted ${summary.deleted} ID document(s) ` +
      `not selected over ${days} days ago` +
      (summary.missing ? `, ${summary.missing} already gone from disk` : '') +
      (summary.banksCleared ? `, cleared ${summary.banksCleared} set(s) of bank details` : ''),
  );
  return summary;
}

/**
 * Runs the sweep once a day.
 *
 * ── ⚠ THIS DOES NOT RUN UNTIL THE CRM'S worker.js CALLS IT ─────────────────
 *
 * The same arrangement as the reminder sweep next door, and the same trap.
 * The portal repository has no worker; every sweep runs from the CRM's own
 * `routes/recruit/worker.js`, which the mirror deliberately never overwrites.
 * So mirroring this module is NOT enough -- one line has to be added there:
 *
 *     import { startOnboardingRetentionSweep } from './server/lib/onboarding/retention.js';
 *     ...
 *     startOnboardingRetentionSweep();
 *
 * Forget it and nothing is ever deleted. That failure is silent and it is the
 * expensive direction to fail in: the portal goes on holding ID documents it
 * has promised to destroy, and the only sign is a number in Settings that
 * nobody is looking at.
 *
 * Daily rather than hourly because the deadline is measured in days -- a
 * tighter schedule buys nothing but more chances to get it wrong. It runs
 * shortly after boot too, so a misconfiguration shows up immediately rather
 * than tomorrow.
 */
export function startOnboardingRetentionSweep({ intervalMs = 24 * 3_600_000 } = {}) {
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await sweepExpiredOnboardingDocs();
    } catch (error) {
      console.error('[fac-recruit] onboarding retention sweep failed:', error.message);
    } finally {
      running = false;
    }
  };

  const startup = setTimeout(tick, 90_000);
  startup.unref?.();

  const timer = setInterval(tick, intervalMs);
  timer.unref?.();

  return () => {
    clearTimeout(startup);
    clearInterval(timer);
  };
}

export const __retentionPolicy = { SETTING, DUE, UNCOVERED };
