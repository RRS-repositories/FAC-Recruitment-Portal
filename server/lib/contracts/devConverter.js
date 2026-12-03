import PizZip from 'pizzip';

/**
 * A DEVELOPMENT-ONLY stand-in for the document converter.
 *
 * Production converts with the CRM's OnlyOffice, which a developer's machine
 * does not have. Without some converter the Contracts screen can only say
 * "PDFs are unavailable", and the flow cannot be tried at all. This turns the
 * merged .docx into a plain PDF of its TEXT -- every merged value is real,
 * the layout is not -- and stamps every page DEVELOPMENT PREVIEW so it can
 * never be mistaken for a contract.
 *
 * Switched on only by CONTRACT_DEV_PREVIEW=1 in the standalone server, and
 * refuses to exist when NODE_ENV is production. The CRM never loads it.
 *
 * Deliberately tiny: Helvetica, WinAnsi, one column, wrapped by character
 * count. The signature picture is shown as a marker line, not drawn.
 */

export function devPreviewAllowed(env = process.env) {
  return env.CONTRACT_DEV_PREVIEW === '1' && env.NODE_ENV !== 'production';
}

const PAGE_W = 595; // A4 in points
const PAGE_H = 842;
const MARGIN = 56;
const SIZE = 10;
const LEADING = 14;
const WRAP = 98; // characters per line at 10pt Helvetica, roughly
const LINES_PER_PAGE = Math.floor((PAGE_H - MARGIN * 2 - 30) / LEADING);

/** The document's paragraphs as plain text, with the signature picture marked. */
function paragraphs(docx) {
  const xml = new PizZip(docx).file('word/document.xml').asText();
  return xml
    .replace(/<w:drawing>[\s\S]*?<\/w:drawing>/g, '[ drawn signature ]')
    .replace(/<w:tab\/>/g, ' ')
    .split(/<\/w:p>/)
    .map((p) => p.replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
      .trim());
}

/** PDF base-14 fonts speak WinAnsi; map the punctuation the contract uses. */
const toWinAnsi = (s) =>
  s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
    .replace(/…/g, '...').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

const escapePdf = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

function wrap(text) {
  if (!text) return [''];
  const out = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if ((line + ' ' + word).trim().length > WRAP) {
      out.push(line);
      line = word;
    } else {
      line = (line ? `${line} ` : '') + word;
    }
  }
  out.push(line);
  return out;
}

/** @param {Buffer} docx @returns {Promise<Buffer>} */
export async function devPreviewConvert(docx) {
  if (process.env.NODE_ENV === 'production') throw new Error('the development preview converter is disabled in production');
  const lines = paragraphs(docx).flatMap((p) => [...wrap(toWinAnsi(p)), '']);
  const pages = [];
  for (let i = 0; i < lines.length; i += LINES_PER_PAGE) pages.push(lines.slice(i, i + LINES_PER_PAGE));

  const objects = [];
  const add = (body) => objects.push(body) && objects.length;
  const catalog = add(null);
  const pagesObj = add(null);
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const bold = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids = [];
  pages.forEach((pageLines, index) => {
    let y = PAGE_H - MARGIN;
    const ops = [
      'BT', `/F2 9 Tf 1 0 0 rg ${MARGIN} ${PAGE_H - 30} Td`,
      `(${escapePdf(`DEVELOPMENT PREVIEW - not the real layout - page ${index + 1} of ${pages.length}`)}) Tj`, 'ET',
      'BT', `/F1 ${SIZE} Tf 0 0 0 rg`,
    ];
    ops.push(`${MARGIN} ${y} Td`);
    for (const l of pageLines) {
      ops.push(`(${escapePdf(l)}) Tj`, `0 -${LEADING} Td`);
      y -= LEADING;
    }
    ops.push('ET');
    const stream = ops.join('\n');
    const content = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 ${font} 0 R /F2 ${bold} 0 R >> >> /Contents ${content} 0 R >>`));
  });
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
