import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Phase 5: contracts connected to onboarding. Through the real routers,
 * auth, service and hooks, against the in-memory contract tables plus a
 * stand-in for the onboarding rows, the audit trail and the outbox -- with
 * transactions modelled, so "approve and send" can be shown to be one thing.
 *
 * Pinned: the approve statement is the one routes/admin.js runs; Approve &
 * send either does both or neither; every lifecycle step moves the hire and
 * is audited; signing never fails because of onboarding; the email goes to
 * the applicant's own address.
 */

const ROOT = await mkdtemp(path.join(tmpdir(), 'fac-onboarding-contracts-'));
process.env.CONTRACT_EVIDENCE_DIR = ROOT;
process.env.ADMIN_TOKEN_SECRET = 'test-secret-for-onboarding-contracts';
process.env.PUBLIC_BASE_URL = 'https://example.test/recruitment';
process.env.ADMIN_USERS = 'setup:setup@example.test:scrypt$00$00';
process.env.CONTRACT_SIGN_RATE_MAX = '1000';
delete process.env.SMTP_HOST;

const { default: express } = await import('express');
const { adoptPool } = await import('../lib/db.js');
const { issueToken } = await import('../lib/adminCredentials.js');
const { __clearFlagCache } = await import('../lib/flags.js');
const { fakeContractsDb } = await import('../lib/contracts/fixtures/fakeDb.js');
const { setContractConverter } = await import('../lib/contracts/converter.js');
const { dataUrl, signaturePng } = await import('../lib/contracts/fixtures/png.js');

const db = fakeContractsDb();
const ACCOUNTS = { admin: { id: 7, username: 'admin', email: 'admin@example.test', full_name: 'An Admin', role: 'administrator' } };
let world = { hires: new Map(), audit: [], outbox: [] };
const clone = (v) => structuredClone(v);

const HIRE = 'a1b2c3d4-0000-4000-8000-000000000001';
const OTHER = 'a1b2c3d4-0000-4000-8000-000000000002';
const THIRD = 'a1b2c3d4-0000-4000-8000-000000000003';
function resetHire(id, stage, role = 'sa_sales') {
  world.hires.set(id, { id, stage, applicant_id: `app-${id.slice(-1)}`, full_name: 'Casey Candidate', email: 'casey.real@example.test', role });
}

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
function other(s, params) {
  if (s.startsWith('SELECT id, username, email, full_name, password_hash')) {
    const a = Object.values(ACCOUNTS).find((x) => x.username === params[0] || x.email === params[0]);
    return { rows: a ? [{ ...a, password_hash: 'x', active: true }] : [] };
  }
  if (s === 'SELECT key, value FROM recruit_settings WHERE key LIKE $1') return { rows: [{ key: 'flags.recruitment_alerts', value: true }] };
  if (/^SELECT key, value FROM recruit_settings WHERE key = ANY/.test(s)) return { rows: [] };
  if (s.startsWith('INSERT INTO recruit_outbox')) {
    const [template, toEmail, , applicantId, , vars, , dedupeKey] = params;
    if (world.outbox.some((o) => o.dedupeKey === dedupeKey)) return { rows: [] };
    world.outbox.push({ template, toEmail, applicantId, vars: JSON.parse(vars), dedupeKey });
    return { rows: [{ id: world.outbox.length }] };
  }
  if (s === 'SELECT email, full_name, username FROM recruit_admins WHERE id = $1 AND active') {
    const a = Object.values(ACCOUNTS).find((x) => x.id === params[0]);
    return { rows: a ? [a] : [] };
  }
  // ── onboarding ──
  if (s.startsWith('SELECT o.id, o.stage::text AS stage, a.id AS applicant_id')) {
    const h = world.hires.get(params[0]);
    return { rows: h ? [clone(h)] : [] };
  }
  if (s.startsWith("UPDATE recruit_onboarding o SET stage = 'documents_approved'")) {
    const h = world.hires.get(params[0]);
    if (!h || h.stage !== 'documents_submitted') return { rows: [] };
    Object.assign(h, { stage: 'documents_approved', documents_approved_by: params[1] });
    return { rows: [{ id: h.id, applicant_id: h.applicant_id }] };
  }
  if (s.startsWith('INSERT INTO recruit_audit (applicant_id, actor_email, action, payload) VALUES')) {
    world.audit.push({ applicant_id: params[0], actor_email: params[1], action: params[2], payload: JSON.parse(params[3]) });
    return { rows: [] };
  }
  if (s.startsWith('WITH moved AS ( UPDATE recruit_onboarding o SET stage = $2::recruit_hire_stage')) {
    const [id, to, from, adminId, action, payload] = params;
    const h = world.hires.get(id);
    if (!h || !from.includes(h.stage)) return { rows: [] };
    h.stage = to;
    const actor = Object.values(ACCOUNTS).find((x) => x.id === adminId)?.email ?? null;
    world.audit.push({ applicant_id: h.applicant_id, actor_email: actor, action, payload: JSON.parse(payload) });
    return { rows: [{ applicant_id: h.applicant_id }] };
  }
  if (s === "SELECT 1 FROM recruit_contracts WHERE onboarding_id = $1 AND status = 'signed' LIMIT 1") {
    return { rows: db.state.contracts.filter((c) => c.onboarding_id === params[0] && c.status === 'signed').slice(0, 1).map(() => ({ '?column?': 1 })) };
  }
  if (s.startsWith('SELECT DISTINCT ON (c.onboarding_id)')) {
    const latest = new Map();
    for (const c of db.state.contracts) if (params[0].includes(c.onboarding_id)) latest.set(c.onboarding_id, c);
    return { rows: [...latest.values()].map((c) => ({ onboarding_id: c.onboarding_id, id: c.id, status: c.status, sent_at: c.sent_at, signed_at: c.signed_at, commencement_date: c.fields.commencement_date })) };
  }
  if (s.startsWith('SELECT c.id, CASE WHEN')) {
    return { rows: db.state.contracts.filter((c) => c.onboarding_id === params[0]).reverse().map((c) => ({ ...c, stored_status: c.status })) };
  }
  // ── what getContract reads ──
  if (s.startsWith('SELECT template, created_at, send_after, sent_at')) return { rows: [] };
  if (s.startsWith('SELECT e.event, e.actor, e.detail')) return { rows: db.state.events.filter((e) => e.contract_id === String(params[0])) };
  if (s.startsWith('SELECT c.id, c.onboarding_id, c.template_key')) {
    const c = db.state.contracts.find((x) => x.id === String(params[0]));
    return { rows: c ? [{ ...c, stored_status: c.status, has_signed_pdf: Boolean(c.signed_pdf_key) }] : [] };
  }
  return null;
}

