// PNG encoder and decoder in plain JS (no canvas), so images can be written and read losslessly in
// the browser and under Node alike. Deflate is done by the platform's Compression Streams API.
//
// Indexed images are written as palette PNGs, which keep the exact palette index of every pixel:
// re-importing the file gives back the same indices, not just the same colours.

import { crc32 } from '../core/zip.js';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function pipeThrough(bytes, stream) {
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

/** zlib (RFC 1950) compress / decompress, as PNG's IDAT requires. */
const zlibCompress = (bytes) => pipeThrough(bytes, new CompressionStream('deflate'));
const zlibDecompress = (bytes) => pipeThrough(bytes, new DecompressionStream('deflate'));

/**
 * Normalizes palette entries given as [r,g,b], {r,g,b}, or 0xAABBGGRR words.
 * @returns {Array<[number, number, number]>}
 */
export function normalizePalette(palette) {
  const out = [];
  for (const c of palette) {
    if (typeof c === 'number') out.push([c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff]);
    else if (Array.isArray(c)) out.push([c[0] & 0xff, c[1] & 0xff, c[2] & 0xff]);
    else out.push([c.r & 0xff, c.g & 0xff, c.b & 0xff]);
  }
  return out;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width, height, bitDepth, colorType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = bitDepth;
  data[9] = colorType;
  // compression 0, filter 0, interlace 0
  return chunk('IHDR', data);
}

function textChunk(keyword, text) {
  const bytes = new Uint8Array(keyword.length + 1 + text.length);
  for (let i = 0; i < keyword.length; i++) bytes[i] = keyword.charCodeAt(i) & 0xff;
  for (let i = 0; i < text.length; i++) bytes[keyword.length + 1 + i] = text.charCodeAt(i) & 0xff;
  return chunk('tEXt', bytes);
}

/** pHYs chunk: pixels per metre. A Sierra pixel is 1.2 times taller than it is wide. */
function physChunk(pixelAspect) {
  const data = new Uint8Array(9);
  const view = new DataView(data.buffer);
  const x = 3780; // 96 dpi
  view.setUint32(0, x);
  view.setUint32(4, Math.round(x / pixelAspect));
  data[8] = 1;
  return chunk('pHYs', data);
}

function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/**
 * Writes a palette-indexed (colour type 3) PNG. Lossless, and keeps every pixel's palette index.
 * @param {{width:number, height:number, pixels:Uint8Array, palette:Array, transparentIndex?:number,
 *          pixelAspect?:number, text?:Record<string,string>}} image
 *   `pixels` are indices into `palette` (top-down, row-major); `palette` has up to 256 entries.
 *   `pixelAspect` > 1 records non-square pixels (height/width) in a pHYs chunk.
 * @returns {Promise<Uint8Array>}
 */
export async function encodeIndexedPNG({ width, height, pixels, palette, transparentIndex = -1, pixelAspect = 1, text = {} }) {
  if (pixels.length < width * height) throw new Error('Pixel buffer is smaller than width × height');
  let colors = normalizePalette(palette);
  let max = 0;
  for (let i = 0; i < width * height; i++) if (pixels[i] > max) max = pixels[i];
  if (max >= 256) throw new Error('Indexed PNGs can only hold 256 colours');
  // The palette must cover every index used; pad with black.
  while (colors.length <= max) colors.push([0, 0, 0]);
  colors = colors.slice(0, 256);
  const plte = new Uint8Array(colors.length * 3);
  colors.forEach(([r, g, b], i) => { plte[i * 3] = r; plte[i * 3 + 1] = g; plte[i * 3 + 2] = b; });

  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter: none (palette data compresses well unfiltered)
    raw.set(pixels.subarray(y * width, y * width + width), y * (width + 1) + 1);
  }
  const parts = [Uint8Array.from(SIGNATURE), ihdr(width, height, 8, 3)];
  if (pixelAspect !== 1) parts.push(physChunk(pixelAspect));
  parts.push(chunk('PLTE', plte));
  if (transparentIndex >= 0 && transparentIndex < colors.length) {
    const trns = new Uint8Array(transparentIndex + 1).fill(255);
    trns[transparentIndex] = 0;
    parts.push(chunk('tRNS', trns));
  }
  for (const [k, v] of Object.entries(text)) parts.push(textChunk(k, v));
  parts.push(chunk('IDAT', await zlibCompress(raw)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

/**
 * Writes a truecolour RGBA (colour type 6) PNG.
 * @param {{width:number, height:number, data:Uint8Array|Uint8ClampedArray, pixelAspect?:number, text?:Record<string,string>}} image
 * @returns {Promise<Uint8Array>}
 */
export async function encodeRGBAPNG({ width, height, data, pixelAspect = 1, text = {} }) {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    // Sub filter: cheap and helps compression of flat areas.
    const o = y * (stride + 1);
    raw[o] = 1;
    const row = y * stride;
    for (let x = 0; x < stride; x++) raw[o + 1 + x] = (data[row + x] - (x >= 4 ? data[row + x - 4] : 0)) & 0xff;
  }
  const parts = [Uint8Array.from(SIGNATURE), ihdr(width, height, 8, 6)];
  if (pixelAspect !== 1) parts.push(physChunk(pixelAspect));
  for (const [k, v] of Object.entries(text)) parts.push(textChunk(k, v));
  parts.push(chunk('IDAT', await zlibCompress(raw)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilter(data, offset, width, height, bpp, rowBytes) {
  const out = new Uint8Array(rowBytes * height);
  let p = offset;
  for (let y = 0; y < height; y++) {
    const type = data[p++];
    const row = y * rowBytes;
    const prev = row - rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const raw = data[p++];
      const a = x >= bpp ? out[row + x - bpp] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = x >= bpp && y > 0 ? out[prev + x - bpp] : 0;
      let v;
      switch (type) {
        case 0: v = raw; break;
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: v = raw + paeth(a, b, c); break;
        default: throw new Error(`Corrupt PNG: unknown filter type ${type}`);
      }
      out[row + x] = v & 0xff;
    }
  }
  return { rows: out, end: p };
}

/**
 * Decodes any standard PNG (all colour types and bit depths, interlaced or not).
 * @returns {Promise<{width:number, height:number, data:Uint8Array, palette?:Array<[number,number,number,number]>, indices?:Uint8Array}>}
 *   `data` is RGBA (8 bits per channel). For palette images, `indices` and `palette` (RGBA entries) are also given.
 *   `text` holds the tEXt chunks (keyword -> Latin-1 text); it is only present when the file has some.
 */
export async function decodePNG(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('Not a PNG file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  let text = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const length = view.getUint32(pos);
    const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
    const data = bytes.subarray(pos + 8, pos + 8 + length);
    pos += 12 + length;
    if (type === 'IHDR') {
      width = view.getUint32(pos - length - 4);
      height = view.getUint32(pos - length);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = [];
      for (let i = 0; i + 2 < data.length; i += 3) palette.push([data[i], data[i + 1], data[i + 2], 255]);
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'tEXt') {
      const zero = data.indexOf(0);
      if (zero > 0) {
        text ??= {};
        text[String.fromCharCode(...data.subarray(0, zero))] = Array.from(data.subarray(zero + 1), (b) => String.fromCharCode(b)).join('');
      }
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
  }
  if (!width || !height) throw new Error('Corrupt PNG: missing header');
  if (colorType === 3 && !palette) throw new Error('Corrupt PNG: missing palette');
  if (palette && trns && colorType === 3) for (let i = 0; i < trns.length && i < palette.length; i++) palette[i][3] = trns[i];

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`Unsupported PNG colour type ${colorType}`);
  const bitsPerPixel = channels * bitDepth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const inflated = await zlibDecompress(concat(idat));

  const data = new Uint8Array(width * height * 4);
  const indices = colorType === 3 ? new Uint8Array(width * height) : null;
  const maxValue = (1 << bitDepth) - 1;
  const trnsGray = trns && colorType === 0 ? (trns[0] << 8) | trns[1] : -1;
  const trnsRGB = trns && colorType === 2 ? [(trns[0] << 8) | trns[1], (trns[2] << 8) | trns[3], (trns[4] << 8) | trns[5]] : null;

  const sample = (rows, rowStart, index) => {
    // Reads sample number `index` within a row, at the image's bit depth.
    if (bitDepth === 8) return rows[rowStart + index];
    if (bitDepth === 16) return (rows[rowStart + index * 2] << 8) | rows[rowStart + index * 2 + 1];
    const bit = index * bitDepth;
    return (rows[rowStart + (bit >> 3)] >> (8 - bitDepth - (bit & 7))) & maxValue;
  };
  const to8 = (v) => (bitDepth === 16 ? v >> 8 : bitDepth === 8 ? v : Math.round((v * 255) / maxValue));

  const writePass = (rows, passWidth, passHeight, rowBytes, x0, y0, dx, dy) => {
    for (let py = 0; py < passHeight; py++) {
      const rowStart = py * rowBytes;
      for (let px = 0; px < passWidth; px++) {
        const x = x0 + px * dx;
        const y = y0 + py * dy;
        const o = (y * width + x) * 4;
        const s = px * channels;
        if (colorType === 3) {
          const idx = sample(rows, rowStart, s);
          indices[y * width + x] = idx;
          const c = palette[idx] ?? [0, 0, 0, 255];
          data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = c[3];
        } else if (colorType === 0 || colorType === 4) {
          const raw = sample(rows, rowStart, s);
          const g = to8(raw);
          data[o] = g; data[o + 1] = g; data[o + 2] = g;
          data[o + 3] = colorType === 4 ? to8(sample(rows, rowStart, s + 1)) : raw === trnsGray ? 0 : 255;
        } else {
          const r = sample(rows, rowStart, s);
          const g = sample(rows, rowStart, s + 1);
          const b = sample(rows, rowStart, s + 2);
          data[o] = to8(r); data[o + 1] = to8(g); data[o + 2] = to8(b);
          data[o + 3] = colorType === 6 ? to8(sample(rows, rowStart, s + 3))
            : trnsRGB && r === trnsRGB[0] && g === trnsRGB[1] && b === trnsRGB[2] ? 0 : 255;
        }
      }
    }
  };

  if (!interlace) {
    const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
    const { rows } = unfilter(inflated, 0, width, height, bpp, rowBytes);
    writePass(rows, width, height, rowBytes, 0, 0, 1, 1);
  } else {
    let offset = 0;
    for (const [x0, y0, dx, dy] of ADAM7) {
      const passWidth = Math.ceil((width - x0) / dx);
      const passHeight = Math.ceil((height - y0) / dy);
      if (passWidth <= 0 || passHeight <= 0) continue;
      const rowBytes = Math.ceil((passWidth * bitsPerPixel) / 8);
      const { rows, end } = unfilter(inflated, offset, passWidth, passHeight, bpp, rowBytes);
      offset = end;
      writePass(rows, passWidth, passHeight, rowBytes, x0, y0, dx, dy);
    }
  }
  const result = indices ? { width, height, data, palette, indices } : { width, height, data };
  if (text) result.text = text;
  return result;
}

export function isPNG(bytes) {
  return bytes.length >= 8 && SIGNATURE.every((b, i) => bytes[i] === b);
}
