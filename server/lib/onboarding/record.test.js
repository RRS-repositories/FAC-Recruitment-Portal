import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DETAIL_COLUMNS,
  LIST_COLUMNS,
  bankForManager,
  bankForStorage,
  missingBankFields,
  tokenDaysFor,
} from './record.js';
import { decryptField } from '../onboardCrypto.js';

const KEY = { ONBOARD_ENCRYPTION_KEY: 'a-long-enough-test-passphrase-for-onboarding' };
const SALES = 'sa_sales';

const SUBMITTED = {
  bankHolderName: '  Thandi Nkosi  ',
  bankName: 'FNB',
  bankAccountType: 'current',
  bankAccountNumber: '62 1234 5678 9',
  bankBranchCode: '250655',
};

// ── The column lists, which are the load-bearing part ──────────────────────

test('the pipeline list cannot select the bank details', () => {
  // The reason these are constants rather than strings in a route: a response
  // carrying fifty account numbers is the shape of a leak, and the only way to
  // be sure it never happens is for the list query to have no way to ask.
  const list = LIST_COLUMNS.join(' ');
  assert.doesNotMatch(list, /bank_details/);
  assert.doesNotMatch(list, /resubmit_reason/);
  // The key's VALUE is never selected. `has_id_document` mentions the column
  // inside `IS NOT NULL`, which returns a boolean and leaks no path -- so the
  // check is for the column being selected on its own, not for the name
  // appearing at all.
  assert.equal(LIST_COLUMNS.includes('o.id_document_key'), false);
  assert.doesNotMatch(list, /o\.id_document_key(?!\s+IS NOT NULL)/);
});

test('the list says whether a document exists without saying where', () => {
  assert.ok(LIST_COLUMNS.some((c) => c.includes('has_id_document')));
  assert.ok(LIST_COLUMNS.some((c) => c.includes('bank_holder_name')));
});

test('the detail view adds the sensitive columns and keeps the rest', () => {
  for (const column of LIST_COLUMNS) assert.ok(DETAIL_COLUMNS.includes(column), column);
  const detail = DETAIL_COLUMNS.join(' ');
  for (const needed of ['bank_details', 'id_document_key', 'id_document_mime', 'resubmit_reason']) {
    assert.match(detail, new RegExp(needed));
  }
});

// ── Writing ─────────────────────────────────────────────────────────────────

test('the encrypted fields are encrypted, the readable ones are not', () => {
  const stored = bankForStorage(SALES, SUBMITTED, KEY);

  assert.equal(stored.bankHolderName, 'Thandi Nkosi', 'trimmed, and in its own column');
  assert.equal(stored.bankName, 'FNB');

  // The account number and branch code are in the document, as ciphertext.
  assert.match(stored.bankDetails.bankAccountNumber, /^v1\./);
  assert.match(stored.bankDetails.bankBranchCode, /^v1\./);
  assert.doesNotMatch(JSON.stringify(stored), /621234|250655/, 'no plaintext anywhere in the record');

  // And they decrypt back, with the spaces people type stripped out.
  assert.equal(decryptField(stored.bankDetails.bankAccountNumber, KEY), '6212345678 9'.replace(/\s/g, ''));
  assert.equal(decryptField(stored.bankDetails.bankBranchCode, KEY), '250655');
});

test('the readable names never go into the jsonb', () => {
  const stored = bankForStorage(SALES, SUBMITTED, KEY);
  assert.equal('bankHolderName' in stored.bankDetails, false);
  assert.equal('bankName' in stored.bankDetails, false);
});

test('a field the role does not declare is dropped, not stored', () => {
  const stored = bankForStorage(SALES, { ...SUBMITTED, bankIfsc: 'HDFC0001234', nonsense: 'x' }, KEY);
  // The registry is the shape. A value the form could not have asked for is a
  // probe or a bug, and storing it would make the column un-auditable.
  assert.equal('bankIfsc' in stored.bankDetails, false);
  assert.equal('nonsense' in stored.bankDetails, false);
  assert.deepEqual(Object.keys(stored.bankDetails), ['bankAccountType', 'bankAccountNumber', 'bankBranchCode']);
});

test('non-strings and overlong values cannot get in', () => {
  const stored = bankForStorage(
    SALES,
    { ...SUBMITTED, bankName: { toString: () => 'FNB' }, bankAccountNumber: '1'.repeat(200) },
    KEY,
  );
  assert.equal(stored.bankName, null, 'an object is not an answer');
  // Capped at the field's declared max (34, an IBAN's length).
  assert.equal(decryptField(stored.bankDetails.bankAccountNumber, KEY).length, 34);
});

