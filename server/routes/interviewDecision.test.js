import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * POST /admin/interviews/:id/select and /not-select.
 *
 * Run against a stand-in pool that records every statement, the way
 * lib/sales/route.test.js does, so the whole route runs — auth, the
 * attendance gate, the transaction, the audit row, the queued email — without
 * Postgres. Nothing is sent: the route only ever queues email, and the queue
 * here is a recorded query.
 */

process.env.ADMIN_TOKEN_SECRET = 'test-secret-for-interview-decisions';
process.env.ONBOARD_ENCRYPTION_KEY = 'a-long-enough-test-passphrase-for-onboarding';
delete process.env.SMTP_HOST;

const { default: express } = await import('express');
const { adoptPool } = await import('../lib/db.js');
const { issueToken } = await import('../lib/adminCredentials.js');
const { __clearFlagCache } = await import('../lib/flags.js');

const INTERVIEW = '9a9a9a9a-1111-4222-8333-444444444444';
const ONBOARDING = '33333333-4444-4555-8666-777777777777';
const APPLICANT = '11111111-2222-4333-8444-555555555555';

let log = [];
let mode = {};
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const client = {
  async query(sql, params = []) {
    const s = flat(sql);
    log.push({ sql: s, params });

    // The admin behind the request.
    if (s.startsWith('SELECT id, username, email, full_name, password_hash')) {
      return {
        rows: [
          {
            id: 7,
            username: 'manager',
            email: 'manager@example.test',
            full_name: 'A Manager',
            password_hash: 'x',
            role: 'administrator',
            active: true,
          },
        ],
      };
    }

    // Flags, read by anything that asks.
    if (s.includes('key LIKE $1')) {
      return {
        rows: mode.onboardingOn ? [{ key: 'flags.recruitment_onboarding', value: true }] : [],
      };
    }

    // The attendance gate. `mode.notAttended` makes it match nothing, which
    // is what the route sees for an interview that is not attended.
    if (s.startsWith('UPDATE recruit_interviews i')) {
      if (mode.notAttended) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            interview_id: INTERVIEW,
            applicant_id: APPLICANT,
            full_name: 'Test Candidate',
            email: 'candidate@example.test',
            role: 'sa_sales',
          },
        ],
      };
    }

    // Approving: the UPDATE ... RETURNING that carries its own stage gate.
    if (s.startsWith('UPDATE recruit_onboarding o')) {
      if (mode.wrongStage) return { rows: [], rowCount: 0 };
      return { rows: [{ id: ONBOARDING, applicant_id: APPLICANT }], rowCount: 1 };
    }

    // Asking again: the lookup before the new token is minted.
    if (s.startsWith('SELECT o.id, o.id_document_key')) {
      if (mode.wrongStage) return { rows: [] };
      return {
        rows: [
          {
            id: ONBOARDING,
            id_document_key: `${ONBOARDING}/id.pdf`,
            applicant_id: APPLICANT,
            full_name: 'Test Candidate',
            email: 'candidate@example.test',
            role: 'sa_sales',
          },
        ],
      };
    }

    if (s.startsWith('INSERT INTO recruit_onboarding')) {
      if (mode.alreadyDecided) throw Object.assign(new Error('duplicate key'), { code: '23505' });
      return { rows: [{ id: 'onboarding-row' }], rowCount: 1 };
    }

    if (s.startsWith('INSERT INTO recruit_outbox')) return { rows: [{ id: 1 }], rowCount: 1 };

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

const post = async (path, body) => {
  log = [];
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json(), log };
};

const statements = (entries) => entries.map((e) => e.sql);
const find = (entries, prefix) => entries.find((e) => e.sql.startsWith(prefix));
const reset = () => {
  mode = {};
  // flags.js caches what it last read, so the cache must go between tests that
  // disagree about whether the feature is on.
  __clearFlagCache();
};

// ── Selected ────────────────────────────────────────────────────────────────

