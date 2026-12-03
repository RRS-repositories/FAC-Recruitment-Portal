/**
 * How the contract's fields are presented. Their RULES (type, required, limits)
 * come from the server's /setup, so validation is defined once; only the
 * wording a manager reads lives here.
 *
 * Every field name must exist on the server's FIELD_SPECS. One that does not
 * is simply never drawn, so a rename on the server shows up as a missing box
 * rather than as a silently ignored value.
 */

export const FIELD_COPY = {
  // Candidate -- typed for each contract.
  contractor_name: { label: 'Full legal name', hint: 'Exactly as it should appear on the contract.' },
  contractor_email: { label: 'Email address', hint: 'The signing link is sent here.' },
  commencement_date: { label: 'Start date' },

  // Terms -- defaults from Settings, adjustable per contract.
  fee_amount: { label: 'Monthly fee', hint: 'Whole amount, no symbol or separators.' },
  onboarding_costs: { label: 'Onboarding costs', hint: 'Recoverable if the contractor leaves early.' },
  currency_symbol: { label: 'Currency symbol' },
  currency_name: { label: 'Currency name' },
  payment_day: { label: 'Payment day of the month' },
  initial_period_weeks: { label: 'Initial period (weeks)' },
  extension_weeks: { label: 'Extension (weeks)' },
  further_term_months: { label: 'Further term (months)' },
  contractor_notice_weeks: { label: 'Contractor notice (weeks)' },
  restricted_period_months: { label: 'Restricted period (months)' },
  lookback_period_months: { label: 'Look-back period (months)' },
  service_hours: { label: 'Service hours' },
  contractor_country: { label: 'Contractor country' },
  local_data_protection_law: { label: 'Data protection law (full name)' },
  local_data_protection_short: { label: 'Data protection law (short name)' },

  // Signatory -- who signs for the firm. From Settings; can be changed for one contract.
  signatory_name: { label: 'Name' },
  signatory_title: { label: 'Position' },
  signatory_signature: { label: 'Signature', hint: 'Typed, as it appears in the signature box (initials, for example).' },

  // Company -- from Settings.
  company_name: { label: 'Trading name' },
  company_legal_name: { label: 'Legal name' },
  company_number: { label: 'Company number' },
  company_address: { label: 'Registered address' },
  company_contact_name: { label: 'Contact name' },
  company_contact_title: { label: 'Contact position' },
  notices_email: { label: 'Email for notices' },
  company_name_upper: { label: 'Name in capitals', hint: 'Leave empty to use the trading name in capitals.' },
};

/** Sections in the order a manager reads a contract. */
export const SECTIONS = [
  { key: 'candidate', title: 'Candidate' },
  { key: 'terms', title: 'Terms' },
  { key: 'signatory', title: 'Signing for the firm' },
  { key: 'company', title: 'Company' },
];

/** The field names of one section, in FIELD_COPY order, that the server knows. */
export const fieldsOf = (section, specs) =>
  Object.keys(FIELD_COPY).filter((name) => specs?.[name]?.source === section);

export const STATUS = {
  sent: { label: 'Sent', tone: 'info' },
  viewed: { label: 'Opened', tone: 'violet' },
  signed: { label: 'Signed', tone: 'ok' },
  expired: { label: 'Expired', tone: 'warn' },
  withdrawn: { label: 'Withdrawn', tone: 'quiet' },
};

/** The filter cards, in order. 'unsigned' is sent + opened with a working link. */
export const FILTERS = [
  { key: 'unsigned', label: 'Awaiting signature', tone: 'brand' },
  { key: 'signed', label: 'Signed', tone: 'ok' },
  { key: 'expired', label: 'Expired', tone: 'warn' },
  { key: 'withdrawn', label: 'Withdrawn', tone: 'default' },
];

export const EVENT_LABEL = {
  sent: 'Sent',
  viewed: 'Opened by the candidate',
  link_reissued: 'New link sent',
  signed: 'Signed',
  withdrawn: 'Withdrawn',
  expired: 'Link expired',
  reminder_sent: 'Reminder sent',
  document_opened: 'Document opened',
  verified: 'Files checked',
};

/** The few words an event's detail adds to its label, or ''. */
export function eventNote(e) {
  const d = e?.detail;
  if (!d) return '';
  if (e.event === 'document_opened') return `${d.which === 'signed' ? 'signed copy' : 'as sent'}${d.download ? ', downloaded' : ''}`;
  if (e.event === 'verified') return d.ok ? 'all intact' : 'a file did not match';
  return '';
}

export const EMAIL_LABEL = {
  'recruit.contract.sent': 'Contract email',
  'recruit.contract.link': 'New link email',
  'recruit.contract.signed': 'Signed copy to the candidate',
  'recruit.contract.signed.manager': 'Signed notice to the manager',
  'recruit.contract.reminder': 'Reminder email',
};

/** What became of one queued email, in words. */
export function emailState(email) {
  if (email.sent_at) return { text: 'Delivered to the mail server', tone: 'ok' };
  if (email.cancelled_at) {
    return { text: email.last_error ? `Not sent: ${email.last_error}` : 'Not sent', tone: 'danger' };
  }
  if (email.attempts > 0) return { text: 'Retrying', tone: 'warn' };
  return { text: 'Queued', tone: 'info' };
}

/** The readiness problems the server reported, as sentences a manager can act on. */
export function readinessProblems(readiness) {
  if (!readiness) return [];
  const out = [];
  if (readiness.converter) {
    out.push({
      tone: 'danger',
      text: 'Contract PDFs cannot be made on this server: the document converter is not connected. Preview and Send are unavailable.',
    });
  }
  if (readiness.evidence) {
    out.push({
      tone: 'danger',
      text: 'Contracts cannot be stored on this server: the contract storage folder is not set up. Send is unavailable.',
    });
  }
  if (!readiness.emailsOn) {
    out.push({
      tone: 'warn',
      text: 'Recruitment emails are switched off in Settings. A contract can still be sent, but no email goes to the candidate: copy the link and pass it on yourself.',
    });
  } else if (readiness.mailMode === 'file') {
    out.push({
      tone: 'warn',
      text: 'Email is not connected on this server, so contract emails are written to disk instead of sent. Copy the link and pass it on yourself.',
    });
  }
  return out;
}

/** Blank values -> '' so every input is controlled. */
export function formValues(names, from = {}) {
  return Object.fromEntries(names.map((n) => [n, from?.[n] ?? '']));
}

/** Only the values that are filled in; the server reports what is missing. */
export function filled(values) {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => String(v ?? '').trim() !== ''));
}
