import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * /admin/contracts -- the manager's side, through the real router, auth and
 * service, against the in-memory contract tables plus a stand-in for the
 * few other tables the routes read (accounts, flags, settings, outbox).
 *
 * Pinned: who may do what, that a send and its email commit together, that
 * the link is returned once and never stored, and that each failure maps to
 * the status the screen expects.
 */

const ROOT = await mkdtemp(path.join(tmpdir(), 'fac-contract-routes-'));
process.env.CONTRACT_EVIDENCE_DIR = ROOT;
process.env.ADMIN_TOKEN_SECRET = 'test-secret-for-contract-routes';
process.env.PUBLIC_BASE_URL = 'https://example.test/recruitment';
process.env.ADMIN_USERS = 'setup:setup@example.test:scrypt$00$00';
delete process.env.SMTP_HOST;

const { default: express } = await import('express');
const { adoptPool } = await import('../lib/db.js');
const { issueToken } = await import('../lib/adminCredentials.js');
const { __clearFlagCache } = await import('../lib/flags.js');
const { fakeContractsDb } = await import('../lib/contracts/fixtures/fakeDb.js');
const { setContractConverter } = await import('../lib/contracts/converter.js');

const db = fakeContractsDb();
const outbox = [];
const settings = new Map();
let alertsOn = true;
let convertCalls = 0;

const ACCOUNTS = {
  admin: { id: 7, username: 'admin', email: 'admin@example.test', full_name: 'An Admin', role: 'administrator' },
  reviewer: { id: 8, username: 'reviewer', email: 'reviewer@example.test', full_name: 'A Reviewer', role: 'reviewer' },
};

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

/** Statements outside the contract tables. null = let the contract fake answer. */
function other(s, params) {
  if (s.startsWith('SELECT id, username, email, full_name, password_hash')) {
    const a = Object.values(ACCOUNTS).find((x) => x.username === params[0] || x.email === params[0]);
    return { rows: a ? [{ ...a, password_hash: 'x', active: true }] : [] };
  }
  if (s === 'SELECT key, value FROM recruit_settings WHERE key LIKE $1') return { rows: [{ key: 'flags.recruitment_alerts', value: alertsOn }] };
  if (/^SELECT key, value FROM recruit_settings WHERE key = ANY/.test(s)) {
    return { rows: params[0].filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k) })) };
  }
  if (/^WITH previous AS/.test(s)) {
    const before = settings.get(params[0]) ?? null;
    settings.set(params[0], JSON.parse(params[1]));
    return { rows: [{ key: params[0], before, after: JSON.parse(params[1]) }] };
  }
  if (/FROM recruit_settings s LEFT JOIN LATERAL/.test(s) || /recruit_contract_settings_log/.test(s)) {
    return { rows: [] };
  }
  if (s.startsWith('INSERT INTO recruit_outbox')) {
    const [template, toEmail, , , , vars, , dedupeKey] = params;
    if (outbox.some((o) => o.dedupeKey === dedupeKey)) return { rows: [] };
    outbox.push({ template, toEmail, vars: JSON.parse(vars), dedupeKey });
    return { rows: [{ id: outbox.length }] };
  }
  if (s.startsWith('SELECT template, created_at, send_after, sent_at')) {
    const prefix = params[0].slice(0, -1);
    return { rows: outbox.filter((o) => o.dedupeKey.startsWith(prefix)).map((o) => ({ template: o.template })) };
  }
  if (s.startsWith('SELECT e.event, e.actor, e.detail')) {
    return { rows: db.state.events.filter((e) => e.contract_id === String(params[0])) };
  }
  if (s.startsWith('SELECT c.id, c.onboarding_id, c.template_key')) {
    // Only what the real statement selects: never the token hash or file keys.
    const c = db.state.contracts.find((x) => x.id === String(params[0]));
    if (!c) return { rows: [] };
    const { token_hash: _h, unsigned_pdf_key: _u, signed_pdf_key: signedKey, ...shown } = c;
    return { rows: [{ ...shown, stored_status: c.status, has_signed_pdf: Boolean(signedKey) }] };
  }
  if (s.startsWith('SELECT c.id, c.candidate_name, c.candidate_email')) {
    return { rows: db.state.contracts.map((c) => ({ ...c, total: db.state.contracts.length })) };
  }
  if (s.startsWith('SELECT CASE WHEN')) return { rows: [{ status: 'sent', n: db.state.contracts.length }] };
  if (s.startsWith('SELECT unsigned_pdf_key, unsigned_pdf_sha256')) {
    const c = db.state.contracts.find((x) => x.id === String(params[0]));
    return { rows: c ? [c] : [] };
  }
  return null;
}

