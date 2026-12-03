import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';

/**
 * The drawn signature: accept it, check it is really there, hash it.
 *
 * ── What the CRM does, and what is kept ────────────────────────────────────
 *
 * The CRM's signing route accepts only `signatureImage`, a PNG data URL of
 * 100 B to 1 MB whose bytes start with the PNG signature — parseSignatureDataUrl
 * is that rule. Its presence gate (lib/signature-validator.js) then blocks a
 * signature that is BLANK or TINY and fails OPEN, loudly, when it cannot tell.
 * The thresholds below are its numbers.
 *
 * What is not ported is its contamination detector (canvas + tesseract OCR):
 * that exists for uploaded images that might be a photo of a whole page. A
 * contract signature here only ever comes from the portal's own drawing pad,
 * which cannot produce that, so the two native dependencies would buy
 * nothing. Decoding is done with zlib, which Node already has.
 *
 * Pure: buffers in, verdicts out. Bounded: dimensions and inflated size are
 * capped before any pixel is touched, so a hostile PNG cannot make this
 * allocate more than ~32 MB or loop for long.
 */

export class SignatureError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SignatureError';
    this.code = code;
  }
}

export const SIGNATURE_MIN_BYTES = 100;
export const SIGNATURE_MAX_BYTES = 1024 * 1024;
const PREFIX = 'data:image/png;base64,';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The CRM's presence thresholds.
const DARK_THRESHOLD = 160; // grayscale below this is ink
const ALPHA_BG = 16; // alpha below this is transparent background
const INK_BLANK = 0.0012; // ink ratio below this is a blank canvas
const TINY_MIN_W = 40;
const TINY_MIN_H = 20;
const TINY_MIN_AREA = 1200;
// A real signature spans some of the pad, not one dot (the pad's own client
// check is MIN_SPAN 0.12 of the width; the server is a little more lenient).
const MIN_SPAN = 0.1;

// Decoder bounds. The pad is at most ~2000×600 device pixels.
const MAX_SIDE = 4000;
const MAX_PIXELS = 8_000_000;

/**
 * `data:image/png;base64,...` → the PNG bytes, or a SignatureError.
 * @returns {{ png: Buffer, sha256: string }}
 */
export function parseSignatureDataUrl(value) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) {
    throw new SignatureError('not_png_data_url', 'the signature must be a PNG image');
  }
  const b64 = value.slice(PREFIX.length);
  // base64 is 4/3 of the bytes; refuse an oversized string before decoding it.
  if (b64.length > Math.ceil((SIGNATURE_MAX_BYTES * 4) / 3) + 4) {
    throw new SignatureError('too_large', 'the signature image is too large');
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
    throw new SignatureError('not_png_data_url', 'the signature is not valid base64');
  }
  const png = Buffer.from(b64, 'base64');
  if (png.length < SIGNATURE_MIN_BYTES) throw new SignatureError('too_small', 'the signature image is empty');
  if (png.length > SIGNATURE_MAX_BYTES) throw new SignatureError('too_large', 'the signature image is too large');
  if (!png.subarray(0, 8).equals(PNG_MAGIC)) throw new SignatureError('not_png', 'the signature must be a PNG image');
  return { png, sha256: createHash('sha256').update(png).digest('hex') };
}

/** Bytes per pixel for the 8-bit colour types the pad can produce. */
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

/**
 * Decode an 8-bit, non-interlaced greyscale/RGB(A) PNG into RGBA-ish access.
 * Anything else returns { unsupported: reason } — the gate then fails open.
 */
