/**
 * Contract merge rules — the JavaScript twin of generate_contracts.py.
 *
 * The contract kit (template + Python generator) lives with the onboarding
 * design notes, outside this repo, and is what produced the template in
 * templates/contracts/. The portal does the same job in JavaScript, and the
 * two must produce the same words for the same input: fields.test.js checks
 * this module against placeholder maps captured from the Python generator.
 * If either side changes its wording, regenerate the fixture rather than
 * editing it by hand.
 *
 * Pure: no I/O, no clock (dates come in as arguments), no settings lookups.
 * Everything here is cheap and synchronous, so it can run on every preview.
 */

export class ContractFieldError extends Error {
  /** @param {string} message @param {string[]} [fields] */
  constructor(message, fields = [], messages = null) {
    super(message);
    this.name = 'ContractFieldError';
    this.fields = fields;
    /** Per-field messages, for a form to show beside each box. */
    this.messages = messages ?? Object.fromEntries(fields.map((f) => [f, message]));
  }
}

/** The blank rule the original document uses for anything signed later. */
export const BLANK_LINE = '_'.repeat(26);

// ── Numbers and phrases ─────────────────────────────────────────────────────

const ONES = (
  'zero one two three four five six seven eight nine ten eleven twelve ' +
  'thirteen fourteen fifteen sixteen seventeen eighteen nineteen'
).split(' ');
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function underHundred(n) {
  if (n < 20) return ONES[n];
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return TENS[tens] + (ones ? `-${ONES[ones]}` : '');
}

function underThousand(n) {
  if (n < 100) return underHundred(n);
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  return `${ONES[hundreds]} hundred${rest ? ` and ${underHundred(rest)}` : ''}`;
}

/** A whole number from a number or a digit string ("6,000" allowed), or a ContractFieldError. */
export function toWhole(value, name = 'value') {
  const text = typeof value === 'number' ? String(value) : String(value ?? '').replace(/[,\s]/g, '');
  if (!/^\d{1,7}$/.test(text)) throw new ContractFieldError(`${name} must be a whole number`, [name]);
  return Number(text);
}

/** 4 → 'four'; 6000 → 'six thousand'; 12500 → 'twelve thousand five hundred'. */
export function numberToWords(value) {
  const n = toWhole(value);
  if (n >= 1_000_000) throw new ContractFieldError('amounts of a million or more are not supported');
  if (n < 1000) return underThousand(n);
  const thousands = Math.floor(n / 1000);
  const rest = n % 1000;
  let out = `${underThousand(thousands)} thousand`;
  if (rest) out += (rest >= 100 ? ' ' : ' and ') + underThousand(rest);
  return out;
}

/** 5 → '5th'. */
export function ordinal(value) {
  const n = toWhole(value);
  const suffix = n % 100 >= 10 && n % 100 <= 20 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
  return `${n}${suffix}`;
}

/** 4, 'week' → 'four (4) weeks'; plural false → 'four (4) week'. */
export function periodPhrase(value, unit, plural = true) {
  const n = toWhole(value);
  return `${numberToWords(n)} (${n}) ${unit}${plural && n !== 1 ? 's' : ''}`;
}

/** 'four (4) weeks', 4 → 'four (4) weeks’'; count 1 → '… week’s'. */
export function possessive(phrase, count) {
  return phrase + (toWhole(count) === 1 ? '’s' : '’');
}

