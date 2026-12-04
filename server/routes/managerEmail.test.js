import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * POST /admin/applications/:id/email — a manager writing to one candidate.
 *
 * Run against a recording stand-in pool, like onboardingDetail.test.js, with
 * mail in file mode, so the whole route runs — auth, the upload, the checks,
 * the send and the record — without Postgres or a mail server.
 *
 * What matters: it goes to the candidate on file and nobody else the request
 * names; from the configured mailbox; it is recorded as already sent (so the
 * queue never sends it again) with the manager's name on it; and a refused
 * request sends nothing and records nothing.
 */

const MAIL_DIR = await mkdtemp(path.join(os.tmpdir(), 'fac-compose-'));
process.env.ADMIN_TOKEN_SECRET = 'test-secret-for-compose';
process.env.MAIL_FILE_DIR = MAIL_DIR;
process.env.MANAGER_MAIL_FROM = 'hiring@example.test';
process.env.MANAGER_MAIL_FROM_NAME = 'Hiring';
delete process.env.SMTP_HOST;

const { default: express } = await import('express');
const { adoptPool } = await import('../lib/db.js');
const { issueToken } = await import('../lib/adminCredentials.js');

const APPLICANT = '11111111-2222-4333-8444-555555555555';

let log = [];
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const client = {
  async query(sql, params = []) {
    const s = flat(sql);
    log.push({ sql: s, params });
    if (s.startsWith('SELECT id, username, email, full_name, password_hash')) {
      return {
        rows: [{ id: 7, username: 'manager', email: 'manager@example.test', password_hash: 'x', full_name: 'A Manager', role: 'administrator', active: true }],
      };
    }
    if (s.startsWith('SELECT id, full_name, email FROM recruit_applicants')) {
      return params[0] === APPLICANT
        ? { rows: [{ id: APPLICANT, full_name: 'Test Candidate', email: 'candidate@example.test' }] }
        : { rows: [] };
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

test.after(async () => {
  await new Promise((r) => server.close(r));
  await rm(MAIL_DIR, { recursive: true, force: true });
});

const BODY = [{ t: 'p', c: ['Hello ', { t: 'b', c: ['there'] }] }];

async function send(fields = {}, files = [], id = APPLICANT) {
  log = [];
  const form = new FormData();
  const all = { subject: 'Your start date', body: JSON.stringify(BODY), ...fields };
  for (const [k, v] of Object.entries(all)) if (v !== undefined) form.set(k, v);
  for (const f of files) form.append('attachments', new Blob([f.content]), f.name);
  const res = await fetch(`${base}/applications/${id}/email`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  return { status: res.status, body: await res.json(), log };
}

const writes = (l) => l.filter((q) => /^INSERT INTO recruit_(outbox|audit)/.test(q.sql));
const latestMail = async () => {
  const files = (await readdir(MAIL_DIR)).sort();
  return files.length ? readFile(path.join(MAIL_DIR, files.at(-1)), 'utf8') : null;
};

test('the compose box is told who it sends as', async () => {
  const res = await fetch(`${base}/compose`, { headers: { authorization: `Bearer ${token}` } });
  const body = await res.json();
  assert.equal(body.from.address, 'hiring@example.test');
  assert.equal(body.from.configured, true);
  assert.equal(body.mailMode, 'file', 'so the box can say it will not really be delivered');
});

test('the compose box is told which connection it uses, never a password', async () => {
  process.env.MANAGER_SMTP_HOST = 'smtp.example.test';
  process.env.MANAGER_SMTP_USER = 'hiring@example.test';
  process.env.MANAGER_SMTP_PASSWORD = 'secret-app-password';
  try {
    const res = await fetch(`${base}/compose`, { headers: { authorization: `Bearer ${token}` } });
    const raw = await res.text();
    // Written to disk here (no SMTP_HOST), whatever MANAGER_SMTP_* says.
    assert.equal(JSON.parse(raw).sendsVia.kind, 'file');
    assert.equal(raw.includes('secret-app-password'), false);
  } finally {
    delete process.env.MANAGER_SMTP_HOST;
    delete process.env.MANAGER_SMTP_USER;
    delete process.env.MANAGER_SMTP_PASSWORD;
  }
});

test('signed out, nothing is sent', async () => {
  const res = await fetch(`${base}/applications/${APPLICANT}/email`, { method: 'POST' });
  assert.equal(res.status, 401);
});

test('a complete email goes to the candidate on file, from the mailbox, and is recorded as sent', async () => {
  const out = await send(
    { cc: 'colleague@example.test', to: 'someone-else@example.test' },
    [{ name: 'Offer.pdf', content: '%PDF-1.4 test' }],
  );
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual([out.body.ok, out.body.recorded, out.body.mode], [true, true, 'file']);

  const mail = await latestMail();
  assert.match(mail, /^From: "Hiring" <hiring@example\.test>/m);
  assert.match(mail, /^To: "Test Candidate" <candidate@example\.test>/m, 'the record’s address, not the request’s');
  assert.doesNotMatch(mail, /someone-else/);
  assert.match(mail, /^Cc: colleague@example\.test/m);
  assert.match(mail, /^Reply-To: hiring@example\.test/m);
  assert.match(mail, /Hello there/);
  assert.match(mail, /attachment: Offer\.pdf \(\d+ bytes, not shown\)/);

  const [outbox, audit] = writes(out.log);
  assert.match(outbox.sql, /sent_at, attempts\) VALUES .*now\(\), 1\)/, 'already sent: the queue never claims it');
  assert.equal(outbox.params[0], 'recruit.manager.message');
  assert.match(outbox.params[5], /^manager:/);
  const vars = JSON.parse(outbox.params[4]);
  assert.equal(vars.sentBy, 'manager@example.test');
  assert.equal(vars.subject, 'Your start date');
  assert.deepEqual(vars.attachments, [{ name: 'Offer.pdf', bytes: 13 }], 'named and sized, not kept');
  assert.equal(audit.params[1], 'manager@example.test');
  assert.ok(out.log.some((q) => q.sql === 'COMMIT'));
});

test('refusals send nothing and record nothing', async () => {
  const before = (await readdir(MAIL_DIR)).length;
  const cases = [
    [{ subject: '' }, [], 'subject'],
    [{ body: JSON.stringify([]) }, [], 'body'],
    [{ body: '{not json' }, [], 'body'],
    [{ body: JSON.stringify([{ t: 'script', c: ['x'] }]) }, [], 'body'],
    [{ cc: 'not-an-email' }, [], 'cc'],
    [{}, [{ name: 'run.exe', content: 'MZ' }], 'attachments'],
  ];
  for (const [fields, files, field] of cases) {
    const out = await send(fields, files);
    assert.equal(out.status, 422, JSON.stringify(fields));
    assert.equal(out.body.field, field);
    assert.equal(writes(out.log).length, 0);
  }
  assert.equal((await readdir(MAIL_DIR)).length, before, 'no email written');
});

test('an unknown candidate is a 404, with nothing sent', async () => {
  const out = await send({}, [], '99999999-2222-4333-8444-555555555555');
  assert.equal(out.status, 404);
  assert.equal(writes(out.log).length, 0);
  assert.equal((await send({}, [], 'not-a-uuid')).status, 404);
});
