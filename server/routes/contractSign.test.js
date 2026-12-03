import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * /contract -- the candidate's link, through the real router and service,
 * against the in-memory contract tables and a stub converter.
 *
 * Pinned, from CONTRACT-SIGNING-FLOW.md §5: every dead link gets the same
 * bytes; a second signature is "already signed", not an error; the signed
 * copy is reached through its own token, never the spent signing link; and
 * every response carries the no-cache, no-frame, no-referrer headers.
 */

const ROOT = await mkdtemp(path.join(tmpdir(), 'fac-contract-sign-'));
process.env.CONTRACT_EVIDENCE_DIR = ROOT;
// The suite signs far more than one person would; the limiter has its own test.
process.env.CONTRACT_SIGN_RATE_MAX = '1000';

const { default: express } = await import('express');
const { adoptPool } = await import('../lib/db.js');
const { fakeContractsDb } = await import('../lib/contracts/fixtures/fakeDb.js');
const { setContractConverter } = await import('../lib/contracts/converter.js');
const { blankPng, dataUrl, signaturePng } = await import('../lib/contracts/fixtures/png.js');
const { sendContract, withdrawContract } = await import('../lib/contracts/service.js');

const db = fakeContractsDb();
adoptPool(db);
setContractConverter(async (_docx, name) => Buffer.from(`%PDF-1.7 ${name}`));

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'lib', 'contracts', 'fixtures', 'python-placeholders.json'), 'utf8'));
const INPUT = fixture.cases[0].input;

