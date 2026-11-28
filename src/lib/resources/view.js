// View resources (animated sprites): SCI0 EGA, SCI1 VGA and SCI1.1 VGA.
// Port of SCICompanion's Resources/View.cpp (GPL-2.0-or-later, (c) Philip Fortier).
//
// Model (plain data, structured-cloneable):
//
//   View = {
//     loops: Loop[],
//     palette: Palette | null,      embedded palette (VGA only; see palette.js). null = uses the global palette.
//     scaleFlags: number,           SCI1.1 only: 0 = the interpreter may scale the view, 1 = not scalable.
//     resolution: number,           SCI1.1 only: NativeResolution from core/version.js (Res320x200 normally).
//     -- opaque round-trip details; editors can ignore them and new views don't need them --
//     encoding?: 'companion'|'sierra'   VGA only (ViewEncoding): whose file conventions the view follows.
//                                   Sierra's tools and SCICompanion pick run lengths differently and
//                                   Sierra adds a few marker bytes; both decode to the same pixels.
//     egaMapping?: Uint8Array       EGA only: the 16 / 128 byte colour translation table Sierra appended
//                                   to many views (unused by SCICompanion and, in SCI0, by the interpreter).
//   }
//   Loop = {
//     cels: Cel[],                  never empty.
//     isMirror: boolean,            true when this loop is stored as "loop `mirrorOf`, flipped left-right".
//     mirrorOf: number,             index of the source loop, or -1 when isMirror is false.
//     unknown: number,              SCI0/SCI1 only: the unidentified word that follows the cel count.
//   }
//   Cel = {
//     width, height: number,
//     placement: { x, y },          offset of the cel relative to the view's origin (bottom centre).
//     transparentColor: number,     palette index treated as transparent.
//     pixels: Uint8Array(width * height)   top-down, row-major palette indices, no row padding.
//   }
//
// Mirrored loops are fully materialised when reading: their cels hold the already-flipped pixels and a
// negated placement.x, so drawing code never needs to care. Only the source loop is stored when writing;
// editors must therefore keep a mirror in sync with its source (see syncMirrors in raster-ops.js) -
// whatever is in a mirror loop's `cels` at write time is not saved.

import { ByteReader, ByteWriter } from '../core/stream.js';
import { ViewFormat, NativeResolution } from '../core/version.js';
import { readPaletteAt, writePaletteTo, clonePalette, PaletteForm } from './palette.js';

/**
 * Which tool's conventions a view's image data follows (VGA only). Both decode identically; the value is
 * kept so that a view written back unchanged is byte-for-byte what was read. `Companion` is what
 * SCICompanion writes and the default for new views.
 */
export const ViewEncoding = Object.freeze({ Companion: 'companion', Sierra: 'sierra' });

export const MAX_VIEW_LOOPS = 50; // "ReasonableLoopCount": SCI0/SCI1 views with more are rejected as corrupt, as in the original
export const MAX_LOOP_CELS = 128; // "ReasonableCelCount", likewise
export const MAX_CEL_WIDTH = 320;
export const MAX_CEL_HEIGHT = 200;
const REASONABLE_PIXELS = 640 * 480;

const VIEW_HEADER_SIZE_11 = 18;
const LOOP_HEADER_SIZE_11 = 16;
const CEL_HEADER_SIZE_11 = 36;

// ---- model helpers -------------------------------------------------------------------------------

/**
 * @param {number} width @param {number} height
 * @param {number} [transparentColor=0] also used to fill the cel
 * @returns {Cel}
 */
export function createCel(width, height, transparentColor = 0, placement = { x: 0, y: 0 }) {
  const pixels = new Uint8Array(width * height);
  if (transparentColor) pixels.fill(transparentColor);
  return { width, height, placement: { x: placement.x, y: placement.y }, transparentColor, pixels };
}

export function cloneCel(cel) {
  return { ...cel, placement: { x: cel.placement.x, y: cel.placement.y }, pixels: cel.pixels.slice() };
}

export function createLoop(cels = []) {
  return { cels, isMirror: false, mirrorOf: -1, unknown: 0 };
}

export function cloneLoop(loop) {
  return { ...loop, cels: loop.cels.map(cloneCel) };
}

