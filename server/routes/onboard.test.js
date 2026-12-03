import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * The candidate's document-submission page.
 *
 * Run against a recording stand-in pool, like lib/sales/route.test.js, so the
 * whole route runs — the flag, the token, the captcha, the upload, the
 * transaction — without Postgres. Files go to a throwaway directory.
 *
 * What matters here is what a candidate can and cannot make happen: probing
 * for valid links, submitting twice, submitting with a key that has gone, and
 * getting a file onto the disk that the database then does not point at.
 */

const root = await mkdtemp(path.join(os.tmpdir(), 'fac-onboard-test-'));
process.env.CANDIDATE_DOCS_DIR = root;
process.env.ONBOARD_ENCRYPTION_KEY = 'a-long-enough-test-passphrase-for-onboarding';
process.env.ONBOARD_RATE_MAX = '1000';
delete process.env.TURNSTILE_SECRET_KEY;

const { default: express } = await import('express');
const { adoptPool } = await import('../lib/db.js');
const { __clearFlagCache } = await import('../lib/flags.js');

const ONBOARDING = '33333333-4444-4555-8666-777777777777';
const APPLICANT = '11111111-2222-4333-8444-555555555555';
const INTERVIEW = '9a9a9a9a-1111-4222-8333-444444444444';
const TOKEN = 'a-test-document-token';

let log = [];
let mode = {};
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const client = {
  async query(sql, params = []) {
    const s = flat(sql);
    log.push({ sql: s, params });

    if (s.includes('key LIKE $1')) {
      return {
        rows: mode.flagOff ? [] : [{ key: 'flags.recruitment_onboarding', value: true }],
      };
    }

    if (s.startsWith('SELECT o.id, o.stage::text AS stage')) {
      if (mode.noRow) return { rows: [] };
      return {
        rows: [
          {
            id: ONBOARDING,
            stage: 'selected',
            doc_token_expires_at: mode.expired
              ? new Date(Date.now() - 86_400_000)
              : new Date(Date.now() + 86_400_000),
            documents_submitted_at: mode.alreadySubmitted ? new Date() : null,
            resubmit_reason: mode.resubmitReason ?? null,
            id_document_key: null,
            interview_id: INTERVIEW,
            applicant_id: APPLICANT,
            full_name: 'Thandi Nkosi',
            email: 'candidate@example.test',
            role: mode.role ?? 'sa_sales',
          },
        ],
      };
    }

    if (s.startsWith('UPDATE recruit_onboarding')) {
      return { rows: [], rowCount: mode.raced ? 0 : 1 };
    }

    return { rows: [], rowCount: 1 };
  },
  release() {},
};
adoptPool({ query: (...a) => client.query(...a), connect: async () => client });

const { createOnboardRouter } = await import('./onboard.js');