adoptPool({
  query: async (sql, params) => other(flat(sql), params) ?? db.query(sql, params),
  connect: async () => {
    const inner = await db.connect();
    let snapshot = null;
    return {
      query: async (sql, params) => {
        const s = flat(sql);
        if (s === 'BEGIN') snapshot = { hires: new Map([...world.hires].map(([k, v]) => [k, clone(v)])), audit: clone(world.audit), outbox: clone(world.outbox) };
        if (s === 'ROLLBACK' && snapshot) world = snapshot;
        if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return inner.query(sql, params);
        return other(s, params) ?? inner.query(sql, params);
      },
      release() {},
    };
  },
});

setContractConverter(async (_docx, name) => Buffer.from(`%PDF-1.7 ${name}`));

const { createOnboardingContractsRouter } = await import('./onboardingContracts.js');
const { createContractsAdminRouter } = await import('./contracts.js');
const { createContractSignRouter } = await import('./contractSign.js');
const { APPROVE_DOCUMENTS_SQL, registerOnboardingContracts } = await import('../lib/contracts/onboardingLink.js');
const { resetContractHooks, signContract, withdrawContract } = await import('../lib/contracts/service.js');
const { expireDueContracts } = await import('../lib/contracts/sweeps.js');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/admin/contracts/onboarding', createOnboardingContractsRouter());
app.use('/admin/contracts', createContractsAdminRouter());
app.use('/contract', createContractSignRouter());
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/admin/contracts/onboarding`;

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'lib', 'contracts', 'fixtures', 'python-placeholders.json'), 'utf8'));
const FIELDS = fixture.cases[0].input;

test.before(() => registerOnboardingContracts());
test.after(async () => {
  resetContractHooks();
  setContractConverter(null);
  await new Promise((r) => server.close(r));
  delete process.env.CONTRACT_EVIDENCE_DIR;
  await rm(ROOT, { recursive: true, force: true });
});
test.beforeEach(() => {
  __clearFlagCache();
  registerOnboardingContracts();
});

const tokenFor = (who) => issueToken({ username: who, email: `${who}@example.test` });
async function call(method, p, { as = 'admin', body } = {}) {
  const headers = as ? { authorization: `Bearer ${tokenFor(as)}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const sendFor = (id, approve, fields = FIELDS) => call('POST', `/${id}/send`, { body: { approve, fields } });