/** Deep copy of a view. */
export function cloneView(view) {
  const out = { ...view, loops: view.loops.map(cloneLoop) };
  if (view.palette) out.palette = clonePalette(view.palette);
  if (view.egaMapping) out.egaMapping = view.egaMapping.slice();
  return out;
}

/**
 * A new view with one loop holding one 16x16 cel filled with its transparent colour
 * (CreateDefaultViewResource; the original also uses transparent colour 3).
 */
export function createView(version, { width = 16, height = 16, transparentColor = 3 } = {}) {
  return {
    loops: [createLoop([createCel(width, height, transparentColor)])],
    palette: null,
    scaleFlags: 0,
    resolution: version?.DefaultResolution ?? NativeResolution.Res320x200,
  };
}

/** Left-right flipped copy of a pixel buffer. */
export function flipPixelsHorizontal(pixels, width, height) {
  const out = new Uint8Array(pixels.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) out[row + width - 1 - x] = pixels[row + x];
  }
  return out;
}

/** The cel a mirror loop shows for a source cel: flipped pixels, negated placement.x (SyncCelMirrorState). */
export function mirrorCel(cel) {
  return {
    width: cel.width,
    height: cel.height,
    placement: { x: -cel.placement.x || 0, y: cel.placement.y }, // (|| 0 avoids a negative zero)
    transparentColor: cel.transparentColor,
    pixels: flipPixelsHorizontal(cel.pixels, cel.width, cel.height),
  };
}

function degenerateCel() {
  return createCel(1, 1, 0);
}

function validate(loops) {
  // PostReadProcessing: every loop needs a cel, and mirrors must point at real loops.
  for (let i = 0; i < loops.length; i++) {
    const loop = loops[i];
    if (loop.isMirror && (loop.mirrorOf < 0 || loop.mirrorOf >= loops.length || loop.mirrorOf === i)) {
      throw new Error(`Corrupt view: loop ${i} is a mirror of loop ${loop.mirrorOf}, which doesn't exist`);
    }
    if (loop.cels.length === 0) loop.cels.push(degenerateCel());
  }
}

// ---- image data ----------------------------------------------------------------------------------

/**
 * Decodes run-length encoded cel data into `width * height` top-down pixels.
 * EGA: each byte is (count << 4) | colour. VGA: the top two bits of each code byte select
 * copy (00, or 01 = +64), fill with the next literal (10) or fill with the transparent colour (11);
 * SCI1.1 keeps the code bytes and the literal bytes in two separate streams.
 * Runs may cross scan lines. Decoding stops quietly when the data runs out (remaining pixels stay transparent).
 * @param {ByteReader} rle code stream (advanced)
 * @param {ByteReader} literal literal stream (advanced); pass `rle` again when they are interleaved
 */
export function decodeCelPixels(rle, literal, width, height, transparentColor, isVGA) {
  const total = width * height;
  const pixels = new Uint8Array(total);
  if (transparentColor) pixels.fill(transparentColor);
  const rd = rle.data, ld = literal.data;
  const same = rle === literal;
  let rp = rle.pos, lp = same ? 0 : literal.pos;
  let pos = 0;
  if (!isVGA) {
    if (transparentColor > 15) pixels.fill(transparentColor & 0x0f);
    while (pos < total && rp < rd.length) {
      const b = rd[rp++];
      const count = Math.min(b >> 4, total - pos);
      pixels.fill(b & 0x0f, pos, pos + count);
      pos += count;
    }
    rle.pos = rp;
    return pixels;
  }
  while (pos < total && rp < rd.length) {
    const b = rd[rp++];
    if (same) lp = rp;
    let count = b & 0x3f;
    const n = () => Math.min(count, total - pos);
    switch (b >> 6) {
      case 1:
        count += 64;
      // fall through
      case 0: {
        // The stream advances by the full count even if the cel is already full.
        const m = Math.min(n(), Math.max(0, ld.length - lp));
        pixels.set(ld.subarray(lp, lp + m), pos);
        lp += count;
        break;
      }
      case 2: {
        const color = lp < ld.length ? ld[lp] : transparentColor;
        lp++;
        pixels.fill(color, pos, pos + n());
        break;
      }
      default:
        pixels.fill(transparentColor, pos, pos + n());
        break;
    }
    pos += count;
    if (same) rp = lp;
  }
  rle.pos = Math.min(rp, rd.length);
  if (!same) literal.pos = Math.min(lp, ld.length);
  return pixels;
}

