import { pool } from './db.js';
import { RULES_FOR_INTERVIEWER, RULE_FIELDS, pickRule, roleOverrides } from './roleRules.js';
import { roleKeys } from './interviewGuests.js';

/**
 * Interview hours per role, for the Settings screen (recruit_023).
 *
 * One default rule, and per role only the fields that differ: a field the
 * role does not set is the default's and follows it. The engine never sees
 * any of this -- it is handed the merged rule by pickRule, as before.
 *
 * Every statement is fixed text with parameters (the CRM's SQL gate refuses
 * SQL assembled at run time); a field a role inherits is written as NULL.
 */

/** The names the screen uses, and the column each one is. */
const FIELD_COLUMNS = Object.freeze({
  weekdays: 'weekdays',
  dayStart: 'day_start',
  dayEnd: 'day_end',
  slotMinutes: 'slot_minutes',
  minNoticeHours: 'min_notice_hours',
  maxDaysAhead: 'max_days_ahead',
  blocks: 'blocks',
  bookableUntil: 'bookable_until_on',
});

export const SLOT_OPTIONS = Object.freeze([15, 20, 30, 45, 60]);

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

/** `09:00:00` or `09:00` -> `09:00`. */
const hhmm = (v) => (v == null ? v : String(v).slice(0, 5));

/** A rule as the screen reads it, camelCase, times as HH:MM. */
export function ruleForScreen(rule) {
  if (!rule) return null;
  return {
    weekdays: rule.weekdays ?? null,
    dayStart: hhmm(rule.day_start),
    dayEnd: hhmm(rule.day_end),
    slotMinutes: rule.slot_minutes ?? null,
    minNoticeHours: rule.min_notice_hours ?? null,
    maxDaysAhead: rule.max_days_ahead ?? null,
    blocks: rule.blocks ?? null,
    bookableUntil: rule.bookable_until_on ?? null,
  };
}

/** Only the fields a role sets, in the screen's names. */
function overridesForScreen(overrides) {
  const out = {};
  for (const [name, column] of Object.entries(FIELD_COLUMNS)) {
    if (column in overrides) out[name] = name === 'dayStart' || name === 'dayEnd' ? hhmm(overrides[column]) : overrides[column];
  }
  return out;
}

/**
 * Whether recruit_023 has been applied: the default row has the column.
 * Before it, role rows are full copies and cannot hold an override, so the
 * screen says the database needs updating rather than saving half a change.
 */
const isReady = (rows) => rows.some((r) => !r.rule_role && Object.prototype.hasOwnProperty.call(r, 'bookable_until'));

/** Everything the screen shows for hours: the default, and each role. */
export async function loadRoleHours(interviewerId, db = pool) {
  const { rows } = await db.query(RULES_FOR_INTERVIEWER, [interviewerId]);
  const roles = {};
  for (const key of roleKeys()) {
    roles[key] = {
      overrides: overridesForScreen(roleOverrides(rows, key)),
      effective: ruleForScreen(pickRule(rows, key)),
    };
  }
  return { ready: isReady(rows), default: ruleForScreen(pickRule(rows, null)), roles };
}

/* ── validation ────────────────────────────────────────────────────────── */

function checkBlocks(blocks) {
  if (!Array.isArray(blocks)) throw badRequest('Breaks must be a list.');
  if (blocks.length > 6) throw badRequest('At most six breaks a day.');
  return blocks.map((b) => {
    const start = String(b?.start ?? '');
    const end = String(b?.end ?? '');
    if (!CLOCK.test(start) || !CLOCK.test(end)) throw badRequest('Break times must look like 13:00.');
    if (end <= start) throw badRequest('A break must end after it starts.');
    const label = String(b?.label ?? '').trim().slice(0, 40) || 'Lunch';
    return { start, end, label };
  });
}