test('a role that collects nothing returns nothing to store', () => {
  assert.equal(bankForStorage('india_intern', SUBMITTED, KEY), null);
  assert.equal(bankForStorage('future_role', SUBMITTED, KEY), null);
});

test('an empty submission stores an empty document, not null', () => {
  const stored = bankForStorage(SALES, {}, KEY);
  // "They submitted nothing" and "we never asked" must stay distinguishable:
  // null is reserved for the second.
  assert.deepEqual(stored.bankDetails, {});
  assert.equal(stored.bankHolderName, null);
});

// ── Required fields ─────────────────────────────────────────────────────────

test('every declared field is required', () => {
  assert.deepEqual(missingBankFields(SALES, {}), [
    'bankHolderName',
    'bankName',
    'bankAccountType',
    'bankAccountNumber',
    'bankBranchCode',
  ]);
  assert.deepEqual(missingBankFields(SALES, SUBMITTED), []);
  // A bank account with no branch code cannot be paid into.
  assert.deepEqual(missingBankFields(SALES, { ...SUBMITTED, bankBranchCode: '  ' }), ['bankBranchCode']);
});

test('an account type that is not one of the choices counts as not answered', () => {
  for (const bad of ['cheque', 'SAVINGS', 'savings; drop table', ['savings']]) {
    assert.deepEqual(missingBankFields(SALES, { ...SUBMITTED, bankAccountType: bad }), ['bankAccountType'], String(bad));
    assert.equal(bankForStorage(SALES, { ...SUBMITTED, bankAccountType: bad }, KEY).bankDetails.bankAccountType, undefined);
  }
});

test('the account type is stored as its value, readable, and shown as its words', () => {
  const stored = bankForStorage(SALES, SUBMITTED, KEY);
  assert.equal(stored.bankDetails.bankAccountType, 'current', 'plain, not ciphertext');
  const shown = bankForManager(SALES, { bank_details: stored.bankDetails }, KEY);
  assert.equal(shown.find((f) => f.name === 'bankAccountType').value, 'Current / Cheque');
});

test('a role that collects nothing is never missing anything', () => {
  assert.deepEqual(missingBankFields('india_intern', {}), []);
});

// ── Reading, for the one candidate a manager opened ────────────────────────

test('the manager gets the full details, in the role’s order with its labels', () => {
  const stored = bankForStorage(SALES, SUBMITTED, KEY);
  const row = {
    bank_holder_name: stored.bankHolderName,
    bank_name: stored.bankName,
    bank_details: stored.bankDetails,
  };

  const shown = bankForManager(SALES, row, KEY);
  assert.deepEqual(
    shown.map((f) => [f.label, f.value]),
    [
      ['Account holder name', 'Thandi Nkosi'],
      ['Bank name', 'FNB'],
      ['Account type', 'Current / Cheque'],
      ['Account number', '6212345678 9'.replace(/\s/g, '')],
      ['Branch code', '250655'],
    ],
  );
});

test('nothing is masked — the manager portal shows it all', () => {
  const stored = bankForStorage(SALES, SUBMITTED, KEY);
  const shown = bankForManager(
    SALES,
    { bank_holder_name: stored.bankHolderName, bank_name: stored.bankName, bank_details: stored.bankDetails },
    KEY,
  );
  const account = shown.find((f) => f.name === 'bankAccountNumber');
  assert.equal(account.value, '62123456789');
  assert.doesNotMatch(account.value, /•/);
});

test('a value that will not decrypt is reported, not shown blank', () => {
  // "Somebody changed this" and "they left it empty" must not look the same to
  // a manager about to pay a salary.
  const shown = bankForManager(SALES, { bank_details: { bankAccountNumber: 'v1.a.b.c' } }, KEY);
  const account = shown.find((f) => f.name === 'bankAccountNumber');
  assert.equal(account.value, null);
  assert.equal(account.error, 'unreadable');
});

test('with no key, the fields report no-key rather than throwing at the route', () => {
  const stored = bankForStorage(SALES, SUBMITTED, KEY);
  const shown = bankForManager(SALES, { bank_details: stored.bankDetails }, {});
  for (const field of shown.filter((f) => f.error)) {
    assert.equal(field.error, 'no-key');
  }
});

test('a missing field reads as null, with its label still present', () => {
  const shown = bankForManager(SALES, { bank_details: {} }, KEY);
  assert.equal(shown.length, 5, 'every declared field is listed');
  for (const field of shown) assert.equal(field.value, null);
  assert.equal(shown.at(-1).label, 'Branch code');
});

test('token days come from the role, not from a constant', () => {
  assert.equal(tokenDaysFor(SALES), 7);
  assert.equal(tokenDaysFor('india_intern'), null);
});