function encodeEGA(w, cel) {
  // One run never spans two rows and is at most 15 pixels long.
  const { width, height, pixels } = cel;
  for (let y = 0; y < height; y++) {
    let x = 0;
    const row = y * width;
    while (x < width) {
      const color = pixels[row + x] & 0x0f;
      let count = 1;
      while (x + count < width && count < 15 && (pixels[row + x + count] & 0x0f) === color) count++;
      w.u8((count << 4) | color);
      x += count;
    }
  }
}

/**
 * VGA run-length encoder, SCICompanion flavour (WriteImageData): greedy, left to right, one row at a time.
 * A run of 2-63 identical pixels becomes a fill; anything else starts a copy that swallows pairs and
 * stops in front of three identical pixels or two transparent ones. Copies are limited to 63 pixels
 * because Sierra's own viewer chokes on the 64+ form.
 */
function encodeRowCompanion(rle, literal, pixels, start, end, transparentColor) {
  let pos = start;
  while (pos < end) {
    const color = pixels[pos];
    let same = 1;
    while (pos + same < end && same < 0x3f && pixels[pos + same] === color) same++;
    if (same > 1) {
      if (color === transparentColor) {
        rle.u8(0xc0 | same);
      } else {
        rle.u8(0x80 | same);
        literal.u8(color);
      }
      pos += same;
      continue;
    }
    let count = 1;
    let prev = color;
    let identical = 1;
    while (count < 63 && pos + count < end) {
      const next = pixels[pos + count];
      count++;
      if (next === prev) {
        identical++;
        if (identical >= 3 || (identical >= 2 && prev === transparentColor)) {
          count -= identical;
          break;
        }
      } else {
        identical = 1;
        prev = next;
      }
    }
    rle.u8(count);
    literal.bytes(pixels.subarray(pos, pos + count));
    pos += count;
  }
}

/**
 * VGA run-length encoder, Sierra's SCI1.1 flavour (reverse engineered; reproduces the image data of every
 * Sierra view it was tried on). Each row is split into runs of identical pixels: runs of three or more
 * (two or more for the transparent colour) are fills and single pixels are copied. A pair, or a lone
 * transparent pixel, is written as a fill only when it touches a fill - in which case it never costs more
 * than copying it. Fills and copies are at most 63 pixels long.
 */
function encodeRowSierra11(rle, literal, pixels, start, end, transparentColor) {
  // [start, length, isFill] per run
  const runs = [];
  for (let pos = start; pos < end;) {
    const color = pixels[pos];
    let n = 1;
    while (pos + n < end && pixels[pos + n] === color) n++;
    runs.push([pos, n, n >= 3 || (n === 2 && color === transparentColor)]);
    pos += n;
  }
  const small = (run) => run[1] === 2 || (run[1] === 1 && pixels[run[0]] === transparentColor);
  for (let i = 1; i < runs.length; i++) if (runs[i - 1][2] && small(runs[i])) runs[i][2] = true;
  for (let i = runs.length - 2; i >= 0; i--) if (runs[i + 1][2] && small(runs[i])) runs[i][2] = true;
  for (let i = 0; i < runs.length;) {
    const [pos, n, isFill] = runs[i];
    if (isFill) {
      const color = pixels[pos];
      for (let left = n; left > 0; left -= 63) {
        const count = Math.min(left, 63);
        if (color === transparentColor) {
          rle.u8(0xc0 | count);
        } else {
          rle.u8(0x80 | count);
          literal.u8(color);
        }
      }
      i++;
      continue;
    }
    let length = 0;
    while (i < runs.length && !runs[i][2]) length += runs[i++][1];
    for (let done = 0; done < length;) {
      const count = Math.min(length - done, 63);
      rle.u8(count);
      literal.bytes(pixels.subarray(pos + done, pos + done + count));
      done += count;
    }
  }
}

