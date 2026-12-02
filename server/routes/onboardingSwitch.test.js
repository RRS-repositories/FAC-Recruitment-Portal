import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * The onboarding switch, and what Settings says about it.
 *
 * Two things are pinned here, and they are the same thing seen twice: the
 * feature cannot be turned on without an encryption key, and a manager
 * looking at Settings is told so rather than left to find out.
 *
 * Without this, turning the switch on with no key sends every selected
 * candidate a Selected email with no document link in it — which looks
 * exactly like a feature nobody has used yet.
 *
 * Run against a recording stand-in pool, like interviewDecision.test.js, so
 * the whole route runs — auth included — without Postgres. The key is set and
 * cleared per test, because it is read from the environment at call time.
 */

process.env.ADMIN_TOKEN_SECRET = 'test-secret-for-the-onboarding-switch';
delete process.env.SMTP_HOST;

const GOOD_KEY = 'a-long-enough-test-passphrase-for-onboarding';

const { default: express } = await import('express');
const { adoptPool } = await import('../lib/db.js');
const { issueToken } = await import('../lib/adminCredentials.js');
const { __clearFlagCache } = await import('../lib/flags.js');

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
      return { rows: mode.onboardingOn ? [{ key: 'flags.recruitment_onboarding', value: true }] : [] };
    }

    // The interviewer Settings needs before it will answer at all.
    if (s.startsWith('SELECT i.id, i.full_name, i.email, i.personal_timezone')) {
      return {
        rows: [
          {
            id: 1,
            full_name: 'An Interviewer',
            email: 'interviewer@example.test',
            personal_timezone: 'Europe/London',
            active: true,
            timezone: 'Europe/London',
            weekdays: [1, 2, 3, 4, 5],
            day_start: '09:00',
            day_end: '17:00',
            slot_minutes: 45,
            buffer_minutes: 15,
            min_notice_hours: 12,
            max_days_ahead: 14,
            blocks: [],
          },
        ],
      };
    }

    if (s.startsWith('INSERT INTO recruit_settings')) return { rows: [], rowCount: 1 };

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

const call = async (method, path, body) => {
  log = [];
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), log };
};

const reset = ({ key = GOOD_KEY } = {}) => {
  mode = {};
  if (key === null) delete process.env.ONBOARD_ENCRYPTION_KEY;
  else process.env.ONBOARD_ENCRYPTION_KEY = key;
  __clearFlagCache();
};

// ── The switch ──────────────────────────────────────────────────────────────

test('with no key, turning it on is refused, and the reason names the variable', async () => {
  reset({ key: null });
  const out = await call('PUT', '/settings/flags/recruitment_onboarding', { enabled: true });

  assert.equal(out.status, 409);
  assert.equal(out.body.ok, false);
  assert.match(out.body.error, /ONBOARD_ENCRYPTION_KEY/);
  // Refused before anything was written, not after.
  assert.equal(
    out.log.some((e) => e.sql.startsWith('INSERT INTO recruit_settings')),
    false,
  );
});

test('a key too short to be one is refused the same way, and says so', async () => {
  reset({ key: 'too-short' });
  const out = await call('PUT', '/settings/flags/recruitment_onboarding', { enabled: true });

  assert.equal(out.status, 409);
  assert.match(out.body.error, /too short/);
});

test('with a key, turning it on is allowed', async () => {
  reset();
  const out = await call('PUT', '/settings/flags/recruitment_onboarding', { enabled: true });

  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.equal(out.body.enabled, true);
});

test('turning it OFF is always allowed, key or no key', async () => {
  reset({ key: null });
  const out = await call('PUT', '/settings/flags/recruitment_onboarding', { enabled: false });

  // A degraded feature must never be impossible to stop.
  assert.equal(out.status, 200);
  assert.equal(out.body.enabled, false);
});

test('the refusal is specific to this flag — the others are untouched', async () => {
  reset({ key: null });
  const out = await call('PUT', '/settings/flags/recruitment_booking', { enabled: true });

  assert.equal(out.status, 200);
  assert.equal(out.body.enabled, true);
});

// ── What Settings reports ───────────────────────────────────────────────────

test('Settings reports the key as missing, in words a manager can act on', async () => {
  reset({ key: null });
  const out = await call('GET', '/settings');

  assert.equal(out.status, 200);
  assert.equal(out.body.onboardingMode, 'off');
  assert.match(out.body.onboardingMissing, /ONBOARD_ENCRYPTION_KEY/);
});

test('Settings reports it on once the key is there, with nothing to report', async () => {
  reset();
  const out = await call('GET', '/settings');

  assert.equal(out.body.onboardingMode, 'on');
  assert.equal(out.body.onboardingMissing, null);
});

test('Settings names the roles that collect documents, from the registry', async () => {
  reset();
  const out = await call('GET', '/settings');
  const { onboardingRoleKeys } = await import('../lib/onboarding/roles.js');

  // Read from the registry rather than compared to a list typed here, so
  // switching a role on cannot leave the screen stale.
  assert.deepEqual(out.body.onboardingRoles, onboardingRoleKeys());
  assert.ok(out.body.onboardingRoles.includes('sa_sales'));
});

test('Settings reports the document retention policy, and the gap in it', async () => {
  reset();
  const out = await call('GET', '/settings');
  const r = out.body.onboardingRetention;

  assert.ok(r, 'Settings must report the onboarding retention policy');
  // With no setting stored, deletion is off -- which is the honest default,
  // and the Settings page says so in amber rather than implying a policy
  // exists. Silence has to mean "keep", never "guess".
  assert.equal(r.days, 0);
  assert.equal(r.dueCount, 0);
  // The number that matters: documents no rule will ever delete. Pinned so
  // the gap cannot quietly stop being reported.
  assert.ok('uncoveredCount' in r);
  assert.ok('uncoveredByStage' in r);
});

test('the existing degraded reports are still there beside it', async () => {
  reset();
  const out = await call('GET', '/settings');

  // This endpoint is the one place the portal admits what is not running.
  // Adding to it must not quietly drop any of it.
  for (const field of ['mailMode', 'captchaMode', 'aiReviewMode', 'chatMode']) {
    assert.ok(field in out.body, `${field} is missing from Settings`);
  }
});