const { createContractSignRouter } = await import('./contractSign.js');
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use('/contract', createContractSignRouter());
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/contract`;

test.after(async () => {
  setContractConverter(null);
  await new Promise((r) => server.close(r));
  delete process.env.CONTRACT_EVIDENCE_DIR;
  await rm(ROOT, { recursive: true, force: true });
});

const send = () => sendContract({ templateKey: 'sales_sa', input: INPUT, adminId: 1 });
const goodSignature = dataUrl(signaturePng());

async function call(method, p, body) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = Buffer.from(await res.arrayBuffer());
  const json = (res.headers.get('content-type') ?? '').includes('json') ? JSON.parse(raw.toString()) : null;
  return { status: res.status, headers: res.headers, raw, json };
}
const sign = (token, body = {}) => call('POST', `/${token}/sign`, { signatureImage: goodSignature, consent: true, ...body });

// ── Dead links ──────────────────────────────────────────────────────────────

test('every dead link gets the same bytes: unknown, malformed, withdrawn, expired', async () => {
  const withdrawn = await send();
  await withdrawContract({ contractId: withdrawn.contract.id, adminId: 1 });
  const expired = await send();
  db.poke(expired.contract.id, { token_expires_at: new Date(Date.now() - 1000) });

  const answers = [];
  for (const token of ['x'.repeat(43), 'short', withdrawn.token, expired.token]) {
    for (const p of [`/${token}`, `/${token}/pdf`]) {
      const out = await call('GET', p);
      assert.equal(out.status, 404, p);
      answers.push(out.raw.toString());
    }
    const signed = await sign(token);
    assert.equal(signed.status, 404);
    answers.push(signed.raw.toString());
  }
  assert.equal(new Set(answers).size, 1, 'one answer for all of them');
  assert.equal(JSON.parse(answers[0]).error, 'unavailable');
});

test('every response carries the privacy headers, including the dead-link one', async () => {
  const { token } = await send();
  for (const out of [await call('GET', `/${token}`), await call('GET', '/nope-nope-nope-nope-nope')]) {
    assert.match(out.headers.get('cache-control'), /no-store/);
    assert.equal(out.headers.get('x-frame-options'), 'DENY');
    assert.equal(out.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(out.headers.get('x-content-type-options'), 'nosniff');
    assert.match(out.headers.get('x-robots-tag'), /noindex/);
  }
});

// ── Reading ─────────────────────────────────────────────────────────────────

test('open: what the page needs and nothing else; the first open records "viewed"', async () => {
  const { token, contract } = await send();
  const out = await call('GET', `/${token}`);
  assert.equal(out.status, 200);
  const c = out.json.contract;
  assert.equal(c.candidateName, INPUT.contractor_name);
  assert.equal(c.companyName, INPUT.company_name);
  assert.equal(c.status, 'viewed');
  assert.ok(c.consentText.includes('sign it electronically'));
  const body = out.raw.toString();
  for (const secret of ['token_hash', 'unsigned_pdf_key', 'sha256', contract.candidate_email]) {
    assert.equal(body.includes(secret), false, `${secret} is not sent to the page`);
  }
});

test('pdf: the stored contract, inline; refused if the stored bytes no longer match', async () => {
  const { token, contract } = await send();
  const out = await call('GET', `/${token}/pdf`);
  assert.equal(out.status, 200);
  assert.equal(out.headers.get('content-type'), 'application/pdf');
  assert.match(out.headers.get('content-disposition'), /^inline; filename="contract-for-services\.pdf"$/);
  assert.match(out.raw.toString('latin1'), /^%PDF-/);

  const file = path.join(ROOT, ...contract.unsigned_pdf_key.split('/'));
  await chmod(file, 0o640);
  await writeFile(file, '%PDF-altered');
  const tampered = await call('GET', `/${token}/pdf`);
  assert.equal(tampered.status, 503);
  assert.equal(tampered.raw.toString().includes('altered'), false);
});

// ── Signing ─────────────────────────────────────────────────────────────────

test('sign: consent is required, and a blank pad is refused with a reason to act on', async () => {
  const { token } = await send();
  const noConsent = await sign(token, { consent: false });
  assert.equal(noConsent.status, 400);
  assert.equal(noConsent.json.error, 'consent_required');
  // Only a real boolean true counts as the tick.
  assert.equal((await sign(token, { consent: 'true' })).status, 400);

  const blank = await sign(token, { signatureImage: dataUrl(blankPng()) });
  assert.equal(blank.status, 400);
  assert.equal(blank.json.error, 'signature_rejected');
  assert.ok(blank.json.message.length > 10);

  const junk = await sign(token, { signatureImage: 'data:image/png;base64,AAAA' });
  assert.equal(junk.status, 400);
  assert.equal(junk.json.error, 'signature_invalid');

  assert.equal((await call('GET', `/${token}`)).json.contract.status, 'viewed', 'still signable');
});

test('sign: signs once, records the IP; again is "already signed"; the copy downloads by its own token', async () => {
  const { token, contract } = await send();
  const out = await sign(token);
  assert.equal(out.status, 200);
  assert.ok(out.json.signedAt);
  const dl = out.json.download.token;
  assert.ok(dl.length >= 20);
  assert.notEqual(dl, token);

  const evidence = db.state.evidence.find((e) => e.contract_id === contract.id);
  assert.ok(evidence.client_ip);
  assert.ok(evidence.consent_text.includes('sign it electronically'));

  const again = await sign(token);
  assert.equal(again.status, 200);
  assert.ok(again.json.alreadySigned);
  assert.equal((await call('GET', `/${token}`)).json.alreadySigned !== undefined, true);
  assert.equal((await call('GET', `/${token}/pdf`)).status, 404, 'the spent link no longer serves the document');

  const copy = await call('GET', `/copy/${dl}`);
  assert.equal(copy.status, 200);
  assert.match(copy.headers.get('content-disposition'), /^attachment; filename="contract-for-services-signed\.pdf"$/);
  assert.match(copy.raw.toString('latin1'), /^%PDF-/);

  // The signing token is not a download token, and a guess is a dead link.
  const wrong = await call('GET', `/copy/${token}`);
  const guess = await call('GET', `/copy/${'y'.repeat(43)}`);
  assert.equal(wrong.status, 404);
  assert.equal(wrong.raw.toString(), guess.raw.toString());
});

test('sign: the download token stops working when it expires', async () => {
  const { token, contract } = await send();
  const out = await sign(token);
  db.poke(contract.id, { download_token_expires_at: new Date(Date.now() - 1000) });
  assert.equal((await call('GET', `/copy/${out.json.download.token}`)).status, 404);
});

test('sign: a converter outage is retryable and leaves the contract signable', async () => {
  const { token } = await send();
  setContractConverter(async () => { throw new Error('converter down'); });
  try {
    const out = await sign(token);
    assert.equal(out.status, 503);
    assert.equal(out.json.error, 'try_again');
    assert.match(out.json.message, /Nothing has been signed/);
  } finally {
    setContractConverter(async (_docx, name) => Buffer.from(`%PDF-1.7 ${name}`));
  }
  assert.equal((await sign(token)).status, 200);
});

test('the sign limiter stops a burst from one address', async () => {
  process.env.CONTRACT_SIGN_RATE_MAX = '3';
  const tight = express();
  tight.use(express.json());
  tight.use('/contract', createContractSignRouter());
  const srv = tight.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}/contract/${'z'.repeat(43)}/sign`;
    const codes = [];
    for (let i = 0; i < 4; i += 1) {
      codes.push((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status);
    }
    assert.deepEqual(codes, [404, 404, 404, 429]);
  } finally {
    process.env.CONTRACT_SIGN_RATE_MAX = '1000';
    await new Promise((r) => srv.close(r));
  }
});