/**
 * VGA run-length encoder, Sierra's SCI1 flavour (reverse engineered likewise). Greedy, left to right:
 * two or more identical pixels - or a transparent pixel, even a single one - at the start of a segment
 * become a fill; otherwise a copy starts, which swallows single pixels and isolated pairs and stops in
 * front of three identical pixels or of a pair that is followed by another run.
 */
function encodeRowSierra1(rle, literal, pixels, start, end, transparentColor) {
  const runAt = (p) => {
    let n = 1;
    while (p + n < end && pixels[p + n] === pixels[p]) n++;
    return n;
  };
  let pos = start;
  while (pos < end) {
    const color = pixels[pos];
    const n = runAt(pos);
    if (n >= 2 || color === transparentColor) {
      const count = Math.min(n, 63);
      if (color === transparentColor) {
        rle.u8(0xc0 | count);
      } else {
        rle.u8(0x80 | count);
        literal.u8(color);
      }
      pos += count;
      continue;
    }
    let length = 1;
    while (pos + length < end && length < 63) {
      const q = pos + length;
      const m = runAt(q);
      if (m >= 3) break;
      if (m === 2) {
        if (q + 2 < end && runAt(q + 2) >= 2) break;
        length += 2;
      } else {
        length += 1;
      }
    }
    length = Math.min(length, 63);
    rle.u8(length);
    literal.bytes(pixels.subarray(pos, pos + length));
    pos += length;
  }
}

/**
 * Run-length encodes a VGA cel. SCI1 interleaves codes and literals (pass the same writer twice);
 * SCI1.1 keeps them in two streams.
 * @param {ByteWriter} rle @param {ByteWriter} literal
 * @param {'companion'|'sierra1'|'sierra11'} [flavour='companion'] whose run selection to imitate
 */
export function encodeCelPixelsVGA(rle, literal, cel, flavour = 'companion') {
  const { width, height, pixels, transparentColor } = cel;
  const row = flavour === 'sierra11' ? encodeRowSierra11 : flavour === 'sierra1' ? encodeRowSierra1 : encodeRowCompanion;
  for (let y = 0; y < height; y++) row(rle, literal, pixels, y * width, (y + 1) * width, transparentColor);
}

// ---- SCI0 / SCI1 ---------------------------------------------------------------------------------

function readCelOld(data, offset, isVGA, extent) {
  const r = new ByteReader(data, offset);
  const width = r.u16();
  const height = r.u16();
  const x = r.i8();
  const y = r.i8();
  const transparentColor = r.u8();
  if (width === 0 || height === 0) return degenerateCel();
  if (width * height > REASONABLE_PIXELS) throw new Error(`Corrupt view: cel size ${width}x${height}`);
  // The byte after the transparent colour is unidentified in VGA; in EGA it is a zero that decodes as an empty run.
  if (isVGA) r.u8();
  const pixels = decodeCelPixels(r, r, width, height, transparentColor, isVGA);
  extent.end = Math.max(extent.end, r.pos);
  return { width, height, placement: { x, y }, transparentColor, pixels };
}

function readLoopOld(data, offset, isVGA, extent) {
  const r = new ByteReader(data, offset);
  const celCount = r.u16();
  const loop = createLoop();
  loop.unknown = r.u16();
  if (celCount === 0) {
    // Corrupt views (e.g. LSL2 view 225, loop 3) get a dummy 1x1 cel.
    loop.cels.push(degenerateCel());
    return loop;
  }
  if (celCount > MAX_LOOP_CELS) throw new Error(`Corrupt view: loop has ${celCount} cels`);
  for (let i = 0; i < celCount; i++) loop.cels.push(readCelOld(data, r.u16(), isVGA, extent));
  return loop;
}

