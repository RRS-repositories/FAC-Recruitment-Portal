import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Deleting onboarding documents under the retention policy.
 *
 * This code destroys the most sensitive thing the portal holds, so the tests
 * are about restraint as much as about function: that it deletes nothing
 * without being told a period, nothing at the wrong stage, nothing twice,
 * and nothing at all on a dry run — and that the audit row is written before
 * the file goes and never contains the data it justified destroying.
 *
 * Run against a recording stand-in pool, with real files in a throwaway
 * directory so the unlink is actually exercised.
 */

const root = await mkdtemp(path.join(os.tmpdir(), 'fac-onboard-retention-'));
process.env.CANDIDATE_DOCS_DIR = root;

const { adoptPool } = await import('../db.js');

const ONBOARDING = '33333333-4444-4555-8666-777777777777';
const APPLICANT = '11111111-2222-4333-8444-555555555555';
const INTERVIEW = '9a9a9a9a-1111-4222-8333-444444444444';
const KEY = `${ONBOARDING}/id.png`;

let log = [];
let mode = {};
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const client = {
  async query(sql, params = []) {
    const s = flat(sql);
    log.push({ sql: s, params });

    if (s.startsWith('SELECT value FROM recruit_settings')) {
      return { rows: 'days' in mode ? [{ value: mode.days }] : [] };
    }

    if (s.startsWith('SELECT o.id, o.stage_changed_at')) {
      if (mode.nothingDue) return { rows: [] };
      return {
        rows: [
          {
            id: ONBOARDING,
            stage_changed_at: new Date('2026-10-01T10:00:00Z'),
            id_document_key: mode.noFileOnRecord ? null : KEY,
            has_bank: mode.noBank ? false : true,
            interview_id: INTERVIEW,
            applicant_id: APPLICANT,
          },
        ],
      };
    }

    if (s.startsWith('SELECT o.stage::text AS stage, count(*)')) {
      return {
        rows: [
          { stage: 'documents_approved', n: 2 },
          { stage: 'hired', n: 3 },
        ],
      };
    }

    return { rows: [], rowCount: 1 };
  },
  release() {},
};
adoptPool({ query: (...a) => client.query(...a), connect: async () => client });

const {
  dueForOnboardingDeletion,
  onboardingRetentionDays,
  setOnboardingRetentionDays,
  sweepExpiredOnboardingDocs,
  uncoveredRecords,
  __retentionPolicy,
} = await import('./retention.js');

/** Puts a real file where the record says its document is. */
const placeFile = async () => {
  await mkdir(path.join(root, ONBOARDING), { recursive: true });
  await writeFile(path.join(root, ONBOARDING, 'id.png'), 'not-a-real-id');
};
const filesUnder = async (dir) => readdir(dir).catch(() => []);

const reset = (next = {}) => {
  log = [];
  mode = next;
};
const statements = () => log.map((e) => e.sql);
const find = (prefix) => log.find((e) => e.sql.startsWith(prefix));

// ── Silence means keep ──────────────────────────────────────────────────────

test('no setting at all deletes nothing, and does not even look', async () => {
  reset();
  const out = await sweepExpiredOnboardingDocs();

  assert.equal(out.days, 0);
  assert.equal(out.deleted, 0);
  // A missing setting must never be read as "delete everything".
  assert.equal(statements().some((s) => s.startsWith('SELECT o.id, o.stage_changed_at')), false);
});

test('a period of 0 switches deletion off', async () => {
  reset({ days: 0 });
  const out = await sweepExpiredOnboardingDocs();

  assert.equal(out.days, 0);
  assert.equal(out.considered, 0);
  assert.equal(statements().includes('BEGIN'), false);
});

test('nonsense in the setting is read as off, not guessed at', async () => {
  for (const value of ['soon', null, -5, {}]) {
    reset({ days: value });
    assert.equal(await onboardingRetentionDays(), 0, `${JSON.stringify(value)} must mean off`);
  }
});

// ── The dry run ─────────────────────────────────────────────────────────────

test('a dry run reports what would go and touches not one byte', async () => {
  await placeFile();
  reset({ days: 30 });
  const out = await sweepExpiredOnboardingDocs({ dryRun: true });

  assert.equal(out.dryRun, true);
  assert.equal(out.considered, 1);
  assert.equal(out.deleted, 0);
  // Nothing written, nothing unlinked.
  assert.equal(statements().includes('BEGIN'), false);
  assert.deepEqual(await filesUnder(path.join(root, ONBOARDING)), ['id.png']);
});

// ── Deleting for real ───────────────────────────────────────────────────────

test('the file goes, and the record keeps its decision', async () => {
  await placeFile();
  reset({ days: 30 });
  const out = await sweepExpiredOnboardingDocs();

  assert.equal(out.deleted, 1);
  assert.equal(out.missing, 0);
  assert.deepEqual(await filesUnder(path.join(root, ONBOARDING)), []);

  const update = find('UPDATE recruit_onboarding');
  // What goes.
  assert.match(update.sql, /id_document_key = NULL/);
  assert.match(update.sql, /bank_details = NULL/);
  assert.match(update.sql, /bank_holder_name = NULL/);
  assert.match(update.sql, /documents_deleted_at = now\(\)/);
  // What must NOT. Erasing the record of how somebody was treated would be
  // answering a data-protection duty by destroying the evidence of it.
  assert.doesNotMatch(update.sql, /stage = /);
  assert.doesNotMatch(update.sql, /decided_by/);
  assert.equal(statements().some((s) => s.startsWith('DELETE FROM')), false);
});