/** 'R', 6000, 'South African Rand' → 'R6,000 (six thousand South African Rand)'. */
export function money(symbol, amount, currencyName) {
  const n = toWhole(amount);
  return `${symbol}${n.toLocaleString('en-US')} (${numberToWords(n)} ${currencyName})`;
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * '2027-01-05' → '5 January 2027': the form the contract is written in.
 * Takes a calendar date, not an instant, so no time zone can shift it.
 */
export function longDate(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate ?? ''));
  if (!m) throw new ContractFieldError('a date must be given as YYYY-MM-DD');
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw new ContractFieldError(`${isoDate} is not a real date`);
  }
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/** The calendar date of an instant in a zone, as YYYY-MM-DD. */
export function calendarDateIn(instant, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(instant);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// ── The field schema ────────────────────────────────────────────────────────
//
// Where each value comes from:
//   company    Settings → contract.company (one record for every template)
//   signatory  Settings → contract.signatory (changed from time to time)
//   terms      Settings → contract.terms.<template> — DEFAULTS a manager may
//              change for one contract on the send form
//   candidate  typed (standalone) or prefilled from the applicant (connected)
//
// The two execution-block dates are never typed: the company date is the day
// the contract is sent and the contractor date is the day it is signed, both
// in UK time. They are supplied by the service, not by a form.

const text = (max) => ({ type: 'text', max });

export const FIELD_SPECS = Object.freeze({
  // company
  company_name: { source: 'company', ...text(120) },
  company_legal_name: { source: 'company', ...text(160) },
  company_number: { source: 'company', ...text(60) },
  company_address: { source: 'company', ...text(300) },
  company_contact_name: { source: 'company', ...text(120) },
  company_contact_title: { source: 'company', ...text(120) },
  notices_email: { source: 'company', type: 'email', max: 254 },
  company_name_upper: { source: 'company', ...text(120), optional: true },

  // signatory — required in the portal: a contract is never sent with a
  // blank company block (the Python tool allows that for paper signing).
  signatory_name: { source: 'signatory', ...text(120) },
  signatory_title: { source: 'signatory', ...text(120) },
  signatory_signature: { source: 'signatory', ...text(40) },

  // terms
  contractor_country: { source: 'terms', ...text(80) },
  service_hours: { source: 'terms', ...text(200) },
  initial_period_weeks: { source: 'terms', type: 'int', min: 1, max: 104 },
  extension_weeks: { source: 'terms', type: 'int', min: 1, max: 104 },
  further_term_months: { source: 'terms', type: 'int', min: 1, max: 120 },
  contractor_notice_weeks: { source: 'terms', type: 'int', min: 1, max: 52 },
  restricted_period_months: { source: 'terms', type: 'int', min: 0, max: 60 },
  lookback_period_months: { source: 'terms', type: 'int', min: 0, max: 60 },
  payment_day: { source: 'terms', type: 'int', min: 1, max: 31 },
  currency_symbol: { source: 'terms', ...text(8) },
  currency_name: { source: 'terms', ...text(60) },
  fee_amount: { source: 'terms', type: 'int', min: 0, max: 999_999 },
  onboarding_costs: { source: 'terms', type: 'int', min: 0, max: 999_999 },
  local_data_protection_law: { source: 'terms', ...text(300) },
  local_data_protection_short: { source: 'terms', ...text(40) },

  // candidate
  contractor_name: { source: 'candidate', ...text(200) },
  contractor_email: { source: 'candidate', type: 'email', max: 254 },
  commencement_date: { source: 'candidate', type: 'date' },
});

export const fieldsFrom = (source) =>
  Object.entries(FIELD_SPECS).filter(([, spec]) => spec.source === source).map(([name]) => name);

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
// C0 controls other than tab/newline, and the XML-illegal ones. A value is
// merged into XML, so anything Word would choke on is refused at the door.
// eslint-disable-next-line no-control-regex
const ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/;

/**
 * One value, checked and normalised to what is frozen into the contract:
 * trimmed text, a number for an int, YYYY-MM-DD for a date. Returns
 * undefined for an absent optional field.
 */
function normaliseOne(name, spec, raw) {
  const absent = raw === undefined || raw === null || String(raw).trim() === '';
  if (absent) {
    if (spec.optional) return undefined;
    throw new ContractFieldError(`${name} is required`, [name]);
  }
  switch (spec.type) {
    case 'int': {
      const n = toWhole(raw, name);
      if (n < spec.min || n > spec.max) {
        throw new ContractFieldError(`${name} must be between ${spec.min} and ${spec.max}`, [name]);
      }
      return n;
    }
    case 'date': {
      const value = String(raw).trim();
      longDate(value); // throws for a malformed or impossible date
      return value;
    }
    default: {
      const value = String(raw).trim();
      if (value.length > spec.max) throw new ContractFieldError(`${name} is too long`, [name]);
      if (ILLEGAL.test(value)) throw new ContractFieldError(`${name} contains characters a document cannot hold`, [name]);
      if (spec.type === 'email' && !EMAIL.test(value)) {
        throw new ContractFieldError(`${name} is not an email address`, [name]);
      }
      return value;
    }
  }
}

/**
 * Check every field at once and report ALL the problems, so a form can mark
 * every bad box in one round trip rather than one per submit.
 *
 * Unknown keys are dropped, never merged: the frozen record holds exactly
 * the schema and nothing a caller slipped in.
 *
 * @param {Record<string, unknown>} input
 * @returns {Record<string, string|number>}
 */
export const normaliseFields = (input) => normaliseNames(Object.keys(FIELD_SPECS), input);

/**
 * The same checks for one source only ('company', 'signatory', 'terms'), for
 * Settings: an admin saving the signatory is told about the signatory.
 */
export function normaliseSection(section, input) {
  const names = fieldsFrom(section);
  if (!names.length) throw new ContractFieldError(`unknown settings section: ${section}`);
  return normaliseNames(names, input);
}

function normaliseNames(names, input) {
  const out = {};
  const messages = {};
  for (const name of names) {
    try {
      const value = normaliseOne(name, FIELD_SPECS[name], input?.[name]);
      if (value !== undefined) out[name] = value;
    } catch (err) {
      if (!(err instanceof ContractFieldError)) throw err;
      messages[name] = err.message;
    }
  }
  const bad = Object.keys(messages);
  if (bad.length) throw new ContractFieldError(Object.values(messages).join('; '), bad, messages);
  return out;
}

/**
 * The placeholder map for the template, from normalised fields plus the two
 * execution-block dates. Mirrors build_placeholders() in generate_contracts.py
 * key for key.
 *
 * @param {Record<string, string|number>} f  output of normaliseFields
 * @param {{ companySignedDate: string, contractorSignedDate?: string|null }} dates
 *        calendar dates, YYYY-MM-DD. contractorSignedDate is absent until signing.
 */
export function buildPlaceholders(f, { companySignedDate, contractorSignedDate = null }) {
  return {
    COMPANY_NAME: f.company_name,
    COMPANY_NAME_UPPER: f.company_name_upper || String(f.company_name).toUpperCase(),
    COMPANY_LEGAL_NAME: f.company_legal_name,
    COMPANY_NUMBER: f.company_number,
    COMPANY_ADDRESS: f.company_address,
    COMPANY_CONTACT_NAME: f.company_contact_name,
    COMPANY_CONTACT_TITLE: f.company_contact_title,
    NOTICES_EMAIL: f.notices_email,

    CONTRACTOR_NAME: f.contractor_name,
    CONTRACTOR_EMAIL: f.contractor_email,
    CONTRACTOR_COUNTRY: f.contractor_country,

    COMMENCEMENT_DATE: longDate(f.commencement_date),
    SERVICE_HOURS: f.service_hours,

    INITIAL_PERIOD: periodPhrase(f.initial_period_weeks, 'week'),
    INITIAL_PERIOD_ADJ: periodPhrase(f.initial_period_weeks, 'week', false),
    EXTENSION_PERIOD: periodPhrase(f.extension_weeks, 'week'),
    FURTHER_TERM: periodPhrase(f.further_term_months, 'month'),
    RESTRICTED_PERIOD: periodPhrase(f.restricted_period_months, 'month'),
    LOOKBACK_PERIOD: periodPhrase(f.lookback_period_months, 'month'),
    // Clause 12.1: "not less than <X> written notice" — the apostrophe
    // belongs to the value: four (4) weeks’ / one (1) week’s.
    CONTRACTOR_NOTICE: possessive(periodPhrase(f.contractor_notice_weeks, 'week'), f.contractor_notice_weeks),

    FEE: money(f.currency_symbol, f.fee_amount, f.currency_name),
    ONBOARDING_COSTS: money(f.currency_symbol, f.onboarding_costs, f.currency_name),
    PAYMENT_DAY: ordinal(f.payment_day),

    SIGNATORY_NAME: f.signatory_name,
    SIGNATORY_TITLE: f.signatory_title,
    SIGNATORY_SIGNATURE: f.signatory_signature,
    COMPANY_SIGNED_DATE: longDate(companySignedDate),
    // Until the candidate signs, the line stays a line.
    CONTRACTOR_SIGNED_DATE: contractorSignedDate ? longDate(contractorSignedDate) : BLANK_LINE,

    LOCAL_DATA_PROTECTION_LAW: f.local_data_protection_law,
    LOCAL_DATA_PROTECTION_SHORT: f.local_data_protection_short,
  };
}
