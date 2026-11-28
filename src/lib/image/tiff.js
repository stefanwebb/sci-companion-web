// Baseline TIFF encoder and decoder in plain JS (no canvas; works in browsers and Node).
//
// Writing: palette-colour (Photometric 3) TIFFs for indexed images, which keep every pixel's exact
// palette index, and RGB/RGBA TIFFs for truecolour images. Compression is PackBits (lossless,
// part of baseline TIFF) or none.
// Reading: strip-based TIFFs with 1–8 bit palette or greyscale, or 8-bit RGB/RGBA, uncompressed,
// PackBits or LZW (with or without the horizontal predictor), either byte order.

import { normalizePalette } from './png.js';

const Type = { BYTE: 1, ASCII: 2, SHORT: 3, LONG: 4, RATIONAL: 5 };
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

export const TiffCompression = Object.freeze({ None: 1, LZW: 5, PackBits: 32773 });

/** PackBits run-length encoding of one row (rows are encoded separately, as the spec recommends). */
function packBitsRow(src, start, end, out) {
  let i = start;
  while (i < end) {
    // A run of 3+ identical bytes is worth a repeat packet.
    let run = 1;
    while (i + run < end && run < 128 && src[i + run] === src[i]) run++;
    if (run >= 3) {
      out.push(257 - run, src[i]);
      i += run;
      continue;
    }
    // Otherwise collect literals until the next run of 3 (or 128 bytes).
    const litStart = i;
    while (i < end && i - litStart < 128) {
      if (i + 2 < end && src[i] === src[i + 1] && src[i] === src[i + 2]) break;
      i++;
    }
    out.push(i - litStart - 1);
    for (let j = litStart; j < i; j++) out.push(src[j]);
  }
}

function packBits(data, rowBytes, rows) {
  const out = [];
  for (let y = 0; y < rows; y++) packBitsRow(data, y * rowBytes, (y + 1) * rowBytes, out);
  return Uint8Array.from(out);
}

function unpackBits(src, expected) {
  const out = new Uint8Array(expected);
  let i = 0;
  let o = 0;
  while (i < src.length && o < expected) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) {
      for (let k = 0; k <= n && o < expected; k++) out[o++] = src[i++];
    } else if (n !== -128) {
      const v = src[i++];
      for (let k = 0; k < 1 - n && o < expected; k++) out[o++] = v;
    }
  }
  return out;
}

function lzwDecode(src, expected) {
  const out = new Uint8Array(expected);
  let o = 0;
  let bitPos = 0;
  const totalBits = src.length * 8;
  let dict = [];
  let codeLen = 9;
  const reset = () => {
    dict = [];
    for (let i = 0; i < 256; i++) dict[i] = [i];
    dict[256] = null;
    dict[257] = null;
    codeLen = 9;
  };
  const read = () => {
    if (bitPos + codeLen > totalBits) return 257;
    let v = 0;
    for (let k = 0; k < codeLen; k++) {
      const bit = (src[(bitPos + k) >> 3] >> (7 - ((bitPos + k) & 7))) & 1;
      v = (v << 1) | bit;
    }
    bitPos += codeLen;
    return v;
  };
  reset();
  let prev = null;
  for (;;) {
    const code = read();
    if (code === 257) break;
    if (code === 256) {
      reset();
      prev = null;
      continue;
    }
    let entry;
    if (code < dict.length && dict[code]) entry = dict[code];
    else if (prev) entry = [...prev, prev[0]];
    else throw new Error('Corrupt TIFF: bad LZW code');
    for (const b of entry) if (o < expected) out[o++] = b;
    if (prev) dict.push([...prev, entry[0]]);
    prev = entry;
    // TIFF LZW switches code width one code early.
    if (dict.length + 1 >= 1 << codeLen && codeLen < 12) codeLen++;
    if (o >= expected) break;
  }
  return out;
}

