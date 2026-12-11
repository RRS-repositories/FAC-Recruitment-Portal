import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PUBLIC_BASE_URL = 'https://example.test/recruitment';

const {
  DEFAULT_TITLE,
  INTERVIEWERS_KEY,
  cleanInterviewer,
  interviewerFor,
  loadRoleInterviewers,
  saveRoleInterviewer,
} = await import('./roleInterviewers.js');
const { getTemplate } = await import('./templates.js');
const { loadContext } = await import('../templates/context.js');
await import('../templates/index.js');

/**
 * A role's own interviewer (decided 4 Dec 2026: "interviewer only, shared
 * diary"). Made-up people only -- this repository is public.
 */

const DEFAULT = { name: 'Dana Default', email: 'default@example.test', timezone: 'Asia/Kolkata' };
const SALES_LEAD = { name: 'Sam Lead', email: 'Sam.Lead@Example.test', title: 'Sales Manager', timezone: 'Africa/Johannesburg' };

/** recruit_settings in memory: the one row this module reads and writes. */
function memoryDb(initial = null) {
  const state = { value: initial, writes: [] };
  return {
    state,
    query: async (sql, params = []) => {
      if (sql.startsWith('SELECT value, updated_at FROM recruit_settings')) {
        return { rows: params[0] === INTERVIEWERS_KEY && state.value ? [{ value: state.value, updated_at: '2026-12-04T10:00:00Z' }] : [] };
      }
      if (sql.includes('INSERT INTO recruit_settings')) {
        state.writes.push(params);
        state.value = JSON.parse(params[1]);
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

test('an interviewer needs a name and a valid address; title and zone are optional', () => {
  assert.equal(cleanInterviewer(null), null);
  assert.deepEqual(cleanInterviewer({ name: '  Sam   Lead ', email: ' SAM@Example.test ' }), {
    name: 'Sam Lead',
    email: 'sam@example.test',
    title: null,
    timezone: null,
  });
  for (const bad of [
    { email: 'a@example.test' },
    { name: 'Sam' },
    { name: 'Sam', email: 'not-an-address' },
    { name: 'Sam', email: 'a@example.test', timezone: 'Mars/Olympus' },
    { name: 'Sam', email: 'a@example.test', title: 'x'.repeat(61) },
    'Sam',
  ]) {
    assert.throws(() => cleanInterviewer(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
});

test('a role with no interviewer of its own uses the default, titled Admin Manager', async () => {
  const who = await interviewerFor('sa_sales', DEFAULT, memoryDb());
  assert.deepEqual(who, { ...DEFAULT, title: DEFAULT_TITLE, own: false });
});

test('a role with its own interviewer gets them, and other roles keep the default', async () => {
  const db = memoryDb();
  await saveRoleInterviewer({ role: 'sa_sales', interviewer: SALES_LEAD }, { adminEmail: 'admin@example.test' }, db);

  const sales = await interviewerFor('sa_sales', DEFAULT, db);
  assert.deepEqual(sales, {
    name: 'Sam Lead',
    email: 'sam.lead@example.test',
    timezone: 'Africa/Johannesburg',
    title: 'Sales Manager',
    own: true,
  });
  assert.equal((await interviewerFor('india_intern', DEFAULT, db)).email, DEFAULT.email);

  // Only roles that have one are stored, with who changed it.
  assert.deepEqual(Object.keys(db.state.value.roles), ['sa_sales']);
  assert.equal(db.state.value.updatedBy, 'admin@example.test');
});

test('no zone of their own means the default interviewer’s zone', async () => {
  const db = memoryDb();
  await saveRoleInterviewer({ role: 'india_aidev', interviewer: { name: 'Ari Dev', email: 'ari@example.test' } }, {}, db);
  const who = await interviewerFor('india_aidev', DEFAULT, db);
  assert.equal(who.timezone, 'Asia/Kolkata');
  assert.equal(who.title, null);
});

test('clearing a role puts it back on the default', async () => {
  const db = memoryDb();
  await saveRoleInterviewer({ role: 'sa_sales', interviewer: SALES_LEAD }, {}, db);
  await saveRoleInterviewer({ role: 'sa_sales', interviewer: null }, {}, db);
  assert.deepEqual(db.state.value.roles, {});
  assert.equal((await interviewerFor('sa_sales', DEFAULT, db)).own, false);
});

test('an unknown role, or a bad interviewer, is refused and nothing is written', async () => {
  const db = memoryDb();
  await assert.rejects(saveRoleInterviewer({ role: 'astronaut', interviewer: SALES_LEAD }, {}, db), (e) => e.status === 400);
  await assert.rejects(saveRoleInterviewer({ role: 'sa_sales', interviewer: { name: 'Sam' } }, {}, db), (e) => e.status === 400);
  assert.equal(db.state.writes.length, 0);
});

test('a hand-edited bad entry reads as the default, never reaches an invite', async () => {
  const db = memoryDb({ roles: { sa_sales: { name: 'Sam', email: 'broken' } } });
  assert.equal((await loadRoleInterviewers(db)).roles.sa_sales, null);
  assert.equal((await interviewerFor('sa_sales', DEFAULT, db)).email, DEFAULT.email);
});

test('an unreadable setting falls back to the default rather than failing', async () => {
  const db = { query: async () => { throw new Error('connection lost'); } };
  const original = console.error;
  console.error = () => {};
  try {
    assert.equal((await interviewerFor('sa_sales', DEFAULT, db)).email, DEFAULT.email);
  } finally {
    console.error = original;
  }
});

// ── the emails ─────────────────────────────────────────────────────────────

async function contextFor(role, ownInterviewer) {
  const record = {
    full_name: 'Casey Candidate',
    email: 'casey@example.test',
    role,
    interviewer_name: DEFAULT.name,
    interviewer_email: DEFAULT.email,
    interviewer_tz: DEFAULT.timezone,
    candidate_tz: 'Africa/Johannesburg',
    starts_at: new Date('2026-12-08T12:00:00Z'),
    ends_at: new Date('2026-12-08T12:30:00Z'),
    meet_link: 'https://meet.example.test/abc',
    applicant_status: 'interview_booked',
    interview_status: 'booked',
  };
  const settings = memoryDb(ownInterviewer ? { roles: { [role]: ownInterviewer } } : null);
  const db = {
    query: async (sql, params) => (sql.includes('recruit_settings') ? settings.query(sql, params) : { rows: [record] }),
  };
  const context = await loadContext({ applicant_id: '1', interview_id: '2' }, db);
  return { ...context, token: 'tok123', moved: false };
}

test('the emails name a role’s own interviewer, with their job title', async () => {
  const data = await contextFor('sa_paralegal', { name: 'Pat Para', email: 'pat@example.test', title: 'Head of Paralegals' });
  assert.equal(data.interviewerName, 'Pat Para');
  assert.equal(data.interviewerEmail, 'pat@example.test');
  assert.equal(data.chatInterviewer, 'Pat Para');
  const invite = getTemplate('recruit.sa.accept').render(data);
  assert.match(invite.text, /with Pat Para, our Head of Paralegals, to discuss/);
  assert.doesNotMatch(invite.text, /Admin Manager/);
  assert.doesNotMatch(invite.html, /Admin Manager/);
});

test('an own interviewer with no title is named without one', async () => {
  const data = await contextFor('sa_paralegal', { name: 'Pat Para', email: 'pat@example.test' });
  assert.match(getTemplate('recruit.sa.accept').render(data).text, /with Pat Para to discuss/);
});

test('the default interviewer is still "our Admin Manager", exactly as before', async () => {
  const data = await contextFor('sa_paralegal', null);
  assert.match(getTemplate('recruit.sa.accept').render(data).text, new RegExp(`with ${DEFAULT.name}, our Admin Manager, to discuss`));
});

test('Sales still says "our team" to the candidate, but the chat names its own interviewer', async () => {
  const data = await contextFor('sa_sales', { name: 'Sam Lead', email: 'sam@example.test', title: 'Sales Manager' });
  assert.equal(data.interviewerName, 'our team');
  assert.equal(data.interviewerRealName, 'Sam Lead');
  assert.equal(data.chatInterviewer, 'Sam Lead');
  assert.doesNotMatch(getTemplate('recruit.sales.accept').render(data).text, /Sam Lead|Sales Manager/);
});
