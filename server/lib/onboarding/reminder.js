import { pool } from '../db.js';
import { isEnabled } from '../flags.js';
import { enqueue } from '../outbox.js';
import { dedupeKey } from '../outboxPolicy.js';

/**
 * A nudge before a document link runs out.
 *
 * A selected candidate gets their link in the Selected email and has the
 * role's own window to use it. Without this, a link that goes unused simply
 * expires: nothing chases the candidate, and a manager finds out by noticing.
 *
 * ── ⚠ THIS DOES NOT RUN UNTIL THE CRM'S worker.js CALLS IT ─────────────────
 *
 * The portal repository has no worker. `server/` is index.js and router.js;
 * every sweep runs from the CRM's own `routes/recruit/worker.js`, which calls
 * startOutboxWorker, startRetentionSweep, startNoShowSweep and the rest.
 *
 * That file is CRM-only and the mirror deliberately never overwrites it, so
 * mirroring this module is NOT enough — one line has to be added there:
 *
 *     import { startOnboardReminderSweep } from './server/lib/onboarding/reminder.js';
 *     ...
 *     startOnboardReminderSweep();
 *
 * Forget it and this fails silently: no error, no reminder, and nobody finds
 * out until a candidate's link expires unchased. Said here because the header
 * of the file you are reading is the only place somebody is certain to look.
 *
 * ── What it does ───────────────────────────────────────────────────────────
 *
 * Per tick: find links expiring inside the window that have had nothing
 * submitted, queue one reminder each, and record that it went. Behind
 * `recruitment_onboarding` — switched off, it does nothing at all.
 *
 * ── What it deliberately does not do ───────────────────────────────────────
 *
 * It does not extend the link, cancel anything, or change a stage. It sends
 * one email. Nothing about a candidate's standing changes because they have
 * been slow, and the email says to reply for a new link rather than quietly
 * moving the deadline.
 *
 * It never reminds twice. `reminder_sent_at` is set in the same transaction
 * as the queue, so a tick overlapping the last cannot double-send, and the
 * outbox's dedupe key is a second guard behind that.
 */

const INTERVAL_MS = Number(process.env.ONBOARD_REMINDER_INTERVAL_MS || 3_600_000);
const BATCH = Number(process.env.ONBOARD_REMINDER_BATCH || 20);
/** How long before expiry to nudge. Three days of a seven-day link. */
const DAYS_BEFORE = Number(process.env.ONBOARD_REMINDER_DAYS_BEFORE || 3);

/*
 * `FOR UPDATE SKIP LOCKED`: two workers, or a tick overlapping the last, must
 * not both remind the same candidate. The index this uses is
 * idx_recruit_onboarding_doc_expiry, which is partial on exactly these
 * conditions — a live token with nothing submitted.
 */
const DUE = `
  SELECT o.id, o.doc_token_expires_at,
         a.id AS applicant_id, a.full_name, a.email, a.role
    FROM recruit_onboarding o
    JOIN recruit_interviews i ON i.id = o.interview_id
    JOIN recruit_applicants a ON a.id = i.applicant_id
   WHERE o.doc_token_hash IS NOT NULL
     AND o.documents_submitted_at IS NULL
     AND o.reminder_sent_at IS NULL
     AND o.doc_token_expires_at > now()
     AND o.doc_token_expires_at <= now() + ($1 || ' days')::interval
   ORDER BY o.doc_token_expires_at
   LIMIT $2
     FOR UPDATE OF o SKIP LOCKED
`;

/** Whole days left, rounded up, so "0.4 days" reads as tomorrow and not today. */
const daysLeft = (expiresAt, now = new Date()) =>
  Math.max(1, Math.ceil((new Date(expiresAt).getTime() - now.getTime()) / 86_400_000));

export async function sweepOnboardReminders() {
  if (!(await isEnabled('recruitment_onboarding'))) return 0;

  const client = await pool.connect();
  let sent = 0;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(DUE, [String(DAYS_BEFORE), BATCH]);

    for (const row of rows) {
      /*
       * No token is passed, and none is minted.
       *
       * Only the hash is stored, so the link cannot be rebuilt -- and the
       * email deliberately carries none. It points at the Selected email the
       * candidate already has and offers a new link on reply. Decided 2 Dec;
       * the reasoning is in the template header.
       *
       * So all this sweep sends is the nudge and how long is left.
       */
      await enqueue(client, {
        template: 'recruit.onboard.reminder',
        toEmail: row.email,
        toName: row.full_name,
        applicantId: row.applicant_id,
        vars: { daysLeft: daysLeft(row.doc_token_expires_at) },
        dedupeKey: dedupeKey('onboard-reminder', row.id),
      });

      await client.query(
        'UPDATE recruit_onboarding SET reminder_sent_at = now(), updated_at = now() WHERE id = $1',
        [row.id],
      );

      sent += 1;
      console.log(`[fac-recruit] onboarding reminder queued for ${row.id}`);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[fac-recruit] onboarding reminder sweep failed:', error.message);
  } finally {
    client.release();
  }
  return sent;
}

export function startOnboardReminderSweep() {
  const timer = setInterval(() => {
    sweepOnboardReminders().catch((error) =>
      console.error('[fac-recruit] onboarding reminder tick failed:', error.message),
    );
  }, INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

export const __reminderPolicy = { INTERVAL_MS, BATCH, DAYS_BEFORE, daysLeft, DUE };
