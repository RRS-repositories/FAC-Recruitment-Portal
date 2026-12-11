import { pool } from './db.js';
import { ROLE_BY_API_KEY } from './roles.js';
import { roleKeys } from './interviewGuests.js';

/**
 * Who a role's interviews are WITH, when it is not the default interviewer.
 *
 * Decided 4 Dec 2026: "interviewer only, shared diary". A role may name its
 * own interviewer, and that person replaces the default one everywhere the
 * interviewer is a PERSON:
 *
 *   - the guest on the Google invite (meetLink.js), so they join without knocking
 *   - the "a candidate has booked" email (notify.js)
 *   - the name in the candidate's emails and on the booking page
 *   - the name in the interview chat post
 *
 * What it deliberately does NOT change is the DIARY. Every interview still
 * belongs to the one interviewer row (recruit_interviewers), whose hours, role
 * hours, blocked time and booking lock decide when a slot is free -- so two
 * interviews still never overlap, whatever the role. The Google event is
 * still created on the one account behind RECRUIT_GOOGLE_REFRESH_TOKEN, as
 * before; the interviewer has only ever been a guest on it.
 *
 * Kept in recruit_settings under one key, so no migration. A role with no
 * entry follows the default, which is exactly what happened before.
 *
 * The names and addresses are real people's: they live in the database,
 * never in this public repository.
 */

export const INTERVIEWERS_KEY = 'interview.interviewers';

/** What the default interviewer is called in the candidate's invitation. */
export const DEFAULT_TITLE = 'Admin Manager';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LIMITS = { name: 120, email: 254, title: 60 };

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

/** True for a zone Intl knows ("Africa/Johannesburg"); false for anything else. */
export function isTimeZone(zone) {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * One role's interviewer from a form, or null for "use the default".
 * Name and email are required together; job title and timezone are optional
 * (no title: the invitation names them without one; no zone: the default
 * interviewer's).
 */
export function cleanInterviewer(input) {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw badRequest('The interviewer must be a name and an email address.');

  const name = String(input.name ?? '').trim().replace(/\s+/g, ' ');
  const email = String(input.email ?? '').trim().toLowerCase();
  const title = String(input.title ?? '').trim().replace(/\s+/g, ' ');
  const timezone = String(input.timezone ?? '').trim();

  if (!name) throw badRequest('Enter the interviewer’s name.');
  if (name.length > LIMITS.name) throw badRequest(`The name can be at most ${LIMITS.name} characters.`);
  if (!email) throw badRequest('Enter the interviewer’s email address.');
  if (email.length > LIMITS.email || !EMAIL.test(email)) throw badRequest('Enter a valid email address for the interviewer.');
  if (title.length > LIMITS.title) throw badRequest(`The job title can be at most ${LIMITS.title} characters.`);
  if (timezone && !isTimeZone(timezone)) throw badRequest('Choose a timezone from the list.');

  return { name, email, title: title || null, timezone: timezone || null };
}

/**
 * Every role's own interviewer, or null where the role follows the default.
 *
 * @returns {Promise<{ roles: Record<string, null|{name,email,title,timezone}>,
 *   updatedAt: string|null, updatedBy: string|null }>}
 */
export async function loadRoleInterviewers(db = pool) {
  const { rows } = await db.query('SELECT value, updated_at FROM recruit_settings WHERE key = $1', [INTERVIEWERS_KEY]);
  const stored = rows[0]?.value;
  const roles = {};
  for (const key of roleKeys()) {
    const entry = stored?.roles?.[key];
    // Re-cleaned on the way out, so a hand-edited row cannot put a bad
    // address on an invite. A bad entry reads as "the default".
    let clean = null;
    try {
      clean = cleanInterviewer(entry);
    } catch {
      clean = null;
    }
    roles[key] = clean;
  }
  return { roles, updatedAt: rows[0]?.updated_at ?? null, updatedBy: stored?.updatedBy ?? null };
}

/**
 * The interviewer for one interview: the role's own, or the default.
 *
 * `base` is the interview's own interviewer row as the caller read it --
 * { name, email, timezone }. A failure to read the setting falls back to it:
 * an email naming the default interviewer is better than no email.
 *
 * @returns {Promise<{ name, email, timezone, title, own: boolean }>}
 */
export async function interviewerFor(role, base, db = pool) {
  const fallback = {
    name: base?.name ?? null,
    email: base?.email ?? null,
    timezone: base?.timezone ?? null,
    title: DEFAULT_TITLE,
    own: false,
  };
  if (!role) return fallback;
  let own = null;
  try {
    own = (await loadRoleInterviewers(db)).roles[role] ?? null;
  } catch (error) {
    console.error('[fac-recruit] role interviewers unreadable, using the default:', error.message);
  }
  if (!own) return fallback;
  return { name: own.name, email: own.email, timezone: own.timezone ?? fallback.timezone, title: own.title, own: true };
}

/** Sets one role's interviewer, or clears it with `interviewer: null`. */
export async function saveRoleInterviewer({ role, interviewer }, { adminEmail = null } = {}, db = pool) {
  if (!ROLE_BY_API_KEY[role]) throw badRequest('Not a role.');
  const clean = cleanInterviewer(interviewer);

  const current = await loadRoleInterviewers(db);
  const roles = { ...current.roles, [role]: clean };
  // Only the roles that have one are stored: a role missing from the row is
  // "the default", the same as one stored as null.
  const value = {
    roles: Object.fromEntries(Object.entries(roles).filter(([, v]) => v)),
    updatedBy: adminEmail,
  };

  await db.query(
    `INSERT INTO recruit_settings (key, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [INTERVIEWERS_KEY, JSON.stringify(value)],
  );
  return loadRoleInterviewers(db);
}