function readViewOld(bytes, isVGA) {
  const r = new ByteReader(bytes);
  const loopCountWord = r.u16();
  const loopCount = loopCountWord & 0xff;
  const hasPalette = (loopCountWord & 0x8000) !== 0;
  if (loopCount === 0 || loopCount > MAX_VIEW_LOOPS) throw new Error('Corrupt view: none, or too many loops');
  const mirrorMask = r.u16();
  r.u16(); // "version"
  const paletteOffset = r.u16();
  const view = { loops: [], palette: null, scaleFlags: 0, resolution: NativeResolution.Res320x200 };
  if (isVGA) {
    view.encoding = ViewEncoding.Companion;
    if (hasPalette && paletteOffset > 0 && paletteOffset < bytes.length) {
      try {
        view.palette = readPaletteAt(new ByteReader(bytes, paletteOffset));
      } catch {
        view.palette = null; // junk where the palette should be: fall back to the global palette
      }
      // Sierra's tools label the palette with the text "PAL"; SCICompanion doesn't.
      if (paletteOffset >= 3 && bytes[paletteOffset - 3] === 0x50 && bytes[paletteOffset - 2] === 0x41 && bytes[paletteOffset - 1] === 0x4c) {
        view.encoding = ViewEncoding.Sierra;
      }
    } else if (hasPalette && paletteOffset === 0) {
      // Sierra sets the "VGA" flag even on views without a palette; SCICompanion only with one.
      view.encoding = ViewEncoding.Sierra;
    }
  }
  const isMirror = (i) => i < 16 && ((mirrorMask >> i) & 1) !== 0;
  const offsets = [];
  const extent = { end: 8 + loopCount * 2 };
  for (let i = 0; i < loopCount; i++) {
    offsets.push(r.u16());
    view.loops.push(isMirror(i) ? createLoop() : readLoopOld(bytes, offsets[i], isVGA, extent));
  }
  if (!isVGA && paletteOffset >= extent.end && bytes.length - paletteOffset >= 16) {
    // Sierra's EGA views often end with a 16 byte (SCI0) or 8 x 16 byte (SCI01/SCI1) colour translation table.
    view.egaMapping = bytes.slice(paletteOffset);
  }
  // A mirror shares its loop offset with the loop it mirrors.
  for (let i = 0; i < loopCount; i++) {
    if (!isMirror(i)) continue;
    for (let orig = 0; orig < loopCount; orig++) {
      if (!isMirror(orig) && offsets[orig] === offsets[i]) {
        const loop = view.loops[i];
        loop.isMirror = true;
        loop.mirrorOf = orig;
        loop.unknown = view.loops[orig].unknown;
        loop.cels = view.loops[orig].cels.map(mirrorCel);
        break;
      }
    }
  }
  validate(view.loops);
  return view;
}

function writeViewOld(view, isVGA) {
  const loops = view.loops;
  if (loops.length === 0 || loops.length > MAX_VIEW_LOOPS) throw new Error(`A view needs between 1 and ${MAX_VIEW_LOOPS} loops`);
  loops.forEach((loop, i) => {
    if (loop.cels.length === 0 || loop.cels.length > MAX_LOOP_CELS) throw new Error(`Loop ${i} needs between 1 and ${MAX_LOOP_CELS} cels`);
  });
  const palette = isVGA ? view.palette : null;
  let mirrorMask = 0;
  loops.forEach((loop, i) => {
    if (!loop.isMirror) return;
    if (i >= 16) throw new Error(`Loop ${i} can't be a mirror: only the first 16 loops of a view can be mirrors in this version of SCI`);
    const source = loops[loop.mirrorOf];
    if (!source || source.isMirror) throw new Error(`Loop ${i} mirrors loop ${loop.mirrorOf}, which is missing or itself a mirror`);
    mirrorMask |= 1 << i;
  });
  const sierra = isVGA && view.encoding === ViewEncoding.Sierra;
  const w = new ByteWriter(4096);
  w.u16(loops.length | (palette || sierra ? 0x8000 : 0));
  w.u16(mirrorMask);
  w.u16(0); // "version"
  const paletteOffsetPos = w.tell();
  w.u16(0);
  const loopOffsetsPos = w.tell();
  w.fill(0, loops.length * 2);
  const loopOffsets = new Array(loops.length).fill(0);
  loops.forEach((loop, i) => {
    if (loop.isMirror) return;
    loopOffsets[i] = w.tell();
    const cels = loop.cels;
    w.u16(cels.length);
    w.u16(loop.unknown ?? 0);
    const celOffsetsPos = w.tell();
    w.fill(0, cels.length * 2);
    cels.forEach((cel, c) => {
      w.setU16(celOffsetsPos + c * 2, w.tell());
      w.u16(cel.width).u16(cel.height).u8(cel.placement.x).u8(cel.placement.y).u8(cel.transparentColor);
      w.u8(0);
      if (isVGA) encodeCelPixelsVGA(w, w, cel, sierra ? 'sierra1' : 'companion');
      else encodeEGA(w, cel);
    });
  });
  loops.forEach((loop, i) => {
    if (loop.isMirror) loopOffsets[i] = loopOffsets[loop.mirrorOf];
    w.setU16(loopOffsetsPos + i * 2, loopOffsets[i]);
  });
  if (palette) {
    if (sierra) w.string('PAL');
    w.setU16(paletteOffsetPos, w.tell());
    writePaletteTo(w, palette, PaletteForm.Long);
  } else if (!isVGA && view.egaMapping?.length) {
    w.setU16(paletteOffsetPos, w.tell());
    w.bytes(view.egaMapping);
  }
  if (w.length > 0xffff) throw new Error(`View is too large (${w.length} bytes; the limit is 65535)`);
  return w.toUint8Array();
}

