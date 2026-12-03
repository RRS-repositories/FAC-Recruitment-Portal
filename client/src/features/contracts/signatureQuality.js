/**
 * Is what the candidate drew actually a signature?
 *
 * Ported from the CRM's components/IntakeForm/signature-quality.js, where it
 * was written after signatures arrived blank, as a dot, or too small to read.
 * It judges the DRAWING (the pad's stroke points), not the pixels, so it is
 * exact, free, and testable without a browser.
 *
 * Thresholds scale with the pad, because the same signature on a 320px phone
 * and a 900px desktop is the same signature. Deliberately forgiving: the job
 * is to catch a dot, a dash and an accidental tap, not to judge handwriting.
 *
 * The server runs its own presence check on the image as well. This one is
 * for the candidate: it tells them in the moment, before anything is sent.
 */

/** Below this, it is a tap rather than a mark -- in CSS pixels. */
const MIN_INK_LENGTH_PX = 60;
/** ...or this fraction of the pad's width, whichever is larger. */
const MIN_INK_LENGTH_FRACTION = 0.18;

/** A signature has to be wide -- a vertical dash is not a signature either. */
const MIN_WIDTH_PX = 40;
const MIN_WIDTH_FRACTION = 0.1;

/** The longest side of the bounding box, as a fraction of the pad. Catches a tight scribble. */
const MIN_SPAN_FRACTION = 0.12;

/** Total pen-down distance across every stroke, in CSS pixels. */
export function inkLength(strokes) {
  let total = 0;
  for (const stroke of strokes || []) {
    for (let i = 1; i < stroke.length; i += 1) {
      total += Math.hypot(stroke[i].x - stroke[i - 1].x, stroke[i].y - stroke[i - 1].y);
    }
  }
  return total;
}

/** The box the signature occupies, or null when nothing was drawn. */
export function boundingBox(strokes) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let seen = false;
  for (const stroke of strokes || []) {
    for (const p of stroke) {
      if (!Number.isFinite(p?.x) || !Number.isFinite(p?.y)) continue;
      seen = true;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!seen) return null;
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

/**
 * @param {{x:number,y:number}[][]} strokes  pen-down paths, in CSS pixels
 * @param {number} padWidth  the pad's CSS width, for scaling the thresholds
 * @returns {{ ok: boolean, reason: null|'empty'|'too-small', message: string|null }}
 *          `message` is shown to the candidate, so it says what to do.
 */
export function signatureQuality(strokes, padWidth) {
  const box = boundingBox(strokes);
  if (!box) return { ok: false, reason: 'empty', message: 'Please sign in the box.' };

  // A width this small is a measurement that has not happened yet. Fall back
  // to a sane one rather than letting every threshold collapse to zero.
  const width = Number.isFinite(padWidth) && padWidth > 50 ? padWidth : 320;

  const length = inkLength(strokes);
  const minLength = Math.max(MIN_INK_LENGTH_PX, width * MIN_INK_LENGTH_FRACTION);
  const minWidth = Math.max(MIN_WIDTH_PX, width * MIN_WIDTH_FRACTION);
  const span = Math.max(box.width, box.height);

  if (length < minLength || box.width < minWidth || span < width * MIN_SPAN_FRACTION) {
    return {
      ok: false,
      reason: 'too-small',
      message: 'That signature is too small to read. Please sign again, larger, using most of the box.',
    };
  }
  return { ok: true, reason: null, message: null };
}
