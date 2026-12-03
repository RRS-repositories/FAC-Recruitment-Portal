import { decryptField, encryptField } from '../onboardCrypto.js';
import { bankFieldsFor, onboardingFor } from './roles.js';

/**
 * Reading and writing an onboarding record.
 *
 * Exists so no route hand-writes a jsonb path or a column list. Two things
 * follow from that, and both are the point of the module:
 *
 *   · the LIST can never accidentally select the bank details, because the
 *     column lists are constants here and the list one does not contain them;
 *   · encryption and decryption happen in one place, driven by the role's
 *     registry entry, so a field added to a role is encrypted without anyone
 *     remembering to.
 *
 * ── Keeping it off the database ────────────────────────────────────────────
 *
 * Every read in this feature is "one candidate", by primary key or by token
 * hash — both indexed, both single-row. There is no query that scans the
 * table, no query that decrypts more than one row, and no index inside the
 * jsonb, because nothing searches by account number.
 *
 * The pipeline list is the one query that returns many rows, and it uses
 * LIST_COLUMNS: no bank_details, no id_document_key, so the response stays
 * small and no decryption happens at all. The detail view is a second request
 * for one row, which is also the only place the plaintext exists.
 */

/**
 * What the pipeline list selects. Deliberately missing the bank details and
 * the document key.
 *
 * A manager scanning the pipeline is deciding who to open next; they do not
 * need anybody's account number to do that, and a response carrying fifty of
 * them is the shape of a leak rather than a feature.
 */
export const LIST_COLUMNS = Object.freeze([
  'o.id',
  'o.stage::text AS stage',
  'o.decided_at',
  'o.stage_changed_at',
  'o.doc_token_expires_at',
  'o.documents_submitted_at',
  'o.documents_approved_at',
  'o.resubmit_requested_at',
  // Whether a document exists, without saying where it is.
  '(o.id_document_key IS NOT NULL) AS has_id_document',
  'o.bank_holder_name',
  'o.bank_name',
]);

/** What the detail view selects: the list columns plus the sensitive ones. */
export const DETAIL_COLUMNS = Object.freeze([
  ...LIST_COLUMNS,
  'o.bank_details',
  'o.id_document_key',
  'o.id_document_mime',
  'o.id_document_size_bytes',
  'o.resubmit_reason',
  // Set once retention has destroyed the documents. Carried here so the
  // review panel can say they were deleted under the policy, rather than
  // render the same blank it would show for a candidate who never submitted.
  'o.documents_deleted_at',
]);

export const listColumns = () => LIST_COLUMNS.join(', ');
export const detailColumns = () => DETAIL_COLUMNS.join(', ');

/**
 * Turns a submitted form into what goes in the database.
 *
 * Returns the two readable columns and the jsonb document, with every field
 * the role declares `encrypted` already encrypted. A field the role does not
 * declare is dropped rather than stored: the registry is the shape, and a
 * value the form could not have asked for is a probe or a bug.
 *
 * Throws when there is no encryption key, by way of onboardCrypto — which is
 * why nothing calls this until the feature has been switched on, and the
 * switch cannot be thrown without a key.
 */
export function bankForStorage(apiKey, submitted, env = process.env) {
  const fields = bankFieldsFor(apiKey);
  if (fields.length === 0) return null;

  const details = {};
  let holderName = null;
  let bankName = null;

  for (const field of fields) {
    const raw = submitted?.[field.name];
    // Non-strings become nothing, as normaliseDetails does: an object here is
    // a bug or a probe, never an answer.
    let value = typeof raw === 'string' ? raw.trim() : '';
    // A digits field ignores the spaces people type into account numbers.
    if (field.digits) value = value.replace(/[\s-]/g, '');
    if (value.length > field.max) value = value.slice(0, field.max);
    // A choice must be one of its options. Anything else is dropped, the same
    // as an undeclared field: the form could not have sent it.
    if (field.options && !isOption(field, value)) value = '';
    if (!value) continue;

    if (field.name === 'bankHolderName') holderName = value;
    else if (field.name === 'bankName') bankName = value;
    else if (field.encrypted) details[field.name] = encryptField(value, env);
    else details[field.name] = value;
  }

  return {
    bankHolderName: holderName,
    bankName,
    // Always an object, so "submitted nothing" and "never asked" stay
    // distinguishable: null means the question was never put.
    bankDetails: details,
  };
}

/**
 * Which of a role's fields are still missing from a submission.
 *
 * Returned as field names so the form can put each message under the right
 * box, the way validateDetails does. Every declared field is required —
 * a bank account with no branch code cannot be paid into.
 */
export function missingBankFields(apiKey, submitted) {
  const out = [];
  for (const field of bankFieldsFor(apiKey)) {
    const raw = submitted?.[field.name];
    const value = typeof raw === 'string' ? raw.trim() : '';
    // A choice that is not one of the options is as unanswered as a blank.
    if (!value || (field.options && !isOption(field, value))) out.push(field.name);
  }
  return out;
}

const isOption = (field, value) => field.options.some((o) => o.value === value);

/**
 * The full, correct details for the one candidate a manager has opened.
 *
 * Decided 2 Dec: the manager portal shows everything, unmasked — a manager
 * setting up a salary payment needs the whole number, and half of one invites
 * a transcription error. The protection is that this is only ever called for a
 * single record, never in a list.
 *
 * Returned in the role's declared order with its labels, so the panel renders
 * "Branch code" for Sales and would render "IFSC code" for an Indian role
 * without the panel knowing either exists.
 *
 * A value that will not decrypt is reported as such rather than shown blank:
 * "somebody changed this" and "they left it empty" must not look the same.
 */
export function bankForManager(apiKey, row, env = process.env) {
  const fields = bankFieldsFor(apiKey);
  if (fields.length === 0) return [];
  const stored = row?.bank_details ?? {};

  return fields.map((field) => {
    if (field.name === 'bankHolderName') {
      return { name: field.name, label: field.label, value: row?.bank_holder_name ?? null };
    }
    if (field.name === 'bankName') {
      return { name: field.name, label: field.label, value: row?.bank_name ?? null };
    }

    const raw = stored?.[field.name] ?? null;
    if (raw === null) return { name: field.name, label: field.label, value: null };
    if (field.options) {
      // Shown as its words ("Current / Cheque"), not the stored value.
      const option = field.options.find((o) => o.value === raw);
      return { name: field.name, label: field.label, value: option ? option.label : String(raw) };
    }
    if (!field.encrypted) return { name: field.name, label: field.label, value: String(raw) };

    try {
      return { name: field.name, label: field.label, value: decryptField(raw, env) };
    } catch (error) {
      return {
        name: field.name,
        label: field.label,
        value: null,
        error: error.code === 'ONBOARD_KEY_MISSING' ? 'no-key' : 'unreadable',
      };
    }
  });
}

/** How long this role's document link lives, in days. */
export const tokenDaysFor = (apiKey) => onboardingFor(apiKey)?.tokenDays ?? null;