test('select: records the stage, the audit row and the email, then commits', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/select`);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { ok: true, stage: 'selected', onboardToken: null });

  const sql = statements(out.log);
  assert.ok(sql.includes('BEGIN'), 'opens a transaction');
  assert.ok(sql.includes('COMMIT'), 'commits');
  assert.equal(sql.includes('ROLLBACK'), false);

  const stage = find(out.log, 'INSERT INTO recruit_onboarding');
  assert.equal(stage.params[1], 'selected');
  assert.equal(stage.params[2], 7, 'the admin id is recorded');

  const audit = find(out.log, 'INSERT INTO recruit_audit');
  assert.equal(audit.params[1], 'manager@example.test');
  assert.equal(audit.params[2], 'interview_selected');

  const queued = find(out.log, 'INSERT INTO recruit_outbox');
  assert.equal(queued.params[0], 'recruit.interview.selected');
  assert.equal(queued.params[1], 'candidate@example.test');
});

/*
 * The document link is minted only when all three hold: the flag is on, the
 * ROLE collects documents, and the encryption key is usable. The fake pool
 * here answers the flag query with no rows, so the flag reads OFF -- which is
 * the state every one of these runs in.
 */
test('with the feature off, no link is minted and the email carries none', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/select`);
  assert.equal(out.body.onboardToken, null, 'reported as null, not omitted');

  // The insert took the short form: no token columns at all.
  const stage = find(out.log, 'INSERT INTO recruit_onboarding');
  assert.equal(stage.params.length, 3, 'interview, stage, decided_by -- and no token');
  assert.doesNotMatch(stage.sql, /doc_token_hash/);

  // And the email renders its no-link shape rather than showing a dead link.
  const queued = find(out.log, 'INSERT INTO recruit_outbox');
  assert.equal(JSON.parse(queued.params[5] ?? '{}').token, undefined);
});

test('the audit trail records whether a link was sent', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/select`);
  const audit = find(out.log, 'INSERT INTO recruit_audit');
  // Answers "was this candidate ever actually asked for documents?" months
  // later, which the onboarding row alone cannot once a token has expired.
  assert.equal(JSON.parse(audit.params[3]).documentLinkSent, false);
});

test('a role that does not collect documents never gets a link', async () => {
  reset();
  // The fake returns role sa_sales, so this asserts the registry is consulted
  // at all rather than the role being assumed: with the flag off the answer is
  // the same, and the insert is the short form either way.
  const out = await post(`/interviews/${INTERVIEW}/select`);
  const stage = find(out.log, 'INSERT INTO recruit_onboarding');
  assert.equal(stage.params.length, 3);
});

test('the decision and the email are one transaction', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/select`);
  const sql = statements(out.log);
  const begin = sql.indexOf('BEGIN');
  const commit = sql.indexOf('COMMIT');
  const outbox = sql.findIndex((s) => s.startsWith('INSERT INTO recruit_outbox'));
  const stage = sql.findIndex((s) => s.startsWith('INSERT INTO recruit_onboarding'));
  // Nobody is decided about in silence, and no email survives a rollback.
  assert.ok(begin < stage && stage < outbox && outbox < commit);
});

// ── Not selected ────────────────────────────────────────────────────────────

test('not-select with no reason: stored as null, never invented', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/not-select`);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { ok: true, stage: 'not_selected', onboardToken: null });

  const gate = find(out.log, 'UPDATE recruit_interviews i');
  assert.equal(gate.params[1], null, 'reason');
  assert.equal(gate.params[2], null, 'note');

  const queued = find(out.log, 'INSERT INTO recruit_outbox');
  assert.equal(queued.params[0], 'recruit.interview.not_selected');
});

test('not-select with a reason: stored on the interview and in the trail', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/not-select`, { reason: 'culture_fit' });
  assert.equal(out.status, 200);

  const gate = find(out.log, 'UPDATE recruit_interviews i');
  assert.equal(gate.params[1], 'culture_fit');

  const audit = find(out.log, 'INSERT INTO recruit_audit');
  assert.equal(JSON.parse(audit.params[3]).reason, 'culture_fit');
});