class TiffWriter {
  constructor() {
    this.entries = [];
  }
  add(tag, type, values) {
    this.entries.push({ tag, type, values: Array.isArray(values) || ArrayBuffer.isView(values) ? [...values] : [values] });
  }
  /** Lays out header, IFD, out-of-line values and image data. */
  build(imageData) {
    const entries = this.entries.sort((a, b) => a.tag - b.tag);
    const ifdOffset = 8;
    const ifdSize = 2 + entries.length * 12 + 4;
    let extra = ifdOffset + ifdSize;
    const blobs = [];
    for (const e of entries) {
      const size = TYPE_SIZE[e.type] * (e.type === Type.RATIONAL ? e.values.length / 2 : e.values.length);
      if (size > 4) {
        if (extra & 1) extra++;
        e.offset = extra;
        blobs.push(e);
        extra += size;
      }
    }
    if (extra & 1) extra++;
    const dataOffset = extra;
    // StripOffsets is relative to the image data, patched in now that the layout is known.
    const strip = entries.find((e) => e.tag === 273);
    strip.values = strip.values.map((v) => v + dataOffset);

    const buf = new Uint8Array(dataOffset + imageData.length);
    const view = new DataView(buf.buffer);
    buf[0] = 0x49; buf[1] = 0x49; view.setUint16(2, 42, true); view.setUint32(4, ifdOffset, true);
    view.setUint16(ifdOffset, entries.length, true);
    const writeValues = (e, at) => {
      e.values.forEach((v, i) => {
        if (e.type === Type.SHORT) view.setUint16(at + i * 2, v, true);
        else if (e.type === Type.LONG || e.type === Type.RATIONAL) view.setUint32(at + i * 4, v, true);
        else buf[at + i] = v;
      });
    };
    entries.forEach((e, i) => {
      const p = ifdOffset + 2 + i * 12;
      view.setUint16(p, e.tag, true);
      view.setUint16(p + 2, e.type, true);
      view.setUint32(p + 4, e.type === Type.RATIONAL ? e.values.length / 2 : e.values.length, true);
      if (e.offset !== undefined) view.setUint32(p + 8, e.offset, true);
      else writeValues(e, p + 8);
    });
    view.setUint32(ifdOffset + 2 + entries.length * 12, 0, true);
    for (const e of blobs) writeValues(e, e.offset);
    buf.set(imageData, dataOffset);
    return buf;
  }
}

function asciiValues(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i) & 0x7f);
  out.push(0);
  return out;
}

function commonTags(w, width, height, compression, rowBytes, data, { pixelAspect = 1, software, description }) {
  w.add(256, Type.LONG, width);
  w.add(257, Type.LONG, height);
  w.add(259, Type.SHORT, compression);
  w.add(273, Type.LONG, 0);
  w.add(278, Type.LONG, height);
  w.add(279, Type.LONG, data.length);
  // 72 dpi across; a Sierra pixel (aspect 1.2) is recorded as a lower vertical resolution.
  w.add(282, Type.RATIONAL, [72, 1]);
  w.add(283, Type.RATIONAL, [Math.round(72000 / pixelAspect), 1000]);
  w.add(296, Type.SHORT, 2);
  if (software) w.add(305, Type.ASCII, asciiValues(software));
  if (description) w.add(270, Type.ASCII, asciiValues(description));
  void rowBytes;
}

/**
 * Writes a palette-colour TIFF (8 bits per pixel, 256-entry colour map). Lossless, and keeps every
 * pixel's palette index.
 * @param {{width:number, height:number, pixels:Uint8Array, palette:Array, compression?:'packbits'|'none',
 *          pixelAspect?:number, software?:string, description?:string}} image
 * @returns {Uint8Array}
 */
