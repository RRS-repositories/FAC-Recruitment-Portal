import { createHash } from 'node:crypto';

import { convertToPdf } from './converter.js';
import { mergeContractDocx } from './docx.js';
import { buildPlaceholders } from './fields.js';
import { contractTemplate, loadContractTemplate } from './templates.js';

/**
 * One contract, as a PDF: template → merged DOCX → converter → PDF.
 *
 * Used three ways, always through here so they cannot drift apart:
 *   preview   fields, no signature, nothing stored
 *   send      fields, no signature → unsigned.pdf
 *   sign      the FROZEN fields + the drawn signature → signed.pdf
 *
 * The wording gate lives here too. Pass the template hash frozen at send and
 * rendering refuses if the template has changed since, so a signature can
 * only ever be put on the wording that was sent.
 */

export class TemplateChangedError extends Error {
  constructor(key) {
    super(`the ${key} contract wording has changed since this contract was sent`);
    this.name = 'TemplateChangedError';
    this.reason = 'template_changed';
  }
}

/**
 * @param {object} args
 * @param {string} args.templateKey
 * @param {Record<string, string|number>} args.fields   already normalised
 * @param {string} args.companySignedDate               YYYY-MM-DD (the send date)
 * @param {string|null} [args.contractorSignedDate]     YYYY-MM-DD (the signing date)
 * @param {Buffer|null} [args.signaturePng]
 * @param {string|null} [args.expectedTemplateSha256]   the hash frozen at send
 * @param {string} [args.fileName]                      for the converter's logs only; no names
 * @param {Function} [args.convert]                     override, for tests
 * @returns {Promise<{ pdf: Buffer, pdfSha256: string, templateVersion: string, templateSha256: string }>}
 */
export async function renderContractPdf({
  templateKey,
  fields,
  companySignedDate,
  contractorSignedDate = null,
  signaturePng = null,
  expectedTemplateSha256 = null,
  fileName = 'contract.docx',
  convert,
}) {
  const meta = contractTemplate(templateKey);
  if (!meta) throw new Error(`unknown contract template: ${templateKey}`);
  const template = await loadContractTemplate(templateKey);
  if (expectedTemplateSha256 && template.sha256 !== expectedTemplateSha256) throw new TemplateChangedError(templateKey);

  const docx = mergeContractDocx({
    template: template.buffer,
    signatureToken: meta.signatureToken,
    placeholders: buildPlaceholders(fields, { companySignedDate, contractorSignedDate }),
    signaturePng,
  });
  const pdf = await convertToPdf(docx, fileName, convert ? { convert } : undefined);
  return {
    pdf,
    pdfSha256: createHash('sha256').update(pdf).digest('hex'),
    templateVersion: template.version,
    templateSha256: template.sha256,
  };
}