/** A real calendar date, YYYY-MM-DD, or a 400. */
export function checkDate(value) {
  const v = String(value ?? '');
  if (!DATE.test(v)) throw badRequest('Dates must look like 2026-12-20.');
  const d = new Date(`${v}T12:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw badRequest('That is not a real date.');
  return v;
}

/**
 * One role's overrides from the request, validated. Every field is either
 * its value or null ("use the default"); a field left out is null too, so a
 * save always describes the role completely.
 */
export function cleanOverrides(fields = {}) {
  const f = fields && typeof fields === 'object' ? fields : {};
  const given = (k) => f[k] !== undefined && f[k] !== null && f[k] !== '';
  const out = {
    weekdays: null, dayStart: null, dayEnd: null, slotMinutes: null,
    minNoticeHours: null, maxDaysAhead: null, blocks: null, bookableUntil: null,
  };

  if (given('weekdays')) {
    if (!Array.isArray(f.weekdays)) throw badRequest('Working days must be a list.');
    const days = [...new Set(f.weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort();
    if (days.length === 0) throw badRequest('Pick at least one working day.');
    out.weekdays = days;
  }
  for (const k of ['dayStart', 'dayEnd']) {
    if (given(k)) {
      if (!CLOCK.test(String(f[k]))) throw badRequest('Times must look like 09:00.');
      out[k] = String(f[k]);
    }
  }
  if (given('slotMinutes')) {
    if (!SLOT_OPTIONS.includes(Number(f.slotMinutes))) throw badRequest('That interview length is not one of the options.');
    out.slotMinutes = Number(f.slotMinutes);
  }
  if (given('minNoticeHours')) {
    const n = Number(f.minNoticeHours);
    if (!Number.isInteger(n) || n < 0 || n > 720) throw badRequest('Notice must be 0 to 720 hours.');
    out.minNoticeHours = n;
  }
  if (given('maxDaysAhead')) {
    const n = Number(f.maxDaysAhead);
    if (!Number.isInteger(n) || n < 1 || n > 90) throw badRequest('Days ahead must be 1 to 90.');
    out.maxDaysAhead = n;
  }
  if (given('blocks')) out.blocks = checkBlocks(f.blocks);
  if (given('bookableUntil')) out.bookableUntil = checkDate(f.bookableUntil);
  return out;
}

/* ── saving ────────────────────────────────────────────────────────────── */

/**
 * Replaces one role's overrides. The row is created from the default's
 * interviewer and timezone the first time; the default row itself is never
 * touched here. Refused before recruit_023, and when the result would leave
 * the role a day that ends before it starts.
 */
export async function saveRoleHours({ interviewerId, role, fields }, db = pool) {
  if (!roleKeys().includes(role)) throw badRequest('That is not a role.');
  const o = cleanOverrides(fields);

  const { rows } = await db.query(RULES_FOR_INTERVIEWER, [interviewerId]);
  if (!rows.some((r) => !r.rule_role)) throw Object.assign(new Error('No rules for that interviewer.'), { status: 404 });
  if (!isReady(rows)) {
    throw Object.assign(new Error('Hours per role need the database update recruit_023 first.'), { status: 409 });
  }

  // Checked on the result, not the request: a role that only moves its end
  // can still end before the default's start.
  const def = pickRule(rows, null);
  const start = o.dayStart ?? hhmm(def.day_start);
  const end = o.dayEnd ?? hhmm(def.day_end);
  if (end <= start) throw badRequest('The day must end after it starts.');

  await db.query(
    `INSERT INTO recruit_availability_rules (
       interviewer_id, role, timezone, weekdays, day_start, day_end,
       slot_minutes, min_notice_hours, max_days_ahead, blocks, bookable_until
     )
     SELECT d.interviewer_id, $2::recruit_role, d.timezone, $3::smallint[], $4::time, $5::time,
            $6::smallint, $7::smallint, $8::smallint, $9::jsonb, $10::date
       FROM recruit_availability_rules d
      WHERE d.interviewer_id = $1 AND d.role IS NULL
     ON CONFLICT (interviewer_id, role) WHERE role IS NOT NULL DO UPDATE
        SET weekdays = EXCLUDED.weekdays,
            day_start = EXCLUDED.day_start,
            day_end = EXCLUDED.day_end,
            slot_minutes = EXCLUDED.slot_minutes,
            min_notice_hours = EXCLUDED.min_notice_hours,
            max_days_ahead = EXCLUDED.max_days_ahead,
            blocks = EXCLUDED.blocks,
            bookable_until = EXCLUDED.bookable_until,
            updated_at = now()`,
    [
      interviewerId,
      role,
      o.weekdays,
      o.dayStart,
      o.dayEnd,
      o.slotMinutes,
      o.minNoticeHours,
      o.maxDaysAhead,
      o.blocks === null ? null : JSON.stringify(o.blocks),
      o.bookableUntil,
    ],
  );
  return loadRoleHours(interviewerId, db);
}

/**
 * The default's last bookable date, or null for none. Its own statement so
 * the existing hours save stays exactly as it was, and a database without
 * recruit_023 refuses only this.
 */
export async function saveDefaultUntil({ interviewerId, bookableUntil }, db = pool) {
  const until = bookableUntil === null || bookableUntil === '' || bookableUntil === undefined ? null : checkDate(bookableUntil);
  const { rows } = await db.query(RULES_FOR_INTERVIEWER, [interviewerId]);
  if (!isReady(rows)) {
    throw Object.assign(new Error('A last booking date needs the database update recruit_023 first.'), { status: 409 });
  }
  await db.query(
    `UPDATE recruit_availability_rules
        SET bookable_until = $2::date, updated_at = now()
      WHERE interviewer_id = $1 AND role IS NULL`,
    [interviewerId, until],
  );
  return until;
}

export { RULE_FIELDS };
