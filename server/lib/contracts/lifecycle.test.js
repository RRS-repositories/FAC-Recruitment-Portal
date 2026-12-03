import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Phase 4: what happens after sending -- the signed-copy and manager emails
 * (queued in the signing transaction), the expiry and reminder sweeps, and
 * the templates that carry them. Against the in-memory contract tables, with
 * the outbox and admin lookup modelled here.
 */

const ROOT = await mkdtemp(path.join(tmpdir(), 'fac-contract-lifecycle-'));
process.env.CONTRACT_EVIDENCE_DIR = ROOT;
process.env.PUBLIC_BASE_URL = 'https://example.test/recruitment';

const { adoptPool } = await import('../db.js');
const { fakeContractsDb } = await import('./fixtures/fakeDb.js');
const db = fakeContractsDb();
const outbox = [];
const ADMINS = { 1: { email: 'manager@example.test', full_name: 'Alex Morgan', username: 'alex', active: true } };

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
function other(s, params) {
  if (s.startsWith('INSERT INTO recruit_outbox')) {
    const [template, toEmail, toName, , , vars, , dedupeKey] = params;
    if (outbox.some((o) => o.dedupeKey === dedupeKey)) return { rows: [] };
    outbox.push({ template, toEmail, toName, vars: JSON.parse(vars), dedupeKey });
    return { rows: [{ id: outbox.length }] };
  }
  if (s === 'SELECT email, full_name, username FROM recruit_admins WHERE id = $1 AND active') {
    const a = ADMINS[params[0]];
    return { rows: a?.active ? [a] : [] };
  }
  if (s.startsWith('SELECT signed_pdf_key, signed_pdf_sha256 FROM recruit_contracts')) {
    const c = db.state.contracts.find((x) => x.id === String(params[0]) && x.status === 'signed');
    return { rows: c ? [c] : [] };
  }
  return null;
}
const wrapped = {
  query: async (sql, params) => other(flat(sql), params) ?? db.query(sql, params),
  connect: async () => {
    const inner = await db.connect();
    return { query: async (sql, params) => other(flat(sql), params) ?? inner.query(sql, params), release() {} };
  },
};
adoptPool(wrapped);

const { setContractConverter } = await import('./converter.js');
const { dataUrl, signaturePng } = await import('./fixtures/png.js');
const { registerContractHooks, resetContractHooks, sendContract, signContract, verifyContract } = await import('./service.js');
const { queueSignedEmails, registerContractDelivery } = await import('./delivery.js');
const { expireDueContracts, remindDueContracts, reminderHours, sweepContractsOnce } = await import('./sweeps.js');
const { getTemplate, renderQueued } = await import('../templates.js');
const { CONTRACT_TEMPLATE_KEYS } = await import('../../templates/contracts.js');

setContractConverter(async (_docx, name) => Buffer.from(`%PDF-1.7 ${name}`));

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures', 'python-placeholders.json'), 'utf8'));
const INPUT = fixture.cases[0].input;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test.after(async () => {
  setContractConverter(null);
  resetContractHooks();
  delete process.env.CONTRACT_EVIDENCE_DIR;
  await rm(ROOT, { recursive: true, force: true });
});
test.afterEach(() => {
  resetContractHooks();
  outbox.length = 0;
});

const send = (extra = {}) => sendContract({ templateKey: 'sales_sa', input: INPUT, adminId: 1, ...extra });
const sign = (token) => signContract({ token, signatureImage: dataUrl(signaturePng()), consent: true });
const eventsFor = (id) => db.state.events.filter((e) => e.contract_id === String(id)).map((e) => e.event);
/** Change a write-once evidence file, as an attacker or a failing disk would. */
async function tamper(key, body) {
  const file = path.join(ROOT, key);
  await chmod(file, 0o644);
  await writeFile(file, body);
}
const mail = (key) => outbox.filter((o) => o.template === key);

// ── Hooks ───────────────────────────────────────────────────────────────────

test('hooks are keyed: registering a key again replaces it, others keep running', async () => {
  const seen = [];
  registerContractHooks({ onSent: async () => seen.push('a1') }, { key: 'a' });
  registerContractHooks({ onSent: async () => seen.push('b') }, { key: 'b' });
  registerContractHooks({ onSent: async () => seen.push('a2') }, { key: 'a' });
  await send();
  assert.deepEqual(seen, ['a2', 'b']);
  resetContractHooks('a');
  seen.length = 0;
  await send();
  assert.deepEqual(seen, ['b']);
  assert.throws(() => registerContractHooks({ onNope: () => {} }), /unknown contract hook/);
  assert.throws(() => registerContractHooks({ onSent: 'x' }), /must be a function/);
});

