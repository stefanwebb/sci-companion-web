// Pic resources (background pictures): SCI0 EGA, SCI1 VGA and SCI1.1 VGA.
// Port of SCICompanion's Resources/Pic.cpp and the serialisation half of Resources/PicCommands.cpp
// (GPL-2.0-or-later, (c) Philip Fortier). The rendering half lives in pic-render.js.
//
// Model (plain data, structured-cloneable):
//
//   Pic = {
//     isVGA: boolean,             false: 16 colour dithered EGA pic; true: 256 colour pic.
//     width, height: number,      320 x 190, except SCI1.1 pics whose background cel is taller (up to 200).
//     commands: PicCommand[],     executed in order to produce the visual, priority and control screens.
//     palette: Palette | null,    embedded 256 colour palette (VGA only; see palette.js).
//   }
//
//   PicCommand is one of (every coordinate is a signed 16 bit integer in picture space):
//     { type: 'line', xFrom, yFrom, xTo, yTo }
//     { type: 'pattern', x, y, size, patternNR, usePattern, rectangle }
//           the pen. size 0-7 (the brush is (2*size+2) x (2*size+1) pixels), rectangle: square instead of
//           round brush, usePattern: spray texture instead of solid, patternNR 0-119: which texture.
//     { type: 'fill', x, y }
//     { type: 'setVisual', palette, index }    EGA: palette 0-3, index 0-39 into that 40 entry dither palette.
//     { type: 'setVisual', color }             VGA: palette index 0-255.
//     { type: 'setPriority', value }           0-15
//     { type: 'setControl', value }            0-15 (stored as a byte)
//     { type: 'disableVisual' } / { type: 'disablePriority' } / { type: 'disableControl' }
//     { type: 'setPalette', palette, colors }  EGA: replaces dither palette 0-3. colors: Uint8Array(40) of EGA
//           colour pairs, (color1 << 4) | color2; pixels where (x ^ y) is odd get color1, the others color2.
//     { type: 'setPaletteEntry', palette, index, color }   EGA: changes one entry (color as above).
//     { type: 'setPriorityBars', bars }        bars: Array(14); bars[i] is the first y of priority band i + 1.
//     { type: 'drawBitmap', x, y, width, height, transparentColor, pixels, unknown? }
//           an embedded cel. pixels: Uint8Array(width * height), top-down. `unknown` (optional
//           Uint8Array(3)) holds the three unidentified header bytes of SCI1 embedded cels so files round-trip.
//     { type: 'circle', xFrom, yFrom, xTo, yTo }   editor-only convenience: an ellipse inscribed in the
//           rectangle. It is written to the resource as a series of lines (and so reads back as lines).
//
// SCI1.1 pics always start with one setPriorityBars command, followed by a drawBitmap command when the
// pic has a background image; the remaining (vector) commands draw the priority and control screens.

import { ByteReader, ByteWriter } from '../core/stream.js';
import { PicFormat } from '../core/version.js';
import { readPaletteAt, writePaletteTo, PaletteForm, PaletteCompression } from './palette.js';

export const DEFAULT_PIC_WIDTH = 320;
export const DEFAULT_PIC_HEIGHT = 190;
export const PIC_WIDTH_MAX = 320;
export const PIC_HEIGHT_MAX = 200;
export const NUM_PRIORITY_BARS = 14;
/** Size of one EGA dither palette; a pic has four of them. */
export const EGA_PALETTE_SIZE = 40;
/** Pattern numbers at or above this can't be stored (their byte would look like an opcode). */
export const MAX_PATTERN_NR = 120;

export const DEFAULT_PRIORITY_BARS = Object.freeze([43, 53, 64, 74, 85, 96, 106, 117, 127, 138, 149, 159, 170, 180]);

/** The dither palette every EGA palette starts out as (g_defaultPaletteInit). */
export const DEFAULT_EGA_PALETTE = Object.freeze([
  0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
  0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x88,
  0x88, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x88,
  0x88, 0xf9, 0xfa, 0xfb, 0xfc, 0xfd, 0xfe, 0xff,
  0x08, 0x91, 0x2a, 0x3b, 0x4c, 0x5d, 0x6e, 0x88,
]);

// Pic opcodes
const PIC_OP_SET_COLOR = 0xf0;
const PIC_OP_DISABLE_VISUAL = 0xf1;
const PIC_OP_SET_PRIORITY = 0xf2;
const PIC_OP_DISABLE_PRIORITY = 0xf3;
const PIC_OP_RELATIVE_PATTERNS = 0xf4;
const PIC_OP_RELATIVE_MEDIUM_LINES = 0xf5;
const PIC_OP_RELATIVE_LONG_LINES = 0xf6;
const PIC_OP_RELATIVE_SHORT_LINES = 0xf7;
const PIC_OP_FILL = 0xf8;
const PIC_OP_SET_PATTERN = 0xf9;
const PIC_OP_ABSOLUTE_PATTERNS = 0xfa;
const PIC_OP_SET_CONTROL = 0xfb;
const PIC_OP_DISABLE_CONTROL = 0xfc;
const PIC_OP_RELATIVE_MEDIUM_PATTERNS = 0xfd;
const PIC_OP_OPX = 0xfe;
const PIC_END = 0xff;

const PIC_OPX_SET_PALETTE_ENTRY = 0x00;
const PIC_OPX_SET_PALETTE = 0x01;