export function decodePng(png) {
  let offset = 8;
  let header = null;
  const idat = [];
  while (offset + 8 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('latin1', offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > png.length) return { unsupported: 'truncated' };
    if (type === 'IHDR') {
      header = {
        width: png.readUInt32BE(start),
        height: png.readUInt32BE(start + 4),
        depth: png[start + 8],
        colour: png[start + 9],
        interlace: png[start + 12],
      };
    } else if (type === 'IDAT') {
      idat.push(png.subarray(start, end));
    } else if (type === 'IEND') {
      break;
    }
    offset = end + 4; // skip CRC
  }
  if (!header) return { unsupported: 'no_header' };
  const { width, height, depth, colour, interlace } = header;
  const channels = CHANNELS[colour];
  if (depth !== 8 || !channels || interlace !== 0) return { unsupported: `format_${colour}_${depth}_${interlace}` };
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    return { unsupported: 'dimensions', width, height };
  }

  const stride = width * channels;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height });
  } catch {
    return { unsupported: 'inflate_failed' };
  }
  if (raw.length !== (stride + 1) * height) return { unsupported: 'short_data' };

  // Undo the per-row filters in place, into a fresh buffer.
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[row + x - channels] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = x >= channels && y > 0 ? out[prev + x - channels] : 0;
      let v = raw[src + x];
      switch (filter) {
        case 0: break;
        case 1: v += a; break;
        case 2: v += b; break;
        case 3: v += (a + b) >> 1; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default: return { unsupported: `filter_${filter}` };
      }
      out[row + x] = v & 0xff;
    }
  }
  return { width, height, channels, pixels: out };
}

/**
 * Is there a signature in this PNG?
 *
 * Same contract as the CRM's classifySignaturePresence:
 *   usable:false               PROVEN absent (blank, tiny) — refuse to sign
 *   usable:true                ink found
 *   usable:true, undetermined  could not tell — allow, and the caller records
 *                              the reason in the evidence so it is never silent
 *
 * @returns {{ usable: boolean, undetermined: boolean, reason: string, signals: object }}
 */
export function signaturePresence(png) {
  const open = (reason, signals = {}) => ({ usable: true, undetermined: true, reason, signals });
  try {
    const size = png.length >= 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : null;
    if (size && (size.width < TINY_MIN_W || size.height < TINY_MIN_H || size.width * size.height < TINY_MIN_AREA)) {
      return { usable: false, undetermined: false, reason: 'tiny', signals: size };
    }

    const img = decodePng(png);
    if (img.unsupported) return open(`undecodable:${img.unsupported}`);
    const { width, height, channels, pixels } = img;
    const hasAlpha = channels === 2 || channels === 4;
    const alphaAt = channels - 1;

    // Pass 1: is the background transparent? A pad that exports a transparent
    // canvas makes every opaque pixel ink, whatever its colour -- which is
    // what keeps light ink from a dark-mode phone from reading as blank.
    let transparent = 0;
    if (hasAlpha) {
      for (let i = alphaAt; i < pixels.length; i += channels) if (pixels[i] < ALPHA_BG) transparent += 1;
    }
    const total = width * height;
    const transparentCanvas = transparent > total / 2;

    // Pass 2: count ink and find its horizontal extent.
    let ink = 0;
    let minX = width;
    let maxX = -1;
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i += channels) {
        if (hasAlpha && pixels[i + alphaAt] < ALPHA_BG) continue;
        let dark;
        if (transparentCanvas) {
          dark = true;
        } else {
          const gray = channels >= 3 ? (pixels[i] * 299 + pixels[i + 1] * 587 + pixels[i + 2] * 114) / 1000 : pixels[i];
          dark = gray < DARK_THRESHOLD;
        }
        if (!dark) continue;
        ink += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }

    const inkRatio = ink / total;
    const span = maxX >= minX ? (maxX - minX + 1) / width : 0;
    const signals = { width, height, inkRatio: Number(inkRatio.toFixed(5)), span: Number(span.toFixed(3)), transparentCanvas };
    if (inkRatio < INK_BLANK) return { usable: false, undetermined: false, reason: 'blank', signals };
    if (span < MIN_SPAN) return { usable: false, undetermined: false, reason: 'too_small', signals };
    return { usable: true, undetermined: false, reason: 'ink_present', signals };
  } catch {
    // A detector bug must never be what stops a signature -- but it is
    // recorded, by the caller, in the evidence row.
    return open('detector_error');
  }
}

/** What the candidate is told when the gate refuses. */
export const PRESENCE_MESSAGES = Object.freeze({
  blank: 'We could not see a signature. Please sign in the box.',
  tiny: 'The signature image is too small. Please sign again.',
  too_small: 'Your signature is very small. Please sign across more of the box.',
});
