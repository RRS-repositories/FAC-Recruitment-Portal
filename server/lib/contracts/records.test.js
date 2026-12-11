import test from 'node:test';
import assert from 'node:assert/strict';
import PizZip from 'pizzip';

/**
 * The Contracts screen's reads, the contract emails, and the development
 * converter. Small pieces, each with one or two promises worth pinning.
 */

process.env.PUBLIC_BASE_URL = 'https://example.test/recruitment';

const { LIST_FILTERS, PAGE_SIZE, getContract, listContracts, readContractPdf } = await import('./records.js');
const { queueContractEmail } = await import('./emails.js');
const { getTemplate } = await import('../templates.js');
const { devPreviewAllowed, devPreviewConvert } = await import('./devConverter.js');

const flat = (sql) => sql.replace(/\s+/g, ' ').trim();
function recorder(answer = () => ({ rows: [] })) {
  const calls = [];
  return { calls, query: async (sql, params = []) => { calls.push({ sql: flat(sql), params }); return answer(flat(sql), params); } };
}

// ── List ────────────────────────────────────────────────────────────────────

test('list: a link that has run out reads as expired, in the rows and in the counts', async () => {
  const db = recorder();
  await listContracts({}, db);
  for (const { sql } of db.calls) {
    assert.match(sql, /CASE WHEN c\.status IN \('sent', 'viewed'\) AND c\.token_expires_at <= now\(\) THEN 'expired' ELSE c\.status END/);
  }
});

test('list: filters are parameters, search is escaped, the page is clamped', async () => {
  const db = recorder();
  await listContracts({ filter: 'signed', q: ' 100%_off\\ ', page: '-4' }, db);
  const { sql, params } = db.calls[0];
  assert.deepEqual(params, ['signed', '%100\\%\\_off\\\\%', PAGE_SIZE, 0, null, []]);
  assert.match(sql, /ILIKE \$2/);
  assert.equal(sql.includes('100%'), false, 'nothing typed reaches the SQL text');

  const unsigned = recorder();
  await listContracts({ filter: 'unsigned', page: 3 }, unsigned);
  assert.match(unsigned.calls[0].sql, /\$1::text = 'unsigned' AND CASE .* END IN \('sent', 'viewed'\)/);
  assert.deepEqual(unsigned.calls[0].params, ['unsigned', null, PAGE_SIZE, PAGE_SIZE * 2, null, []]);

  const unknown = recorder();
  await listContracts({ filter: 'nope' }, unknown);
  assert.deepEqual(unknown.calls[0].params, [null, null, PAGE_SIZE, 0, null, []], 'an unknown filter is ignored');
});

test('list: the SQL text is the same whatever is asked for', async () => {
  // Nothing about the request may change the statement itself: the CRM's SQL
  // gate refuses SQL assembled at run time, and this is why it need not.
  const texts = new Set();
  for (const opts of [{}, { filter: 'unsigned' }, { filter: 'signed', q: 'x' }, { q: "'; DROP TABLE x; --", page: 9 }, { role: 'sa_sales' }, { role: "x'; --" }]) {
    const db = recorder();
    await listContracts(opts, db);
    texts.add(db.calls[0].sql);
  }
  assert.equal(texts.size, 1);
});

test('list: counts add up, with zeros for statuses nobody is in', async () => {
  const db = recorder((sql) => (sql.startsWith('SELECT CASE')
    ? { rows: [{ status: 'sent', n: 2 }, { status: 'viewed', n: 1 }, { status: 'signed', n: 4 }] }
    : { rows: [{ id: 9, template_key: 'sales_sa', total: '7' }] }));
  const out = await listContracts({}, db);
  assert.deepEqual(out.counts, { sent: 2, viewed: 1, signed: 4, expired: 0, withdrawn: 0, unsigned: 3, all: 7 });
  assert.equal(out.total, 7);
  assert.equal(out.contracts[0].id, '9');
  assert.equal(out.contracts[0].template_label, 'Sales (South Africa)');
  assert.equal('total' in out.contracts[0], false);
  assert.ok(LIST_FILTERS.includes('unsigned'));
});