// ---- SCI1.1 --------------------------------------------------------------------------------------

/**
 * Reads one SCI1.1 cel given the position of its 36-byte header (shared with SCI1.1 pics, whose
 * cel header has the same layout).
 * @returns {Cel}
 */
export function readCelVGA11(data, headerOffset) {
  const r = new ByteReader(data, headerOffset);
  const width = r.u16();
  const height = r.u16();
  const x = r.i16();
  const y = r.i16();
  const transparentColor = r.u8();
  r.skip(3); // "always 0xa" compression marker + 2 unknown bytes
  r.skip(12); // total size, rle size, palette offset (pic cels only)
  const offsetRLE = r.u32();
  const offsetLiteral = r.u32();
  if (width === 0 || height === 0) return degenerateCel();
  if (width * height > REASONABLE_PIXELS) throw new Error(`Corrupt view: cel size ${width}x${height}`);
  let pixels;
  if (offsetLiteral === 0) {
    // Uncompressed pixels (only known in a few Laura Bow 2 views).
    pixels = new Uint8Array(width * height);
    if (transparentColor) pixels.fill(transparentColor);
    const src = data.subarray(Math.min(offsetRLE, data.length), Math.min(offsetRLE + width * height, data.length));
    pixels.set(src);
  } else {
    pixels = decodeCelPixels(
      new ByteReader(data, Math.min(offsetRLE, data.length)),
      new ByteReader(data, Math.min(offsetLiteral, data.length)),
      width, height, transparentColor, true,
    );
  }
  return { width, height, placement: { x, y }, transparentColor, pixels };
}