// ── Delivery ────────────────────────────────────────────────────────────────

test('signing queues the candidate copy and the manager notice, once, in the signing transaction', async () => {
  registerContractDelivery();
  registerContractDelivery(); // a second mount must not double the emails
  const { contract, token } = await send();
  await sign(token);

  const copy = mail('recruit.contract.signed');
  const notice = mail('recruit.contract.signed.manager');
  assert.equal(copy.length, 1);
  assert.equal(copy[0].toEmail, contract.candidate_email);
  assert.equal(copy[0].dedupeKey, `contract:${contract.id}:signed`);
  assert.equal(copy[0].vars.contractId, String(contract.id));
  assert.equal(JSON.stringify(copy[0].vars).includes(token), false, 'no link in the queue');
  assert.equal(notice.length, 1);
  assert.equal(notice[0].toEmail, 'manager@example.test');
  assert.equal(notice[0].dedupeKey, `contract:${contract.id}:signed-manager`);
  assert.equal(notice[0].vars.managerName, 'Alex Morgan');
});

test('a failed email queue rolls the signature back', async () => {
  registerContractHooks({ onSigned: async () => { throw new Error('queue down'); } }, { key: 'delivery' });
  const { contract, token } = await send();
  await assert.rejects(sign(token), /queue down/);
  const row = db.state.contracts.find((c) => c.id === String(contract.id));
  assert.notEqual(row.status, 'signed');
  assert.ok(row.token_hash, 'the link still works');
});

test('a contract sent by a manager with no active account notifies only the candidate', async () => {
  const row = { id: '999', candidate_email: 'c@example.test', candidate_name: 'C', signed_at: new Date(), sent_by: 2 };
  await queueSignedEmails(row, wrapped);
  assert.deepEqual(outbox.map((o) => o.template), ['recruit.contract.signed']);
});

test('the signed-copy email attaches the stored PDF, read when it is sent', async () => {
  registerContractDelivery();
  const { contract, token } = await send();
  await sign(token);
  const queued = mail('recruit.contract.signed')[0];
  const message = await renderQueued({ template: queued.template, vars: queued.vars }, wrapped);
  assert.equal(message.attachments.length, 1);
  assert.equal(message.attachments[0].filename, 'contract-for-services-signed.pdf');
  assert.equal(message.attachments[0].contentType, 'application/pdf');
  assert.match(message.attachments[0].content.toString('latin1'), /^%PDF-/);
  assert.match(message.text, /attached/);

  // A file that no longer matches its hash is never sent; the outbox retries.
  const stored = db.state.contracts.find((c) => c.id === String(contract.id));
  await tamper(stored.signed_pdf_key, 'tampered');
  await assert.rejects(renderQueued({ template: queued.template, vars: queued.vars }, wrapped), /unreadable/);
});