test('list: a role narrows the rows and the counts, by the hire or by a one-role template', async () => {
  const db = recorder();
  await listContracts({ role: 'sa_sales' }, db);
  const [list, counts] = db.calls;
  assert.deepEqual(list.params.slice(4), ['sa_sales', ['sales_sa']]);
  assert.deepEqual(counts.params, ['sa_sales', ['sales_sa']]);
  for (const { sql } of db.calls) {
    // The hire's role first; a contract with no hire counts as its template's.
    assert.match(sql, /COALESCE\( \(SELECT ap\.role::text FROM recruit_onboarding o, recruit_interviews iv, recruit_applicants ap/);
    assert.match(sql, /c\.onboarding_id IS NULL AND c\.template_key = ANY\(/);
  }

  // A role with no template of its own matches only through its hires.
  const other = recorder();
  await listContracts({ role: 'india_intern' }, other);
  assert.deepEqual(other.calls[0].params.slice(4), ['india_intern', []]);

  // Not shaped like a role: no filter at all.
  const junk = recorder();
  await listContracts({ role: "x'; --" }, junk);
  assert.deepEqual(junk.calls[0].params.slice(4), [null, []]);
});

// ── One contract ────────────────────────────────────────────────────────────

test('detail: never selects the token hash or the evidence file keys', async () => {
  const db = recorder();
  assert.equal(await getContract('5', db), null);
  const main = db.calls[0].sql;
  assert.equal(/token_hash|unsigned_pdf_key\b(?! IS)|c\.signed_pdf_key,/.test(main), false);
  assert.deepEqual(db.calls[2].params, ['contract:5:%'], 'its emails, by dedupe key');
});

test('detail and pdf: a non-number never reaches the database', async () => {
  const db = recorder();
  assert.equal(await getContract('1; DROP TABLE x', db), null);
  assert.deepEqual(await readContractPdf('abc', 'unsigned', db), { ok: false, reason: 'not_found' });
  assert.equal(db.calls.length, 0);
});

// ── Emails ──────────────────────────────────────────────────────────────────

const CONTRACT = { id: '12', candidate_name: 'Casey <b>Candidate</b>', candidate_email: 'casey@example.test' };

test('emails: one per send; a resend is one per minute, so a double click sends once', async () => {
  const db = recorder();
  const now = new Date('2026-12-03T10:15:30Z');
  await queueContractEmail(db, { contract: CONTRACT, token: 'tok' });
  await queueContractEmail(db, { contract: CONTRACT, token: 'tok2', reissued: true, now });
  const keys = db.calls.map((c) => c.params[7]);
  assert.deepEqual(keys, ['contract:12:sent', 'contract:12:link-2026-12-03T10:15']);
  assert.deepEqual(db.calls.map((c) => c.params[0]), ['recruit.contract.sent', 'recruit.contract.link']);
  assert.equal(db.calls[0].params[3], null, 'standalone: no applicant');
});

test('emails: the link carries /recruitment, and the name is escaped in the HTML', () => {
  for (const key of ['recruit.contract.sent', 'recruit.contract.link']) {
    const out = getTemplate(key).render({ candidateName: CONTRACT.candidate_name, token: 'abc123', expiryDays: 7 });
    assert.ok(out.text.includes('https://example.test/recruitment/contract/abc123'), key);
    assert.ok(out.html.includes('https://example.test/recruitment/contract/abc123'), key);
    assert.equal(out.html.includes('<b>'), false, `${key} escapes the name`);
    assert.match(out.text, /7 days/);
  }
});

// ── The development converter ───────────────────────────────────────────────

test('dev converter: opt-in only, and never in production', () => {
  assert.equal(devPreviewAllowed({}), false);
  assert.equal(devPreviewAllowed({ CONTRACT_DEV_PREVIEW: '1' }), true);
  assert.equal(devPreviewAllowed({ CONTRACT_DEV_PREVIEW: '1', NODE_ENV: 'production' }), false);
  assert.equal(devPreviewAllowed({ CONTRACT_DEV_PREVIEW: 'true' }), false);
});

test('dev converter: a valid PDF of the text, every page marked as a preview', async () => {
  const zip = new PizZip();
  const para = (t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
  zip.file('word/document.xml', `<w:document><w:body>${para('Fee (R6 000) &amp; “terms” – ok')}${Array.from({ length: 80 }, (_, i) => para(`Clause ${i}`)).join('')}</w:body></w:document>`);
  const pdf = (await devPreviewConvert(zip.generate({ type: 'nodebuffer' }))).toString('latin1');
  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /%%EOF\n$/);
  assert.ok(pdf.includes('Fee \\(R6 000\\) & "terms" - ok'), 'escaped and mapped to WinAnsi');
  const pages = Number(/\/Count (\d+)/.exec(pdf)[1]);
  assert.ok(pages >= 2);
  assert.equal(pdf.match(/DEVELOPMENT PREVIEW/g).length, pages);
  // The cross-reference table points at real objects.
  const xref = Number(/startxref\n(\d+)/.exec(pdf)[1]);
  assert.equal(pdf.slice(xref, xref + 4), 'xref');
  const offsets = [...pdf.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  offsets.forEach((o, i) => assert.equal(pdf.slice(o, o + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`));
});

test('emails: the signing emails carry the four probation points, in text and HTML', () => {
  const POINTS = [
    /probation contract for 6 weeks/,
    /Once you pass the 6-week probation, you will be offered a permanent contract/,
    /If you leave, or your contract is ended, the cost of your training will be deducted/,
    /Details of your training will be sent to you in a separate email/,
  ];
  for (const key of ['recruit.contract.sent', 'recruit.contract.link']) {
    const out = getTemplate(key).render({ candidateName: 'Casey Candidate', token: 'abc123', expiryDays: 3 });
    assert.match(out.subject, /probation contract/, key);
    for (const point of POINTS) {
      assert.match(out.text, point, `${key} text`);
      assert.match(out.html, point, `${key} html`);
    }
    assert.match(out.text, /3 days/);
  }
});