const tokenOf = (link) => link.split('/contract/')[1];
const actions = (applicantId) => world.audit.filter((a) => a.applicant_id === applicantId).map((a) => a.action);

// ── The pin ─────────────────────────────────────────────────────────────────

test('the approve statement is the one the Approve documents button runs', () => {
  const adminJs = readFileSync(path.join(import.meta.dirname, 'admin.js'), 'utf8');
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  assert.ok(norm(adminJs).includes(norm(APPROVE_DOCUMENTS_SQL)), 'routes/admin.js approve-docs SQL changed: update onboardingLink.js to match');
  assert.match(adminJs, /'onboarding_documents_approved'/);
});

// ── Reading ─────────────────────────────────────────────────────────────────

test('GET: who, what can be done next, and no contracts yet; ids are checked', async () => {
  resetHire(HIRE, 'documents_submitted');
  const out = await call('GET', `/${HIRE}`);
  assert.equal(out.status, 200);
  assert.equal(out.body.onboarding.email, 'casey.real@example.test');
  assert.equal(out.body.template.key, 'sales_sa');
  assert.equal(out.body.next, 'approve_and_send');
  assert.deepEqual(out.body.contracts, []);
  assert.equal((await call('GET', '/not-a-uuid')).status, 404);
  assert.equal((await call('GET', `/${OTHER.replace('2', '9')}`)).status, 404);
  assert.equal((await call('GET', `/${HIRE}`, { as: null })).status, 401);
});

test('a role without a contract template is told so, and cannot send', async () => {
  resetHire(OTHER, 'documents_approved', 'uk_sales');
  const out = await call('GET', `/${OTHER}`);
  assert.equal(out.body.template, null);
  assert.equal(out.body.next, null);
  assert.match(out.body.reason, /only set up for Sales \(South Africa\)/);
  const sent = await sendFor(OTHER, false);
  assert.equal(sent.status, 409);
  assert.equal(db.state.contracts.filter((c) => c.onboarding_id === OTHER).length, 0);
});

// ── Approve & send ──────────────────────────────────────────────────────────