const PATTERN_FLAG_RECTANGLE = 0x10;
const PATTERN_FLAG_USE_PATTERN = 0x20;

// The three x,y encodings of drawing commands.
const DS_SMALL = 0; // x,y in one byte (max 6, 7 away)
const DS_MEDIUM = 1; // x,y in two bytes (max 127, 111 away)
const DS_LARGE = 2; // x,y in three bytes

const VGA11_HEADER_SIZE = 40;
const VGA11_CEL_HEADER_SIZE = 36;
const VGA11_PIC_CEL_HEADER_SIZE = 42;
const DEFAULT_VIEW_ANGLE = 70;
const DEFAULT_X_VANISH = 160;
const DEFAULT_Y_VANISH = 55536;
const REASONABLE_PIXELS = 640 * 480;

const i16 = (v) => (v << 16) >> 16;

// ---- traits --------------------------------------------------------------------------------------

/**
 * What a pic of a given game version supports (PicTraits in the original).
 * @param {object} version SCI version traits (uses `PicFormat`)
 */
export function getPicTraits(version) {
  switch (version.PicFormat) {
    case PicFormat.VGA1:
      return { isVGA: true, allowMultipleBitmaps: true, canChangePriorityLines: true, sixteenBitPri: false, supportsPenCommands: true, supportsControlScreen: true, supportsVectorCommands: true };
    case PicFormat.VGA1_1:
      return { isVGA: true, allowMultipleBitmaps: false, canChangePriorityLines: true, sixteenBitPri: true, supportsPenCommands: false, supportsControlScreen: true, supportsVectorCommands: true };
    case PicFormat.VGA2:
      return { isVGA: true, allowMultipleBitmaps: true, canChangePriorityLines: false, sixteenBitPri: true, supportsPenCommands: false, supportsControlScreen: false, supportsVectorCommands: false };
    default:
      return { isVGA: false, allowMultipleBitmaps: false, canChangePriorityLines: false, sixteenBitPri: false, supportsPenCommands: true, supportsControlScreen: true, supportsVectorCommands: true };
  }
}

/**
 * Guesses the format of a pic from its first bytes (cf. SniffPicType and the pic check of the original's
 * version detection): SCI1.1 pics start with their header size (0x26), SCI1 VGA pics with their palette.
 * Anything else is taken to be an EGA pic, so this can only confirm VGA; use it to double check a version.
 * @param {Uint8Array} bytes
 * @returns {number} PicFormat.EGA, VGA1 or VGA1_1
 */
export function sniffPicFormat(bytes) {
  if (bytes.length >= 2) {
    if (bytes[0] === 0x26 && bytes[1] === 0x00) return PicFormat.VGA1_1;
    if (bytes[0] === PIC_OP_OPX && bytes[1] === 0x02) return PicFormat.VGA1;
  }
  return PicFormat.EGA;
}

// ---- model helpers -------------------------------------------------------------------------------

/** An empty pic for the given game version (CreatePicResource). */
export function createPic(version) {
  return {
    isVGA: version.PicFormat !== PicFormat.EGA,
    width: DEFAULT_PIC_WIDTH,
    height: DEFAULT_PIC_HEIGHT,
    commands: [],
    palette: null,
  };
}

/**
 * A new pic prepared the way SCICompanion prepares one (CreateDefaultPicResource): EGA pics set all four
 * palettes (otherwise the interpreter reuses the previous picture's), SCI1.1 pics get their priority bars,
 * and every screen is switched off.
 */
export function createDefaultPic(version) {
  const pic = createPic(version);
  if (version.PicFormat === PicFormat.EGA) {
    for (let i = 0; i < 4; i++) pic.commands.push({ type: 'setPalette', palette: i, colors: Uint8Array.from(DEFAULT_EGA_PALETTE) });
  } else if (version.PicFormat === PicFormat.VGA1_1) {
    pic.commands.push({ type: 'setPriorityBars', bars: [...DEFAULT_PRIORITY_BARS] });
  }
  pic.commands.push({ type: 'disableVisual' }, { type: 'disablePriority' }, { type: 'disableControl' });
  return pic;
}

/** Deep copy of one command. */
export function cloneCommand(command) {
  const c = { ...command };
  if (c.colors) c.colors = c.colors.slice();
  if (c.bars) c.bars = c.bars.slice();
  if (c.pixels) c.pixels = c.pixels.slice();
  if (c.unknown) c.unknown = c.unknown.slice();
  return c;
}

/** Deep copy of a pic. */
export function clonePic(pic) {
  return {
    ...pic,
    commands: pic.commands.map(cloneCommand),
    palette: pic.palette ? {
      ...pic.palette,
      colors: pic.palette.colors.map((c) => ({ ...c })),
      mapping: pic.palette.mapping ? pic.palette.mapping.slice() : pic.palette.mapping,
      header: pic.palette.header ? pic.palette.header.slice() : pic.palette.header,
    } : null,
  };
}

// ---- cel image data ------------------------------------------------------------------------------
// The run-length encoding of embedded cels is the one views use (View.cpp ReadImageData/WriteImageData).

/**
 * Decodes cel pixels (top-down). EGA: each byte is (count << 4) | colour. VGA: the top two bits of a code
 * byte select copy (00, or 01 = 64 more), fill with the next literal (10) or fill with transparent (11).
 * `lit` is a second reader when codes and literals are stored apart (SCI1.1), else the same reader.
 */
