import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import PizZip from 'pizzip';

/**
 * The contract lifecycle against a fake database, a throwaway evidence root
 * and a stub converter. What is pinned is the service's own logic: the
 * order things happen in, what is refused, and that a refusal leaves
 * nothing half-done. The database's constraints and triggers are checked
 * against real PostgreSQL separately.
 */

const ROOT = await mkdtemp(path.join(tmpdir(), 'fac-contract-service-'));
process.env.CONTRACT_EVIDENCE_DIR = ROOT;

const { adoptPool } = await import('../db.js');
const { fakeContractsDb } = await import('./fixtures/fakeDb.js');
const db = fakeContractsDb();
adoptPool(db);

const { setContractConverter } = await import('./converter.js');
const { blankPng, dataUrl, signaturePng } = await import('./fixtures/png.js');
const {
  CONSENT_TEXT,
  ContractError,
  ContractUnavailableError,
  openContractByToken,
  previewContract,
  registerContractHooks,
  reissueContractLink,
  resetContractHooks,
  sendContract,
  signContract,
  verifyContract,
  withdrawContract,
} = await import('./service.js');

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures', 'python-placeholders.json'), 'utf8'));
const INPUT = fixture.cases[0].input;
const PDF = (tag) => Buffer.from(`%PDF-1.7 ${tag}`);

/** Every conversion the stub was asked for, with the merged document's text. */
const conversions = [];
const recordingConverter = async (docx, name) => {
  const xml = new PizZip(docx).file('word/document.xml').asText();
  conversions.push({ name, text: xml.replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, ''), hasPicture: xml.includes('<w:drawing>') });
  return PDF(`${name}#${conversions.length}`);
};
setContractConverter(recordingConverter);

test.after(async () => {
  setContractConverter(null);
  resetContractHooks();
  delete process.env.CONTRACT_EVIDENCE_DIR;
  await rm(ROOT, { recursive: true, force: true });
});
test.afterEach(() => {
  resetContractHooks();
  db.failOn(null);
});

const send = (extra = {}) => sendContract({ templateKey: 'sales_sa', input: INPUT, adminId: 1, ...extra });
const goodSignature = dataUrl(signaturePng());
const sign = (token, extra = {}) => signContract({ token, signatureImage: goodSignature, consent: true, clientIp: '203.0.113.9', userAgent: 'test', ...extra });
const eventsFor = (id) => db.state.events.filter((e) => e.contract_id === String(id)).map((e) => e.event);

// ── Preview ─────────────────────────────────────────────────────────────────

test('preview renders and stores nothing', async () => {
  const before = { contracts: db.state.contracts.length, seq: db.state.seq };
  const pdf = await previewContract({ templateKey: 'sales_sa', input: INPUT });
  assert.match(pdf.toString('latin1'), /^%PDF-/);
  assert.equal(db.state.contracts.length, before.contracts);
  assert.equal(db.state.seq, before.seq, 'no id reserved');
});

// ── Send ────────────────────────────────────────────────────────────────────

test('send: frozen fields, stored PDF, hashed link, one event, hook inside the transaction', async () => {
  const seen = [];
  registerContractHooks({ onSent: async (row, client) => seen.push({ id: row.id, inTx: typeof client.query === 'function' }) });

  const now = new Date('2026-12-03T23:30:00Z'); // still 3 Dec in London (GMT)
  const { contract, token } = await send({ now });

  assert.equal(contract.status, 'sent');
  assert.equal(contract.candidate_name, INPUT.contractor_name);
  assert.equal(contract.fields.company_signed_date, '2026-12-03');
  assert.equal(contract.fields.signatory_signature, INPUT.signatory_signature);
  assert.notEqual(contract.token_hash, token, 'only the hash is stored');
  assert.match(contract.token_hash, /^[0-9a-f]{64}$/);
  assert.equal(contract.unsigned_pdf_key, `contracts/${contract.id}/unsigned.pdf`);
  assert.deepEqual(eventsFor(contract.id), ['sent']);
  assert.deepEqual(seen, [{ id: contract.id, inTx: true }]);
  assert.match(conversions.at(-1).text, /Date: 3 December 2026/);
  assert.equal(conversions.at(-1).hasPicture, false);
  assert.equal((await verifyContract(contract.id)).ok, true);
});

