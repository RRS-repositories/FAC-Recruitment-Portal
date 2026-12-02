import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

import { onboardingFor } from './roles.js';

/**
 * The ID document a selected candidate uploads.
 *
 * Deliberately the same shape as lib/storage.js (storeCv / resolveCv /
 * deleteCv), because it is the same job with a different directory and a
 * different accepted-type list. Where that module hardcodes its limits, this
 * one reads them from the role's registry entry — so a role that accepts
 * something else is a registry change, not a change here.
 *
 * ── Where the files go ─────────────────────────────────────────────────────
 *
 * CANDIDATE_DOCS_DIR, which must be on the large disk and must NOT be under
 * the rclone-served root — every file in that tree is reachable from the
 * internet, and a passport scan is the last thing that should be. Same rule
 * as CVs, and it matters more here.
 *
 * Stored as plain files (decided 2 Dec), like CVs and voice notes: filesystem
 * permissions, 0640, outside the served root, removed by the retention sweep.
 * The bank details beside them in the database ARE encrypted; that asymmetry
 * is deliberate and recorded in onboardCrypto.js.
 *
 * ── The names ──────────────────────────────────────────────────────────────
 *
 * One directory per onboarding record, named by its UUID, and a fixed
 * filename inside it. A directory listing therefore reads as a list of
 * identifiers rather than a list of who was hired, and a crafted upload name
 * cannot influence the path at all.
 */

/** Everything any role may accept, with the signature that proves it. */
const TYPES = {
  '.pdf': { mime: 'application/pdf', bytes: [0x25, 0x50, 0x44, 0x46] }, // %PDF
  '.jpg': { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  '.jpeg': { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  '.png': { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] }, // .PNG
};

export const DOCS_ROOT = process.env.CANDIDATE_DOCS_DIR || path.resolve('var/docs');

export class DocumentError extends Error {}

const megabytes = (bytes) => String(Math.round((bytes / (1024 * 1024)) * 10) / 10);

/** The extension, only if this role accepts it. */
function extensionFor(apiKey, filename) {
  const config = onboardingFor(apiKey);
  if (!config) return null;
  const ext = path.extname(filename ?? '').toLowerCase();
  return ext in config.idDocument.accept ? ext : null;
}

/** Magic bytes, because an extension is a claim and not evidence. */
function looksLike(buffer, ext) {
  const signature = TYPES[ext];
  if (!signature) return false;
  return signature.bytes.every((byte, i) => buffer[i] === byte);
}

/** The accepted types, worded for a candidate: ".pdf, .jpg or .png". */
function acceptedList(apiKey) {
  const accept = Object.keys(onboardingFor(apiKey)?.idDocument.accept ?? {});
  // .jpeg and .jpg are the same thing to a person reading an error.
  const unique = [...new Set(accept.map((e) => (e === '.jpeg' ? '.jpg' : e)))];
  if (unique.length <= 1) return unique.join('');
  return `${unique.slice(0, -1).join(', ')} or ${unique.at(-1)}`;
}

/**
 * Validates and stores one ID document. Returns what to record on the row.
 *
 * Both checks matter, as they do for a CV: the extension decides whether we
 * accept it at all, and the magic bytes decide whether it is what it claims.
 * A `.pdf` that is really an executable is not stored.
 */
export async function storeIdDocument({ apiKey, onboardingId, originalName, buffer }) {
  const config = onboardingFor(apiKey);
  if (!config) throw new DocumentError('That role does not collect documents.');

  if (!buffer?.length) throw new DocumentError('No file was uploaded.');
  if (buffer.length > config.idDocument.maxBytes) {
    throw new DocumentError(`That file is larger than ${megabytes(config.idDocument.maxBytes)} MB.`);
  }

  const ext = extensionFor(apiKey, originalName);
  if (!ext) throw new DocumentError(`Please upload a ${acceptedList(apiKey)} file.`);
  if (!looksLike(buffer, ext)) {
    const kind = ext === '.jpeg' ? 'JPG' : ext.slice(1).toUpperCase();
    throw new DocumentError(`That file does not look like a valid ${kind}.`);
  }

  const id = onboardingId ?? randomUUID();
  const dir = path.join(DOCS_ROOT, id);
  await mkdir(dir, { recursive: true });

  // A fixed name, so a resubmission replaces the previous file rather than
  // leaving both on disk for the retention sweep to find separately.
  const key = path.join(id, `id${ext}`);
  await writeFile(path.join(DOCS_ROOT, key), buffer, { mode: 0o640 });

  return {
    key: key.split(path.sep).join('/'),
    bytes: buffer.length,
    contentType: TYPES[ext].mime,
    // Lets a later integrity check prove the file has not been swapped.
    sha256: createHash('sha256').update(buffer).digest('hex'),
  };
}

/** Resolves a stored key to a path, refusing anything that escapes the root. */
export function resolveIdDocument(key) {
  const full = path.resolve(DOCS_ROOT, key);
  const root = path.resolve(DOCS_ROOT);
  // `../` in a key would otherwise read any file the process can reach.
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new DocumentError('Invalid file reference.');
  }
  return full;
}

export async function idDocumentExists(key) {
  try {
    await stat(resolveIdDocument(key));
    return true;
  } catch {
    return false;
  }
}

/**
 * Used by the retention sweep, and when a resubmission replaces a file.
 *
 * Returns false for a file that is already gone — deleting twice is not an
 * error. But an escaping key THROWS, because '../../etc/passwd' is not a
 * missing file, it is someone trying something, and swallowing it would hide
 * that. The resolve is therefore outside the catch, deliberately.
 */
export async function deleteIdDocument(key) {
  const full = resolveIdDocument(key);
  try {
    await unlink(full);
    return true;
  } catch {
    return false;
  }
}

/** What the candidate's page is told about the upload. */
export function documentLimits(apiKey) {
  const config = onboardingFor(apiKey);
  if (!config) return null;
  return {
    maxBytes: config.idDocument.maxBytes,
    accept: Object.keys(config.idDocument.accept),
    kinds: config.idDocument.kinds,
  };
}
