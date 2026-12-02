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
delete process.env.SMTP_HOST;

const { default: express } = await import('express');
const { adoptPool } = await import('../lib/db.js');
const { issueToken } = await import('../lib/adminCredentials.js');

const INTERVIEW = '9a9a9a9a-1111-4222-8333-444444444444';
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
    if (s.includes('key LIKE $1')) return { rows: [] };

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
};

// ── Selected ────────────────────────────────────────────────────────────────

test('select: records the stage, the audit row and the email, then commits', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/select`);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { ok: true, stage: 'selected' });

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

test('select: queues no document link, because that is Phase 2', async () => {
  reset();
  const out = await post(`/interviews/${INTERVIEW}/select`);
  // No token is minted here, so the email renders its no-link shape rather
  // than showing a link to a page that does not exist yet.
  assert.equal(out.body.onboardToken, undefined);
  const queued = find(out.log, 'INSERT INTO recruit_outbox');
  assert.equal(JSON.parse(queued.params[5] ?? '{}').token, undefined);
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
  assert.deepEqual(out.body, { ok: true, stage: 'not_selected' });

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
  assert.ok(sql.some((s) => s.includes('GROUP BY stage')));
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