function decodeCel(rle, lit, width, height, transparentColor, isVGA) {
  const total = width * height;
  const pixels = new Uint8Array(total);
  if (transparentColor) pixels.fill(transparentColor);
  let pos = 0;
  if (!isVGA) {
    while (pos < total && !rle.eof) {
      const b = rle.u8();
      const count = Math.min(b >> 4, total - pos);
      pixels.fill(b & 0x0f, pos, pos + count);
      pos += count;
    }
    return pixels;
  }
  while (pos < total && !rle.eof) {
    const b = rle.u8();
    let count = b & 0x3f;
    const room = total - pos;
    switch (b >> 6) {
      case 1:
        count += 64;
      // fall through
      case 0: {
        const n = Math.min(count, room, lit.remaining);
        pixels.set(lit.data.subarray(lit.pos, lit.pos + n), pos);
        lit.pos = Math.min(lit.pos + count, lit.data.length);
        break;
      }
      case 2: {
        const color = lit.eof ? transparentColor : lit.u8();
        pixels.fill(color, pos, pos + Math.min(count, room));
        break;
      }
      default:
        pixels.fill(transparentColor, pos, pos + Math.min(count, room));
        break;
    }
    pos += count;
  }
  return pixels;
}

function encodeCelEGA(w, width, height, pixels) {
  // A run never spans two rows and is at most 15 pixels long.
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let x = 0;
    while (x < width) {
      const color = pixels[row + x];
      let count = 1;
      while (x + count < width && count < 15 && pixels[row + x + count] === color) count++;
      w.u8(((count << 4) | (color & 0x0f)) & 0xff);
      x += count;
    }
  }
}

/**
 * The original's VGA encoder: per row, runs of 2-63 identical pixels become fill codes; anything else goes
 * into literal runs of up to 63 pixels, which may swallow pairs (but not triples, nor transparent pairs).
 */