adoptPool({
  query: async (sql, params) => other(flat(sql), params) ?? db.query(sql, params),
  connect: async () => {
    const inner = await db.connect();
    return {
      query: async (sql, params) => other(flat(sql), params) ?? inner.query(sql, params),
      release() {},
    };
  },
});

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'lib', 'contracts', 'fixtures', 'python-placeholders.json'), 'utf8'));
const FIELDS = fixture.cases[0].input;

setContractConverter(async () => {
  convertCalls += 1;
  return Buffer.from(`%PDF-1.7 test ${convertCalls}`);
});

const { createContractsAdminRouter } = await import('./contracts.js');
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/admin/contracts', createContractsAdminRouter());
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/admin/contracts`;

test.after(async () => {
  setContractConverter(null);
  await new Promise((r) => server.close(r));
  delete process.env.CONTRACT_EVIDENCE_DIR;
  await rm(ROOT, { recursive: true, force: true });
});
test.beforeEach(() => {
  alertsOn = true;
  __clearFlagCache();
});

const tokenFor = (who) => issueToken({ username: who, email: `${who}@example.test` });
async function call(method, p, { as = 'admin', body } = {}) {
  const headers = as ? { authorization: `Bearer ${tokenFor(as)}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = res.headers.get('content-type') ?? '';
  return {
    status: res.status,
    headers: res.headers,
    body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()),
  };
}
const send = (as = 'admin', fields = FIELDS) => call('POST', '/', { as, body: { templateKey: 'sales_sa', fields } });

// ── Who ─────────────────────────────────────────────────────────────────────

test('signed out: 401 everywhere, and nothing is cached or indexed', async () => {
  for (const [m, p] of [['GET', '/setup'], ['GET', '/'], ['POST', '/'], ['GET', '/1'], ['PUT', '/settings/signatory']]) {
    const out = await call(m, p, { as: null });
    assert.equal(out.status, 401, `${m} ${p}`);
    assert.match(out.headers.get('cache-control'), /no-store/);
    assert.match(out.headers.get('x-robots-tag'), /noindex/);
  }
});

test('the setup login may look but not send: a contract records a named sender', async () => {
  const setup = await call('GET', '/setup', { as: 'setup' });
  assert.equal(setup.status, 200);
  assert.equal(setup.body.canSend, false);
  const out = await send('setup');
  assert.equal(out.status, 403);
  assert.match(out.body.error, /named account/);
  assert.equal(convertCalls, 0, 'refused before any rendering');
});

test('settings are for administrators; a reviewer can read them but not save', async () => {
  assert.equal((await call('GET', '/settings', { as: 'reviewer' })).status, 200);
  const out = await call('PUT', '/settings/signatory', {
    as: 'reviewer',
    body: { values: { signatory_name: 'X', signatory_title: 'Y', signatory_signature: 'Z' } },
  });
  assert.equal(out.status, 403);
  assert.equal(settings.size, 0);
});

// ── Setup and settings ──────────────────────────────────────────────────────

test('setup: templates, field specs and readiness, with nothing secret in it', async () => {
  const out = await call('GET', '/setup');
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.templates.map((t) => t.key), ['sales_sa']);
  assert.equal(out.body.fields.contractor_name.source, 'candidate');
  assert.equal(out.body.readiness.converter, null);
  assert.equal(out.body.readiness.evidence, null);
  assert.equal(out.body.readiness.emailsOn, true);
  assert.equal(out.body.canSend, true);
  assert.equal(out.body.canEditSettings, true);
  assert.equal(JSON.stringify(out.body).includes(ROOT), false, 'the evidence path never leaves the server');
});