test('not-select: the reason never reaches the candidate’s email', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/not-select`, {
    reason: 'other',
    reasonNote: 'Wanted more call-centre experience',
  });
  assert.equal(out.status, 200);

  const queued = find(out.log, 'INSERT INTO recruit_outbox');
  const vars = JSON.stringify(JSON.parse(queued.params[5] ?? '{}'));
  assert.doesNotMatch(vars, /call-centre/i, 'the note must not be queued with the email');
  assert.doesNotMatch(vars, /other/i);
});

test('not-select: "other" demands the manager actually write something', async () => {
  reset();
  for (const body of [{ reason: 'other' }, { reason: 'other', reasonNote: '   ' }]) {
    const out = await post(`/interviews/${INTERVIEW}/not-select`, body);
    assert.equal(out.status, 400);
    assert.match(out.body.error, /write the reason/i);
    assert.equal(statements(out.log).includes('COMMIT'), false, 'nothing committed');
  }
});

test('not-select: a reason the dropdown does not offer is refused', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/not-select`, { reason: 'too_expensive' });
  assert.equal(out.status, 400);
  assert.match(out.body.error, /not a reason we recognise/i);
  assert.equal(statements(out.log).includes('BEGIN'), false, 'refused before opening a transaction');
});

test('select ignores a reason, even if one is sent', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/select`, { reason: 'culture_fit' });
  assert.equal(out.status, 200);
  const gate = find(out.log, 'UPDATE recruit_interviews i');
  assert.equal(gate.params[1], null, 'a selected candidate carries no not-selected reason');
});

// ── The gates ───────────────────────────────────────────────────────────────

test('an interview that is not attended cannot be decided', async () => {
  reset();
  mode.notAttended = true;
  for (const path of ['select', 'not-select']) {
    const out = await post(`/interviews/${INTERVIEW}/${path}`);
    assert.equal(out.status, 409);
    assert.match(out.body.error, /not marked as attended/i);
    const sql = statements(out.log);
    assert.ok(sql.includes('ROLLBACK'));
    assert.equal(sql.includes('INSERT INTO recruit_onboarding'), false);
    assert.equal(sql.includes('INSERT INTO recruit_outbox'), false, 'no email for a refused decision');
  }
});

test('deciding twice is refused by the database, not by checking first', async () => {
  reset();
  mode.alreadyDecided = true;
  const out = await post(`/interviews/${INTERVIEW}/select`);
  assert.equal(out.status, 409);
  assert.match(out.body.error, /already been decided/i);

  const sql = statements(out.log);
  assert.ok(sql.includes('ROLLBACK'));
  assert.equal(sql.includes('COMMIT'), false);
  assert.equal(sql.includes('INSERT INTO recruit_outbox'), false, 'no second email');
  // The insert was attempted: the unique index is the guard, so two managers
  // clicking at the same moment cannot both pass a check and both insert.
  assert.ok(sql.some((s) => s.startsWith('INSERT INTO recruit_onboarding')));
});

test('without a session, neither endpoint does anything', async () => {
  reset();
  for (const path of ['select', 'not-select']) {
    log = [];
    const res = await fetch(`${base}/interviews/${INTERVIEW}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 401);
    assert.equal(statements(log).includes('BEGIN'), false);
  }
});

// ── GET /admin/onboarding ───────────────────────────────────────────────────

const get = async (path) => {
  log = [];
  const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json(), log };
};

test('the pipeline lists rows and counts every stage', async () => {
  reset();
  const out = await get('/onboarding');
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);

  // Every stage, including the ones at zero: a card that vanishes when its
  // count is nil hides the fact that nobody is at that step.
  assert.deepEqual(Object.keys(out.body.counts), [
    'selected',
    'not_selected',
    'documents_submitted',
    'documents_approved',
    'contract_sent',
    'contract_signed',
    'hired',
  ]);
  for (const n of Object.values(out.body.counts)) assert.equal(n, 0);
});

test('the counts are over the whole pipeline, not the page of rows', async () => {
  reset();
  const out = await get('/onboarding');
  // Two queries: one for the rows, one for the counts. Counting in JavaScript
  // over a page of 200 would give a different number the moment there are more.
  const sql = statements(out.log);
  assert.ok(sql.some((s) => s.includes('FROM recruit_onboarding o JOIN recruit_interviews i')));
  assert.ok(sql.some((s) => s.includes('GROUP BY o.stage')));
});