export function encodeIndexedTIFF({ width, height, pixels, palette, compression = 'packbits', pixelAspect = 1, software = 'SCI Companion', description }) {
  if (pixels.length < width * height) throw new Error('Pixel buffer is smaller than width × height');
  const colors = normalizePalette(palette).slice(0, 256);
  const raw = pixels.subarray(0, width * height);
  const packed = compression === 'packbits';
  const data = packed ? packBits(raw, width, height) : raw;
  const w = new TiffWriter();
  commonTags(w, width, height, packed ? TiffCompression.PackBits : TiffCompression.None, width, data, { pixelAspect, software, description });
  w.add(258, Type.SHORT, 8);
  w.add(262, Type.SHORT, 3);
  w.add(277, Type.SHORT, 1);
  // The colour map always has 2^BitsPerSample entries: all reds, then greens, then blues, 16-bit.
  const map = new Array(768).fill(0);
  colors.forEach(([r, g, b], i) => { map[i] = r * 257; map[256 + i] = g * 257; map[512 + i] = b * 257; });
  w.add(320, Type.SHORT, map);
  return w.build(data);
}

/**
 * Writes an 8-bit RGB (or RGBA when `alpha` is true) TIFF from RGBA pixel data.
 * @param {{width:number, height:number, data:Uint8Array|Uint8ClampedArray, alpha?:boolean, compression?:'packbits'|'none', pixelAspect?:number, software?:string}} image
 * @returns {Uint8Array}
 */
export function encodeRGBTIFF({ width, height, data, alpha = true, compression = 'packbits', pixelAspect = 1, software = 'SCI Companion', description }) {
  const spp = alpha ? 4 : 3;
  const raw = new Uint8Array(width * height * spp);
  for (let i = 0, o = 0; i < width * height; i++) {
    raw[o++] = data[i * 4]; raw[o++] = data[i * 4 + 1]; raw[o++] = data[i * 4 + 2];
    if (alpha) raw[o++] = data[i * 4 + 3];
  }
  const packed = compression === 'packbits';
  const out = packed ? packBits(raw, width * spp, height) : raw;
  const w = new TiffWriter();
  commonTags(w, width, height, packed ? TiffCompression.PackBits : TiffCompression.None, width * spp, out, { pixelAspect, software, description });
  w.add(258, Type.SHORT, new Array(spp).fill(8));
  w.add(262, Type.SHORT, 2);
  w.add(277, Type.SHORT, spp);
  if (alpha) w.add(338, Type.SHORT, 2); // ExtraSamples: unassociated alpha
  return w.build(out);
}

/**
 * Decodes a TIFF (first image only).
 * @returns {{width:number, height:number, data:Uint8Array, palette?:Array<[number,number,number,number]>, indices?:Uint8Array}}
 *   `data` is RGBA. Palette images also return `indices` and the colour map as `palette`. `description`
 *   (the ImageDescription tag) is present when the file has one.
 */
