import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Which contract templates exist, and which roles may be sent one.
 *
 * Only Sales (South Africa) has a contract today (decided 3 Dec 2026). Every
 * other role's Send button is disabled with that reason given, which is
 * `contractTemplateForRole(role) === null`. Turning a role on later is one
 * entry here plus its .docx — no conditionals anywhere else.
 *
 * ── Version and hash ───────────────────────────────────────────────────────
 *
 * `version` is the human label recorded with each contract. The sha256 of the
 * file is the real identity: it is frozen into every contract at send, and
 * signing refuses if the template on disk no longer hashes to it, so nobody
 * ever signs wording other than the wording they were sent. When the wording
 * changes, change the file AND bump `version`.
 *
 * Files are read once per process and kept in memory (a few KB each). A
 * template only changes by deploy, and a deploy restarts the process, so the
 * cache can never serve stale bytes for longer than the old code is running.
 */

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'templates', 'contracts');

export const CONTRACT_TEMPLATES = Object.freeze({
  sales_sa: Object.freeze({
    key: 'sales_sa',
    label: 'Sales (South Africa)',
    file: 'sales_sa.docx',
    version: 'sales_sa@2026-12-03',
    // recruit_role values that may be sent this contract.
    roles: Object.freeze(['sa_sales']),
    // The image token the candidate's drawn signature replaces.
    signatureToken: '{J_CONTRACTOR_SIGNATURE_IMAGE}',
  }),
});

export const contractTemplate = (key) =>
  Object.hasOwn(CONTRACT_TEMPLATES, key) ? CONTRACT_TEMPLATES[key] : null;

export const contractTemplateForRole = (role) =>
  Object.values(CONTRACT_TEMPLATES).find((t) => t.roles.includes(role)) ?? null;

export const contractTemplateKeys = () => Object.keys(CONTRACT_TEMPLATES);

/** The reason shown on a disabled Send button. */
export const NO_TEMPLATE_REASON = 'Contracts are only set up for Sales (South Africa).';

const cache = new Map();

/**
 * The template's bytes and their sha256. Concurrent first calls share one
 * read; a failed read is not cached, so a missing file is retried next time.
 *
 * @returns {Promise<{ key: string, version: string, buffer: Buffer, sha256: string }>}
 */
export function loadContractTemplate(key) {
  const meta = contractTemplate(key);
  if (!meta) return Promise.reject(new Error(`unknown contract template: ${key}`));
  if (!cache.has(key)) {
    const pending = readFile(path.join(DIR, meta.file)).then(
      (buffer) => Object.freeze({
        key,
        version: meta.version,
        buffer,
        sha256: createHash('sha256').update(buffer).digest('hex'),
      }),
      (err) => {
        cache.delete(key);
        throw err;
      },
    );
    cache.set(key, pending);
  }
  return cache.get(key);
}