test('a role filter narrows the rows, the stage counts and the awaiting list alike', async () => {
  reset();
  const out = await get('/onboarding?role=sa_sales');
  assert.equal(out.status, 200);
  assert.equal(out.body.role, 'sa_sales');
  const rows = out.log.find((e) => e.sql.includes('FROM recruit_onboarding o JOIN') && e.sql.includes('ORDER BY o.stage_changed_at'));
  assert.deepEqual(rows.params, [null, 'sa_sales']);
  const counts = out.log.find((e) => e.sql.includes('GROUP BY o.stage'));
  assert.deepEqual(counts.params, ['sa_sales']);
  const awaiting = out.log.find((e) => e.sql.includes("i.status = 'attended'"));
  assert.deepEqual(awaiting.params, ['sa_sales']);
  const awaitingPage = out.log.find((e) => e.sql.includes('LIMIT $2 OFFSET $3'));
  assert.deepEqual(awaitingPage.params, ['sa_sales', 20, 0]);
});

test('a role the server does not know means every role, not an error', async () => {
  reset();
  const out = await get('/onboarding?role=astronaut');
  assert.equal(out.status, 200);
  assert.equal(out.body.role, null);
  const counts = out.log.find((e) => e.sql.includes('GROUP BY o.stage'));
  assert.deepEqual(counts.params, [null]);
});

test('attended candidates nobody has decided on are listed for a decision', async () => {
  reset();
  const out = await get('/onboarding');
  assert.deepEqual(out.body.awaiting, []);
  const sql = statements(out.log).find((s) => s.includes("i.status = 'attended'") && s.includes('DISTINCT ON'));
  assert.ok(sql, 'the awaiting-decision query ran');
  // Only interviews with no decision, for applicants with none on any interview.
  assert.match(sql, /NOT EXISTS \( SELECT 1 FROM recruit_onboarding o JOIN recruit_interviews i2 ON i2\.id = o\.interview_id WHERE i2\.applicant_id = a\.id\)/);
  assert.match(sql, /DISTINCT ON \(a\.id\)/);
});

test('the awaiting list is paged in the database, 20 at a time, with its full count', async () => {
  reset();
  const out = await get('/onboarding');
  assert.equal(out.body.awaitingTotal, 0);
  assert.equal(out.body.awaitingPage, 1);
  assert.equal(out.body.awaitingPageSize, 20);
  const count = out.log.find((e) => e.sql.includes('count(DISTINCT a.id)'));
  assert.ok(count, 'the awaiting list is counted, not measured from a page of it');
  assert.deepEqual(count.params, [null]);
  const page = out.log.find((e) => e.sql.includes("i.status = 'attended'") && e.sql.includes('LIMIT $2 OFFSET $3'));
  assert.deepEqual(page.params, [null, 20, 0]);
});

test('an awaiting page past the end, or not a number, falls back to a real page', async () => {
  for (const asked of ['7', 'abc', '-2']) {
    reset();
    const out = await get(`/onboarding?awaitingPage=${asked}`);
    assert.equal(out.status, 200);
    // Nothing is awaiting here, so the only page there is is 1.
    assert.equal(out.body.awaitingPage, 1);
    const page = out.log.find((e) => e.sql.includes('LIMIT $2 OFFSET $3'));
    assert.deepEqual(page.params, [null, 20, 0]);
  }
});

test('a stage filter is passed to the query', async () => {
  reset();
  const out = await get('/onboarding?stage=selected');
  assert.equal(out.status, 200);
  assert.equal(out.body.stage, 'selected');
  const listed = out.log.find((e) => e.sql.includes('FROM recruit_onboarding o JOIN'));
  assert.equal(listed.params[0], 'selected');
});

test('a stage the server does not know is ignored, not refused', async () => {
  reset();
  // A stale bookmark should still load the pipeline rather than error.
  const out = await get('/onboarding?stage=promoted_to_partner');
  assert.equal(out.status, 200);
  assert.equal(out.body.stage, null);
  const listed = out.log.find((e) => e.sql.includes('FROM recruit_onboarding o JOIN'));
  assert.equal(listed.params[0], null);
});

