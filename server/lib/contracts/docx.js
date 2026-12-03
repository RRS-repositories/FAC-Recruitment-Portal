import PizZip from 'pizzip';

import { BLANK_LINE } from './fields.js';

/**
 * Turn the contract template into this contract's .docx, in ONE pass over
 * the zip: the drawn signature goes in as a picture, every {{FIELD}} is
 * replaced, and the result is checked for anything left unfilled.
 *
 * ── Why this and not docxtemplater ─────────────────────────────────────────
 *
 * The CRM merges text with docxtemplater. Here the merge is a literal
 * replacement, exactly what generate_contracts.py does, for two reasons:
 * the same algorithm on both sides is what makes the parity test meaningful,
 * and the template was built with every placeholder whole inside one run, so
 * there is nothing for a template engine to do. A single-pass regex also
 * means a value can never be re-read as a placeholder: a candidate called
 * "{{FEE}}" stays a candidate called "{{FEE}}".
 *
 * The signature picture is the CRM's method (lib/acceptance-signature.js):
 * the PNG goes INTO the document before conversion, so the PDF that comes
 * out is one rendering, not a picture stamped onto a finished file.
 *
 * Pure apart from CPU: buffers in, buffer out.
 */

export class ContractDocxError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ContractDocxError';
  }
}

/** Parts the placeholders may appear in: the body and the document title. */
const MERGED_PARTS = ['word/document.xml', 'docProps/core.xml'];

const EMU_PER_PX = 9525; // 96 dpi
const MAX_WIDTH_EMU = 2_011_680; // ~2.2in, the CRM's display cap
const MAX_HEIGHT_EMU = 731_520; // ~0.8in, so a tall scribble cannot push the page

const escapeXml = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Width and height from a PNG's IHDR, or null if it is not a PNG. */
export function pngSize(buf) {
  if (!buf || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function fitEmu({ width, height }) {
  let cx = width * EMU_PER_PX;
  let cy = height * EMU_PER_PX;
  const scale = Math.min(1, MAX_WIDTH_EMU / cx, MAX_HEIGHT_EMU / cy);
  cx = Math.max(1, Math.round(cx * scale));
  cy = Math.max(1, Math.round(cy * scale));
  return { cx, cy };
}

function drawingXml(rId, cx, cy, docPrId) {
  // Namespaces declared locally, so nothing depends on the root declaring them.
  return (
    '<w:drawing>' +
    '<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0">' +
    `<wp:extent cx="${cx}" cy="${cy}"/>` +
    '<wp:effectExtent l="0" t="0" r="0" b="0"/>' +
    `<wp:docPr id="${docPrId}" name="Contractor signature"/>` +
    '<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
    '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
    '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    `<pic:nvPicPr><pic:cNvPr id="${docPrId}" name="Contractor signature"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
    '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>'
  );
}

/** Adds the PNG to the package and returns the relationship id that points at it. */
function addImage(zip, png) {
  let media = 'contractor_signature.png';
  for (let n = 2; zip.file(`word/media/${media}`); n += 1) media = `contractor_signature_${n}.png`;
  zip.file(`word/media/${media}`, png);

  const relsPath = 'word/_rels/document.xml.rels';
  let rels = zip.file(relsPath)?.asText()
    ?? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  const used = [...rels.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
  const rId = `rId${(used.length ? Math.max(...used) : 0) + 1}`;
  rels = rels.replace(
    '</Relationships>',
    `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${media}"/></Relationships>`,
  );
  zip.file(relsPath, rels);

  const ctPath = '[Content_Types].xml';
  const ct = zip.file(ctPath).asText();
  if (!/Extension="png"/i.test(ct)) {
    zip.file(ctPath, ct.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>'));
  }
  return rId;
}

/**
 * @param {object} args
 * @param {Buffer} args.template           the template .docx
 * @param {string} args.signatureToken     e.g. '{J_CONTRACTOR_SIGNATURE_IMAGE}'
 * @param {Record<string,string>} args.placeholders  from buildPlaceholders()
 * @param {Buffer|null} [args.signaturePng]  null → the signature line stays a blank rule
 * @returns {Buffer}
 */
export function mergeContractDocx({ template, signatureToken, placeholders, signaturePng = null }) {
  let zip;
  try {
    zip = new PizZip(template);
  } catch {
    throw new ContractDocxError('the contract template is not a readable .docx');
  }

  const body = zip.file('word/document.xml')?.asText();
  if (!body) throw new ContractDocxError('the contract template has no document body');
  const tokenCount = body.split(signatureToken).length - 1;
  if (tokenCount !== 1) {
    throw new ContractDocxError(`the contract template must contain ${signatureToken} exactly once (found ${tokenCount})`);
  }

  let signatureXml = escapeXml(BLANK_LINE);
  if (signaturePng) {
    const size = pngSize(signaturePng);
    if (!size || !size.width || !size.height) throw new ContractDocxError('the signature is not a PNG');
    const rId = addImage(zip, signaturePng);
    const { cx, cy } = fitEmu(size);
    // Close the run the token sits in, emit the picture as its own run, and
    // reopen an empty text run so the surrounding </w:t></w:r> still balance.
    signatureXml = `</w:t></w:r><w:r>${drawingXml(rId, cx, cy, 9001)}</w:r><w:r><w:t xml:space="preserve">`;
  }

  const placeholderRe = /\{\{([A-Z_]+)\}\}/g;
  for (const part of MERGED_PARTS) {
    const file = zip.file(part);
    if (!file) throw new ContractDocxError(`the contract template is missing ${part}`);
    let xml = file.asText();
    if (part === 'word/document.xml') xml = xml.replace(new RegExp(escapeRegExp(signatureToken)), () => signatureXml);
    // Checked BEFORE values go in, so only the template itself can trip it --
    // a value that happens to contain "{J_X}" is text, not residue.
    if (/\{J_[A-Z0-9_]*\}/.test(xml)) throw new ContractDocxError(`${part}: an image placeholder was left unfilled`);

    const missing = new Set();
    xml = xml.replace(placeholderRe, (whole, key) => {
      if (!Object.hasOwn(placeholders, key)) {
        missing.add(key);
        return whole;
      }
      return escapeXml(placeholders[key]);
    });
    if (missing.size) throw new ContractDocxError(`${part}: no value for ${[...missing].sort().join(', ')}`);
    zip.file(part, xml);
  }

  return zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}
