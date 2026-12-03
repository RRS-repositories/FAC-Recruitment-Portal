/**
 * Plain helpers for the sales applicant's expanded row -- the voice note and
 * which profile fields to show. No React and no imports, so they run under
 * `node --test` as they are.
 */

/**
 * Whether a normalised applicant is a sales applicant. `sales` is the slug
 * normalise.js maps `sa_sales` to via ROLES; the raw enum is accepted too, so
 * the row still shows the right answers if the ROLES entry were ever missing.
 */
export const isSalesApplicant = (applicant) =>
  applicant?.role === 'sales' || applicant?.role === 'sa_sales';

/** Audio subtypes whose name is not the extension people expect. */
const EXT_BY_SUBTYPE = { mpeg: 'mp3', mp4: 'm4a', 'x-m4a': 'm4a', 'x-wav': 'wav', wave: 'wav' };

/**
 * The extension to save a voice note with: the stored filename's own, if it
 * has one, otherwise one derived from the MIME type (`audio/webm;codecs=opus`
 * becomes `webm`), otherwise `webm` -- what the in-browser recorder produces.
 */
export function voiceExtension(voice) {
  const fromName = /\.([a-z0-9]{1,5})$/i.exec(voice?.filename ?? '');
  if (fromName) return fromName[1].toLowerCase();

  const subtype = (voice?.mime ?? '').split('/')[1]?.split(';')[0]?.trim().toLowerCase();
  if (!subtype) return 'webm';
  return EXT_BY_SUBTYPE[subtype] ?? subtype.replace(/^x-/, '');
}

/** `Jane Doe` → `Jane_Doe_voice-note.webm`. Characters a filesystem dislikes are dropped. */
export function voiceNoteFilename(fullName, voice) {
  const name =
    String(fullName ?? '')
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '')
      .replace(/\s+/g, '_') || 'applicant';
  return `${name}_voice-note.${voiceExtension(voice)}`;
}

/**
 * `application.profile` keys, in the order the Details section shows them.
 * The answers and assessment helpers are shared with the other roles that ask
 * their own questions, in features/role-details/detailFormat.js.
 */
export const SALES_FIELDS = Object.freeze([
  { key: 'city', label: 'City' },
  { key: 'qualification', label: 'Qualification' },
  { key: 'experience', label: 'Experience' },
  { key: 'heardFrom', label: 'Heard about us' },
  { key: 'noticePeriod', label: 'Notice period' },
]);

/**
 * The kit the role asks for, in the order the form offers it.
 *
 * `profile.equipment` stores only what the candidate ticked, so the full list
 * has to be known here to say what is MISSING -- which is the thing a manager
 * is actually reading this for.
 *
 * **The source of truth is the server's `SALES_DETAIL_OPTIONS.equipment`.** It
 * is repeated rather than imported because this file must stay free of
 * cross-boundary imports, so `salesDetail.test.js` reads the server's own file
 * and fails if the two lists ever differ.
 */
export const SALES_EQUIPMENT = Object.freeze([
  'Working laptop / computer',
  'USB noise-cancelling headset with mic',
  'Stable internet connection',
  'Power backup / able to work through outages',
]);

/**
 * What they have, what they do not, and whether this application was even
 * asked.
 *
 * `asked` is false only for an application submitted before the question
 * existed: those have no `equipment` key at all, and must not be shown as
 * someone who ticked nothing. An empty array is a real answer.
 */
export function equipmentSummary(profile) {
  const stored = profile?.equipment;
  if (!Array.isArray(stored)) return { asked: false, have: [], missing: [], total: SALES_EQUIPMENT.length };

  const have = SALES_EQUIPMENT.filter((item) => stored.includes(item));
  return {
    asked: true,
    have,
    missing: SALES_EQUIPMENT.filter((item) => !stored.includes(item)),
    total: SALES_EQUIPMENT.length,
  };
}
