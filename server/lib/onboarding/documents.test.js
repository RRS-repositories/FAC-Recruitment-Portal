import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Storing the ID document.
 *
 * The root is fixed as the module loads (as lib/storage.js does with
 * CV_STORAGE_DIR), so it is set to a throwaway directory before the import.
 * Nothing here touches the real one.
 */
const root = await mkdtemp(path.join(os.tmpdir(), 'fac-docs-test-'));
process.env.CANDIDATE_DOCS_DIR = root;

const { DocumentError, deleteIdDocument, documentLimits, idDocumentExists, resolveIdDocument, storeIdDocument } =
  await import('./documents.js');

test.after(() => rm(root, { recursive: true, force: true }));

const PDF = Buffer.concat([Buffer.from([0x25, 0x50, 0x44, 0x46]), Buffer.from('-1.4 a pretend passport scan')]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(64, 3)]);

const ONBOARDING = '33333333-4444-4555-8666-777777777777';
const store = (over = {}) =>
  storeIdDocument({
    apiKey: 'sa_sales',
    onboardingId: ONBOARDING,
    originalName: 'passport.pdf',
    buffer: PDF,
    ...over,
  });

// ── The happy path ──────────────────────────────────────────────────────────

test('a PDF is stored under the onboarding id, with a fixed name', async () => {
  const saved = await store();
  assert.equal(saved.key, `${ONBOARDING}/id.pdf`);
  assert.equal(saved.contentType, 'application/pdf');
  assert.equal(saved.bytes, PDF.length);
  assert.match(saved.sha256, /^[0-9a-f]{64}$/);

  // The bytes on disk are the bytes submitted: plain file, not ciphertext.
  assert.equal(Buffer.compare(await readFile(resolveIdDocument(saved.key)), PDF), 0);
  assert.equal(await idDocumentExists(saved.key), true);
});

test('images are accepted too, each by its own signature', async () => {
  const jpg = await store({ originalName: 'id.jpg', buffer: JPG });
  assert.equal(jpg.contentType, 'image/jpeg');
  const png = await store({ originalName: 'licence.PNG', buffer: PNG });
  assert.equal(png.contentType, 'image/png');
  assert.equal(png.key, `${ONBOARDING}/id.png`, 'the extension is lowercased');
});

test('the upload name cannot influence the path', async () => {
  // A fixed filename, so nothing a candidate types reaches the filesystem --
  // traversal, directories and spaces all land on the same key.
  for (const name of ['../../escape.pdf', 'a/b/c.pdf', 'pass word.pdf', 'PASSPORT.PDF']) {
    const saved = await store({ originalName: name });
    assert.equal(saved.key, `${ONBOARDING}/id.pdf`, name);
  }
});

test('a name that is only an extension is refused, not stored as a dotfile', async () => {
  // path.extname('.pdf') is empty: it is a dotfile, not a PDF.
  await assert.rejects(() => store({ originalName: '.pdf' }), /Please upload/);
});

test('a resubmission replaces the file rather than leaving both', async () => {
  const first = await store();
  const second = await store({ buffer: Buffer.concat([PDF, Buffer.from(' v2')]) });
  assert.equal(first.key, second.key);
  const onDisk = await readFile(resolveIdDocument(second.key));
  assert.equal(onDisk.includes('v2'), true, 'the newer file won');
});

test('the file is written 0640, not world-readable', async () => {
  const saved = await store();
  const mode = (await stat(resolveIdDocument(saved.key))).mode & 0o777;
  // Windows does not honour POSIX modes, so this asserts only where it can.
  if (process.platform !== 'win32') assert.equal(mode, 0o640);
  else assert.ok(mode >= 0);
});

// ── What is refused ─────────────────────────────────────────────────────────

test('a type this role does not accept is refused', async () => {
  // .doc is fine for a CV and not for proof of identity.
  await assert.rejects(() => store({ originalName: 'scan.doc' }), DocumentError);
  await assert.rejects(() => store({ originalName: 'scan.exe' }), DocumentError);
  await assert.rejects(() => store({ originalName: 'noextension' }), DocumentError);
});

test('the refusal names the types a candidate may actually upload', async () => {
  await assert.rejects(
    () => store({ originalName: 'scan.doc' }),
    (error) => {
      // ".jpeg" and ".jpg" are the same thing to someone reading an error.
      assert.match(error.message, /\.pdf, \.jpg or \.png/);
      assert.doesNotMatch(error.message, /jpeg/);
      return true;
    },
  );
});

test('a file that is not what it claims is refused', async () => {
  // The extension decides whether we accept it; the magic bytes decide
  // whether it is what it says. A .pdf that is really something else is not
  // stored, however it is named.
  await assert.rejects(
    () => store({ originalName: 'passport.pdf', buffer: Buffer.from('MZ not a pdf at all') }),
    (error) => /does not look like a valid PDF/.test(error.message),
  );
  await assert.rejects(
    () => store({ originalName: 'id.jpg', buffer: PNG }),
    (error) => /does not look like a valid JPG/.test(error.message),
  );
});

test('an empty upload, and one over the role’s limit, are refused', async () => {
  await assert.rejects(() => store({ buffer: Buffer.alloc(0) }), /No file/);
  // The limit is the role's (10 MB for Sales), not a constant in this module.
  const big = Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]);
  await assert.rejects(() => store({ buffer: big }), /larger than 10 MB/);
});

test('a role that collects nothing cannot store a document', async () => {
  await assert.rejects(() => store({ apiKey: 'india_intern' }), /does not collect documents/);
  await assert.rejects(() => store({ apiKey: 'future_role' }), /does not collect documents/);
});

// ── Path safety ─────────────────────────────────────────────────────────────

test('a key that escapes the root is refused, not read', async () => {
  for (const key of ['../secrets.env', '../../etc/passwd', `${ONBOARDING}/../../x`]) {
    assert.throws(() => resolveIdDocument(key), DocumentError, key);
  }
});

test('deleting is safe to call twice, and refuses an escaping key', async () => {
  const saved = await store();
  assert.equal(await deleteIdDocument(saved.key), true);
  assert.equal(await deleteIdDocument(saved.key), false, 'already gone, and no throw');
  assert.equal(await idDocumentExists(saved.key), false);
  // An escaping key throws rather than unlinking something outside the root.
  await assert.rejects(() => deleteIdDocument('../../anything'), DocumentError);
});

// ── What the candidate's page is told ───────────────────────────────────────

test('the limits come from the role, and say nothing about storage', () => {
  const limits = documentLimits('sa_sales');
  assert.deepEqual(Object.keys(limits), ['maxBytes', 'accept', 'kinds']);
  assert.equal(limits.maxBytes, 10 * 1024 * 1024);
  assert.deepEqual(limits.accept, ['.pdf', '.jpg', '.jpeg', '.png']);
  assert.deepEqual(limits.kinds, ['Passport', 'National ID card', 'Driving licence']);
  assert.equal(documentLimits('india_intern'), null);
});