function encodeCelVGA(rle, lit, width, height, pixels, transparentColor) {
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const end = row + width;
    let pos = row;
    while (pos < end) {
      const color = pixels[pos];
      let same = 1;
      while (pos + same < end && same < 0x3f && pixels[pos + same] === color) same++;
      if (same > 1) {
        if (color === transparentColor) {
          rle.u8(0xc0 | same);
        } else {
          rle.u8(0x80 | same);
          lit.u8(color);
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
      lit.bytes(pixels.subarray(pos, pos + count));
      pos += count;
    }
  }
}

function checkBitmap(c) {
  if (!(c.width > 0 && c.height > 0) || c.pixels.length < c.width * c.height) {
    throw new Error(`Pic image is invalid (${c.width}x${c.height} with ${c.pixels.length} pixels)`);
  }
}

// ---- reading -------------------------------------------------------------------------------------

function readAbsCoords(r) {
  const prefix = r.u8();
  const x = r.u8() | ((prefix & 0xf0) << 4);
  const y = r.u8() | ((prefix & 0x0f) << 8);
  return { x, y };
}

function readRelCoords(r, from) {
  const b = r.u8();
  const dx = (b >> 4) & 0x7;
  const dy = b & 0x7;
  return { x: i16(b & 0x80 ? from.x - dx : from.x + dx), y: i16(b & 0x08 ? from.y - dy : from.y + dy) };
}

function readMediumCoords(r, from) {
  const by = r.u8();
  const y = by & 0x80 ? from.y - (by & 0x7f) : from.y + by;
  const x = from.x + r.i8();
  return { x: i16(x), y: i16(y) };
}

const more = (r) => r.pos < r.data.length && r.data[r.pos] < 0xf0;

function makePattern(p, pen) {
  return {
    type: 'pattern',
    x: p.x,
    y: p.y,
    size: pen.size,
    patternNR: pen.nr,
    usePattern: (pen.code & PATTERN_FLAG_USE_PATTERN) !== 0,
    rectangle: (pen.code & PATTERN_FLAG_RECTANGLE) !== 0,
  };
}

function readPatternNR(r, pen) {
  if (pen.code & PATTERN_FLAG_USE_PATTERN) pen.nr = (r.u8() >> 1) & 0x7f;
}

function readRelativePatterns(r, out, pen, emit) {
  readPatternNR(r, pen);
  let cur = readAbsCoords(r);
  if (emit) out.push(makePattern(cur, pen));
  while (more(r)) {
    readPatternNR(r, pen);
    cur = readRelCoords(r, cur);
    if (emit) out.push(makePattern(cur, pen));
  }
}

function readAbsolutePatterns(r, out, pen, emit) {
  while (more(r)) {
    readPatternNR(r, pen);
    const p = readAbsCoords(r);
    if (emit) out.push(makePattern(p, pen));
  }
}

function readRelativeMediumPatterns(r, out, pen, emit) {
  readPatternNR(r, pen);
  let cur = readAbsCoords(r);
  if (emit) out.push(makePattern(cur, pen));
  while (more(r)) {
    readPatternNR(r, pen);
    cur = readMediumCoords(r, cur);
    if (emit) out.push(makePattern(cur, pen));
  }
}

function readLines(r, out, next) {
  let cur = readAbsCoords(r);
  while (more(r)) {
    const to = next(r, cur);
    out.push({ type: 'line', xFrom: cur.x, yFrom: cur.y, xTo: to.x, yTo: to.y });
    cur = to;
  }
}

function readPriorityBars(r, out, sixteenBit) {
  const bars = new Array(NUM_PRIORITY_BARS);
  for (let i = 0; i < NUM_PRIORITY_BARS; i++) bars[i] = sixteenBit ? r.u16() : r.u8();
  out.push({ type: 'setPriorityBars', bars });
}

function readEmbeddedView(r, out, isVGA) {
  const at = readAbsCoords(r);
  const size = r.u16();
  const finalPosition = r.tell() + size;
  const width = r.u16();
  const height = r.u16();
  const u0 = r.u8();
  const u1 = r.u8();
  const transparentColor = r.u8();
  const u2 = r.u8();
  if (width * height > REASONABLE_PIXELS) throw new Error(`Corrupt pic: embedded image of ${width}x${height}`);
  // (The stored size isn't always exact, so decoding isn't limited to it - only the next command's position is.)
  const sub = new ByteReader(r.data, r.tell());
  const pixels = decodeCel(sub, sub, width, height, transparentColor, isVGA);
  const cmd = { type: 'drawBitmap', x: at.x, y: at.y, width, height, transparentColor, pixels };
  if (u0 || u1 || u2) cmd.unknown = Uint8Array.of(u0, u1, u2);
  out.push(cmd);
  r.seek(Math.min(finalPosition, r.data.length));
}

function readExtendedSCI1(r, pic) {
  const out = pic.commands;
  switch (r.u8()) {
    case 0x00: // PIC_OPX_VGA_SET_PALETTE_ENTRIES: not understood by the original; skip its data.
      while (more(r)) r.skip(1);
      break;
    case 0x01: // PIC_OPX_VGA_EMBEDDED_VIEW
      readEmbeddedView(r, out, true);
      break;
    case 0x02: // PIC_OPX_VGA_SET_PALETTE
      pic.palette = readPaletteAt(r);
      break;
    case 0x03: // PIC_OPX_VGA_PRIORITY_TABLE_EQDIST: low and high band (ignored, as in the original)
      r.skip(4);
      break;
    case 0x04: // PIC_OPX_VGA_PRIORITY_TABLE_EXPLICIT
      readPriorityBars(r, out, false);
      break;
    default:
      break;
  }
}

function readExtendedSCI0(r, pic) {
  const out = pic.commands;
  switch (r.u8()) {
    case PIC_OPX_SET_PALETTE_ENTRY:
      while (more(r)) {
        const index = r.u8();
        const color = r.u8();
        const palette = Math.trunc(index / EGA_PALETTE_SIZE);
        if (palette < 4) out.push({ type: 'setPaletteEntry', palette, index: index % EGA_PALETTE_SIZE, color });
      }
      break;
    case PIC_OPX_SET_PALETTE: {
      const palette = r.u8();
      out.push({ type: 'setPalette', palette, colors: r.bytes(EGA_PALETTE_SIZE).slice() });
      break;
    }
    case 0x02: // PIC_OPX_MONO0
      r.skip(41);
      break;
    case 0x03: // PIC_OPX_MONO1
    case 0x05: // PIC_OPX_MONO3
      r.skip(1);
      break;
    case 0x04: // PIC_OPX_MONO2
    case 0x06: // PIC_OPX_MONO4
      break;
    case 0x07: // PIC_OPX_EMBEDDED_VIEW
      readEmbeddedView(r, out, false);
      break;
    case 0x08: // PIC_OPX_SET_PRIORITY_TABLE
      readPriorityBars(r, out, false);
      break;
    default:
      break;
  }
}

function readVectorCommands(r, pic, isVGA, supportsPen) {
  const out = pic.commands;
  const pen = { code: 0, size: 0, nr: 0 };
  try {
    while (!r.eof) {
      const opcode = r.u8();
      if (opcode === PIC_END) break;
      switch (opcode) {
        case PIC_OP_SET_COLOR: {
          const code = r.u8();
          if (isVGA) out.push({ type: 'setVisual', color: code });
          else out.push({ type: 'setVisual', palette: Math.trunc(code / EGA_PALETTE_SIZE), index: code % EGA_PALETTE_SIZE });
          break;
        }
        case PIC_OP_DISABLE_VISUAL:
          out.push({ type: 'disableVisual' });
          break;
        case PIC_OP_SET_PRIORITY:
          out.push({ type: 'setPriority', value: r.u8() & 0xf });
          break;
        case PIC_OP_DISABLE_PRIORITY:
          out.push({ type: 'disablePriority' });
          break;
        case PIC_OP_RELATIVE_PATTERNS:
          readRelativePatterns(r, out, pen, supportsPen);
          break;
        case PIC_OP_RELATIVE_MEDIUM_LINES:
          readLines(r, out, readMediumCoords);
          break;
        case PIC_OP_RELATIVE_LONG_LINES:
          readLines(r, out, readAbsCoords);
          break;
        case PIC_OP_RELATIVE_SHORT_LINES:
          readLines(r, out, readRelCoords);
          break;
        case PIC_OP_FILL:
          while (more(r)) {
            const p = readAbsCoords(r);
            out.push({ type: 'fill', x: p.x, y: p.y });
          }
          break;
        case PIC_OP_SET_PATTERN:
          pen.code = r.u8();
          // No command of ours is associated with this: the pen style is part of each pattern command.
          if (supportsPen) {
            pen.code &= 0x37;
            pen.size = pen.code & 0x7;
          }
          break;
        case PIC_OP_ABSOLUTE_PATTERNS:
          readAbsolutePatterns(r, out, pen, supportsPen);
          break;
        case PIC_OP_SET_CONTROL:
          out.push({ type: 'setControl', value: r.u8() });
          break;
        case PIC_OP_DISABLE_CONTROL:
          out.push({ type: 'disableControl' });
          break;
        case PIC_OP_RELATIVE_MEDIUM_PATTERNS:
          readRelativeMediumPatterns(r, out, pen, supportsPen);
          break;
        case PIC_OP_OPX:
          if (isVGA) readExtendedSCI1(r, pic);
          else readExtendedSCI0(r, pic);
          break;
        default:
          break; // stray data byte: ignored
      }
    }
  } catch (e) {
    // A truncated resource: keep what was read so far.
    if (!(e instanceof RangeError)) throw e;
  }
}

function readPicVGA11(bytes, pic) {
  if (bytes.length < VGA11_HEADER_SIZE + NUM_PRIORITY_BARS * 2) throw new Error('Corrupt pic: too small to hold an SCI1.1 pic header');
  const r = new ByteReader(bytes);
  r.skip(4); // headerSize (0x26), numPriorities (16), priBandCount
  const celCount = r.u8();
  r.skip(7); // unknown, xVanish, yVanish, viewAngle
  r.u32(); // vectorDataSize
  const vectorDataOffset = r.u32();
  r.skip(8); // priCelOffset, ctlCelOffset
  const paletteOffset = r.u32();
  const celHeaderOffset = r.u32();

  // Priority bands are at offset 40; they become a set priority bars command.
  r.seek(VGA11_HEADER_SIZE);
  readPriorityBars(r, pic.commands, true);

  if (paletteOffset && paletteOffset < bytes.length) {
    pic.palette = readPaletteAt(new ByteReader(bytes, paletteOffset));
    if (pic.palette.compression === PaletteCompression.Unknown) {
      // A stub too short to be a palette (pic 0 of SQ5 and of the template game): the pic gets an empty
      // palette, in the shape it will have once it has been saved and loaded again.
      const w = new ByteWriter(1100);
      writePaletteTo(w, pic.palette, PaletteForm.Short);
      pic.palette = readPaletteAt(new ByteReader(w.toUint8Array()));
    }
  }

  if (celCount && celHeaderOffset + VGA11_CEL_HEADER_SIZE <= bytes.length) {
    const c = new ByteReader(bytes, celHeaderOffset);
    const width = c.u16();
    const height = c.u16();
    const x = c.i16();
    const y = c.i16();
    const transparentColor = c.u8();
    c.skip(3 + 12); // "always 0xa", 2 unknown bytes; total size, rle size, palette offset
    const offsetRLE = c.u32();
    const offsetLiteral = c.u32();
    if (width * height > REASONABLE_PIXELS) throw new Error(`Corrupt pic: background image of ${width}x${height}`);
    if (width > 0 && height > 0) {
      let pixels;
      if (offsetLiteral === 0) {
        // Raw pixels.
        pixels = new Uint8Array(width * height);
        if (transparentColor) pixels.fill(transparentColor);
        pixels.set(bytes.subarray(Math.min(offsetRLE, bytes.length), Math.min(offsetRLE + width * height, bytes.length)));
      } else {
        pixels = decodeCel(
          new ByteReader(bytes, Math.min(offsetRLE, bytes.length)),
          new ByteReader(bytes, Math.min(offsetLiteral, bytes.length)),
          width, height, transparentColor, true,
        );
      }
      // SCI1.1 pics can be 200 pixels high.
      pic.height = Math.min(PIC_HEIGHT_MAX, Math.max(DEFAULT_PIC_HEIGHT, height));
      pic.width = Math.min(PIC_WIDTH_MAX, Math.max(DEFAULT_PIC_WIDTH, width));
      pic.commands.push({ type: 'drawBitmap', x, y, width, height, transparentColor, pixels });
    }
  }

  if (vectorDataOffset < bytes.length) {
    readVectorCommands(new ByteReader(bytes, vectorDataOffset), pic, true, false);
  }
}

/**
 * Parses a pic resource.
 * @param {Uint8Array} bytes decompressed resource payload
 * @param {object} version SCI version traits (uses `PicFormat`)
 * @returns {Pic}
 */
export function readPic(bytes, version) {
  const pic = createPic(version);
  switch (version.PicFormat) {
    case PicFormat.EGA:
      readVectorCommands(new ByteReader(bytes), pic, false, true);
      break;
    case PicFormat.VGA1:
      readVectorCommands(new ByteReader(bytes), pic, true, true);
      break;
    case PicFormat.VGA1_1:
      readPicVGA11(bytes, pic);
      break;
    default:
      throw new Error('SCI2 (SCI32) pics are not supported');
  }
  return pic;
}

// ---- writing -------------------------------------------------------------------------------------

function drawSizeFromCoords(x1, y1, x2, y2) {
  const dx = Math.abs(i16(x1 - x2));
  const dy = Math.abs(i16(y1 - y2));
  if (dx <= 6 && dy <= 7) return DS_SMALL; // keeps the byte below 0xf0
  if (dx <= 0x7f && dy <= 0x6f) return DS_MEDIUM;
  return DS_LARGE;
}

function writeAbsCoordinate(w, x, y) {
  x &= 0xffff;
  y &= 0xffff;
  w.u8(((x >> 4) & 0xf0) | (y >> 8));
  w.u8(x);
  w.u8(y);
}

function writeCoordinate(w, ds, xOld, yOld, x, y) {
  if (ds === DS_LARGE) {
    writeAbsCoordinate(w, x, y);
    return;
  }
  const ux = x & 0xffff, uy = y & 0xffff, uxOld = xOld & 0xffff, uyOld = yOld & 0xffff;
  if (ds === DS_MEDIUM) {
    w.u8(uy < uyOld ? 0x80 | ((uyOld - uy) & 0xff) : uy - uyOld);
    w.u8(x - xOld);
    return;
  }
  let b = 0;
  if (ux < uxOld) b |= ((uxOld - ux) << 4) | 0x80;
  else b |= (ux - uxOld) << 4;
  if (uy < uyOld) b |= (uyOld - uy) | 0x08;
  else b |= uy - uyOld;
  w.u8(b);
}

const LINE_OPCODES = [PIC_OP_RELATIVE_SHORT_LINES, PIC_OP_RELATIVE_MEDIUM_LINES, PIC_OP_RELATIVE_LONG_LINES];
const PEN_OPCODES = [PIC_OP_RELATIVE_PATTERNS, PIC_OP_RELATIVE_MEDIUM_PATTERNS, PIC_OP_ABSOLUTE_PATTERNS];

const patternFlags = (c) => (c.rectangle ? PATTERN_FLAG_RECTANGLE : 0) | (c.usePattern ? PATTERN_FLAG_USE_PATTERN : 0);

/**
 * The lines the original draws (and saves) for a circle command (_CircleHelper). The arithmetic is
 * single precision, as in the original - including its value of pi.
 * @returns {Array<{type:'line', xFrom, yFrom, xTo, yTo}>}
 */
export function circleToLines(circle) {
  const f = Math.fround;
  const x1 = f(circle.xFrom), x2 = f(circle.xTo), y1 = f(circle.yFrom), y2 = f(circle.yTo);
  const PI = f(3.1515926538);
  const twoPi = f(PI * 2);
  const a = f(Math.abs(f(0.5 * f(x2 - x1))));
  const b = f(Math.abs(f(0.5 * f(y2 - y1))));
  const tinc = f(twoPi / f(a + b));
  const centx = f(f(f(x1 + x2) + 0.5) * 0.5);
  const centy = f(f(f(y1 + y2) + 0.5) * 0.5);
  const toInt = (v) => i16(Math.trunc(v));
  const lines = [];
  const xOrig = f(centx + a);
  const yOrig = centy;
  let xFrom = xOrig, yFrom = yOrig;
  for (let t = 0; t < twoPi; t = f(t + tinc)) {
    const xTo = f(centx + f(a * f(Math.cos(t))));
    const yTo = f(centy - f(b * f(Math.sin(t))));
    lines.push({ type: 'line', xFrom: toInt(xFrom), yFrom: toInt(yFrom), xTo: toInt(xTo), yTo: toInt(yTo) });
    xFrom = xTo;
    yFrom = yTo;
    if (lines.length > 4096) break; // degenerate input
  }
  // Close it off...
  lines.push({ type: 'line', xFrom: toInt(xFrom), yFrom: toInt(yFrom), xTo: toInt(xOrig), yTo: toInt(yOrig) });
  return lines;
}

/**
 * Serialises one command. `prev` / `next` are the neighbouring commands (or null), `dsPrev` the coordinate
 * size the previous command used. Returns the coordinate size in effect after this command.
 */
function serializeCommand(w, c, prev, next, dsPrev, pen, ctx) {
  switch (c.type) {
    case 'line': {
      const ds = drawSizeFromCoords(c.xFrom, c.yFrom, c.xTo, c.yTo);
      // Start a new opcode if the previous command was of another kind, ended somewhere else than this line
      // begins, or was written with a smaller coordinate size than this line needs.
      const startNew = !prev || prev.type !== 'line' || c.xFrom !== prev.xTo || c.yFrom !== prev.yTo || ds > dsPrev;
      if (startNew) {
        w.u8(LINE_OPCODES[ds]);
        writeAbsCoordinate(w, c.xFrom, c.yFrom);
        writeCoordinate(w, ds, c.xFrom, c.yFrom, c.xTo, c.yTo);
        return ds;
      }
      writeCoordinate(w, dsPrev, c.xFrom, c.yFrom, c.xTo, c.yTo);
      return dsPrev;
    }

    case 'pattern': {
      if (!ctx.supportsPen) throw new Error('This pic contains pen commands, which are not supported by this version of pic resources');
      const flags = patternFlags(c);
      const size = c.size & 0x7;
      const nrByte = (c.patternNR << 1) & 0xff;
      let startNew = !prev || prev.type !== 'pattern' || patternFlags(prev) !== flags || (prev.size & 0x7) !== size;
      if (!startNew) startNew = drawSizeFromCoords(prev.x, prev.y, c.x, c.y) > dsPrev;
      // (Not in the original:) a pattern number of 120 or more would read back as an opcode in the middle
      // of a run of pen marks, so such a mark always gets an opcode of its own.
      if (!startNew && c.usePattern && nrByte >= 0xf0) startNew = true;
      if (startNew) {
        // The coordinate size to use depends on where the next point is.
        const ds = !next || next.type !== 'pattern' ? DS_LARGE : drawSizeFromCoords(c.x, c.y, next.x, next.y);
        if (!pen.inited || pen.flags !== flags || pen.size !== size) {
          pen.inited = true;
          pen.flags = flags;
          pen.size = size;
          w.u8(PIC_OP_SET_PATTERN);
          w.u8(flags | size);
        }
        w.u8(PEN_OPCODES[ds]);
        if (c.usePattern) w.u8(nrByte);
        // Always start with an absolute coordinate.
        writeAbsCoordinate(w, c.x, c.y);
        return ds;
      }
      if (c.usePattern) w.u8(nrByte);
      writeCoordinate(w, dsPrev, prev.x, prev.y, c.x, c.y);
      return dsPrev;
    }

    case 'fill':
      if (!prev || prev.type !== 'fill') w.u8(PIC_OP_FILL);
      writeAbsCoordinate(w, c.x, c.y);
      return dsPrev;

    case 'setVisual':
      w.u8(PIC_OP_SET_COLOR);
      w.u8(c.color !== undefined ? c.color : c.palette * EGA_PALETTE_SIZE + c.index);
      return dsPrev;

    case 'setPriority':
      w.u8(PIC_OP_SET_PRIORITY);
      w.u8(c.value & 0xf);
      return dsPrev;

    case 'setControl':
      w.u8(PIC_OP_SET_CONTROL);
      w.u8(c.value);
      return dsPrev;

    case 'disableVisual':
      w.u8(PIC_OP_DISABLE_VISUAL);
      return dsPrev;

    case 'disablePriority':
      w.u8(PIC_OP_DISABLE_PRIORITY);
      return dsPrev;

    case 'disableControl':
      w.u8(PIC_OP_DISABLE_CONTROL);
      return dsPrev;

    case 'setPalette':
      if (ctx.isVGA) throw new Error('Set palette commands belong to EGA pics; remove them before saving a VGA pic');
      w.u8(PIC_OP_OPX);
      w.u8(PIC_OPX_SET_PALETTE);
      w.u8(c.palette);
      for (let i = 0; i < EGA_PALETTE_SIZE; i++) w.u8(c.colors[i] ?? 0);
      return dsPrev;

    case 'setPaletteEntry':
      if (ctx.isVGA) throw new Error('Set palette entry commands belong to EGA pics; remove them before saving a VGA pic');
      if (!prev || prev.type !== 'setPaletteEntry') {
        w.u8(PIC_OP_OPX);
        w.u8(PIC_OPX_SET_PALETTE_ENTRY);
      }
      w.u8(c.palette * EGA_PALETTE_SIZE + c.index);
      w.u8(c.color);
      return dsPrev;

    case 'setPriorityBars':
      w.u8(PIC_OP_OPX);
      w.u8(ctx.isVGA ? 0x4 : 0x8); // the opcode is different in EGA vs VGA
      for (let i = 0; i < NUM_PRIORITY_BARS; i++) w.u8(c.bars[i] ?? 0);
      return dsPrev;

    case 'drawBitmap': {
      checkBitmap(c);
      w.u8(PIC_OP_OPX);
      w.u8(ctx.isVGA ? 0x1 : 0x7);
      writeAbsCoordinate(w, c.x, c.y);
      const sizePos = w.tell();
      w.u16(0);
      w.u16(c.width);
      w.u16(c.height);
      w.u8(c.unknown ? c.unknown[0] : 0);
      w.u8(c.unknown ? c.unknown[1] : 0);
      w.u8(c.transparentColor);
      w.u8(c.unknown ? c.unknown[2] : 0);
      if (ctx.isVGA) encodeCelVGA(w, w, c.width, c.height, c.pixels, c.transparentColor);
      else encodeCelEGA(w, c.width, c.height, c.pixels);
      const size = w.tell() - sizePos - 2;
      if (size > 0xffff) throw new Error('The image in this pic is too large to be saved (over 64K once encoded)');
      w.setU16(sizePos, size);
      return dsPrev;
    }

    case 'circle': {
      const lines = circleToLines(c);
      let ds = dsPrev;
      let linePrev = null;
      for (let i = 0; i < lines.length; i++) {
        ds = serializeCommand(w, lines[i], linePrev, i === lines.length - 1 ? next : lines[i + 1], ds, pen, ctx);
        linePrev = lines[i];
      }
      return ds;
    }

    default:
      throw new Error(`Unknown pic command type "${c.type}"`);
  }
}

function serializeAllCommands(w, commands, ctx) {
  let prev = null;
  let ds = DS_SMALL; // initial value doesn't matter
  const pen = { inited: false, flags: 0, size: 0 };
  for (let i = 0; i < commands.length; i++) {
    const c = commands[i];
    ds = serializeCommand(w, c, prev, i === commands.length - 1 ? null : commands[i + 1], ds, pen, ctx);
    prev = c;
  }
  w.u8(PIC_END);
}

function writePicVGA11(pic, traits) {
  const w = new ByteWriter(8192);
  const palette = pic.palette;
  // The file is organised as: [header][priority bands][cel][palette][vector data]
  w.fill(0, VGA11_HEADER_SIZE);

  const barsCommand = pic.commands.find((c) => c.type === 'setPriorityBars');
  const bars = barsCommand ? barsCommand.bars : DEFAULT_PRIORITY_BARS;
  for (let i = 0; i < NUM_PRIORITY_BARS; i++) w.u16(bars[i] ?? 0);
  w.u32(0); // four bytes whose meaning is unknown

  let celCount = 0;
  let celHeaderOffset = 0;
  const cel = pic.commands.find((c) => c.type === 'drawBitmap');
  if (cel) {
    checkBitmap(cel);
    celCount = 1;
    celHeaderOffset = w.tell();
    const rle = new ByteWriter(4096);
    const lit = new ByteWriter(Math.max(1024, cel.width * cel.height));
    encodeCelVGA(rle, lit, cel.width, cel.height, cel.pixels, cel.transparentColor);
    // [cel header][RLE][literal]
    const offsetRLE = celHeaderOffset + VGA11_PIC_CEL_HEADER_SIZE;
    const offsetLiteral = offsetRLE + rle.length;
    const total = rle.length + lit.length;
    w.u16(cel.width).u16(cel.height).u16(cel.x).u16(cel.y);
    w.u8(cel.transparentColor).u8(0x0a).u8(0).u8(0);
    w.u32(total).u32(rle.length);
    w.u32(palette ? offsetLiteral + lit.length : 0);
    w.u32(offsetRLE).u32(offsetLiteral).u32(0);
    // These extra fields exist in the pic cel header:
    w.u16(0x0401).u32(total);
    w.bytes(rle.toUint8Array());
    w.bytes(lit.toUint8Array());
  }

  let paletteOffset = 0;
  if (palette) {
    paletteOffset = w.tell();
    writePaletteTo(w, palette, PaletteForm.Short);
  }

  const vectorDataOffset = w.tell();
  const vector = pic.commands.filter((c) => c.type !== 'drawBitmap' && c.type !== 'setPriorityBars');
  serializeAllCommands(w, vector, { isVGA: true, supportsPen: traits.supportsPenCommands });
  const vectorDataSize = w.tell() - vectorDataOffset;

  w.seek(0);
  w.u16(VGA11_HEADER_SIZE - 2); // headerSize
  w.u8(16); // numPriorities
  w.u8(NUM_PRIORITY_BARS); // priBandCount
  w.u8(celCount);
  w.u8(0);
  w.u16(DEFAULT_X_VANISH).u16(DEFAULT_Y_VANISH).u16(DEFAULT_VIEW_ANGLE);
  w.u32(vectorDataSize).u32(vectorDataOffset);
  w.u32(0).u32(0); // priCelOffset, ctlCelOffset
  w.u32(paletteOffset).u32(celHeaderOffset);
  w.u32(0);
  return w.toUint8Array();
}

/**
 * Serialises a pic.
 * @param {Pic} pic
 * @param {object} version SCI version traits (uses `PicFormat`)
 * @returns {Uint8Array} resource payload (uncompressed)
 */
export function writePic(pic, version) {
  const traits = getPicTraits(version);
  switch (version.PicFormat) {
    case PicFormat.EGA:
    case PicFormat.VGA1: {
      const w = new ByteWriter(4096);
      // The palette comes first, if there is one.
      if (traits.isVGA && pic.palette) {
        w.u8(PIC_OP_OPX);
        w.u8(0x02); // PIC_OPX_VGA_SET_PALETTE
        writePaletteTo(w, pic.palette, PaletteForm.Long);
      }
      serializeAllCommands(w, pic.commands, { isVGA: traits.isVGA, supportsPen: traits.supportsPenCommands });
      return w.toUint8Array();
    }
    case PicFormat.VGA1_1:
      return writePicVGA11(pic, traits);
    default:
      throw new Error('SCI2 (SCI32) pics are not supported');
  }
}

/**
 * Problems the original warns about when saving (PicValidateEGA / PicValidateVGA). Saving is still allowed.
 * @returns {string[]} warnings; empty when the pic looks fine
 */
export function validatePic(pic, version) {
  const warnings = [];
  const traits = getPicTraits(version);
  if (!traits.isVGA) {
    let present = 0;
    for (const c of pic.commands) if (c.type === 'setPalette') present |= 1 << c.palette;
    if ((present & 0xf) !== 0xf) {
      warnings.push('This pic is missing a Set Palette command for one or more of the four palettes.\nThis may lead to unpredictable results when the game draws the pic.');
    }
  } else {
    if (!traits.supportsPenCommands && pic.commands.some((c) => c.type === 'pattern')) {
      warnings.push('This pic contains pen commands, which are not supported by this version of pic resources.');
    }
    if (!pic.commands.some((c) => c.type === 'setPriorityBars')) {
      warnings.push('This pic is missing a Set Priority Bars command\nThis may lead to unpredictable results when the game draws the pic.');
    }
    if (!traits.allowMultipleBitmaps && pic.commands.filter((c) => c.type === 'drawBitmap').length > 1) {
      warnings.push('This pic contains more than one image, but this version of pic resources can only hold one: only the first will be saved.');
    }
  }
  return warnings;
}