export function decodeTIFF(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const le = bytes[0] === 0x49 && bytes[1] === 0x49;
  if (!le && !(bytes[0] === 0x4d && bytes[1] === 0x4d)) throw new Error('Not a TIFF file');
  const u16 = (p) => view.getUint16(p, le);
  const u32 = (p) => view.getUint32(p, le);
  if (u16(2) !== 42) throw new Error('Not a baseline TIFF file (BigTIFF is not supported)');
  const ifd = u32(4);
  const count = u16(ifd);
  const tags = new Map();
  for (let i = 0; i < count; i++) {
    const p = ifd + 2 + i * 12;
    const tag = u16(p);
    const type = u16(p + 2);
    const n = u32(p + 4);
    const size = (TYPE_SIZE[type] ?? 1) * n;
    const at = size > 4 ? u32(p + 8) : p + 8;
    const values = [];
    for (let k = 0; k < n; k++) {
      if (type === Type.SHORT) values.push(u16(at + k * 2));
      else if (type === Type.LONG) values.push(u32(at + k * 4));
      else if (type === Type.RATIONAL) values.push(u32(at + k * 8) / (u32(at + k * 8 + 4) || 1));
      else values.push(bytes[at + k]);
    }
    tags.set(tag, values);
  }
  const get = (tag, fallback) => tags.get(tag)?.[0] ?? fallback;
  const width = get(256);
  const height = get(257);
  if (!width || !height) throw new Error('Corrupt TIFF: missing image size');
  if (tags.has(322)) throw new Error('Tiled TIFFs are not supported');
  if (get(284, 1) !== 1) throw new Error('Planar TIFFs are not supported');
  const bits = tags.get(258) ?? [1];
  const spp = get(277, 1);
  const photometric = get(262, 1);
  const compression = get(259, 1);
  const predictor = get(317, 1);
  const bitDepth = bits[0];
  if (spp > 1 && bits.some((b) => b !== 8)) throw new Error('Only 8-bit RGB TIFFs are supported');
  if (![1, 2, 4, 8].includes(bitDepth)) throw new Error(`Unsupported TIFF bit depth ${bitDepth}`);
  const rowBytes = Math.ceil((width * spp * bitDepth) / 8);
  const rowsPerStrip = get(278, height);
  const offsets = tags.get(273) ?? [];
  const counts = tags.get(279) ?? [];
  const raw = new Uint8Array(rowBytes * height);
  let o = 0;
  offsets.forEach((offset, s) => {
    const rows = Math.min(rowsPerStrip, height - s * rowsPerStrip);
    const expected = rows * rowBytes;
    const src = bytes.subarray(offset, offset + counts[s]);
    let strip;
    if (compression === TiffCompression.None) strip = src;
    else if (compression === TiffCompression.PackBits) strip = unpackBits(src, expected);
    else if (compression === TiffCompression.LZW) strip = lzwDecode(src, expected);
    else throw new Error(`Unsupported TIFF compression ${compression} (use none, PackBits or LZW)`);
    if (predictor === 2 && bitDepth === 8) {
      for (let r = 0; r < rows; r++) for (let x = spp; x < rowBytes; x++) strip[r * rowBytes + x] = (strip[r * rowBytes + x] + strip[r * rowBytes + x - spp]) & 0xff;
    }
    raw.set(strip.subarray(0, expected), o);
    o += expected;
  });

  const data = new Uint8Array(width * height * 4);
  const max = (1 << bitDepth) - 1;
  const extra = {};
  if (tags.has(270)) {
    const chars = tags.get(270);
    const end = chars.indexOf(0);
    extra.description = (end >= 0 ? chars.slice(0, end) : chars).map((c) => String.fromCharCode(c)).join('');
  }
  const sample = (y, index) => {
    if (bitDepth === 8) return raw[y * rowBytes + index];
    const bit = index * bitDepth;
    return (raw[y * rowBytes + (bit >> 3)] >> (8 - bitDepth - (bit & 7))) & max;
  };
  if (photometric === 3) {
    const map = tags.get(320);
    if (!map) throw new Error('Corrupt TIFF: palette image without a colour map');
    const n = 1 << bitDepth;
    const palette = [];
    for (let i = 0; i < n; i++) palette.push([map[i] >> 8, map[n + i] >> 8, map[2 * n + i] >> 8, 255]);
    const indices = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = sample(y, x);
        indices[y * width + x] = idx;
        const c = palette[idx];
        const p = (y * width + x) * 4;
        data[p] = c[0]; data[p + 1] = c[1]; data[p + 2] = c[2]; data[p + 3] = 255;
      }
    }
    return { width, height, data, palette, indices, ...extra };
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      if (photometric === 2) {
        const s = x * spp;
        data[p] = sample(y, s); data[p + 1] = sample(y, s + 1); data[p + 2] = sample(y, s + 2);
        data[p + 3] = spp >= 4 ? sample(y, s + 3) : 255;
      } else if (photometric === 0 || photometric === 1) {
        let g = Math.round((sample(y, x * spp) * 255) / max);
        if (photometric === 0) g = 255 - g;
        data[p] = g; data[p + 1] = g; data[p + 2] = g;
        data[p + 3] = spp >= 2 ? sample(y, x * spp + 1) : 255;
      } else {
        throw new Error(`Unsupported TIFF photometric interpretation ${photometric}`);
      }
    }
  }
  return { width, height, data, ...extra };
}

export function isTIFF(bytes) {
  return bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 42 && bytes[3] === 0)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 42));
}
