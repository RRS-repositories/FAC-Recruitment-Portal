import { pool } from '../db.js';
import { readEvidence } from './evidenceStore.js';
import { CONTRACT_TEMPLATES, contractTemplate } from './templates.js';

/**
 * What the manager's Contracts screen reads: the list, one contract with its
 * timeline, and the stored PDF.
 *
 * ── "Expired" between sweeps ───────────────────────────────────────────────
 *
 * The expiry sweep (sweeps.js) moves a contract to status 'expired', but only
 * every few minutes. Until it runs, a link can be out of date while the row
 * still says 'sent'. The list therefore shows the EFFECTIVE status -- a live status
 * whose link has run out reads as expired -- so the screen never claims a
 * contract is waiting on a link that no longer works. Signing already
 * refuses an expired link on its own.
 */

export const PAGE_SIZE = 25;

/** The filters the screen offers. 'unsigned' is sent + viewed with a working link. */
export const LIST_FILTERS = Object.freeze(['unsigned', 'sent', 'viewed', 'signed', 'expired', 'withdrawn']);

const EFFECTIVE = `CASE WHEN c.status IN ('sent', 'viewed') AND c.token_expires_at <= now() THEN 'expired' ELSE c.status END`;

/*
 * A contract's role, for the role chips: its hire's role when it was sent
 * from an onboarding record; otherwise -- sent from the Contracts page, with
 * no hire -- the role its template belongs to, when that is exactly one
 * ($ROLE_TEMPLATES lists those templates' keys for the chosen role).
 */
const ROLE_MATCHES = (role, templates) => `(${role}::text IS NULL OR COALESCE(
    (SELECT ap.role::text
       FROM recruit_onboarding o, recruit_interviews iv, recruit_applicants ap
      WHERE o.id = c.onboarding_id AND iv.id = o.interview_id AND ap.id = iv.applicant_id),
    CASE WHEN c.onboarding_id IS NULL AND c.template_key = ANY(${templates}::text[]) THEN ${role}::text END
  ) = ${role}::text)`;

/** Template keys whose only role is `role`. */
export const templatesOnlyFor = (role) =>
  Object.values(CONTRACT_TEMPLATES).filter((t) => t.roles.length === 1 && t.roles[0] === role).map((t) => t.key);

/**
 * One page of contracts, newest first, plus a count for every filter.
 *
 * @param {{ filter?: string, q?: string, page?: number }} opts
 */