test('approve & send: documents approved, contract sent, hire at contract_sent, all audited, email to the applicant', async () => {
  resetHire(HIRE, 'documents_submitted');
  const out = await sendFor(HIRE, true, { ...FIELDS, contractor_email: 'typo@wrong.test' });
  assert.equal(out.status, 201, JSON.stringify(out.body));
  assert.equal(world.hires.get(HIRE).stage, 'contract_sent');
  assert.equal(out.body.contract.onboarding_id, HIRE);
  assert.equal(out.body.contract.candidate_email, 'casey.real@example.test', 'the record decides where it goes');
  assert.deepEqual(actions('app-1'), ['onboarding_documents_approved', 'onboarding_contract_sent']);
  const email = world.outbox.find((o) => o.dedupeKey === `contract:${out.body.contract.id}:sent`);
  assert.equal(email.toEmail, 'casey.real@example.test');
  assert.equal(email.applicantId, 'app-1', 'shows in the applicant history');
  assert.match(out.body.link, /^https:\/\/example\.test\/recruitment\/contract\//);

  // A second press: the documents are no longer waiting.
  const again = await sendFor(HIRE, true);
  assert.equal(again.status, 409);
});

test('approve & send from a stale screen does neither', async () => {
  resetHire(HIRE, 'documents_approved');
  const before = db.state.contracts.length;
  const out = await sendFor(HIRE, true);
  assert.equal(out.status, 409);
  assert.equal(db.state.contracts.length, before);
  assert.equal(world.hires.get(HIRE).stage, 'documents_approved');
});

test('a hook refusing inside the transaction leaves documents unapproved and no contract', async () => {
  // The hire moves on between the pre-check and the transaction.
  resetHire(HIRE, 'documents_submitted');
  const realGet = world.hires.get.bind(world.hires);
  let reads = 0;
  world.hires.get = (id) => {
    const h = realGet(id);
    // The route's own read sees documents_submitted; by the UPDATE, someone else approved.
    if (id === HIRE && ++reads === 2) h.stage = 'not_selected';
    return h;
  };
  try {
    const before = db.state.contracts.length;
    const auditBefore = world.audit.length;
    const out = await sendFor(HIRE, true);
    assert.equal(out.status, 409);
    assert.equal(db.state.contracts.length, before, 'contract rolled back');
    assert.equal(world.audit.length, auditBefore, 'nothing audited');
  } finally {
    delete world.hires.get;
  }
});

// ── The lifecycle moves the hire ────────────────────────────────────────────

test('send from documents_approved; withdraw puts the hire back; send again; sign moves to contract_signed; then hired', async () => {
  resetHire(THIRD, 'documents_approved');
  world.audit = [];
  const first = await sendFor(THIRD, false);
  assert.equal(first.status, 201);
  assert.equal(world.hires.get(THIRD).stage, 'contract_sent');

  assert.equal((await call('POST', `/${THIRD}/hired`)).status, 409, 'not before signing');

  await withdrawContract({ contractId: first.body.contract.id, adminId: 7, reason: 'wrong start date' });
  assert.equal(world.hires.get(THIRD).stage, 'documents_approved');

  const second = await sendFor(THIRD, false, { ...FIELDS, commencement_date: '2027-02-01' });
  assert.equal(second.status, 201);
  const signed = await signContract({ token: tokenOf(second.body.link), signatureImage: dataUrl(signaturePng()), consent: true });
  assert.ok(signed.signed);
  assert.equal(world.hires.get(THIRD).stage, 'contract_signed');

  const listed = await call('GET', `/${THIRD}`);
  assert.equal(listed.body.next, 'hire');
  assert.deepEqual(listed.body.contracts.map((c) => c.status), ['signed', 'withdrawn']);

  const hired = await call('POST', `/${THIRD}/hired`);
  assert.equal(hired.status, 200);
  assert.equal(world.hires.get(THIRD).stage, 'hired');
  assert.deepEqual(actions('app-3'), [
    'onboarding_contract_sent',
    'onboarding_contract_withdrawn',
    'onboarding_contract_sent',
    'onboarding_contract_signed',
    'onboarding_hired',
  ]);
  const signedAudit = world.audit.find((a) => a.action === 'onboarding_contract_signed');
  assert.equal(signedAudit.actor_email, null, 'the candidate signed, not a manager');
  assert.equal(world.audit.find((a) => a.action === 'onboarding_hired').actor_email, 'admin@example.test');
});

test('an expired link puts the hire back to documents_approved', async () => {
  resetHire(OTHER, 'documents_approved');
  const out = await sendFor(OTHER, false);
  assert.equal(out.status, 201);
  db.poke(out.body.contract.id, { token_expires_at: new Date(Date.now() - 1000) });
  const expired = await expireDueContracts();
  assert.ok(expired.includes(out.body.contract.id));
  assert.equal(world.hires.get(OTHER).stage, 'documents_approved');
  assert.ok(world.audit.some((a) => a.action === 'onboarding_contract_expired' && a.payload.contractId === out.body.contract.id));
});

test('signing never fails because the hire has moved on', async () => {
  resetHire(OTHER, 'documents_approved');
  const out = await sendFor(OTHER, false);
  world.hires.get(OTHER).stage = 'not_selected';
  const signed = await signContract({ token: tokenOf(out.body.link), signatureImage: dataUrl(signaturePng()), consent: true });
  assert.ok(signed.signed, 'the signature stands');
  assert.equal(world.hires.get(OTHER).stage, 'not_selected', 'stage left alone');
});

test('the setup login cannot send or hire: contracts need a named sender', async () => {
  resetHire(HIRE, 'documents_approved');
  assert.equal((await call('POST', `/${HIRE}/send`, { as: 'setup', body: { approve: false, fields: FIELDS } })).status, 403);
  assert.equal((await call('POST', `/${HIRE}/hired`, { as: 'setup' })).status, 403);
});

test('the list: the latest contract of each hire in one call; bad ids ignored', async () => {
  const out = await call('GET', `?ids=${THIRD},${OTHER},not-a-uuid,${'f'.repeat(8)}-0000-4000-8000-000000000000`);
  assert.equal(out.status, 200);
  assert.equal(out.body.contracts[THIRD].status, 'signed');
  assert.equal(out.body.contracts[THIRD].commencement_date, '2027-02-01');
  assert.ok(out.body.contracts[OTHER]);
  assert.equal(Object.keys(out.body.contracts).length, 2);
  assert.deepEqual((await call('GET', '?ids=')).body.contracts, {});
  assert.equal((await call('GET', `?ids=${THIRD}`, { as: null })).status, 401);
});