function readViewVGA11(bytes) {
  const r = new ByteReader(bytes);
  const headerSize = r.u16() + 2;
  const loopCount = r.u8();
  const scaleFlags = r.u8();
  r.u8(); // always 1
  r.u8(); // SCI32 scale resolution
  r.u16(); // number of cels with data
  const paletteOffset = r.u32();
  const loopHeaderSize = r.u8();
  const celHeaderSize = r.u8();
  const resX = r.u16();
  const resY = r.u16();
  if (headerSize < 16 || loopHeaderSize < LOOP_HEADER_SIZE_11 || celHeaderSize < 32) {
    throw new Error('Corrupt view: unexpected header sizes (is this really an SCI1.1 view?)');
  }
  if (loopCount === 0) throw new Error('Corrupt view: no loops');
  const view = {
    loops: [],
    palette: null,
    scaleFlags,
    resolution: resX === 640 ? (resY === 480 ? NativeResolution.Res640x480 : NativeResolution.Res640x400) : NativeResolution.Res320x200,
    encoding: ViewEncoding.Companion,
  };
  if (paletteOffset && paletteOffset < bytes.length) {
    try {
      view.palette = readPaletteAt(new ByteReader(bytes, paletteOffset));
    } catch {
      view.palette = null;
    }
  }
  let headersEnd = headerSize + loopHeaderSize * loopCount;
  let firstData = Infinity;
  for (let i = 0; i < loopCount; i++) {
    const lr = new ByteReader(bytes, headerSize + loopHeaderSize * i);
    const mirrorInfo = lr.u8();
    lr.u8(); // "is mirror" - unreliable, the original ignores it too
    const celCount = lr.u8();
    lr.skip(9);
    const celOffset = lr.u32();
    const loop = createLoop();
    if (mirrorInfo !== 0xff) {
      loop.isMirror = true;
      loop.mirrorOf = mirrorInfo;
    } else {
      for (let c = 0; c < celCount; c++) {
        const at = celOffset + celHeaderSize * c;
        loop.cels.push(readCelVGA11(bytes, at));
        headersEnd = Math.max(headersEnd, at + celHeaderSize);
        firstData = Math.min(firstData, new ByteReader(bytes, at + 24).u32());
      }
    }
    view.loops.push(loop);
  }
  for (const loop of view.loops) {
    if (!loop.isMirror) continue;
    // A few Sierra views contain a mirror of a mirror. The interpreter follows the chain to the loop that
    // has the image data and flips that once, so point the mirror straight at it.
    let source = view.loops[loop.mirrorOf];
    for (let hops = 0; source?.isMirror && hops < loopCount; hops++) {
      loop.mirrorOf = source.mirrorOf;
      source = view.loops[loop.mirrorOf];
    }
    if (!source || source.isMirror) throw new Error(`Corrupt view: a loop mirrors loop ${loop.mirrorOf}, which has no image data`);
    loop.cels = source.cels.map(mirrorCel);
  }
  // Sierra's tools put a 6-byte tag in front of the palette and of the image data; SCICompanion doesn't.
  if (headersEnd + 6 <= bytes.length && bytes[headersEnd] === 0 && (bytes[headersEnd + 1] === 3 || bytes[headersEnd + 1] === 4)
    && (paletteOffset === headersEnd + 6 || (!paletteOffset && firstData === headersEnd + 6))) {
    view.encoding = ViewEncoding.Sierra;
  }
  validate(view.loops);
  return view;
}

function resolutionToStoredSize(resolution) {
  if (resolution === NativeResolution.Res640x480) return [640, 480];
  if (resolution === NativeResolution.Res640x400) return [640, 400];
  return [0, 0];
}