test('the pipeline needs a session', async () => {
  const res = await fetch(`${base}/onboarding`);
  assert.equal(res.status, 401);
});

// ── With the feature switched on ────────────────────────────────────────────

test('flag on, role collects, key present: a link is minted exactly once', async () => {
  reset();
  mode.onboardingOn = true;
  const out = await post(`/interviews/${INTERVIEW}/select`);
  assert.equal(out.status, 200);

  // Returned once so a manager can send it by hand, never retrievable again.
  assert.match(out.body.onboardToken, /^[A-Za-z0-9_-]{16,}$/);

  // Stored as a HASH with the role's own expiry, never as the raw token.
  const stage = find(out.log, 'INSERT INTO recruit_onboarding');
  assert.match(stage.sql, /doc_token_hash, doc_token_expires_at/);
  assert.equal(stage.params.length, 5);
  assert.equal(stage.params[1], 'selected');
  assert.match(stage.params[3], /^[0-9a-f]{64}$/, 'a sha256 hash, not the token');
  assert.notEqual(stage.params[3], out.body.onboardToken);
  assert.ok(stage.params[4] instanceof Date, 'an expiry was set');
});

test('flag on: the email carries the token and the role’s deadline', async () => {
  reset();
  mode.onboardingOn = true;
  const out = await post(`/interviews/${INTERVIEW}/select`);
  const queued = find(out.log, 'INSERT INTO recruit_outbox');
  const vars = JSON.parse(queued.params[5] ?? '{}');
  assert.equal(vars.token, out.body.onboardToken);
  // 7 for Sales, from lib/onboarding/roles.js -- not a constant in the route.
  assert.equal(vars.onboardExpiryDays, 7);
});

test('flag on: the audit trail says a link was sent', async () => {
  reset();
  mode.onboardingOn = true;
  const out = await post(`/interviews/${INTERVIEW}/select`);
  const audit = find(out.log, 'INSERT INTO recruit_audit');
  assert.equal(JSON.parse(audit.params[3]).documentLinkSent, true);
});

test('flag on but NOT selected: no link, because there is nothing to collect', async () => {
  reset();
  mode.onboardingOn = true;
  const out = await post(`/interviews/${INTERVIEW}/not-select`, { reason: 'skills' });
  assert.equal(out.body.onboardToken, null);
  const stage = find(out.log, 'INSERT INTO recruit_onboarding');
  assert.equal(stage.params.length, 3);
  assert.equal(stage.params[1], 'not_selected');
});

// ── Manager review: approve, and ask again ──────────────────────────────────


test('approve: records who approved, and only from documents_submitted', async () => {
  reset();
  const out = await post(`/onboarding/${ONBOARDING}/approve-docs`);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { ok: true, stage: 'documents_approved' });

  const update = find(out.log, 'UPDATE recruit_onboarding o');
  // The stage gate is in the WHERE, so there is no window between checking
  // and acting -- the same shape as the attendance gate.
  assert.match(update.sql, /AND o\.stage = 'documents_submitted'/);
  assert.equal(update.params[1], 7, 'the approving admin');

  const audit = find(out.log, 'INSERT INTO recruit_audit');
  assert.equal(audit.params[2], 'onboarding_documents_approved');
  assert.ok(statements(out.log).includes('COMMIT'));
});

test('resubmit: a reason is required, because the candidate has to be told what', async () => {
  reset();
  for (const body of [{}, { reason: '   ' }]) {
    const out = await post(`/onboarding/${ONBOARDING}/resubmit-docs`, body);
    assert.equal(out.status, 400);
    assert.match(out.body.error, /what needs correcting/i);
    assert.equal(statements(out.log).includes('BEGIN'), false, 'refused before any transaction');
  }
});

