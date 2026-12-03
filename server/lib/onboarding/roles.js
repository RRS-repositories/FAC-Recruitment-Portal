import { FIELD_LIMITS } from '../fieldLimits.js';

/**
 * Which roles collect onboarding documents, and what they collect.
 *
 * ── Why this is a registry and not `if (role === 'sa_sales')` ──────────────
 *
 * Today only Sales collects documents. The intention is that other roles
 * follow, and the difference between them is not a flag — it is the *fields*.
 * A South African hire gives an account number and a branch code; an Indian
 * hire gives an account number and an IFSC code, and "branch code" is the
 * wrong label to put in front of them. A role that pays through a third party
 * might need neither.
 *
 * So the per-role shape is data, declared once here, and every other module
 * reads it: the form renders `bankFields`, the server validates against the
 * same list, the email quotes `tokenDays`, and the storage module enforces
 * `idDocument.maxBytes`. Switching on another role is one entry in this file
 * plus its wording — no conditionals anywhere else, and nothing to miss.
 *
 * ── Deliberately separate from extendedRoles.js ────────────────────────────
 *
 * Onboarding is not the same axis as "has its own application form". The
 * intern and paralegal roles are not in that registry at all, so hanging this
 * off it would make them unreachable without restructuring. Keyed on the
 * recruit_role enum value instead, so all four roles — and any later one —
 * can be listed here independently of how they apply.
 *
 * ── Imports ────────────────────────────────────────────────────────────────
 *
 * Only fieldLimits.js, which has no imports of its own. Nothing here may
 * reach storage.js (it fixes CV_STORAGE_DIR as it loads) or validate.js /
 * roles.js / questions.js, for the same reason the extended-role registry may
 * not — this is read from underneath them.
 */

/** Everything a candidate may be asked to upload, with the MIME types we accept. */
const ID_DOCUMENT = Object.freeze({
  // 10 MB, matching the CV limit: a phone photo of a passport is comfortably
  // under it, and the number is one a candidate has already met once.
  maxBytes: 10 * 1024 * 1024,
  accept: Object.freeze({
    '.pdf': 'application/pdf',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
  }),
  // What counts as proof. Shown to the candidate, so worded for them.
  kinds: Object.freeze(['Passport', 'National ID card', 'Driving licence']),
});

/**
 * One bank field.
 *
 * `encrypted` decides whether the value is stored as ciphertext. The account
 * number and branch/IFSC code are; the holder's name, the bank's name and the
 * account type are not, because they are needed to identify the record at a
 * glance and are not what a thief wants. `max` is checked server-side;
 * `digits` means the value is numeric and whitespace in it is insignificant.
 *
 * `options` makes it a choice rather than free text: the form renders a
 * select, and the server accepts only one of the listed values — anything
 * else counts as not answered.
 */
const field = (name, label, { max, encrypted = false, digits = false, hint = null, options = null } = {}) =>
  Object.freeze({ name, label, max, encrypted, digits, hint, options });

/** A list of choices: the stored value and the words shown for it. */
const choices = (...pairs) =>
  Object.freeze(pairs.map(([value, label]) => Object.freeze({ value, label })));

const HOLDER = field('bankHolderName', 'Account holder name', {
  max: FIELD_LIMITS.fullName ?? 120,
  hint: 'Exactly as it appears on the account.',
});
const BANK_NAME = field('bankName', 'Bank name', { max: 120 });
// Asked by the signed-off design (onboarding-submit.html), plus "Other" for
// an account that is none of the three. Stored as the value, shown as the
// label. Not encrypted, like the bank's name: it says nothing a thief wants.
const ACCOUNT_TYPE = field('bankAccountType', 'Account type', {
  max: 20,
  options: choices(
    ['savings', 'Savings'],
    ['current', 'Current / Cheque'],
    ['transmission', 'Transmission'],
    ['other', 'Other'],
  ),
});
const ACCOUNT = field('bankAccountNumber', 'Account number', {
  max: 34, // an IBAN is 34 at most, which is the longest thing this ever holds
  encrypted: true,
  digits: true,
});

/**
 * The roles that collect documents, keyed on the recruit_role enum value.
 *
 * Adding a role: one entry. Removing one: delete the entry — candidates
 * already past the interview keep their rows, and nothing new is collected.
 */
export const ONBOARDING_ROLES = Object.freeze({
  sa_sales: Object.freeze({
    apiKey: 'sa_sales',
    // How long the document link lives. Quoted in the email, enforced on the
    // token, and shown on the pipeline — one number, one place.
    tokenDays: 7,
    idDocument: ID_DOCUMENT,
    bankFields: Object.freeze([
      HOLDER,
      BANK_NAME,
      ACCOUNT_TYPE,
      ACCOUNT,
      field('bankBranchCode', 'Branch code', {
        max: 20,
        encrypted: true,
        digits: true,
        hint: 'The six-digit branch code for your bank.',
      }),
    ]),
  }),

  /*
   * Ready for the roles that follow. Left commented rather than invented,
   * because the field set is a question for whoever turns the role on — an
   * Indian hire gives an IFSC code, not a branch code, and guessing the label
   * is how a form asks for the wrong thing:
   *
   * india_intern: {
   *   apiKey: 'india_intern',
   *   tokenDays: 7,
   *   idDocument: ID_DOCUMENT,
   *   bankFields: [HOLDER, BANK_NAME, ACCOUNT,
   *     field('bankIfsc', 'IFSC code', { max: 11, encrypted: true })],
   * },
   */
});

/** The config for a role, or null when that role does not collect documents. */
export const onboardingFor = (apiKey) => ONBOARDING_ROLES[apiKey] ?? null;

/** Whether this role collects documents at all. */
export const collectsDocuments = (apiKey) => Boolean(ONBOARDING_ROLES[apiKey]);

/** Every role currently switched on, for Settings to show and tests to cover. */
export const onboardingRoleKeys = () => Object.keys(ONBOARDING_ROLES);

/**
 * The bank fields for a role, or an empty list.
 *
 * Returned as the frozen array from the registry, not a copy: callers read it,
 * and a caller that mutates it is a bug worth failing loudly.
 */
export const bankFieldsFor = (apiKey) => onboardingFor(apiKey)?.bankFields ?? [];

/** Which of a role's bank fields are stored as ciphertext. */
export const encryptedBankFields = (apiKey) =>
  bankFieldsFor(apiKey).filter((f) => f.encrypted);

/**
 * What the candidate's form is told: labels, hints, limits and the accepted
 * file types — and nothing about how any of it is stored.
 *
 * Sent to the page rather than duplicated in the client, for the same reason
 * `detailOptions` is: the form's fields and the server's accepted values
 * cannot then drift apart.
 */
export function publicOnboardingConfig(apiKey) {
  const config = onboardingFor(apiKey);
  if (!config) return null;

  return {
    tokenDays: config.tokenDays,
    idDocument: {
      maxBytes: config.idDocument.maxBytes,
      accept: Object.keys(config.idDocument.accept),
      kinds: config.idDocument.kinds,
    },
    // `encrypted` and `digits` are server concerns; the form needs the label,
    // the hint, the length it may type, and the choices when there are some.
    bankFields: config.bankFields.map(({ name, label, max, hint, options }) => ({
      name,
      label,
      max,
      hint,
      options,
    })),
  };
}
