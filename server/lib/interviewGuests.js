import { pool } from './db.js';
import { extendedRole } from './extendedRoles.js';
import { extraGuests } from './googleCalendar.js';
import { ROLE_BY_API_KEY } from './roles.js';

/**
 * Who else is put on an interview's Google invite, so they join the Meet
 * without knocking (see the long note on extraGuests in googleCalendar.js:
 * being on the invite is what admits somebody, and only when they open the
 * link signed into that Google account).
 *
 * Two lists, decided 4 Dec 2026:
 *
 *   common      on EVERY interview, whatever the role
 *   roles[key]  added on top for that role's interviews only -- never instead
 *
 * Until 4 Dec both lived in .env only (RECRUIT_GOOGLE_EXTRA_GUESTS, and the
 * key a role names in `calendar.extraGuestsEnv`), so changing a person needed
 * a deploy. They are now kept in recruit_settings under one key and edited on
 * the Settings screen. Until somebody saves them there, the .env lists are
 * used exactly as before -- the day this ships, nothing changes.
 *
 * As before, role guests are also emailed the booking (notify.js): the portal
 * tells Google to send no invitations, so without our email they would never
 * hear of it. Common guests are on the invite only, as they always were.
 *
 * The addresses are real people's: they live in the database or .env, never
 * in this public repository.
 */

export const GUESTS_KEY = 'interview.guests';

/** At most this many per list: an invite, not a mailing list. */
export const MAX_GUESTS = 25;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Every role the portal knows, as recruit_role values. */
export const roleKeys = () => Object.keys(ROLE_BY_API_KEY);

/** The lists .env describes: what applies until Settings saves its own. */
export function envGuestLists(env = process.env) {
  const roles = {};
  for (const key of roleKeys()) {
    const envKey = extendedRole(key)?.calendar?.extraGuestsEnv;
    roles[key] = envKey ? extraGuests(env, envKey) : [];
  }
  return { common: extraGuests(env), roles };
}

/** Lower-cased, de-duplicated, addresses only. Throws a 400 on a bad one. */
export function cleanList(list, label = 'guest list') {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw badRequest(`The ${label} must be a list of email addresses.`);
  const seen = new Set();
  for (const raw of list) {
    const email = String(raw ?? '').trim().toLowerCase();
    if (!email) continue;
    if (email.length > 254 || !EMAIL.test(email)) throw badRequest(`"${String(raw).slice(0, 80)}" is not an email address.`);
    seen.add(email);
  }
  if (seen.size > MAX_GUESTS) throw badRequest(`At most ${MAX_GUESTS} guests in the ${label}.`);
  return [...seen];
}

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

/**
 * Both lists as they apply now, and where they come from.
 *
 * @returns {Promise<{ source: 'settings'|'server', common: string[],
 *   roles: Record<string, string[]>, updatedAt: string|null, updatedBy: string|null }>}
 */
export async function loadGuestLists(db = pool) {
  const { rows } = await db.query('SELECT value, updated_at FROM recruit_settings WHERE key = $1', [GUESTS_KEY]);
  const stored = rows[0]?.value;
  if (!stored || typeof stored !== 'object') {
    return { source: 'server', ...envGuestLists(), updatedAt: null, updatedBy: null };
  }
  const roles = {};
  for (const key of roleKeys()) roles[key] = Array.isArray(stored.roles?.[key]) ? stored.roles[key] : [];
  return {
    source: 'settings',
    common: Array.isArray(stored.common) ? stored.common : [],
    roles,
    updatedAt: rows[0].updated_at ?? null,
    updatedBy: stored.updatedBy ?? null,
  };
}

/**
 * The guests for one interview: the common list and the role's own, each
 * address once. A failure to read the setting falls back to .env rather than
 * failing the Meet link -- an invite with the old guests is better than an
 * interview with no link.
 *
 * @returns {Promise<{ common: string[], role: string[] }>}
 */
export async function guestsFor(role, db = pool) {
  let lists;
  try {
    lists = await loadGuestLists(db);
  } catch (error) {
    console.error('[fac-recruit] guest lists unreadable, using .env:', error.message);
    lists = envGuestLists();
  }
  // Not de-duplicated against each other here: the invite does that
  // (interviewAttendees), and a role guest who is also on the common list
  // must still get the booking email the role list promises.
  return { common: lists.common ?? [], role: lists.roles?.[role] ?? [] };
}

/**
 * Saves both lists. The whole setting is written each time, so after the
 * first save the .env lists no longer apply -- what Settings shows is what
 * every invite gets.
 */
export async function saveGuestLists({ common, roles }, { adminEmail = null } = {}, db = pool) {
  const known = new Set(roleKeys());
  const unknown = Object.keys(roles ?? {}).filter((k) => !known.has(k));
  if (unknown.length) throw badRequest(`Not a role: ${unknown.join(', ')}.`);

  const value = { common: cleanList(common, 'list for every interview'), roles: {}, updatedBy: adminEmail };
  for (const key of known) value.roles[key] = cleanList(roles?.[key], `${ROLE_BY_API_KEY[key]?.title ?? key} list`);

  await db.query(
    `INSERT INTO recruit_settings (key, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [GUESTS_KEY, JSON.stringify(value)],
  );
  return loadGuestLists(db);
}