test('send: unknown keys in the input never reach the frozen record', async () => {
  const { contract } = await send({ input: { ...INPUT, smuggled: 'x' } });
  assert.equal('smuggled' in contract.fields, false);
});

test('send: invalid fields are refused before anything is reserved or rendered', async () => {
  const seq = db.state.seq;
  const renders = conversions.length;
  await assert.rejects(send({ input: { ...INPUT, contractor_email: 'nope' } }), (e) => e.fields?.includes('contractor_email'));
  assert.equal(db.state.seq, seq);
  assert.equal(conversions.length, renders);
});

test('send: no converter means not ready -- loudly, and nothing reserved', async () => {
  setContractConverter(null);
  try {
    const seq = db.state.seq;
    await assert.rejects(send(), (e) => e instanceof ContractError && e.code === 'not_ready' && e.detail === 'converter_unavailable');
    assert.equal(db.state.seq, seq);
  } finally {
    setContractConverter(recordingConverter);
  }
});

test('send: no evidence folder means not ready', async () => {
  process.env.CONTRACT_EVIDENCE_DIR = path.join(ROOT, 'missing');
  try {
    await assert.rejects(send(), (e) => e.code === 'not_ready' && e.detail === 'evidence_root_missing');
  } finally {
    process.env.CONTRACT_EVIDENCE_DIR = ROOT;
  }
});

test('send: one live contract per hire, checked before rendering', async () => {
  const onboardingId = '00000000-0000-4000-8000-000000000001';
  await send({ onboardingId });
  const renders = conversions.length;
  await assert.rejects(send({ onboardingId }), (e) => e.code === 'live_contract_exists');
  assert.equal(conversions.length, renders, 'no wasted render');
});

test('send: if the caller\'s in-transaction step fails, no contract is recorded', async () => {
  const count = db.state.contracts.length;
  await assert.rejects(send({ inTransaction: async () => { throw new Error('outbox down'); } }), /outbox down/);
  assert.equal(db.state.contracts.length, count);
});

test('send: needs a named manager', async () => {
  await assert.rejects(send({ adminId: undefined }), (e) => e.code === 'invalid');
});

// ── Opening the link ────────────────────────────────────────────────────────

test('open: the first open records "viewed" once; later opens do not', async () => {
  const { contract, token } = await send();
  const first = await openContractByToken(token);
  assert.equal(first.view.status, 'viewed');
  assert.equal(first.view.consentText, CONSENT_TEXT);
  assert.equal('token_hash' in first.view, false, 'the view carries no secrets');
  await openContractByToken(token);
  assert.deepEqual(eventsFor(contract.id), ['sent', 'viewed']);
});

test('open: every dead link fails the same way', async () => {
  const { token: expired, contract } = await send();
  db.poke(contract.id, { token_expires_at: new Date(Date.now() - 1000) });
  const { token: withdrawn, contract: w } = await send();
  await withdrawContract({ contractId: w.id, adminId: 1 });

  const messages = new Set();
  for (const token of ['x'.repeat(43), 'short', expired, withdrawn, undefined]) {
    await assert.rejects(openContractByToken(token), (e) => {
      messages.add(`${e.code}|${e.message}`);
      return e instanceof ContractUnavailableError;
    });
  }
  assert.equal(messages.size, 1, 'one identical refusal');
});

// ── Signing ─────────────────────────────────────────────────────────────────

test('sign: evidence stored, link consumed, signed PDF from the frozen fields, hook in the same transaction', async () => {
  const seen = [];
  registerContractHooks({ onSigned: async (row) => seen.push(row.status) });
  const { contract, token } = await send({ now: new Date('2026-12-01T10:00:00Z') });

  const result = await sign(token, { now: new Date('2026-12-04T09:00:00Z') });
  const row = result.signed;
  assert.equal(row.status, 'signed');
  assert.equal(row.token_hash, null);
  assert.match(row.signed_pdf_key, new RegExp(`^contracts/${contract.id}/signing-2026-12-04T09-00-00-000Z/signed\\.pdf$`));
  assert.deepEqual(seen, ['signed']);
  assert.deepEqual(eventsFor(contract.id), ['sent', 'viewed', 'signed']);

  const last = conversions.at(-1);
  assert.equal(last.hasPicture, true);
  assert.match(last.text, /Signed for and on behalf[\s\S]*Date: 1 December 2026/, 'company date is the SEND date');
  assert.match(last.text, /Signed by the Contractor[\s\S]*Date: 4 December 2026/, 'contractor date is the signing date');

  const evidence = db.state.evidence.find((e) => e.contract_id === contract.id);
  assert.equal(evidence.consent_text, CONSENT_TEXT);
  assert.equal(evidence.client_ip, '203.0.113.9');
  assert.equal(evidence.unsigned_sha256, contract.unsigned_pdf_sha256);
  assert.equal(evidence.meta.presence.reason, 'ink_present');

  const v = await verifyContract(contract.id);
  assert.equal(v.ok, true);
  assert.deepEqual(v.files.map((f) => f.kind).sort(), ['signature.png', 'signed.pdf', 'unsigned.pdf']);
});

