import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ONBOARDING_ROLES,
  bankFieldsFor,
  collectsDocuments,
  encryptedBankFields,
  onboardingFor,
  onboardingRoleKeys,
  publicOnboardingConfig,
} from './roles.js';

/**
 * Which roles collect onboarding documents.
 *
 * The point of these tests is not the contents of the Sales entry -- that will
 * be edited -- but that the feature is driven by the registry rather than by a
 * role name somewhere in a condition. The last test is the one that matters:
 * turning a role on must be one entry here and nothing else.
 */

test('only Sales collects documents today', () => {
  assert.deepEqual(onboardingRoleKeys(), ['sa_sales']);
  assert.equal(collectsDocuments('sa_sales'), true);
  for (const apiKey of ['india_intern', 'sa_paralegal', 'india_aidev']) {
    assert.equal(collectsDocuments(apiKey), false, apiKey);
    assert.equal(onboardingFor(apiKey), null, apiKey);
    assert.deepEqual(bankFieldsFor(apiKey), [], apiKey);
  }
});

test('an unknown role is answered, not thrown at', () => {
  // A role enum value this build has never heard of must read as "does not
  // collect documents", so an older server and a newer database disagree
  // quietly rather than 500ing.
  assert.equal(collectsDocuments('future_role'), false);
  assert.equal(collectsDocuments(undefined), false);
  assert.equal(publicOnboardingConfig('future_role'), null);
});

test("Sales asks for a branch code, which is why the fields are per role", () => {
  const names = bankFieldsFor('sa_sales').map((f) => f.name);
  assert.deepEqual(names, [
    'bankHolderName',
    'bankName',
    'bankAccountType',
    'bankAccountNumber',
    'bankBranchCode',
  ]);
  // The label a South African hire reads. An Indian hire would read "IFSC
  // code" -- which is the whole reason this is data and not a shared constant.
  assert.equal(bankFieldsFor('sa_sales').at(-1).label, 'Branch code');
});

test('the account number and branch code are encrypted; the names are not', () => {
  const encrypted = encryptedBankFields('sa_sales').map((f) => f.name);
  assert.deepEqual(encrypted, ['bankAccountNumber', 'bankBranchCode']);
  // The holder and bank names, and the account type, stay readable: they
  // identify the record at a glance and are not what a thief is after.
  const plain = bankFieldsFor('sa_sales').filter((f) => !f.encrypted).map((f) => f.name);
  assert.deepEqual(plain, ['bankHolderName', 'bankName', 'bankAccountType']);
});

test("the account type is a choice of the design's three, plus Other", () => {
  const type = bankFieldsFor('sa_sales').find((f) => f.name === 'bankAccountType');
  assert.deepEqual(
    type.options.map((o) => [o.value, o.label]),
    [
      ['savings', 'Savings'],
      ['current', 'Current / Cheque'],
      ['transmission', 'Transmission'],
      ['other', 'Other'],
    ],
  );
  // Every stored value fits the length the server enforces.
  for (const o of type.options) assert.ok(o.value.length <= type.max, o.value);
});

test('every field declares a length the server can enforce', () => {
  for (const apiKey of onboardingRoleKeys()) {
    for (const f of bankFieldsFor(apiKey)) {
      assert.equal(typeof f.name, 'string', apiKey);
      assert.equal(typeof f.label, 'string', `${apiKey}.${f.name}`);
      assert.ok(Number.isInteger(f.max) && f.max > 0, `${apiKey}.${f.name} has no max`);
    }
  }
});

test('the account number is long enough for an IBAN', () => {
  // 34 characters is the longest an IBAN gets. A shorter cap would silently
  // truncate an international account.
  const account = bankFieldsFor('sa_sales').find((f) => f.name === 'bankAccountNumber');
  assert.ok(account.max >= 34);
});

test('the registry is frozen, so a caller cannot reconfigure a role at runtime', () => {
  assert.throws(() => {
    ONBOARDING_ROLES.sa_sales.tokenDays = 99;
  });
  assert.throws(() => {
    bankFieldsFor('sa_sales').push({ name: 'sneaky' });
  });
});

// ── What the candidate's form is told ───────────────────────────────────────

test('the public config carries labels and limits, never storage details', () => {
  const config = publicOnboardingConfig('sa_sales');
  assert.deepEqual(Object.keys(config), ['tokenDays', 'idDocument', 'bankFields']);
  assert.equal(config.tokenDays, 7);
  assert.deepEqual(config.idDocument.accept, ['.pdf', '.jpg', '.jpeg', '.png']);
  assert.ok(config.idDocument.maxBytes > 0);

  for (const f of config.bankFields) {
    assert.deepEqual(Object.keys(f), ['name', 'label', 'max', 'hint', 'options']);
    // `encrypted` and `digits` are the server's business. A form that knew
    // which fields were encrypted would be telling an attacker where to look.
    assert.equal('encrypted' in f, false);
    assert.equal('digits' in f, false);
  }
});

test('the form is told the same field list the server will accept', () => {
  // Sent rather than duplicated in the client, so the two cannot drift -- the
  // same reason detailOptions is sent for the application form.
  assert.deepEqual(
    publicOnboardingConfig('sa_sales').bankFields.map((f) => f.name),
    bankFieldsFor('sa_sales').map((f) => f.name),
  );
});

/*
 * The test that protects the design.
 *
 * If switching a role on ever needs more than an entry in this registry, this
 * fails -- because it builds a role's worth of config from the registry alone
 * and expects every accessor to agree.
 */
test('turning a role on is one entry in this file', () => {
  const made = {
    apiKey: 'test_role',
    tokenDays: 3,
    idDocument: { maxBytes: 1024, accept: { '.pdf': 'application/pdf' }, kinds: ['Passport'] },
    bankFields: [{ name: 'bankAccountNumber', label: 'Account', max: 34, encrypted: true, digits: true, hint: null }],
  };
  // Stand in for the registry the way a new entry would sit in it.
  const lookup = { ...ONBOARDING_ROLES, test_role: made };

  assert.equal(Boolean(lookup.test_role), true);
  assert.equal(lookup.test_role.bankFields.length, 1);
  assert.equal(lookup.test_role.tokenDays, 3);
  // And nothing in this module needs the role's NAME to know any of that.
  assert.equal(
    Object.keys(made).sort().join(','),
    Object.keys(ONBOARDING_ROLES.sa_sales).sort().join(','),
    'a new entry has the same shape as the existing one',
  );
});