test('the audit row is written BEFORE the file is removed', async () => {
  await placeFile();
  reset({ days: 30 });

  const before = await filesUnder(path.join(root, ONBOARDING));
  await sweepExpiredOnboardingDocs();

  // Committed first, unlinked after: if the process dies between the two the
  // worst case is a row saying the document is gone while the file survives,
  // which the next sweep cleans up. The other order would leave a record
  // offering a download of nothing.
  const sql = statements();
  assert.ok(sql.indexOf('INSERT INTO recruit_audit (applicant_id, action, payload) VALUES ($1, \'onboarding_documents_deleted\', $2)') < sql.indexOf('COMMIT'));
  assert.deepEqual(before, ['id.png']);
  assert.deepEqual(await filesUnder(path.join(root, ONBOARDING)), []);
});

test('the audit row never contains the data it justified destroying', async () => {
  await placeFile();
  reset({ days: 30 });
  await sweepExpiredOnboardingDocs();

  const audit = find('INSERT INTO recruit_audit');
  const payload = JSON.parse(audit.params[1]);

  assert.equal(payload.reason, 'retention');
  assert.equal(payload.days, 30);
  // Whether there was one, never what it said.
  assert.equal(payload.hadIdDocument, true);
  assert.equal(payload.hadBankDetails, true);
  const text = JSON.stringify(payload);
  for (const leaked of ['bank_details', 'accountNumber', 'bankHolderName', 'v1.']) {
    assert.equal(text.includes(leaked), false, `${leaked} must not be in the audit payload`);
  }
});

test('a file already gone from disk is counted, not treated as a failure', async () => {
  // No placeFile(): the row points at something that is not there.
  reset({ days: 30 });
  const out = await sweepExpiredOnboardingDocs();

  assert.equal(out.deleted, 0);
  assert.equal(out.missing, 1);
  // Still marked, so the sweep does not reconsider it every night forever.
  assert.match(find('UPDATE recruit_onboarding').sql, /documents_deleted_at = now\(\)/);
});

test('bank details with no file still get cleared', async () => {
  reset({ days: 30, noFileOnRecord: true });
  const out = await sweepExpiredOnboardingDocs();

  assert.equal(out.banksCleared, 1);
  assert.equal(out.deleted, 0);
  assert.match(find('UPDATE recruit_onboarding').sql, /bank_details = NULL/);
});

// ── What it refuses to touch ────────────────────────────────────────────────

test('only not_selected records are ever considered', async () => {
  const due = flat(__retentionPolicy.DUE);

  assert.match(due, /o\.stage = 'not_selected'/);
  // Measured from the moment the stage changed, which is the decision.
  assert.match(due, /o\.stage_changed_at < now\(\) - \(\$1 \|\| ' days'\)::interval/);
  // And never the same row twice.
  assert.match(due, /o\.documents_deleted_at IS NULL/);
  // Nothing to delete is not work to do.
  assert.match(due, /id_document_key IS NOT NULL OR o\.bank_details IS NOT NULL/);
});

test('the sweep cannot reach a hired candidate, by construction', async () => {
  // Hired was put out of scope on 2 Dec: payroll holds the details and the
  // hand-off is manual, so nothing records "transferred" yet. The guard is
  // that the query names one stage, so no new stage can leak in by default.
  const due = flat(__retentionPolicy.DUE);
  for (const stage of ['hired', 'contract_sent', 'contract_signed', 'documents_approved']) {
    assert.equal(due.includes(`'${stage}'`), false, `${stage} must not appear in the sweep`);
  }
});

// ── The gap, reported rather than hidden ───────────────────────────────────

test('documents no rule covers are counted, by stage', async () => {
  reset({ days: 30 });
  const out = await uncoveredRecords();

  // So the hole in the policy is a number somebody can be asked about.
  assert.equal(out.total, 5);
  assert.deepEqual(out.byStage, { documents_approved: 2, hired: 3 });
});

test('the uncovered query excludes what the sweep does handle', async () => {
  const uncovered = flat(__retentionPolicy.UNCOVERED);

  assert.match(uncovered, /o\.stage <> 'not_selected'/);
  assert.match(uncovered, /o\.documents_deleted_at IS NULL/);
  // Already-deleted records are not an outstanding liability.
  assert.match(uncovered, /id_document_key IS NOT NULL OR o\.bank_details IS NOT NULL/);
});

// ── The setting ─────────────────────────────────────────────────────────────

test('the period is clamped to something sane, not refused', async () => {
  reset({ days: 30 });
  assert.equal(await setOnboardingRetentionDays(30), 30);
  assert.equal(await setOnboardingRetentionDays(-1), 0);
  // Ten years. A number far larger is a typo, not a policy, and a typo that
  // keeps a passport scan for a century should not be accepted silently.
  assert.equal(await setOnboardingRetentionDays(99_999), 3650);
  assert.equal(await setOnboardingRetentionDays(12.7), 12);
  assert.equal(await setOnboardingRetentionDays('nonsense'), 0);
});

test('it is a different setting from the CV one', async () => {
  // Two periods over different data in different units. Sharing a key would
  // make changing one silently change the other.
  const { __retentionPolicy: policy } = await import('./retention.js');
  assert.equal(policy.SETTING, 'retention.onboarding_docs_days');
  assert.notEqual(policy.SETTING, 'retention.declined_cv_months');
});

test('nothing due reports cleanly', async () => {
  reset({ days: 30, nothingDue: true });
  const out = await dueForOnboardingDeletion();

  assert.equal(out.days, 30);
  assert.deepEqual(out.due, []);
});
