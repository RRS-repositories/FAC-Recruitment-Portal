/**
 * Why a candidate was not selected after their interview.
 *
 * Shared because the two halves must agree on the codes: the dashboard offers
 * them, the server stores and validates them, and a code stored that the
 * dropdown no longer offers is a record nobody can read.
 *
 * ── These reasons are NEVER sent to the candidate ───────────────────────────
 *
 * This is the one way the module differs from declineReasons.js, and the
 * difference is deliberate, so it is said here rather than left to be noticed:
 * a declined APPLICATION can carry its reason into the email, because the
 * reasons there are things the candidate can act on — answers that stayed
 * general, an application left half-finished. A candidate who sat an interview
 * and was not chosen is in a different position. "We preferred somebody else"
 * and "you were not a culture fit" are true, useless to hear, and impossible to
 * argue with.
 *
 * So there is no `sentence` field here, on purpose. The reason exists for the
 * team: the dashboard, the audit trail, and knowing six months later why a
 * shortlist went the way it did. The email thanks them for coming, wishes them
 * well and invites them to apply again — and says nothing else.
 *
 * If a later change wants to tell the candidate the reason, that is a decision
 * about how to treat people, not a missing feature. Take it deliberately.
 */

export const NO_REASON = 'none';

export const NOT_SELECTED_REASONS = [
  {
    code: NO_REASON,
    label: 'No reason',
  },
  {
    code: 'another_candidate',
    label: 'Another candidate chosen',
  },
  {
    code: 'skills',
    label: 'Skills not matched',
  },
  {
    code: 'culture_fit',
    label: 'Culture fit',
  },
  {
    code: 'other',
    // The only reason that takes the manager's own words, stored in
    // recruit_interviews.not_selected_note.
    label: 'Other (write your own)',
    takesNote: true,
  },
];

const BY_CODE = new Map(NOT_SELECTED_REASONS.map((r) => [r.code, r]));

/** True for a code the dropdown actually offers. */
export const isNotSelectedReason = (code) => BY_CODE.has(code);

export const notSelectedReason = (code) => BY_CODE.get(code) ?? null;

/** True when this code expects the manager to have written something. */
export const reasonTakesNote = (code) => BY_CODE.get(code)?.takesNote === true;

/**
 * What to store for the reason, or null when none was given.
 *
 * NONE is the honest default: a manager who has not chosen a reason has not
 * given one, and nothing should be invented on their behalf.
 */
export function reasonForStorage(code) {
  if (!code || code === NO_REASON) return null;
  return BY_CODE.has(code) ? code : null;
}

/**
 * The manager's own words, for `other` only, trimmed and capped.
 *
 * Any other code returns null even if a note was sent: a note attached to
 * "Another candidate chosen" is a free-text field nobody agreed to, and it
 * would quietly become the place people wrote things about candidates.
 */
export function noteForStorage(code, note) {
  if (code !== 'other') return null;
  const written = String(note ?? '').trim();
  return written ? written.slice(0, 500) : null;
}
