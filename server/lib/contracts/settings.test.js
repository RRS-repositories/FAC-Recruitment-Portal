import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Contract settings against a fake recruit_settings. Pinned: nothing is
 * guessed when a value is missing, a section only accepts its own fields,
 * and what is saved is what the send will use.
 */

const store = new Map();
const statements = [];
const fake = {
  async query(sql, params) {
    const s = sql.replace(/\s+/g, ' ').trim();
    statements.push(s);
    if (/^SELECT key, value FROM recruit_settings WHERE key = ANY/.test(s)) {
      return { rows: params[0].filter((k) => store.has(k)).map((k) => ({ key: k, value: store.get(k) })) };
    }
    if (/^WITH previous AS/.test(s)) {
      const before = store.get(params[0]) ?? null;
      store.set(params[0], JSON.parse(params[1]));
      return { rows: [{ before }] };
    }
    throw new Error(`unmodelled: ${s}`);
  },
};

const { adoptPool } = await import('../db.js');
adoptPool(fake);
const { CONTRACT_SETTING_KEYS, getContractDefaults, setContractSettings } = await import('./settings.js');
const { ContractFieldError, fieldsFrom } = await import('./fields.js');

const SIGNATORY = { signatory_name: 'Sam Signer', signatory_title: 'Sr. Manager', signatory_signature: 'S.S.' };

test('with nothing configured, every required company, signatory and terms field is reported missing', async () => {
  store.clear();
  const { values, missing } = await getContractDefaults('sales_sa');
  assert.deepEqual(values, {});
  for (const section of ['company', 'signatory', 'terms']) {
    for (const name of fieldsFrom(section)) {
      if (name !== 'company_name_upper') assert.ok(missing.includes(name), name);
    }
  }
  assert.equal(missing.includes('contractor_name'), false, 'candidate fields are never a setting');
});

test('one query reads all three sections', async () => {
  statements.length = 0;
  await getContractDefaults('sales_sa');
  assert.equal(statements.length, 1);
});

test('saving the signatory: validated, trimmed, returned with the value it replaced', async () => {
  store.clear();
  const first = await setContractSettings('signatory', { ...SIGNATORY, signatory_name: '  Sam Signer ' });
  assert.equal(first.key, CONTRACT_SETTING_KEYS.signatory);
  assert.equal(first.before, null);
  assert.deepEqual(first.after, SIGNATORY);

  const second = await setContractSettings('signatory', { ...SIGNATORY, signatory_name: 'New Person' });
  assert.deepEqual(second.before, SIGNATORY, 'the audit entry can say what changed');
  const { values } = await getContractDefaults('sales_sa');
  assert.equal(values.signatory_name, 'New Person');
});

test('a section refuses fields it does not own, by name', async () => {
  await assert.rejects(
    setContractSettings('signatory', { ...SIGNATORY, fee_amount: 1 }),
    (e) => e instanceof ContractFieldError && e.fields.includes('fee_amount'),
  );
});

test('a blank required value is refused, never stored as blank', async () => {
  await assert.rejects(
    setContractSettings('signatory', { ...SIGNATORY, signatory_signature: '  ' }),
    (e) => e.fields.includes('signatory_signature'),
  );
});

test('terms are per template, and numbers are stored as numbers', async () => {
  store.clear();
  const terms = {
    contractor_country: 'South Africa', service_hours: '9 to 5', initial_period_weeks: '6', extension_weeks: 6,
    further_term_months: 3, contractor_notice_weeks: 4, restricted_period_months: 6, lookback_period_months: 6,
    payment_day: 5, currency_symbol: 'R', currency_name: 'South African Rand', fee_amount: '6,000',
    onboarding_costs: 6000, local_data_protection_law: 'POPIA in full', local_data_protection_short: 'POPIA',
  };
  const { key, after } = await setContractSettings('terms', terms, { templateKey: 'sales_sa' });
  assert.equal(key, 'contract.terms.sales_sa');
  assert.equal(after.fee_amount, 6000);
  assert.equal(after.initial_period_weeks, 6);
  await assert.rejects(setContractSettings('terms', terms, { templateKey: 'nope' }), ContractFieldError);
});

test('an unknown section is refused', async () => {
  await assert.rejects(setContractSettings('everything', {}), ContractFieldError);
});