const app = express();
app.use(express.json());
app.use('/onboard', createOnboardRouter());
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/onboard`;

test.after(async () => {
  await new Promise((r) => server.close(r));
  await rm(root, { recursive: true, force: true });
});

const reset = () => {
  mode = {};
  log = [];
  __clearFlagCache();
};

const PDF = Buffer.concat([Buffer.from([0x25, 0x50, 0x44, 0x46]), Buffer.from('-1.4 pretend scan')]);

const BANK = {
  bankHolderName: 'Thandi Nkosi',
  bankName: 'FNB',
  bankAccountType: 'savings',
  bankAccountNumber: '62 1234 5678 9',
  bankBranchCode: '250655',
};

const get = async (token = TOKEN) => {
  log = [];
  const res = await fetch(`${base}/${token}`);
  return { status: res.status, body: await res.json(), log };
};

const submit = async ({ file = { buffer: PDF, name: 'passport.pdf' }, fields = BANK } = {}) => {
  log = [];
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  if (file) form.append('idDocument', new Blob([file.buffer]), file.name);
  const res = await fetch(`${base}/${TOKEN}`, { method: 'POST', body: form });
  return { status: res.status, body: await res.json(), log };
};

/** Every file under the docs root, so a test can assert one request added none. */
const filesOnDisk = async () => {
  const out = [];
  for (const dir of await readdir(root)) {
    for (const file of await readdir(path.join(root, dir))) out.push(`${dir}/${file}`);
  }
  return out.sort();
};

const statements = (entries) => entries.map((e) => e.sql);
const find = (entries, prefix) => entries.find((e) => e.sql.startsWith(prefix));

// ── Loading the page ────────────────────────────────────────────────────────

test('the page carries the role’s fields, limits and the candidate’s name', async () => {
  reset();
  const out = await get();
  assert.equal(out.status, 200);
  assert.equal(out.body.firstName, 'Thandi');
  assert.equal(out.body.roleTitle, 'Sales & Customer Service');
  assert.equal(out.body.tokenDays, 7);
  assert.deepEqual(out.body.idDocument.accept, ['.pdf', '.jpg', '.jpeg', '.png']);
  assert.deepEqual(
    out.body.bankFields.map((f) => f.name),
    ['bankHolderName', 'bankName', 'bankAccountType', 'bankAccountNumber', 'bankBranchCode'],
  );
});

test('the page never says whether a token exists or has expired', async () => {
  // Telling them apart would let somebody probe for valid links.
  reset();
  mode.noRow = true;
  const missing = await get('does-not-exist');
  reset();
  mode.expired = true;
  const expired = await get();

  assert.equal(missing.body.error, 'expired');
  assert.equal(expired.body.error, 'expired');
});

test('a token that has already been used says so, rather than inviting it again', async () => {
  reset();
  mode.alreadySubmitted = true;
  const out = await get();
  assert.equal(out.status, 409);
  assert.equal(out.body.error, 'already_submitted');
});

test('a resubmission request is passed through, so the page can say what to fix', async () => {
  reset();
  mode.resubmitReason = 'The ID photo was too blurry to read.';
  const out = await get();
  assert.equal(out.body.resubmitReason, 'The ID photo was too blurry to read.');
});

test('a role whose onboarding was switched off reads as expired', async () => {
  reset();
  mode.role = 'india_intern';
  const out = await get();
  assert.equal(out.status, 410);
  assert.equal(out.body.error, 'expired');
});

test('with the flag off, the page is closed with words a candidate can act on', async () => {
  reset();
  mode.flagOff = true;
  const out = await get();
  assert.equal(out.status, 503);
  assert.match(out.body.error, /reply to our email/i);
});

test('the page is never cached', async () => {
  reset();
  const res = await fetch(`${base}/${TOKEN}`);
  assert.match(res.headers.get('cache-control'), /no-store/);
});

// ── Submitting ──────────────────────────────────────────────────────────────

test('a complete submission stores the file, encrypts the details and commits', async () => {
  reset();
  const out = await submit();
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { ok: true, submitted: true });

  const update = find(out.log, 'UPDATE recruit_onboarding');
  assert.match(update.sql, /stage = 'documents_submitted'/);
  // The hash is cleared in the same statement: that is what makes the link
  // single use, rather than merely unlikely to be reused.
  assert.match(update.sql, /doc_token_hash = NULL/);

  // The account number reaches the database as ciphertext, never as typed.
  const details = update.params[6];
  assert.match(details.bankAccountNumber, /^v1\./);
  assert.doesNotMatch(JSON.stringify(details), /621234|250655/);
  // The readable names are their own columns.
  assert.equal(update.params[4], 'Thandi Nkosi');
  assert.equal(update.params[5], 'FNB');

  const sql = statements(out.log);
  assert.ok(sql.includes('COMMIT'));
  assert.equal(sql.includes('ROLLBACK'), false);
});

test('the candidate, not a manager, is recorded as having done it', async () => {
  reset();
  const out = await submit();
  const audit = find(out.log, 'INSERT INTO recruit_audit');
  assert.equal(audit.params[1], 'candidate@example.test');
  assert.equal(audit.params[2], 'onboarding_documents_submitted');
  const payload = JSON.parse(audit.params[3]);
  // The hash lets a later check prove the file was not swapped.
  assert.match(payload.idDocumentSha256, /^[0-9a-f]{64}$/);
  assert.equal(payload.idDocumentType, 'application/pdf');
});

test('a missing field is named, and nothing is written', async () => {
  reset();
  const before = await filesOnDisk();
  const { bankBranchCode: _drop, ...partial } = BANK;
  const out = await submit({ fields: partial });
  assert.equal(out.status, 422);
  assert.deepEqual(out.body.fields, ['bankBranchCode']);
  assert.equal(statements(out.log).includes('BEGIN'), false, 'refused before any transaction');
  assert.deepEqual(await filesOnDisk(), before, 'and this request added nothing to the disk');
});

test('a missing file is named too', async () => {
  reset();
  const out = await submit({ file: null });
  assert.equal(out.status, 422);
  assert.deepEqual(out.body.fields, ['idDocument']);
});

test('a file that is not what it claims is refused with its own message', async () => {
  reset();
  const out = await submit({ file: { buffer: Buffer.from('MZ not a pdf'), name: 'passport.pdf' } });
  assert.equal(out.status, 422);
  assert.match(out.body.error, /does not look like a valid PDF/);
  assert.deepEqual(out.body.fields, ['idDocument']);
});

test('submitting twice: the second finds no row and leaves the first alone', async () => {
  reset();
  // `raced` makes the UPDATE match nothing, which is what a second submission
  // sees once the first has cleared the hash.
  mode.raced = true;
  const out = await submit();
  assert.equal(out.status, 409);
  assert.equal(out.body.error, 'already_submitted');
  assert.ok(statements(out.log).includes('ROLLBACK'));
});

test('a refused submission leaves no orphan file on disk', async () => {
  reset();
  const before = await filesOnDisk();
  mode.raced = true;
  await submit();
  // The file is written before the transaction, because a filesystem is not in
  // it. When the row does not change, the file must go -- otherwise the disk
  // fills with documents nothing points at.
  assert.deepEqual(await filesOnDisk(), before, 'an orphan was left behind');
});

test('with the key gone, the submission is refused as retryable and nothing is stored', async () => {
  reset();
  const had = process.env.ONBOARD_ENCRYPTION_KEY;
  delete process.env.ONBOARD_ENCRYPTION_KEY;
  try {
    const out = await submit();
    assert.equal(out.status, 503);
    // Retryable on purpose: their details stay in their own hands, and
    // nothing is written in the clear.
    assert.match(out.body.error, /try again shortly/i);
    assert.equal(statements(out.log).includes('BEGIN'), false);
    assert.equal(statements(out.log).includes('UPDATE recruit_onboarding'), false);
  } finally {
    process.env.ONBOARD_ENCRYPTION_KEY = had;
  }
});

test('an expired token cannot submit', async () => {
  reset();
  mode.expired = true;
  const out = await submit();
  assert.equal(out.status, 410);
  assert.equal(statements(out.log).includes('BEGIN'), false);
});
