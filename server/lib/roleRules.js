/**
 * Which booking rule a candidate's slots come from.
 *
 * A rule row now carries an optional role (recruit_018). The row with no role
 * is the default and has always existed; a role with a row of its own uses it
 * instead. Nothing else about availability changes: the engine is handed a
 * rule and works exactly as it did -- this only decides which one.
 *
 * Since recruit_023 a role's row is an OVERRIDE, field by field: a field left
 * NULL on it is the default's, and follows the default when the default
 * changes. Before 023 a role row was a full copy -- every field set -- and
 * merging a full copy changes nothing, so the same code serves both.
 *
 * Written so a database WITHOUT recruit_018 or recruit_023 still works:
 * `role` and `bookable_until` are read through to_jsonb rather than by name,
 * and a server that finds no per-role row falls back to the default, which is
 * every role's rule today.
 */

/**
 * Every rule for one interviewer.
 *
 * $1 interviewer id. One round trip, so the booking path keeps the shape it
 * had: `pickRule` below does the choosing, and is pure.
 *
 * `bookable_until_on` is the last bookable date as plain text (YYYY-MM-DD):
 * a `date` read by name arrives as a JavaScript Date at local midnight, which
 * is a day out in half the world. Through to_jsonb it is the calendar date
 * the manager typed, and NULL on a database without the column.
 */
export const RULES_FOR_INTERVIEWER = `
  SELECT r.*, to_jsonb(r) ->> 'role' AS rule_role,
         to_jsonb(r) ->> 'bookable_until' AS bookable_until_on
    FROM recruit_availability_rules r
   WHERE r.interviewer_id = $1
`;

/**
 * The fields a role may override. Everything else on a role row -- its id,
 * its role, its timezone -- is its own.
 */
export const RULE_FIELDS = Object.freeze([
  'weekdays',
  'day_start',
  'day_end',
  'slot_minutes',
  'buffer_minutes',
  'min_notice_hours',
  'max_days_ahead',
  'blocks',
  'bookable_until_on',
]);

const unset = (v) => v === null || v === undefined;

/**
 * The rule that applies to `role`: the default with the role's own values
 * laid over it. Null when the interviewer has no rules at all, which the
 * caller already treats as "no availability is configured".
 *
 * Returns the stored row itself when there is nothing to inherit -- a role
 * row that sets every field, or a role with no row -- so a rule that was
 * never an override is exactly the object it always was.
 */
export function pickRule(rows, role) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const mine = role ? rows.find((r) => r.rule_role === role) : null;
  // A row whose role is NULL. Also the only row on a database that has not
  // had recruit_018, where `rule_role` is undefined for every row.
  const fallback = rows.find((r) => !r.rule_role) ?? null;
  if (!mine || !fallback) return mine ?? fallback;

  const inherits = RULE_FIELDS.filter((f) => unset(mine[f]) && !unset(fallback[f]));
  if (inherits.length === 0) return mine;
  const merged = { ...mine };
  for (const f of inherits) merged[f] = fallback[f];
  return merged;
}

/**
 * What a role sets for itself: the fields of its row that are not NULL, or
 * an empty object when it has no row. For the Settings screen, which shows
 * each field as the role's own or as inherited.
 */
export function roleOverrides(rows, role) {
  const mine = Array.isArray(rows) && role ? rows.find((r) => r.rule_role === role) : null;
  if (!mine) return {};
  return Object.fromEntries(RULE_FIELDS.filter((f) => !unset(mine[f])).map((f) => [f, mine[f]]));
}
