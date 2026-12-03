import { pool } from '../db.js';
import { enqueue } from '../outbox.js';
import { CONTRACT_EXPIRY_DAYS, runContractHook } from './service.js';
import '../../templates/contracts.js';

/**
 * The two timed jobs for contracts: expire dead links, and remind once.
 *
 * ── Shape ──────────────────────────────────────────────────────────────────
 *
 * Each pass picks up to BATCH due ids with a cheap read (on the partial
 * expiry index), then handles each in its OWN short transaction whose UPDATE
 * repeats every condition. So:
 *
 *   · two processes running the sweep (standalone and the CRM, or two CRM
 *     workers) cannot double-handle a contract -- the loser's UPDATE matches
 *     nothing;
 *   · a contract being signed at that moment is never expired underneath the
 *     signature: the UPDATE waits for the signing lock, then finds it signed;
 *   · one bad row (a hook that throws) rolls back only itself.
 *
 * A link's expiry is already enforced where it is read and where it signs;
 * this sweep only makes the record say so, tells the hooks (onExpired --
 * onboarding moves the hire back), and clears the hash.
 *
 * ── The reminder ───────────────────────────────────────────────────────────
 *
 * Once per link, CONTRACT_REMINDER_HOURS after it was issued (default 48;
 * 0 turns reminders off). A link's issue time is its expiry minus the link
 * lifetime, so a reissued link earns its own reminder: reissuing clears
 * reminder_sent_at. The email carries NO link -- only the hash is stored --
 * and points the candidate at the email that does.
 */

const BATCH = 100;

export const reminderHours = (env = process.env) => {
  const raw = env.CONTRACT_REMINDER_HOURS;
  if (raw === undefined || raw === '') return 48;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 48;
};

async function eachInOwnTransaction(ids, work) {
  const done = [];
  if (!ids.length) return done;
  const client = await pool.connect();
  try {
    for (const id of ids) {
      try {
        await client.query('BEGIN');
        const result = await work(client, id);
        await client.query('COMMIT');
        if (result) done.push(result);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(`[fac-recruit] contract ${id}: sweep step failed: ${err.message}`);
      }
    }
  } finally {
    client.release();
  }
  return done;
}

const systemEvent = (client, contractId, name, detail) =>
  client.query(
    `INSERT INTO recruit_contract_events (contract_id, event, actor, detail) VALUES ($1, $2, 'system', $3::jsonb)`,
    [contractId, name, JSON.stringify(detail)],
  );

/** Mark contracts whose link has run out as expired. @returns ids expired */
export async function expireDueContracts({ now = new Date(), limit = BATCH } = {}) {
  const { rows } = await pool.query(
    `SELECT id FROM recruit_contracts
      WHERE token_hash IS NOT NULL AND token_expires_at <= $1 AND status IN ('sent', 'viewed')
      ORDER BY token_expires_at
      LIMIT $2`,
    [now, limit],
  );
  return eachInOwnTransaction(rows.map((r) => r.id), async (client, id) => {
    const { rows: expired } = await client.query(
      `UPDATE recruit_contracts
          SET status = 'expired', expired_at = $2, token_hash = NULL
        WHERE id = $1 AND token_hash IS NOT NULL AND token_expires_at <= $2 AND status IN ('sent', 'viewed')
        RETURNING *`,
      [id, now],
    );
    const row = expired[0];
    if (!row) return null;
    await systemEvent(client, row.id, 'expired', { link_expired_at: new Date(row.token_expires_at).toISOString() });
    await runContractHook('onExpired', row, client);
    return String(row.id);
  });
}

/** Send the one reminder for links that have waited long enough. @returns ids reminded */
export async function remindDueContracts({
  now = new Date(),
  hours = reminderHours(),
  expiryDays = CONTRACT_EXPIRY_DAYS,
  limit = BATCH,
} = {}) {
  if (!(hours > 0)) return [];
  // Issued at or before this instant <=> expires at or before this + lifetime.
  const dueBy = new Date(now.getTime() - hours * 3_600_000 + expiryDays * 86_400_000);
  const { rows } = await pool.query(
    `SELECT id FROM recruit_contracts
      WHERE token_hash IS NOT NULL AND status IN ('sent', 'viewed') AND reminder_sent_at IS NULL
        AND token_expires_at > $1 AND token_expires_at <= $2
      ORDER BY token_expires_at
      LIMIT $3`,
    [now, dueBy, limit],
  );
  return eachInOwnTransaction(rows.map((r) => r.id), async (client, id) => {
    const { rows: due } = await client.query(
      `UPDATE recruit_contracts
          SET reminder_sent_at = $2
        WHERE id = $1 AND token_hash IS NOT NULL AND status IN ('sent', 'viewed') AND reminder_sent_at IS NULL
          AND token_expires_at > $2 AND token_expires_at <= $3
        RETURNING *`,
      [id, now, dueBy],
    );
    const row = due[0];
    if (!row) return null;
    const expiresAt = new Date(row.token_expires_at).toISOString();
    await enqueue(client, {
      template: 'recruit.contract.reminder',
      toEmail: row.candidate_email,
      toName: row.candidate_name,
      vars: { candidateName: row.candidate_name, expiresAt },
      // Per link: a reissued link has a new expiry, so its reminder is new too.
      dedupeKey: `contract:${row.id}:reminder-${expiresAt}`,
    });
    await systemEvent(client, row.id, 'reminder_sent', { link_expires_at: expiresAt });
    return String(row.id);
  });
}

/** One pass of both. Expiry first, so nothing is reminded in its last second. */
export async function sweepContractsOnce(options = {}) {
  const expired = await expireDueContracts(options);
  const reminded = await remindDueContracts(options);
  return { expired, reminded };
}

/**
 * Runs the sweep on a timer (default every 15 minutes; neither job is urgent
 * to the minute). Unref'd, and never overlaps itself. Returns a stop function.
 */
export function startContractSweeps({ intervalMs = Number(process.env.CONTRACT_SWEEP_INTERVAL_MS || 15 * 60_000) } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const { expired, reminded } = await sweepContractsOnce();
      if (expired.length || reminded.length) {
        console.log(`[fac-recruit] contracts: ${expired.length} expired, ${reminded.length} reminded`);
      }
    } catch (err) {
      // The tables may not exist yet (migration not applied): say so, keep going.
      console.error('[fac-recruit] contract sweep failed:', err.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
