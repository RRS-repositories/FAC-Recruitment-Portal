/**
 * DOCX → PDF, supplied by whoever hosts the portal.
 *
 * The CRM already runs OnlyOffice and has convertDocxToPdf(buffer, fileName)
 * (lib/oo-converter.js). When it mounts the portal it hands that function in,
 * so OnlyOffice's secret stays in one place and there is no second client to
 * maintain. The portal never imports CRM code.
 *
 * With no converter registered, contract PDFs cannot be made: Send is
 * disabled and Settings says why (converterProblem). Degrade loudly.
 *
 * Tests and local development register a stub.
 */

let converter = null;

/** @param {((docx: Buffer, fileName: string) => Promise<Buffer>) | null} fn */
export function setContractConverter(fn) {
  if (fn !== null && typeof fn !== 'function') throw new TypeError('the contract converter must be a function');
  converter = fn;
}

export const contractConverter = () => converter;

export const converterProblem = () => (converter ? null : 'converter_unavailable');

export const CONVERT_TIMEOUT_MS = 90_000;

export class ContractConvertError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'ContractConvertError';
    this.reason = reason;
  }
}

/**
 * Convert with a deadline, and check what comes back really is a PDF. A
 * converter that hangs must not hold a request open indefinitely, and one
 * that returns an error page must not be stored as a contract.
 */
export async function convertToPdf(docx, fileName, { convert = converter, timeoutMs = CONVERT_TIMEOUT_MS } = {}) {
  if (!convert) throw new ContractConvertError('converter_unavailable', 'contract PDFs need the document converter, which is not configured');
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new ContractConvertError('converter_timeout', `the document converter did not answer within ${timeoutMs / 1000}s`)),
      timeoutMs,
    );
  });
  let pdf;
  try {
    pdf = await Promise.race([Promise.resolve().then(() => convert(docx, fileName)), deadline]);
  } catch (err) {
    if (err instanceof ContractConvertError) throw err;
    throw new ContractConvertError('converter_failed', `the document converter failed: ${err?.message ?? err}`);
  } finally {
    clearTimeout(timer);
  }
  const buf = Buffer.isBuffer(pdf) ? pdf : pdf instanceof Uint8Array ? Buffer.from(pdf) : null;
  if (!buf || buf.length < 8 || buf.toString('latin1', 0, 5) !== '%PDF-') {
    throw new ContractConvertError('converter_bad_output', 'the document converter did not return a PDF');
  }
  return buf;
}
