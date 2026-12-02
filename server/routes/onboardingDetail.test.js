import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * GET /admin/onboarding/:id — one candidate's record, in full.
 *
 * The only request in the portal that returns somebody's bank details, and
 * the shape the manager's review panel is built on. Pinned here because the
 * panel reads these exact names: a rename on either side would otherwise
 * show a manager an empty box where an account number should be.
 *
 * Run against a recording stand-in pool, like interviewDecision.test.js, so
 * the whole route runs — auth, the decryption, the role's labels — without
 * Postgres.
 *
 * What matters: the account number comes back whole, the labels come from the
 * role rather than from here, the list it sits beside still carries neither,
 * and a value that cannot be decrypted says so instead of reading as absent.
 */

process.env.ADMIN_TOKEN_SECRET = 'test-secret-for-onboarding-detail';
process.env.ONBOARD_ENCRYPTION_KEY = 'a-long-enough-test-passphrase-for-onboarding';
delete process.env.SMTP_HOST;

const { default: express } = await import('express');
const { adoptPool } = await import('../lib/db.js');
const { issueToken } = await import('../lib/adminCredentials.js');
const { __clearFlagCache } = await import('../lib/flags.js');
const { encryptField } = await import('../lib/onboardCrypto.js');
const { DETAIL_COLUMNS, LIST_COLUMNS } = await import('../lib/onboarding/record.js');

const ONBOARDING = '33333333-4444-4555-8666-777777777777';
const APPLICANT = '11111111-2222-4333-8444-555555555555';
const INTERVIEW = '9a9a9a9a-1111-4222-8333-444444444444';

const ACCOUNT = '12345678901';
const BRANCH = '250655';

let log = [];
let mode = {};
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const client = {
  async query(sql, params = []) {
    const s = flat(sql);
    log.push({ sql: s, params });

    if (s.startsWith('SELECT id, username, email, full_name, password_hash')) {
      return {
        rows: [
          {
            id: 7,
            username: 'manager',
            email: 'manager@example.test',
            password_hash: 'x',
            full_name: 'A Manager',
            role: 'administrator',
            active: true,
          },
        ],
      };
    }

    if (s.includes('key LIKE $1')) {
      return { rows: [{ key: 'flags.recruitment_onboarding', value: true }] };
    }

    // The detail query. Matched on a column only it selects, so the list
    // query below cannot answer it by accident.
    if (s.includes('o.bank_details') && s.includes('i.id AS interview_id')) {
      if (mode.noRow) return { rows: [] };
      return {
        rows: [
          {
            id: ONBOARDING,
            stage: mode.stage ?? 'documents_submitted',
            decided_at: new Date('2026-12-01T10:00:00Z'),
            stage_changed_at: new Date('2026-12-02T10:00:00Z'),
            doc_token_expires_at: new Date('2026-12-09T10:00:00Z'),
            documents_submitted_at: new Date('2026-12-02T10:00:00Z'),
            documents_approved_at: null,
            resubmit_requested_at: null,
            resubmit_reason: null,
            has_id_document: true,
            bank_holder_name: 'Test Candidate',
            bank_name: 'Test Bank',
            bank_details: mode.corrupt
              ? { bankAccountNumber: 'v1.not.real.ciphertext', bankBranchCode: 'v1.nor.is.this' }
              : {
                  bankAccountNumber: encryptField(ACCOUNT),
                  bankBranchCode: encryptField(BRANCH),
                },
            id_document_key: mode.noFile ? null : `${ONBOARDING}/id.pdf`,
            id_document_mime: 'application/pdf',
            id_document_size_bytes: 20_480,
            interview_id: INTERVIEW,
            interview_at: new Date('2026-12-01T09:00:00Z'),
            applicant_id: APPLICANT,
            full_name: 'Test Candidate',
            email: 'candidate@example.test',
            role: 'sa_sales',
          },
        ],
      };
    }

    return { rows: [], rowCount: 1 };
  },
  release() {},
};
adoptPool({ query: (...a) => client.query(...a), connect: async () => client });

const { createAdminRouter } = await import('./admin.js');

