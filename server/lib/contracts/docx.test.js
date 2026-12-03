import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import PizZip from 'pizzip';

import { ContractDocxError, mergeContractDocx, pngSize } from './docx.js';
import { BLANK_LINE, buildPlaceholders, normaliseFields } from './fields.js';
import { signaturePng } from './fixtures/png.js';
import { CONTRACT_TEMPLATES, loadContractTemplate } from './templates.js';
import { ContractConvertError, convertToPdf } from './converter.js';
import { TemplateChangedError, renderContractPdf } from './render.js';

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'python-placeholders.json'), 'utf8'));
const META = CONTRACT_TEMPLATES.sales_sa;
const template = (await loadContractTemplate('sales_sa')).buffer;
const placeholders = (extra = {}) => buildPlaceholders(normaliseFields({ ...fixture.cases[0].input, ...extra }), { companySignedDate: '2026-12-03' });

/** The visible text of a merged document, one paragraph per line. */
const textOf = (buf) =>
  new PizZip(buf).file('word/document.xml').asText().replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '');

const merge = (opts = {}) => mergeContractDocx({ template, signatureToken: META.signatureToken, placeholders: placeholders(), ...opts });

// ── Merge ───────────────────────────────────────────────────────────────────

test('unsigned: every field filled, the contractor lines are blank rules, the company block complete', () => {
  const text = textOf(merge());
  assert.doesNotMatch(text, /\{\{|\{J_/);
  const block = text.slice(text.indexOf('Signed by the Contractor'));
  assert.match(block, new RegExp(`Signature: ${BLANK_LINE}`));
  assert.match(block, new RegExp(`Date: ${BLANK_LINE}`));
  assert.match(block, /Name: Sam Signer\nPosition: Sr\. Manager\nSignature: S\.S\.\nDate: 3 December 2026/);
});

test('signed: the picture is in the document, the date is filled, and the package is consistent', () => {
  const png = signaturePng();
  const out = mergeContractDocx({
    template,
    signatureToken: META.signatureToken,
    placeholders: buildPlaceholders(normaliseFields(fixture.cases[0].input), { companySignedDate: '2026-12-03', contractorSignedDate: '2026-12-04' }),
    signaturePng: png,
  });
  const zip = new PizZip(out);
  const body = zip.file('word/document.xml').asText();
  const rels = zip.file('word/_rels/document.xml.rels').asText();
  const [, rId] = body.match(/r:embed="(rId\d+)"/);
  const target = rels.match(new RegExp(`Id="${rId}"[^>]*Target="([^"]+)"`))[1];
  assert.ok(zip.file(`word/${target}`).asNodeBuffer().equals(png), 'the embedded bytes are exactly the signature');
  assert.match(zip.file('[Content_Types].xml').asText(), /Extension="png"/);
  assert.equal((body.match(/<w:drawing>/g) || []).length, 1);
  assert.match(textOf(out), /Date: 4 December 2026/);
  // Balanced runs: as many opening <w:r> as closing.
  assert.equal((body.match(/<w:r>|<w:r /g) || []).length, (body.match(/<\/w:r>/g) || []).length);
});

test('values are escaped, and never re-read as placeholders', () => {
  const xml = new PizZip(merge({ placeholders: placeholders({ contractor_name: 'Ann & <Bo> {{FEE}} {J_X}' }) }))
    .file('word/document.xml').asText();
  // Escaped exactly once, and the braces survive as literal text: the fee
  // placeholder inside the name was NOT expanded into the fee.
  assert.ok(xml.includes('Ann &amp; &lt;Bo&gt; {{FEE}} {J_X}'));
  assert.ok(!xml.includes('Ann &amp; &lt;Bo&gt; R6,000'));
});

test('the document title is merged too', () => {
  const core = new PizZip(merge()).file('docProps/core.xml').asText();
  assert.match(core, /Casey Candidate/);
  assert.doesNotMatch(core, /\{\{/);
});

test('a missing value is an error naming it, never a blank in the contract', () => {
  const p = placeholders();
  delete p.FEE;
  assert.throws(() => merge({ placeholders: p }), (e) => e instanceof ContractDocxError && /FEE/.test(e.message));
});

test('a template without its signature token is refused', () => {
  assert.throws(() => merge({ signatureToken: '{J_NOT_THERE_IMAGE}' }), ContractDocxError);
});

test('a signature that is not a PNG is refused', () => {
  assert.throws(() => merge({ signaturePng: Buffer.from('GIF89a........................') }), ContractDocxError);
});

test('a very wide or tall signature is scaled to fit the line', () => {
  assert.deepEqual(pngSize(signaturePng({ width: 3000, height: 200 })), { width: 3000, height: 200 });
  const body = new PizZip(merge({ signaturePng: signaturePng({ width: 3000, height: 2000 }) })).file('word/document.xml').asText();
  const [, cx, cy] = body.match(/<wp:extent cx="(\d+)" cy="(\d+)"/).map(Number);
  assert.ok(cx <= 2_011_680 && cy <= 731_520, `${cx}×${cy}`);
});

// ── Converter ───────────────────────────────────────────────────────────────

const FAKE_PDF = Buffer.from('%PDF-1.7\n% fake\n');

test('no converter: a clear, typed error', async () => {
  await assert.rejects(convertToPdf(Buffer.alloc(1), 'x.docx', { convert: null }), (e) => e.reason === 'converter_unavailable');
});

test('a converter that returns something other than a PDF is caught', async () => {
  await assert.rejects(
    convertToPdf(Buffer.alloc(1), 'x.docx', { convert: async () => Buffer.from('<html>error</html>') }),
    (e) => e instanceof ContractConvertError && e.reason === 'converter_bad_output',
  );
});

test('a converter that hangs times out', async () => {
  await assert.rejects(
    convertToPdf(Buffer.alloc(1), 'x.docx', { convert: () => new Promise(() => {}), timeoutMs: 20 }),
    (e) => e.reason === 'converter_timeout',
  );
});

test('a converter that throws is reported, not passed through raw', async () => {
  await assert.rejects(
    convertToPdf(Buffer.alloc(1), 'x.docx', { convert: () => { throw new Error('boom'); } }),
    (e) => e.reason === 'converter_failed' && /boom/.test(e.message),
  );
});

// ── Render ──────────────────────────────────────────────────────────────────

test('render: the converter receives the merged docx, and the PDF is hashed', async () => {
  let received;
  const out = await renderContractPdf({
    templateKey: 'sales_sa',
    fields: normaliseFields(fixture.cases[0].input),
    companySignedDate: '2026-12-03',
    convert: async (docx, name) => { received = { docx, name }; return FAKE_PDF; },
  });
  assert.equal(received.name, 'contract.docx');
  assert.match(textOf(received.docx), /Casey Candidate/);
  assert.ok(out.pdf.equals(FAKE_PDF));
  assert.match(out.pdfSha256, /^[0-9a-f]{64}$/);
  assert.equal(out.templateVersion, META.version);
});

test('render: the wording gate refuses a template that has changed since send', async () => {
  await assert.rejects(
    renderContractPdf({
      templateKey: 'sales_sa',
      fields: normaliseFields(fixture.cases[0].input),
      companySignedDate: '2026-12-03',
      expectedTemplateSha256: 'f'.repeat(64),
      convert: async () => FAKE_PDF,
    }),
    TemplateChangedError,
  );
});
