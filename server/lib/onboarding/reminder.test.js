import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * The expiry nudge.
 *
 * Run against a recording stand-in pool, so the whole sweep runs — the flag,
 * the claim, the queue, the stamp — without Postgres.
 *
 * The properties worth pinning: it never reminds twice, it never reminds
 * somebody who has already submitted, it changes nothing about a candidate's
 * standing, and it carries no link.
 */

const { adoptPool } = await import('../db.js');
const { __clearFlagCache } = await import('../flags.js');

const ONBOARDING = '33333333-4444-4555-8666-777777777777';
const APPLICANT = '11111111-2222-4333-8444-555555555555';

let log = [];
let mode = {};
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const client = {
  async query(sql, params = []) {
    const s = flat(sql);
    log.push({ sql: s, params });

    if (s.includes('key LIKE $1')) {
      return { rows: mode.flagOff ? [] : [{ key: 'flags.recruitment_onboarding', value: true }] };
    }
    if (s.startsWith('SELECT o.id, o.doc_token_expires_at')) {
      if (mode.nobodyDue) return { rows: [] };
      return {
        rows: [
          {
            id: ONBOARDING,
            doc_token_expires_at: new Date(Date.now() + (mode.hoursLeft ?? 60) * 3_600_000),
            applicant_id: APPLICANT,
            full_name: 'Thandi Nkosi',
            email: 'candidate@example.test',
            role: 'sa_sales',
          },
        ],
      };
    }
    if (s.startsWith('INSERT INTO recruit_outbox')) return { rows: [{ id: 1 }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  },
  release() {},
};
adoptPool({ query: (...a) => client.query(...a), connect: async () => client });

const { __reminderPolicy, sweepOnboardReminders } = await import('./reminder.js');

const run = async () => {
  log = [];
  const sent = await sweepOnboardReminders();
  return { sent, log };
};
const reset = () => {
  mode = {};
  __clearFlagCache();
};
const statements = (entries) => entries.map((e) => e.sql);
const find = (entries, prefix) => entries.find((e) => e.sql.startsWith(prefix));

// ── When it runs at all ─────────────────────────────────────────────────────

test('with the feature off it does nothing, and does not even look', async () => {
  reset();
  mode.flagOff = true;
  const out = await run();
  assert.equal(out.sent, 0);
  assert.equal(statements(out.log).some((s) => s.startsWith('SELECT o.id')), false);
  assert.equal(statements(out.log).includes('BEGIN'), false);
});

test('nobody due: a transaction opens and closes, and nothing is sent', async () => {
  reset();
  mode.nobodyDue = true;
  const out = await run();
  assert.equal(out.sent, 0);
  assert.ok(statements(out.log).includes('COMMIT'));
  assert.equal(statements(out.log).includes('INSERT INTO recruit_outbox'), false);
});

// ── What it queues ──────────────────────────────────────────────────────────

test('one reminder, with how long is left and no link', async () => {
  reset();
  const out = await run();
  assert.equal(out.sent, 1);

  const queued = find(out.log, 'INSERT INTO recruit_outbox');
  assert.equal(queued.params[0], 'recruit.onboard.reminder');
  assert.equal(queued.params[1], 'candidate@example.test');

  const vars = JSON.parse(queued.params[5] ?? '{}');
  // No token is passed, because only its hash is stored and the email
  // deliberately carries no link.
  assert.equal('token' in vars, false);
  assert.equal(vars.daysLeft, 3, '60 hours rounds up to 3 days');
});

test('the stamp is set in the same transaction as the queue', async () => {
  reset();
  const out = await run();
  const sql = statements(out.log);
  const begin = sql.indexOf('BEGIN');
  const queued = sql.findIndex((s) => s.startsWith('INSERT INTO recruit_outbox'));
  const stamp = sql.findIndex((s) => s.includes('SET reminder_sent_at = now()'));
  const commit = sql.indexOf('COMMIT');
  // So a tick overlapping the last cannot double-send: either both happened
  // or neither did.
  assert.ok(begin < queued && queued < stamp && stamp < commit);
});

test('the dedupe key is the record, so a second tick cannot double-send', async () => {
  reset();
  const out = await run();
  const queued = find(out.log, 'INSERT INTO recruit_outbox');
  assert.match(queued.params[7], new RegExp(ONBOARDING));
});

// ── What it deliberately does not do ───────────────────────────────────────

test('it changes no stage, cancels nothing and mints no token', async () => {
  reset();
  const out = await run();
  const sql = statements(out.log).join(' ');
  // Nothing about a candidate's standing changes because they have been slow.
  assert.doesNotMatch(sql, /SET stage/);
  assert.doesNotMatch(sql, /doc_token_hash =/);
  assert.doesNotMatch(sql, /cancelled_at/);
  // The only write is the stamp.
  const writes = statements(out.log).filter((s) => s.startsWith('UPDATE '));
  assert.equal(writes.length, 1);
  assert.match(writes[0], /SET reminder_sent_at = now\(\)/);
});

test('it only ever claims links that are live, unsubmitted and unreminded', async () => {
  // The claim is the whole guard, so its conditions are pinned as text.
  const due = flat(__reminderPolicy.DUE);
  assert.match(due, /o\.doc_token_hash IS NOT NULL/);
  assert.match(due, /o\.documents_submitted_at IS NULL/);
  assert.match(due, /o\.reminder_sent_at IS NULL/);
  assert.match(due, /o\.doc_token_expires_at > now\(\)/);
  // Two workers, or a tick overlapping the last, must not both claim a row.
  assert.match(due, /FOR UPDATE OF o SKIP LOCKED/);
});

// ── The arithmetic ──────────────────────────────────────────────────────────

test('days left rounds up, and never reads as zero', async () => {
  const { daysLeft } = __reminderPolicy;
  const now = new Date('2026-12-02T12:00:00Z');
  assert.equal(daysLeft('2026-12-05T12:00:00Z', now), 3);
  assert.equal(daysLeft('2026-12-05T01:00:00Z', now), 3, 'part of a day still counts');
  assert.equal(daysLeft('2026-12-03T01:00:00Z', now), 1);
  // Never "runs out in 0 days": the email says "tomorrow" instead.
  assert.equal(daysLeft('2026-12-02T12:30:00Z', now), 1);
  assert.equal(daysLeft('2026-12-01T12:00:00Z', now), 1, 'already past still reads as 1');
});

test('the window and batch are configurable, with sane defaults', () => {
  assert.equal(__reminderPolicy.DAYS_BEFORE, 3);
  assert.equal(__reminderPolicy.BATCH, 20);
  assert.equal(__reminderPolicy.INTERVAL_MS, 3_600_000);
});