const app = express();
app.use(express.json());
app.use('/admin', createAdminRouter());
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/admin`;
const token = issueToken({ username: 'manager', email: 'manager@example.test' });

test.after(() => new Promise((r) => server.close(r)));

const get = async (path) => {
  log = [];
  const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json(), log };
};

const reset = () => {
  mode = {};
  __clearFlagCache();
};
const byName = (bank, name) => bank.find((f) => f.name === name);

// ── The shape the review panel reads ───────────────────────────────────────

test('the record carries every field the panel renders', async () => {
  reset();
  const out = await get(`/onboarding/${ONBOARDING}`);

  assert.equal(out.status, 200);
  const r = out.body.record;
  // Renamed on either side, the panel shows blanks. So the names are pinned.
  for (const field of [
    'id',
    'stage',
    'fullName',
    'email',
    'role',
    'interviewAt',
    'decidedAt',
    'documentsSubmittedAt',
    'documentsApprovedAt',
    'resubmitRequestedAt',
    'resubmitReason',
    'docLinkExpiresAt',
    'idDocument',
    'bank',
  ]) {
    assert.ok(field in r, `${field} is missing from the record`);
  }
});

test('the account number comes back whole, not masked', async () => {
  reset();
  const out = await get(`/onboarding/${ONBOARDING}`);
  const bank = out.body.record.bank;

  // Decided 2 Dec: a manager setting up a salary payment needs the entire
  // number. Half of one invites a transcription error, which is a wrong
  // payment to a real person in a month they are counting on it.
  assert.equal(byName(bank, 'bankAccountNumber').value, ACCOUNT);
  assert.equal(byName(bank, 'bankBranchCode').value, BRANCH);
  assert.equal(byName(bank, 'bankHolderName').value, 'Test Candidate');
  assert.equal(byName(bank, 'bankName').value, 'Test Bank');
});

test('the labels and their order come from the role, not from the route', async () => {
  reset();
  const out = await get(`/onboarding/${ONBOARDING}`);
  const { bankFieldsFor } = await import('../lib/onboarding/roles.js');

  // So an Indian role would render "IFSC code" without the panel or this
  // route knowing such a field exists.
  assert.deepEqual(
    out.body.record.bank.map((f) => [f.name, f.label]),
    bankFieldsFor('sa_sales').map((f) => [f.name, f.label]),
  );
});

test('the document is described without its key ever leaving the server', async () => {
  reset();
  const out = await get(`/onboarding/${ONBOARDING}`);
  const body = JSON.stringify(out.body);

  assert.deepEqual(out.body.record.idDocument, { mime: 'application/pdf', bytes: 20_480 });
  // The key is where the file lives. The panel downloads by record id.
  assert.equal(body.includes('id.pdf'), false);
  assert.equal(body.includes('id_document_key'), false);
});

test('no document on file reads as nothing, not as an empty document', async () => {
  reset();
  mode.noFile = true;
  const out = await get(`/onboarding/${ONBOARDING}`);

  // null, so the panel can say "nothing submitted yet" rather than offer a
  // download of a file that is not there.
  assert.equal(out.body.record.idDocument, null);
});

// ── When a value cannot be read ────────────────────────────────────────────

test('a value that will not decrypt says so, and never reads as absent', async () => {
  reset();
  mode.corrupt = true;
  const out = await get(`/onboarding/${ONBOARDING}`);
  const field = byName(out.body.record.bank, 'bankAccountNumber');

  // An empty box where an account number should be, and an account number
  // that was never given, must never look the same.
  assert.equal(field.value, null);
  assert.ok(field.error, 'a field that could not be read must carry an error');
  assert.ok(['no-key', 'unreadable'].includes(field.error));
});

test('an unknown record is a 404, not an empty one', async () => {
  reset();
  mode.noRow = true;
  const out = await get(`/onboarding/${ONBOARDING}`);

  assert.equal(out.status, 404);
  assert.equal(out.body.ok, false);
});

// ── The boundary this feature rests on ─────────────────────────────────────

test('the pipeline list selects neither the bank details nor the document key', async () => {
  // The whole protection for showing numbers unmasked is that it happens one
  // record at a time. A response carrying fifty account numbers is the shape
  // of a leak rather than a feature, so the list must not be able to.
  assert.equal(LIST_COLUMNS.includes('o.bank_details'), false);
  // Not the key itself — only whether a document exists, which is what the
  // list needs to show a tick. Compared as whole entries, because the
  // has_id_document expression contains the column's name inside it.
  assert.equal(LIST_COLUMNS.includes('o.id_document_key'), false);
  assert.ok(LIST_COLUMNS.some((c) => c.includes('IS NOT NULL) AS has_id_document')));

  // And the detail view is the list plus exactly the sensitive ones.
  assert.ok(DETAIL_COLUMNS.includes('o.bank_details'));
  assert.ok(DETAIL_COLUMNS.includes('o.id_document_key'));
  for (const column of LIST_COLUMNS) assert.ok(DETAIL_COLUMNS.includes(column));
});
