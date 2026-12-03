import { deflateSync } from 'node:zlib';

/**
 * A minimal PNG encoder for tests: RGBA, 8-bit, filter 0 (or a chosen
 * filter, to exercise the decoder's unfiltering). Not used at runtime.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/**
 * @param {number} width
 * @param {number} height
 * @param {(x:number, y:number) => [number, number, number, number]} pixel  RGBA
 * @param {{ filter?: 0|1|2|3|4 }} [opts]  filter applied to every row (Sub/Up/Avg/Paeth)
 */
export function encodePng(width, height, pixel, { filter = 0 } = {}) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const plain = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) plain.set(pixel(x, y), y * stride + x * 4);
  }
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const v = plain[y * stride + i];
      const a = i >= 4 ? plain[y * stride + i - 4] : 0;
      const b = y > 0 ? plain[(y - 1) * stride + i] : 0;
      const c = i >= 4 && y > 0 ? plain[(y - 1) * stride + i - 4] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      raw[y * (stride + 1) + 1 + i] = (v - pred) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const CLEAR = [0, 0, 0, 0];
const INK = [20, 20, 40, 255];

/** A pad-shaped PNG with a wavy stroke across `span` of the width. */
export function signaturePng({ width = 600, height = 180, span = 0.6, ink = INK, background = CLEAR, filter = 0 } = {}) {
  const x0 = Math.round(width * 0.1);
  const x1 = x0 + Math.round(width * span);
  return encodePng(width, height, (x, y) => {
    if (x < x0 || x > x1) return background;
    const centre = height / 2 + Math.sin(x / 12) * (height / 5);
    return Math.abs(y - centre) <= 2 ? ink : background;
  }, { filter });
}

export const blankPng = (width = 600, height = 180, background = CLEAR) => encodePng(width, height, () => background);

export const dataUrl = (png) => `data:image/png;base64,${png.toString('base64')}`;