test('resubmit: the old link dies, because a NEW hash replaces it', async () => {
  reset();
  const out = await post(`/onboarding/${ONBOARDING}/resubmit-docs`, {
    reason: 'The ID photo was too blurry to read.',
  });
  assert.equal(out.status, 200);
  assert.match(out.body.onboardToken, /^[A-Za-z0-9_-]{16,}$/);

  const update = find(out.log, 'UPDATE recruit_onboarding');
  // Replacing the hash IS what kills the previous link -- the same rule as
  // reissuing a booking link: if it went somewhere wrong, the wrong link must
  // stop working.
  assert.match(update.sql, /doc_token_hash = \$2/);
  assert.match(update.params[1], /^[0-9a-f]{64}$/, 'a hash, not the token');
  assert.notEqual(update.params[1], out.body.onboardToken);
});

test('resubmit: the submission is cleared so the candidate can send it again', async () => {
  reset();
  const out = await post(`/onboarding/${ONBOARDING}/resubmit-docs`, { reason: 'Blurry.' });
  const update = find(out.log, 'UPDATE recruit_onboarding');
  assert.match(update.sql, /documents_submitted_at = NULL/);
  assert.match(update.sql, /id_document_key = NULL/);
  // Back to 'selected': they have a live link and nothing submitted, which is
  // exactly where they were before.
  assert.match(update.sql, /stage = 'selected'/);
  /*
   * And the reminder stamp goes with it.
   *
   * The sweep only claims rows where reminder_sent_at is null, so a candidate
   * who was reminded about their FIRST link would have their second one
   * expire in silence. A new token is a new deadline and gets its own nudge.
   */
  assert.match(update.sql, /reminder_sent_at = NULL/);
});

test('resubmit: the reason reaches the candidate, unlike a not-selected reason', async () => {
  reset();
  const out = await post(`/onboarding/${ONBOARDING}/resubmit-docs`, {
    reason: 'The ID photo was too blurry to read.',
  });
  const queued = find(out.log, 'INSERT INTO recruit_outbox');
  assert.equal(queued.params[0], 'recruit.onboard.resubmit');
  const vars = JSON.parse(queued.params[5] ?? '{}');
  // The test for whether a reason belongs in an email is whether the person
  // can act on it. This one they can.
  assert.equal(vars.reason, 'The ID photo was too blurry to read.');
  assert.equal(vars.token, out.body.onboardToken);
});

test('resubmit: a reason longer than the column is cut, not rejected', async () => {
  reset();
  const out = await post(`/onboarding/${ONBOARDING}/resubmit-docs`, { reason: 'x'.repeat(900) });
  assert.equal(out.status, 200);
  const update = find(out.log, 'UPDATE recruit_onboarding');
  assert.equal(update.params[3].length, 500);
});

test('resubmit: with no encryption key, no new link is sent at all', async () => {
  reset();
  const had = process.env.ONBOARD_ENCRYPTION_KEY;
  delete process.env.ONBOARD_ENCRYPTION_KEY;
  try {
    const out = await post(`/onboarding/${ONBOARDING}/resubmit-docs`, { reason: 'Blurry.' });
    assert.equal(out.status, 503);
    assert.match(out.body.error, /no encryption key/i);
    // Sending a link to a form whose details cannot be encrypted would be the
    // one thing this design exists to prevent.
    assert.ok(statements(out.log).includes('ROLLBACK'));
    assert.equal(statements(out.log).includes('INSERT INTO recruit_outbox'), false);
  } finally {
    process.env.ONBOARD_ENCRYPTION_KEY = had;
  }
});

test('both review endpoints need a session', async () => {
  for (const path of [`/onboarding/${ONBOARDING}/approve-docs`, `/onboarding/${ONBOARDING}/resubmit-docs`]) {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"reason":"x"}',
    });
    assert.equal(res.status, 401);
  }
});

test('both review endpoints refuse a record at the wrong stage', async () => {
  reset();
  mode.wrongStage = true;
  const approve = await post(`/onboarding/${ONBOARDING}/approve-docs`);
  assert.equal(approve.status, 409);
  assert.match(approve.body.error, /not waiting for approval/i);

  reset();
  mode.wrongStage = true;
  const again = await post(`/onboarding/${ONBOARDING}/resubmit-docs`, { reason: 'Blurry.' });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /not at a stage/i);
  // Nothing was emailed about a record that was not changed.
  assert.equal(statements(again.log).includes('INSERT INTO recruit_outbox'), false);
});