test('sign: the same link again answers "already signed", and nothing new is written', async () => {
  const { token, contract } = await send();
  await sign(token);
  const evidence = db.state.evidence.length;
  const again = await sign(token);
  assert.equal(again.alreadySigned.contractId, contract.id);
  assert.equal(db.state.evidence.length, evidence);
  assert.ok((await openContractByToken(token)).alreadySigned);
});

test('sign: consent is required, and refusing stores nothing', async () => {
  const { token, contract } = await send();
  const files = db.state.evidence.length;
  await assert.rejects(sign(token, { consent: 'yes' }), (e) => e.code === 'consent_required');
  assert.equal(db.state.evidence.length, files);
  assert.equal((await openContractByToken(token)).view.status, 'viewed', 'still signable');
  assert.ok(contract);
});

test('sign: a blank pad is refused with a reason the candidate can act on', async () => {
  const { token } = await send();
  await assert.rejects(sign(token, { signatureImage: dataUrl(blankPng()) }), (e) => e.code === 'signature_rejected' && /sign/i.test(e.message));
  await assert.rejects(sign(token, { signatureImage: 'data:image/jpeg;base64,AAAA' }), (e) => e.code === 'signature_invalid');
});

test('sign: no evidence, no signature -- a store failure leaves the contract signable', async () => {
  const { token, contract } = await send();
  // The store is ready, but THIS attempt's signature file cannot be written:
  // something already sits where it would go.
  const now = new Date('2026-12-05T08:00:00.000Z');
  const blocked = path.join(ROOT, 'contracts', contract.id, 'signing-2026-12-05T08-00-00-000Z');
  await mkdir(blocked, { recursive: true });
  await writeFile(path.join(blocked, 'signature.png'), 'in the way');

  await assert.rejects(sign(token, { now }), (e) => e.code === 'evidence_failed' && e.detail === 'already_exists');
  const row = db.state.contracts.find((c) => c.id === contract.id);
  assert.notEqual(row.status, 'signed');
  assert.ok(row.token_hash, 'the link still works');
  assert.equal(db.state.evidence.some((e) => e.contract_id === contract.id), false);
  assert.equal((await sign(token)).signed.status, 'signed', 'and a retry, in a new folder, succeeds');
});

test('sign: if the evidence row cannot be written, the contract is not signed', async () => {
  const { token, contract } = await send();
  db.failOn(/^INSERT INTO recruit_contract_evidence/);
  await assert.rejects(sign(token), /injected failure/);
  db.failOn(null);
  const row = db.state.contracts.find((c) => c.id === contract.id);
  assert.notEqual(row.status, 'signed');
  assert.equal(db.state.evidence.some((e) => e.contract_id === contract.id), false);
  assert.equal((await sign(token)).signed.status, 'signed', 'a retry into a new folder succeeds');
});

test('sign: a hook that throws rolls the signature back', async () => {
  registerContractHooks({ onSigned: async () => { throw new Error('stage move failed'); } });
  const { token, contract } = await send();
  await assert.rejects(sign(token), /stage move failed/);
  const row = db.state.contracts.find((c) => c.id === contract.id);
  assert.notEqual(row.status, 'signed');
  assert.equal(db.state.evidence.some((e) => e.contract_id === contract.id), false);
});

test('sign: wording changed since send -> refused, nothing stored', async () => {
  const { token, contract } = await send();
  db.poke(contract.id, { template_sha256: 'f'.repeat(64) });
  await assert.rejects(sign(token), (e) => e.code === 'template_changed');
  assert.equal(db.state.evidence.some((e) => e.contract_id === contract.id), false);
});