export async function listContracts({ filter = null, q = '', page = 1, role = null } = {}, db = pool) {
  // One fixed statement: the filter and the search are parameters, NULL when
  // not used, so no SQL text is put together at run time (the CRM's SQL gate
  // refuses any that is). 'unsigned' is sent + viewed with a working link; it
  // is never an effective status itself, so the two filter arms cannot both
  // match. An unknown filter is ignored, as before.
  const status = LIST_FILTERS.includes(filter) ? filter : null;
  const search = String(q ?? '').trim().slice(0, 120);
  const pattern = search ? `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
  const pageNo = Math.max(1, Math.min(10_000, Number.parseInt(page, 10) || 1));
  const roleKey = typeof role === 'string' && /^[a-z_]{1,40}$/.test(role) ? role : null;
  const params = [status, pattern, PAGE_SIZE, (pageNo - 1) * PAGE_SIZE, roleKey, templatesOnlyFor(roleKey)];

  const [{ rows }, { rows: countRows }] = await Promise.all([
    db.query(
      `SELECT c.id, c.candidate_name, c.candidate_email, c.template_key, c.onboarding_id,
              ${EFFECTIVE} AS status, c.sent_at, c.first_viewed_at, c.signed_at, c.withdrawn_at,
              c.token_expires_at, a.email AS sent_by_email, a.full_name AS sent_by_name,
              count(*) OVER () AS total
         FROM recruit_contracts c
         LEFT JOIN recruit_admins a ON a.id = c.sent_by
        WHERE ($1::text IS NULL
               OR ($1::text = 'unsigned' AND ${EFFECTIVE} IN ('sent', 'viewed'))
               OR ${EFFECTIVE} = $1::text)
          AND ($2::text IS NULL OR c.candidate_name ILIKE $2::text OR c.candidate_email ILIKE $2::text)
          AND ${ROLE_MATCHES('$5', '$6')}
        ORDER BY c.sent_at DESC, c.id DESC
        LIMIT $3 OFFSET $4`,
      params,
    ),
    // The filter cards count the chosen role only, so they agree with the list.
    db.query(
      `SELECT ${EFFECTIVE} AS status, count(*)::int AS n FROM recruit_contracts c
        WHERE ${ROLE_MATCHES('$1', '$2')} GROUP BY 1`,
      [roleKey, templatesOnlyFor(roleKey)],
    ),
  ]);

  const counts = Object.fromEntries(['sent', 'viewed', 'signed', 'expired', 'withdrawn'].map((s) => [s, 0]));
  for (const r of countRows) counts[r.status] = r.n;
  counts.unsigned = counts.sent + counts.viewed;
  counts.all = counts.unsigned + counts.signed + counts.expired + counts.withdrawn;

  return {
    page: pageNo,
    pageSize: PAGE_SIZE,
    total: Number(rows[0]?.total ?? 0),
    counts,
    contracts: rows.map(({ total, ...row }) => ({
      ...row,
      id: String(row.id),
      template_label: contractTemplate(row.template_key)?.label ?? row.template_key,
    })),
  };
}

/**
 * One contract: what was sent (the frozen fields), its timeline, and what
 * became of its emails. No token, no hashes beyond the document's own.
 */
export async function getContract(contractId, db = pool) {
  const id = String(contractId ?? '');
  if (!/^[1-9][0-9]{0,18}$/.test(id)) return null;

  const [{ rows }, { rows: events }, { rows: emails }] = await Promise.all([
    db.query(
      `SELECT c.id, c.onboarding_id, c.template_key, c.template_version, c.fields,
              c.candidate_name, c.candidate_email, c.status AS stored_status, ${EFFECTIVE} AS status,
              c.unsigned_pdf_sha256, c.signed_pdf_sha256, c.signed_pdf_key IS NOT NULL AS has_signed_pdf,
              c.token_expires_at, c.sent_at, c.first_viewed_at, c.signed_at,
              c.withdrawn_at, c.withdraw_reason,
              sender.email AS sent_by_email, sender.full_name AS sent_by_name,
              withdrawer.email AS withdrawn_by_email
         FROM recruit_contracts c
         LEFT JOIN recruit_admins sender ON sender.id = c.sent_by
         LEFT JOIN recruit_admins withdrawer ON withdrawer.id = c.withdrawn_by
        WHERE c.id = $1`,
      [id],
    ),
    db.query(
      `SELECT e.event, e.actor, e.detail, e.created_at, a.email AS actor_email
         FROM recruit_contract_events e
         LEFT JOIN recruit_admins a ON a.id = e.actor_admin_id
        WHERE e.contract_id = $1
        ORDER BY e.created_at, e.id`,
      [id],
    ),
    // The emails this contract caused, by their dedupe key. Delivery state
    // is shown as it is -- queued, sent, or cancelled and why -- because
    // "we sent it" and "it was queued while notifications were off" look
    // identical from the outside.
    db.query(
      `SELECT template, created_at, send_after, sent_at, cancelled_at, last_error, attempts
         FROM recruit_outbox
        WHERE dedupe_key LIKE $1
        ORDER BY created_at`,
      [`contract:${id}:%`],
    ),
  ]);
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    id: String(row.id),
    template_label: contractTemplate(row.template_key)?.label ?? row.template_key,
    events,
    emails,
  };
}

/**
 * Every contract sent from one hire's onboarding record, newest first --
 * what the onboarding panel shows. A handful per hire, on its own index.
 */
export async function contractsForOnboarding(onboardingId, db = pool) {
  const { rows } = await db.query(
    `SELECT c.id, ${EFFECTIVE} AS status, c.status AS stored_status, c.sent_at, c.first_viewed_at,
            c.signed_at, c.withdrawn_at, c.token_expires_at, c.fields ->> 'commencement_date' AS commencement_date,
            a.email AS sent_by_email
       FROM recruit_contracts c
       LEFT JOIN recruit_admins a ON a.id = c.sent_by
      WHERE c.onboarding_id = $1
      ORDER BY c.sent_at DESC, c.id DESC
      LIMIT 20`,
    [onboardingId],
  );
  return rows.map((r) => ({ ...r, id: String(r.id) }));
}

/**
 * The latest contract of each of these hires, keyed by onboarding id -- what
 * the onboarding list's Contract and Start date columns show. One query for
 * the whole page, on the onboarding index.
 */
export async function latestContractsFor(onboardingIds, db = pool) {
  if (!onboardingIds.length) return {};
  const { rows } = await db.query(
    `SELECT DISTINCT ON (c.onboarding_id)
            c.onboarding_id, c.id, ${EFFECTIVE} AS status, c.sent_at, c.signed_at,
            c.fields ->> 'commencement_date' AS commencement_date
       FROM recruit_contracts c
      WHERE c.onboarding_id = ANY($1::uuid[])
      ORDER BY c.onboarding_id, c.sent_at DESC, c.id DESC`,
    [onboardingIds],
  );
  return Object.fromEntries(rows.map(({ onboarding_id: key, ...r }) => [key, { ...r, id: String(r.id) }]));
}

/**
 * A stored PDF, checked against the hash the database recorded. Tampered or
 * missing bytes are refused, never served.
 *
 * @param {'unsigned'|'signed'} which
 * @returns {Promise<{ ok: true, buffer: Buffer, fileName: string } | { ok: false, reason: string }>}
 */
export async function readContractPdf(contractId, which = 'unsigned', db = pool) {
  const id = String(contractId ?? '');
  if (!/^[1-9][0-9]{0,18}$/.test(id)) return { ok: false, reason: 'not_found' };
  const { rows } = await db.query(
    `SELECT unsigned_pdf_key, unsigned_pdf_sha256, signed_pdf_key, signed_pdf_sha256
       FROM recruit_contracts WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) return { ok: false, reason: 'not_found' };
  const key = which === 'signed' ? row.signed_pdf_key : row.unsigned_pdf_key;
  const sha = which === 'signed' ? row.signed_pdf_sha256 : row.unsigned_pdf_sha256;
  if (!key) return { ok: false, reason: 'not_found' };
  const read = await readEvidence({ key, expectedSha256: sha });
  if (!read.ok) return { ok: false, reason: read.reason };
  // A number, never a name: the file name is not a list of who signed.
  return { ok: true, buffer: read.buffer, fileName: `contract-${id}${which === 'signed' ? '-signed' : ''}.pdf` };
}

/**
 * A manager looked at, or checked, a contract. Appended to its timeline so
 * the record says who opened a signed contract and when -- the CRM keeps the
 * same trail for agreements. Only a named account is recorded (the events
 * table requires a manager to have an id); the setup login leaves no row.
 */
export async function recordManagerEvent(contractId, event, adminId, detail = null, db = pool) {
  if (!Number.isInteger(adminId)) return false;
  await db.query(
    `INSERT INTO recruit_contract_events (contract_id, event, actor, actor_admin_id, detail)
     SELECT id, $2, 'manager', $3, $4::jsonb FROM recruit_contracts WHERE id = $1`,
    [String(contractId), event, adminId, detail === null ? null : JSON.stringify(detail)],
  );
  return true;
}