function writeViewVGA11(view) {
  // Layout: [view header][loop headers][cel headers][palette][all RLE codes][all literals]
  // (Sierra flavour: a 6-byte tag - 0, kind, u32 size - precedes the palette and the image data.)
  const sierra = view.encoding === ViewEncoding.Sierra;
  const tag = sierra ? 6 : 0;
  const loops = view.loops;
  if (loops.length === 0 || loops.length > 255) throw new Error('A view needs between 1 and 255 loops');
  loops.forEach((loop, i) => {
    if (loop.cels.length === 0 || loop.cels.length > 255) throw new Error(`Loop ${i} needs between 1 and 255 cels`);
    if (!loop.isMirror) return;
    const source = loops[loop.mirrorOf];
    if (!source || source.isMirror) throw new Error(`Loop ${i} mirrors loop ${loop.mirrorOf}, which is missing or itself a mirror`);
  });
  const paletteBytes = view.palette ? writePaletteTo(new ByteWriter(1100), view.palette, PaletteForm.Short).toUint8Array() : new Uint8Array(0);
  const rle = new ByteWriter(4096);
  const literal = new ByteWriter(4096);
  const celInfo = [];
  let celCount = 0;
  for (const loop of loops) {
    if (loop.isMirror) continue;
    for (const cel of loop.cels) {
      const offsetRLE = rle.tell();
      const offsetLiteral = literal.tell();
      encodeCelPixelsVGA(rle, literal, cel, sierra ? 'sierra11' : 'companion');
      const rleSize = rle.tell() - offsetRLE;
      celInfo.push({ cel, offsetRLE, offsetLiteral, rleSize, totalSize: literal.tell() - offsetLiteral + rleSize });
      celCount++;
    }
  }
  const headersSize = VIEW_HEADER_SIZE_11 + loops.length * LOOP_HEADER_SIZE_11 + celCount * CEL_HEADER_SIZE_11;
  const w = new ByteWriter(headersSize + paletteBytes.length + rle.length + literal.length);
  const [resX, resY] = resolutionToStoredSize(view.resolution);
  w.u16(VIEW_HEADER_SIZE_11 - 2);
  w.u8(loops.length);
  w.u8(view.scaleFlags ?? 0);
  w.u8(1);
  w.u8(0);
  w.u16(celCount);
  w.u32(view.palette ? headersSize + tag : 0);
  w.u8(LOOP_HEADER_SIZE_11);
  w.u8(CEL_HEADER_SIZE_11);
  w.u16(resX).u16(resY);
  let celHeaderOffset = VIEW_HEADER_SIZE_11 + loops.length * LOOP_HEADER_SIZE_11;
  for (const loop of loops) {
    w.u8(loop.isMirror ? loop.mirrorOf : 0xff);
    w.u8(loop.isMirror ? 1 : 0);
    w.u8(loop.isMirror ? (sierra ? 0 : loops[loop.mirrorOf].cels.length) : loop.cels.length); // Sierra leaves a mirror's count at 0
    w.u8(0xff);
    w.u32(0x03ffffff);
    w.u32(0);
    w.u32(celHeaderOffset);
    if (!loop.isMirror) celHeaderOffset += CEL_HEADER_SIZE_11 * loop.cels.length;
  }
  const rleBase = headersSize + (view.palette ? tag : 0) + paletteBytes.length + tag;
  const literalBase = rleBase + rle.length;
  for (const info of celInfo) {
    const cel = info.cel;
    w.u16(cel.width).u16(cel.height).u16(cel.placement.x).u16(cel.placement.y);
    w.u8(cel.transparentColor);
    w.u8(0x0a);
    w.u16(0);
    w.u32(info.totalSize);
    w.u32(info.rleSize);
    w.u32(0);
    w.u32(info.offsetRLE + rleBase);
    w.u32(info.offsetLiteral + literalBase);
    w.u32(0);
  }
  if (sierra && view.palette) w.u8(0).u8(3).u32(paletteBytes.length);
  w.bytes(paletteBytes);
  if (sierra) w.u8(0).u8(4).u32(rle.length + literal.length);
  w.bytes(rle.buf.subarray(0, rle.length));
  w.bytes(literal.buf.subarray(0, literal.length));
  return w.toUint8Array();
}

// ---- public API ----------------------------------------------------------------------------------

/**
 * Parses a view resource.
 * @param {Uint8Array} bytes decompressed resource data
 * @param {object} version SCI version traits (uses `ViewFormat`)
 * @returns {View}
 */
export function readView(bytes, version) {
  try {
    switch (version.ViewFormat) {
      case ViewFormat.EGA: return readViewOld(bytes, false);
      case ViewFormat.VGA1: return readViewOld(bytes, true);
      case ViewFormat.VGA1_1: return readViewVGA11(bytes);
      default: throw new Error('SCI2 views are not supported');
    }
  } catch (e) {
    if (e instanceof RangeError) throw new Error('Corrupt view: the data ends unexpectedly');
    throw e;
  }
}

/**
 * Serialises a view. Mirror loops are written as references to their source loop (their own `cels` are
 * ignored), exactly as the original does.
 * @param {View} view
 * @param {object} version SCI version traits (uses `ViewFormat`)
 * @returns {Uint8Array}
 */
export function writeView(view, version) {
  switch (version.ViewFormat) {
    case ViewFormat.EGA: return writeViewOld(view, false);
    case ViewFormat.VGA1: return writeViewOld(view, true);
    case ViewFormat.VGA1_1: return writeViewVGA11(view);
    default: throw new Error('SCI2 views are not supported');
  }
}

/** Total number of cels over all loops. */
export function countCels(view) {
  return view.loops.reduce((n, loop) => n + loop.cels.length, 0);
}

/** Whether the interpreter may scale this view (SCI1.1 only). */
export function isViewScalable(view, version) {
  return version.ViewFormat === ViewFormat.VGA1_1 && view.scaleFlags !== 1;
}