test('settings: an administrator saves a section; a bad section or bad values are refused', async () => {
  const ok = await call('PUT', '/settings/signatory', {
    body: { values: { signatory_name: 'Sam Signer', signatory_title: 'Sr. Manager', signatory_signature: 'S.S.' } },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.values.signatory_name, 'Sam Signer');

  assert.equal((await call('PUT', '/settings/everything', { body: { values: {} } })).status, 404);
  const bad = await call('PUT', '/settings/signatory', { body: { values: { signatory_name: '' } } });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.fields);
  assert.equal((await call('PUT', '/settings/terms', { body: { values: {} } })).status, 400, 'terms need a template');
});

// ── Preview, send, resend, withdraw ─────────────────────────────────────────

test('preview: a PDF, inline, storing nothing', async () => {
  const before = db.state.contracts.length;
  const out = await call('POST', '/preview', { body: { templateKey: 'sales_sa', fields: FIELDS } });
  assert.equal(out.status, 200);
  assert.equal(out.headers.get('content-type'), 'application/pdf');
  assert.match(out.headers.get('content-disposition'), /^inline/);
  assert.match(out.body.toString('latin1'), /^%PDF-/);
  assert.equal(db.state.contracts.length, before);
});

test('preview and send: an unknown template or bad fields are a 400 naming the fields', async () => {
  assert.equal((await call('POST', '/preview', { body: { templateKey: 'nope', fields: FIELDS } })).status, 400);
  const out = await send('admin', { ...FIELDS, contractor_email: 'not-an-email' });
  assert.equal(out.status, 400);
  assert.ok('contractor_email' in out.body.fields);
});

test('send: 201, the link once, the email queued with the same link, nothing raw stored', async () => {
  const out = await send();
  assert.equal(out.status, 201);
  const { contract, link } = out.body;
  assert.match(link, /^https:\/\/example\.test\/recruitment\/contract\/[A-Za-z0-9_-]{20,}$/);
  const raw = link.split('/').pop();

  const email = outbox.find((o) => o.dedupeKey === `contract:${contract.id}:sent`);
  assert.equal(email.template, 'recruit.contract.sent');
  assert.equal(email.vars.token, raw);
  assert.equal(email.toEmail, FIELDS.contractor_email);

  assert.equal(JSON.stringify(db.state.contracts).includes(raw), false, 'only the hash is kept');
  assert.equal(JSON.stringify(contract).includes('token_hash'), false, 'the hash is not sent to the screen');
  assert.equal(contract.emails.length, 1);
});

test('send: if the email cannot be queued, no contract is recorded', async () => {
  const before = db.state.contracts.length;
  const realPush = outbox.push;
  outbox.push = () => { throw new Error('outbox down'); };
  try {
    const out = await send();
    assert.equal(out.status, 500);
  } finally {
    outbox.push = realPush;
  }
  assert.equal(db.state.contracts.length, before);
});

test('resend: a new link and a new email; the old link is dead', async () => {
  const first = await send();
  const id = first.body.contract.id;
  const again = await call('POST', `/${id}/resend`);
  assert.equal(again.status, 200);
  assert.notEqual(again.body.link, first.body.link);
  const emails = outbox.filter((o) => o.dedupeKey.startsWith(`contract:${id}:`));
  assert.deepEqual(emails.map((e) => e.template), ['recruit.contract.sent', 'recruit.contract.link']);
  assert.equal(emails[1].vars.token, again.body.link.split('/').pop());
});

test('withdraw: once, with a reason; then resend and withdraw again are 409', async () => {
  const { body } = await send();
  const id = body.contract.id;
  const out = await call('POST', `/${id}/withdraw`, { body: { reason: 'wrong start date' } });
  assert.equal(out.status, 200);
  assert.equal(out.body.contract.status, 'withdrawn');
  assert.equal((await call('POST', `/${id}/withdraw`, { body: {} })).status, 409);
  assert.equal((await call('POST', `/${id}/resend`)).status, 409);
});