test('the contract templates all render their samples, and the manager email carries no document', () => {
  for (const key of CONTRACT_TEMPLATE_KEYS) {
    const t = getTemplate(key);
    assert.ok(t, key);
    const out = t.render(t.sample);
    assert.ok(out.subject && out.text && out.html, key);
  }
  const notice = getTemplate('recruit.contract.signed.manager').render(getTemplate('recruit.contract.signed.manager').sample);
  assert.equal(notice.attachments, undefined);
  assert.match(notice.text, /https:\/\/example\.test\/admin\/contracts/);
  assert.equal(getTemplate('recruit.contract.signed.manager').audience, 'internal');
  const reminder = getTemplate('recruit.contract.reminder').render({ candidateName: 'Thandi Nkosi', expiresAt: '2026-07-10T10:15:00Z' });
  assert.match(reminder.text, /11:15 UK time/, 'summer time shown in UK time');
  assert.doesNotMatch(reminder.text, /\/contract\//, 'no link: only its hash is kept');
});

// ── Sweeps ──────────────────────────────────────────────────────────────────

test('expiry: a dead link is marked expired, its hash cleared, onExpired told, once', async () => {
  const seen = [];
  registerContractHooks({ onExpired: async (row) => seen.push(row.status) });
  const sentAt = new Date(Date.now() - 10 * DAY);
  const { contract } = await send({ now: sentAt });
  const fresh = await send();

  const first = await expireDueContracts();
  assert.ok(first.includes(String(contract.id)));
  assert.equal(first.includes(String(fresh.contract.id)), false, 'a live link is left alone');
  const row = db.state.contracts.find((c) => c.id === String(contract.id));
  assert.equal(row.status, 'expired');
  assert.equal(row.token_hash, null);
  assert.ok(row.expired_at);
  assert.ok(seen.includes('expired'));
  assert.equal(eventsFor(contract.id).at(-1), 'expired');
  assert.equal(db.state.events.find((e) => e.contract_id === String(contract.id) && e.event === 'expired').actor, 'system');

  assert.equal((await expireDueContracts()).includes(String(contract.id)), false, 'second pass: nothing to do');
});

test('expiry: a hook that throws rolls back only its own contract', async () => {
  const old = new Date(Date.now() - 10 * DAY);
  const a = await send({ now: old });
  const b = await send({ now: old });
  registerContractHooks({ onExpired: async (row) => { if (row.id === String(a.contract.id)) throw new Error('nope'); } });
  const done = await expireDueContracts();
  assert.equal(done.includes(String(a.contract.id)), false);
  assert.ok(done.includes(String(b.contract.id)));
  assert.notEqual(db.state.contracts.find((c) => c.id === String(a.contract.id)).status, 'expired');
  resetContractHooks();
  assert.ok((await expireDueContracts()).includes(String(a.contract.id)), 'picked up next time');
});

test('reminder: once per link, after the wait, never for a fresh or signed one', async () => {
  const now = new Date();
  const waited = await send({ now: new Date(now.getTime() - 50 * HOUR) });
  const fresh = await send({ now: new Date(now.getTime() - 2 * HOUR) });
  const signed = await send({ now: new Date(now.getTime() - 50 * HOUR) });
  await sign(signed.token);

  const done = await remindDueContracts({ now, hours: 48 });
  assert.ok(done.includes(String(waited.contract.id)));
  assert.equal(done.includes(String(fresh.contract.id)), false);
  assert.equal(done.includes(String(signed.contract.id)), false);
  const reminders = mail('recruit.contract.reminder').filter((m) => m.dedupeKey.startsWith(`contract:${waited.contract.id}:`));
  assert.equal(reminders.length, 1);
  assert.match(reminders[0].dedupeKey, /:reminder-\d{4}-/);
  assert.equal(JSON.stringify(reminders[0].vars).includes(waited.token), false);
  assert.equal(eventsFor(waited.contract.id).at(-1), 'reminder_sent');

  assert.deepEqual(await remindDueContracts({ now, hours: 48 }), [], 'never twice');
  assert.deepEqual(await remindDueContracts({ now, hours: 0 }), [], '0 turns reminders off');
});

test('reminder hours: default 48, 0 allowed, nonsense ignored', () => {
  assert.equal(reminderHours({}), 48);
  assert.equal(reminderHours({ CONTRACT_REMINDER_HOURS: '0' }), 0);
  assert.equal(reminderHours({ CONTRACT_REMINDER_HOURS: '24' }), 24);
  assert.equal(reminderHours({ CONTRACT_REMINDER_HOURS: 'soon' }), 48);
  assert.equal(reminderHours({ CONTRACT_REMINDER_HOURS: '-1' }), 48);
});

test('one pass expires before it reminds', async () => {
  const { contract } = await send({ now: new Date(Date.now() - 9 * DAY) });
  const out = await sweepContractsOnce({ hours: 48 });
  assert.ok(out.expired.includes(String(contract.id)));
  assert.equal(out.reminded.includes(String(contract.id)), false);
});

test('verify: every stored file re-hashed; a changed file is named', async () => {
  const { contract, token } = await send();
  await sign(token);
  const good = await verifyContract(contract.id);
  assert.equal(good.ok, true);
  assert.deepEqual(good.files.map((f) => f.kind).sort(), ['signature.png', 'signed.pdf', 'unsigned.pdf']);
  const stored = db.state.contracts.find((c) => c.id === String(contract.id));
  await tamper(stored.unsigned_pdf_key, 'changed');
  const bad = await verifyContract(contract.id);
  assert.equal(bad.ok, false);
  assert.equal(bad.files.find((f) => f.kind === 'unsigned.pdf').ok, false);
});