test('sign: a link that expires while signing is refused at the final step', async () => {
  const { token, contract } = await send();
  // Live when read and rendered, expired by the time the transaction runs.
  setContractConverter(async () => {
    db.poke(contract.id, { token_expires_at: new Date(Date.now() - 1) });
    return PDF('late');
  });
  try {
    await assert.rejects(sign(token), ContractUnavailableError);
  } finally {
    setContractConverter(recordingConverter);
  }
  assert.notEqual(db.state.contracts.find((c) => c.id === contract.id).status, 'signed');
});

// ── Withdraw ────────────────────────────────────────────────────────────────

test('withdraw: kills the link, records who and why, and only once', async () => {
  const seen = [];
  registerContractHooks({ onWithdrawn: async (row) => seen.push(row.status) });
  const { token, contract } = await send();
  const row = await withdrawContract({ contractId: contract.id, adminId: 1, reason: '  wrong start date  ' });
  assert.equal(row.status, 'withdrawn');
  assert.equal(row.withdraw_reason, 'wrong start date');
  assert.equal(row.token_hash, null);
  assert.deepEqual(seen, ['withdrawn']);
  await assert.rejects(openContractByToken(token), ContractUnavailableError);
  await assert.rejects(withdrawContract({ contractId: contract.id, adminId: 1 }), (e) => e.code === 'not_live');
});

test('withdraw: a signed contract cannot be withdrawn', async () => {
  const { token, contract } = await send();
  await sign(token);
  await assert.rejects(withdrawContract({ contractId: contract.id, adminId: 1 }), (e) => e.code === 'not_live');
});

// ── Reissue (Resend) ────────────────────────────────────────────────────────

test('reissue: a new link replaces the old one, same contract, hook in the transaction', async () => {
  const { token: oldToken, contract } = await send();
  const seen = [];
  const { token, contract: row } = await reissueContractLink({
    contractId: contract.id,
    adminId: 2,
    inTransaction: async (_client, r, raw) => seen.push([r.id, raw]),
  });
  assert.notEqual(token, oldToken);
  assert.equal(row.id, contract.id);
  assert.deepEqual(seen, [[contract.id, token]]);
  await assert.rejects(openContractByToken(oldToken), ContractUnavailableError);
  const opened = await openContractByToken(token);
  assert.equal(opened.view.contractId, contract.id);
  const last = db.state.events.filter((e) => e.contract_id === contract.id).find((e) => e.event === 'link_reissued');
  assert.equal(last.actor_admin_id, 2);
});

test('reissue: revives a link that ran out while the contract was still unsigned', async () => {
  const { contract } = await send();
  db.poke(contract.id, { token_expires_at: new Date(Date.now() - 1000) });
  const { token } = await reissueContractLink({ contractId: contract.id, adminId: 1 });
  assert.ok((await openContractByToken(token)).view);
});

test('reissue: refused for signed and withdrawn contracts, and a failing hook changes nothing', async () => {
  const signed = await send();
  await sign(signed.token);
  await assert.rejects(reissueContractLink({ contractId: signed.contract.id, adminId: 1 }), (e) => e.code === 'not_live');

  const pulled = await send();
  await withdrawContract({ contractId: pulled.contract.id, adminId: 1 });
  await assert.rejects(reissueContractLink({ contractId: pulled.contract.id, adminId: 1 }), (e) => e.code === 'not_live');

  const live = await send();
  await assert.rejects(reissueContractLink({
    contractId: live.contract.id,
    adminId: 1,
    inTransaction: async () => { throw new Error('outbox down'); },
  }), /outbox down/);
  assert.ok((await openContractByToken(live.token)).view, 'the old link still works');

  await assert.rejects(reissueContractLink({ contractId: '999999', adminId: 1 }), (e) => e.code === 'not_found');
  await assert.rejects(reissueContractLink({ contractId: live.contract.id }), (e) => e.code === 'invalid');
});

// ── Verify ──────────────────────────────────────────────────────────────────

test('verify: proves tampering with a stored PDF', async () => {
  const { contract } = await send();
  const file = path.join(ROOT, ...contract.unsigned_pdf_key.split('/'));
  await chmod(file, 0o640);
  await writeFile(file, '%PDF-altered');
  const v = await verifyContract(contract.id);
  assert.equal(v.ok, false);
  assert.equal(v.files[0].reason, 'hash_mismatch');
});