test('notifications off: the send still succeeds and the screen is told', async () => {
  alertsOn = false;
  const out = await send();
  assert.equal(out.status, 201);
  assert.equal(out.body.readiness.emailsOn, false);
});

// ── Reading ─────────────────────────────────────────────────────────────────

test('ids: anything but a positive integer is a 404 before the database', async () => {
  for (const bad of ['abc', '0', '-1', '1.5', '1e3', '99999999999999999999']) {
    const out = await call('GET', `/${bad}`);
    assert.equal(out.status, 404, bad);
  }
  assert.equal((await call('GET', '/424242')).status, 404);
});

test('pdf: the stored unsigned PDF, by number; download asks for an attachment; no signed one yet', async () => {
  const { body } = await send();
  const id = body.contract.id;
  const view = await call('GET', `/${id}/pdf`);
  assert.equal(view.status, 200);
  assert.match(view.headers.get('content-disposition'), new RegExp(`^inline; filename="contract-${id}\\.pdf"$`));
  const dl = await call('GET', `/${id}/pdf?download=1`);
  assert.match(dl.headers.get('content-disposition'), /^attachment/);
  assert.equal((await call('GET', `/${id}/pdf?which=signed`)).status, 404);
});

test('list: answers with counts and rows', async () => {
  const out = await call('GET', '/?filter=unsigned&q=x&page=1');
  assert.equal(out.status, 200);
  assert.ok(Array.isArray(out.body.contracts));
  assert.equal(typeof out.body.counts.all, 'number');
});

test('without a converter: preview and send are 503 with a reason, and setup says so', async () => {
  setContractConverter(null);
  try {
    const setup = await call('GET', '/setup');
    assert.equal(setup.body.readiness.converter, 'converter_unavailable');
    const out = await call('POST', '/preview', { body: { templateKey: 'sales_sa', fields: FIELDS } });
    assert.equal(out.status, 503);
    assert.equal(out.body.code, 'not_ready');
  } finally {
    setContractConverter(async () => Buffer.from('%PDF-1.7 test'));
  }
});

test('a converter that breaks is a 502, not a 500', async () => {
  setContractConverter(async () => Buffer.from('not a pdf'));
  try {
    const out = await call('POST', '/preview', { body: { templateKey: 'sales_sa', fields: FIELDS } });
    assert.equal(out.status, 502);
  } finally {
    setContractConverter(async () => Buffer.from('%PDF-1.7 test'));
  }
});

test('opening a PDF is recorded on the timeline, with which copy and whether downloaded', async () => {
  const { body } = await send();
  const id = body.contract.id;
  await call('GET', `/${id}/pdf?download=1`);
  const opened = db.state.events.filter((e) => e.contract_id === String(id) && e.event === 'document_opened');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].actor_admin_id, 7);
  assert.deepEqual(opened[0].detail, { which: 'unsigned', download: true });
  // The setup login has no account, so it leaves no row -- and is still served.
  assert.equal((await call('GET', `/${id}/pdf`, { as: 'setup' })).status, 200);
  assert.equal(db.state.events.filter((e) => e.contract_id === String(id) && e.event === 'document_opened').length, 1);
});

test('verify: re-hashes the stored files, reports each, records who checked; never exposes storage keys', async () => {
  const { body } = await send();
  const id = body.contract.id;
  const out = await call('POST', `/${id}/verify`);
  assert.equal(out.status, 200);
  assert.equal(out.body.verification.ok, true);
  assert.deepEqual(out.body.verification.files, [{ kind: 'unsigned.pdf', ok: true, reason: null }]);
  assert.equal(JSON.stringify(out.body.verification).includes('contracts/'), false);
  const checked = db.state.events.filter((e) => e.contract_id === String(id) && e.event === 'verified');
  assert.equal(checked.length, 1);
  assert.equal(checked[0].detail.ok, true);
  assert.equal((await call('POST', '/999999/verify')).status, 404);
  assert.equal((await call('POST', `/${id}/verify`, { as: null })).status, 401);
});
