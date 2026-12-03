import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BLANK_LINE,
  ContractFieldError,
  FIELD_SPECS,
  buildPlaceholders,
  calendarDateIn,
  fieldsFrom,
  longDate,
  money,
  normaliseFields,
  numberToWords,
  ordinal,
  periodPhrase,
  possessive,
} from './fields.js';

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'python-placeholders.json'), 'utf8'));

// ── Parity with generate_contracts.py ───────────────────────────────────────

for (const { label, input, companySignedDate, expected } of fixture.cases) {
  test(`same words as the Python generator: ${label}`, () => {
    const actual = buildPlaceholders(normaliseFields(input), { companySignedDate });
    // The one key Python does not have: its contractor date is always blank
    // because the paper copy is signed by hand.
    assert.equal(actual.CONTRACTOR_SIGNED_DATE, BLANK_LINE);
    delete actual.CONTRACTOR_SIGNED_DATE;
    assert.deepEqual(actual, expected);
  });
}

test('every placeholder the template uses is produced, and nothing else', async () => {
  const { default: PizZip } = await import('pizzip');
  const zip = new PizZip(readFileSync(join(import.meta.dirname, '..', '..', 'templates', 'contracts', 'sales_sa.docx')));
  const xml = zip.file('word/document.xml').asText() + zip.file('docProps/core.xml').asText();
  const used = new Set([...xml.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((m) => m[1]));
  const made = new Set(Object.keys(buildPlaceholders(normaliseFields(fixture.cases[0].input), { companySignedDate: '2026-12-03' })));
  assert.deepEqual([...used].sort(), [...made].sort());
});

// ── Formatting ──────────────────────────────────────────────────────────────

test('numbers in words', () => {
  assert.equal(numberToWords(0), 'zero');
  assert.equal(numberToWords(19), 'nineteen');
  assert.equal(numberToWords(40), 'forty');
  assert.equal(numberToWords(101), 'one hundred and one');
  assert.equal(numberToWords(1005), 'one thousand and five');
  assert.equal(numberToWords(1100), 'one thousand one hundred');
  assert.throws(() => numberToWords(1_000_000), ContractFieldError);
  assert.throws(() => numberToWords(-1), ContractFieldError);
  assert.throws(() => numberToWords(1.5), ContractFieldError);
});

test('ordinals, including the teens', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 31].map(ordinal),
    ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '31st']);
});

test('periods and the possessive apostrophe', () => {
  assert.equal(periodPhrase(1, 'week'), 'one (1) week');
  assert.equal(periodPhrase(6, 'week', false), 'six (6) week');
  assert.equal(possessive(periodPhrase(1, 'week'), 1), 'one (1) week’s');
  assert.equal(possessive(periodPhrase(4, 'week'), 4), 'four (4) weeks’');
});

test('money accepts a formatted figure', () => {
  assert.equal(money('R', '6,000', 'South African Rand'), 'R6,000 (six thousand South African Rand)');
});

test('dates: long form, real dates only', () => {
  assert.equal(longDate('2027-01-05'), '5 January 2027');
  assert.equal(longDate('2028-02-29'), '29 February 2028');
  assert.throws(() => longDate('2027-02-29'), ContractFieldError);
  assert.throws(() => longDate('5 January 2027'), ContractFieldError);
});

test('the calendar date is the UK one, not the server one', () => {
  // 23:30 UTC on 31 Mar 2027 is already 1 April in London (BST).
  assert.equal(calendarDateIn(new Date('2027-03-31T23:30:00Z'), 'Europe/London'), '2027-04-01');
  // 23:30 UTC on 31 Dec is still 31 Dec in London (GMT).
  assert.equal(calendarDateIn(new Date('2026-12-31T23:30:00Z'), 'Europe/London'), '2026-12-31');
});

test('the contractor date fills in once signed', () => {
  const ph = buildPlaceholders(normaliseFields(fixture.cases[0].input), {
    companySignedDate: '2026-12-03',
    contractorSignedDate: '2026-12-04',
  });
  assert.equal(ph.CONTRACTOR_SIGNED_DATE, '4 December 2026');
});

// ── Validation ──────────────────────────────────────────────────────────────

test('every problem is reported at once, by field name', () => {
  const input = { ...fixture.cases[0].input, fee_amount: 'lots', contractor_email: 'nope', signatory_name: '' };
  assert.throws(
    () => normaliseFields(input),
    (e) => e instanceof ContractFieldError
      && JSON.stringify([...e.fields].sort()) === JSON.stringify(['contractor_email', 'fee_amount', 'signatory_name'])
      // ...each with its own message, so a form can say which box is wrong and why.
      && /not an email address/.test(e.messages.contractor_email)
      && /required/.test(e.messages.signatory_name)
      && !/email/.test(e.messages.fee_amount),
  );
});

test('the signatory is required — no blank company block in the portal', () => {
  for (const name of fieldsFrom('signatory')) {
    const input = { ...fixture.cases[0].input, [name]: '   ' };
    assert.throws(() => normaliseFields(input), (e) => e.fields.includes(name));
  }
});

test('unknown keys are dropped, never frozen into a contract', () => {
  const out = normaliseFields({ ...fixture.cases[0].input, sneaky: '{{FEE}}' });
  assert.equal('sneaky' in out, false);
  assert.deepEqual(Object.keys(out).sort(), Object.keys(FIELD_SPECS).filter((k) => k in out).sort());
});

test('values a document cannot hold are refused', () => {
  assert.throws(
    () => normaliseFields({ ...fixture.cases[0].input, contractor_name: 'A\u0007B' }),
    (e) => e.fields.includes('contractor_name'),
  );
});

test('ints are range-checked', () => {
  assert.throws(
    () => normaliseFields({ ...fixture.cases[0].input, payment_day: 32 }),
    (e) => e.fields.includes('payment_day'),
  );
});

test('every field belongs to exactly one known source', () => {
  const sources = new Set(['company', 'signatory', 'terms', 'candidate']);
  for (const [name, spec] of Object.entries(FIELD_SPECS)) assert.ok(sources.has(spec.source), name);
});
