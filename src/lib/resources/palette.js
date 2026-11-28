// VGA palettes (SCI1 - SCI1.1): the palette resource itself, and the palettes embedded in views and pics.
// Port of SCICompanion's Resources/PaletteOperations.cpp (GPL-2.0-or-later, (c) Philip Fortier).
//
// Model (plain data, structured-cloneable):
//
//   Palette = {
//     colors: Array(256) of { r, g, b, used },
//         `used` is the raw per-entry flag byte of the file format (SCICompanion's rgbReserved):
//         0 = entry not used by this palette (the global palette shows through), non-zero = used.
//         The global palette (999) normally has 1; palettes embedded in views/pics normally use 3 for
//         "their" colours and 0 elsewhere. Booleans are accepted when writing (true -> 1).
//     mapping: Uint8Array(256),
//         the colour mapping table of the long (SCI1.0) form; identity for anything SCICompanion wrote.
//         It is kept only so files round-trip: nothing in this library looks colours up through it.
//     compression: 'none' | 'header' | 'unknown',
//         on-disk form the palette was read from: 'none' = long SCI1.0 form (260 byte preamble + 256
//         four-byte entries), 'header' = short SCI1.1 form (37 byte header + a run of entries),
//         'unknown' = created in memory.
//     entryType: 'threeByte' | 'fourByte' | 'unknown',
//         whether the stored entries carried the `used` byte.
//     -- details kept so that unmodified palettes write back byte-for-byte --
//     header: Uint8Array(37) | null   raw header of the short form (it contains junk Sierra left behind),
//     rangeStart, rangeCount          the run of entries the short form stored,
//     timestamp                       the 4 bytes that follow the mapping table in the long form.
//   }

import { ByteReader, ByteWriter } from '../core/stream.js';
import { EGA_COLORS } from '../core/ega.js';
import { ResourceType } from '../core/resource-types.js';

export const PALETTE_SIZE = 256;
export const PaletteCompression = Object.freeze({ Unknown: 'unknown', None: 'none', Header: 'header' });
export const PaletteEntryType = Object.freeze({ Unknown: 'unknown', ThreeByte: 'threeByte', FourByte: 'fourByte' });
/** On-disk layouts. `Long` is the SCI1.0 palette (1284 bytes), `Short` the SCI1.1 one (37 byte header). */
export const PaletteForm = Object.freeze({ Long: 'long', Short: 'short' });
/** Number of the palette resource that acts as the game's global palette. */
export const GLOBAL_PALETTE_NUMBER = 999;

const SHORT_HEADER_SIZE = 37;
const LONG_PREAMBLE_SIZE = 260;
const SCI_PAL_FORMAT_VARIABLE = 0; // 4 bytes per entry: used, r, g, b
const SCI_PAL_FORMAT_CONSTANT = 1; // 3 bytes per entry: r, g, b

// Offsets inside the 37 byte short-form header (struct PaletteHeader in the original).
const H_MARKER = 0; // usually 0x0e
const H_ALWAYS1 = 10; // u16
const H_OFFSET_TO_END = 13; // u16: entrySize * count + 22 (distance from the end of this field to the end of the palette)
const H_GLOBAL_MARKER = 15; // u32, usually the text "999\0"
const H_COLOR_START = 25; // u8
const H_COLOR_COUNT = 29; // u16
const H_UNKNOWN7 = 31; // u8, 3 in files SCICompanion writes ("needed for SQ5 views to work")
const H_FORMAT = 32; // u8

/** @returns a new palette: 256 unused black entries, identity mapping. */
export function createPalette() {
  const colors = new Array(PALETTE_SIZE);
  for (let i = 0; i < PALETTE_SIZE; i++) colors[i] = { r: 0, g: 0, b: 0, used: 0 };
  const mapping = new Uint8Array(PALETTE_SIZE);
  for (let i = 0; i < PALETTE_SIZE; i++) mapping[i] = i;
  return {
    colors,
    mapping,
    compression: PaletteCompression.Unknown,
    entryType: PaletteEntryType.Unknown,
    header: null,
    rangeStart: 0,
    rangeCount: PALETTE_SIZE,
    timestamp: 0,
  };
}

/** Deep copy. */
export function clonePalette(palette) {
  return {
    ...palette,
    colors: palette.colors.map((c) => ({ r: c.r, g: c.g, b: c.b, used: c.used })),
    mapping: palette.mapping ? palette.mapping.slice() : createPalette().mapping,
    header: palette.header ? palette.header.slice() : null,
  };
}

function usedByte(used) {
  if (used === true) return 1;
  if (!used) return 0;
  return used & 0xff;
}

/** True when both palettes have identical colours and `used` flags (what the original's operator== compares, minus junk). */
export function palettesEqual(a, b) {
  if (!a || !b) return a === b;
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const x = a.colors[i], y = b.colors[i];
    if (x.r !== y.r || x.g !== y.g || x.b !== y.b || usedByte(x.used) !== usedByte(y.used)) return false;
  }
  return true;
}

/** Like palettesEqual but ignores the `used` flags (DoPalettesMatch in the original). */
export function paletteColorsMatch(a, b) {
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const x = a.colors[i], y = b.colors[i];
    if (x.r !== y.r || x.g !== y.g || x.b !== y.b) return false;
  }
  return true;
}

// ---- reading -------------------------------------------------------------------------------------

/**
 * Reads a palette that starts at the reader's current position (a palette resource, or one embedded in
 * a view or pic). Both on-disk forms are detected automatically. The reader is left just past the last
 * entry that was read. Truncated or corrupt data yields black, unused entries rather than an error.
 * @param {ByteReader} reader
 * @returns {Palette}
 */
export function readPaletteAt(reader) {
  const palette = createPalette();
  const start = reader.tell();
  const d = reader.data;
  if (reader.remaining < SHORT_HEADER_SIZE) return palette; // "a special case for pic 0 in SQ5"

  const marker = d[start + H_MARKER];
  const colorCountField = d[start + H_COLOR_COUNT] | (d[start + H_COLOR_COUNT + 1] << 8);
  let format, offset, colorStart, colorCount;
  // [00],[01] is the beginning of a colour mapping table: the long form.
  if ((marker === 0 && d[start + 1] === 1) || (marker === 0 && colorCountField === 0)) {
    palette.compression = PaletteCompression.None;
    format = SCI_PAL_FORMAT_VARIABLE;
    offset = LONG_PREAMBLE_SIZE;
    colorStart = 0;
    colorCount = PALETTE_SIZE;
    const n = Math.min(PALETTE_SIZE, reader.remaining);
    palette.mapping.set(d.subarray(start, start + n));
    if (reader.remaining >= LONG_PREAMBLE_SIZE) palette.timestamp = new ByteReader(d, start + PALETTE_SIZE).u32();
  } else {
    palette.compression = PaletteCompression.Header;
    palette.header = d.slice(start, start + SHORT_HEADER_SIZE);
    format = d[start + H_FORMAT];
    offset = SHORT_HEADER_SIZE;
    colorStart = d[start + H_COLOR_START];
    colorCount = colorCountField;
  }
  if (format !== SCI_PAL_FORMAT_CONSTANT && format !== SCI_PAL_FORMAT_VARIABLE) {
    throw new Error(`Invalid palette (unknown entry format ${format})`);
  }
  palette.entryType = format === SCI_PAL_FORMAT_CONSTANT ? PaletteEntryType.ThreeByte : PaletteEntryType.FourByte;

  let pos = Math.min(start + offset, d.length);
  const end = colorStart + colorCount;
  if (end <= PALETTE_SIZE) {
    palette.rangeStart = colorStart;
    palette.rangeCount = colorCount;
    const entrySize = format === SCI_PAL_FORMAT_CONSTANT ? 3 : 4;
    for (let i = colorStart; i < end && pos + entrySize <= d.length; i++, pos += entrySize) {
      const c = palette.colors[i];
      if (format === SCI_PAL_FORMAT_CONSTANT) {
        c.used = 1;
        c.r = d[pos]; c.g = d[pos + 1]; c.b = d[pos + 2];
      } else {
        c.used = d[pos];
        c.r = d[pos + 1]; c.g = d[pos + 2]; c.b = d[pos + 3];
      }
    }
  } else {
    // Corrupt palette: leave everything black and forget the header so a later write is well-formed.
    palette.header = null;
    palette.rangeStart = 0;
    palette.rangeCount = PALETTE_SIZE;
  }
  reader.seek(pos);
  return palette;
}

/**
 * Parses a palette resource (either on-disk form).
 * @param {Uint8Array} bytes
 * @returns {Palette}
 */
export function readPalette(bytes) {
  return readPaletteAt(new ByteReader(bytes));
}

// ---- writing -------------------------------------------------------------------------------------

function writeLong(w, palette) {
  const mapping = palette.mapping;
  for (let i = 0; i < PALETTE_SIZE; i++) w.u8(mapping ? mapping[i] : i);
  // "There seem to be 4 bytes of zeroes following that"
  w.u32(palette.compression === PaletteCompression.None ? (palette.timestamp ?? 0) : 0);
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const c = palette.colors[i];
    w.u8(usedByte(c.used)).u8(c.r).u8(c.g).u8(c.b);
  }
}

function isBlackUnused(c) {
  return !c.used && !c.r && !c.g && !c.b;
}

function writeShort(w, palette) {
  let header;
  let start = 0, count = PALETTE_SIZE, format = SCI_PAL_FORMAT_VARIABLE;
  let preserved = false;
  if (palette.compression === PaletteCompression.Header && palette.header && palette.header.length === SHORT_HEADER_SIZE) {
    // Reuse the layout the palette was read with, as long as it can still express the colours.
    start = palette.rangeStart;
    count = palette.rangeCount;
    format = palette.entryType === PaletteEntryType.ThreeByte ? SCI_PAL_FORMAT_CONSTANT : SCI_PAL_FORMAT_VARIABLE;
    preserved = true;
    for (let i = 0; i < PALETTE_SIZE && preserved; i++) {
      const c = palette.colors[i];
      if (i < start || i >= start + count) preserved = isBlackUnused(c);
      else if (format === SCI_PAL_FORMAT_CONSTANT) preserved = usedByte(c.used) === 1;
    }
  }
  if (preserved) {
    header = palette.header.slice();
  } else {
    // What SCICompanion writes (WritePaletteShortForm): all 256 entries, four bytes each.
    start = 0; count = PALETTE_SIZE; format = SCI_PAL_FORMAT_VARIABLE;
    header = new Uint8Array(SHORT_HEADER_SIZE);
    header[H_MARKER] = 0x0e;
    header[H_ALWAYS1] = 1;
    const toEnd = 4 * count + 22;
    header[H_OFFSET_TO_END] = toEnd & 0xff;
    header[H_OFFSET_TO_END + 1] = toEnd >> 8;
    header[H_GLOBAL_MARKER] = 0x39; header[H_GLOBAL_MARKER + 1] = 0x39; header[H_GLOBAL_MARKER + 2] = 0x39; // "999"
    header[H_COLOR_START] = start;
    header[H_COLOR_COUNT] = count & 0xff;
    header[H_COLOR_COUNT + 1] = count >> 8;
    header[H_UNKNOWN7] = 3;
    header[H_FORMAT] = format;
  }
  w.bytes(header);
  for (let i = start; i < start + count; i++) {
    const c = palette.colors[i];
    if (format === SCI_PAL_FORMAT_VARIABLE) w.u8(usedByte(c.used));
    w.u8(c.r).u8(c.g).u8(c.b);
  }
}

/**
 * Appends a palette to a writer in the given on-disk form.
 * @param {ByteWriter} writer
 * @param {Palette} palette
 * @param {'long'|'short'} form PaletteForm
 */
export function writePaletteTo(writer, palette, form) {
  if (form === PaletteForm.Short) writeShort(writer, palette);
  else writeLong(writer, palette);
  return writer;
}

/**
 * Appends a palette in the form the game version uses for palette resources and embedded palettes:
 * short (SCI1.1) when `version.sci11Palettes`, long (SCI1.0) otherwise.
 */
export function writePaletteAt(writer, palette, version) {
  return writePaletteTo(writer, palette, version.sci11Palettes ? PaletteForm.Short : PaletteForm.Long);
}

/** Bytes of a palette in an explicit form. */
export function paletteToBytes(palette, form) {
  return writePaletteTo(new ByteWriter(1300), palette, form).toUint8Array();
}

/**
 * Serialises a palette resource.
 * @param {Palette} palette
 * @param {object} version SCI version traits (uses `sci11Palettes`)
 * @returns {Uint8Array}
 */
export function writePalette(palette, version) {
  return writePaletteAt(new ByteWriter(1300), palette, version).toUint8Array();
}

// ---- display helpers -----------------------------------------------------------------------------

/**
 * Palette as 0xAABBGGRR words (alpha always 0xff), ready to index into a Uint32Array view of ImageData.
 * @param {Palette|{colors:Array}} palette
 * @returns {Uint32Array} 256 entries
 */
export function paletteToRGBA32(palette) {
  const out = new Uint32Array(PALETTE_SIZE);
  const colors = palette.colors;
  const n = Math.min(PALETTE_SIZE, colors.length);
  for (let i = 0; i < n; i++) {
    const c = colors[i];
    out[i] = (0xff000000 | (c.b << 16) | (c.g << 8) | c.r) >>> 0;
  }
  for (let i = n; i < PALETTE_SIZE; i++) out[i] = 0xff000000;
  return out;
}

/** Squared RGB distance (GetColorDistanceRGB). */
export function colorDistanceRGB(r1, g1, b1, r2, g2, b2) {
  const dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
  return dr * dr + dg * dg + db * db;
}

/** Colour difference weighted by CCIR 601 luminosity (GetColorDistanceCCIR). */
export function colorDistanceCCIR(r1, g1, b1, r2, g2, b2) {
  const luma1 = (r1 * 299 + g1 * 587 + b1 * 114) / (255.0 * 1000);
  const luma2 = (r2 * 299 + g2 * 587 + b2 * 114) / (255.0 * 1000);
  const lumadiff = luma1 - luma2;
  const dr = (r1 - r2) / 255.0, dg = (g1 - g2) / 255.0, db = (b1 - b2) / 255.0;
  return (dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114) * 0.75 + lumadiff * lumadiff;
}

/**
 * Index of the palette entry closest to (r, g, b). Ties go to the lowest index, as in the original.
 * @param {Array<{r:number,g:number,b:number,used?:number}>} colors e.g. `palette.colors`
 * @param {object} [options]
 * @param {boolean} [options.usedOnly=false] only consider entries whose `used` flag is non-zero
 * @param {number} [options.exclude=-1] an index never to return (typically the transparent colour)
 * @param {number} [options.count=colors.length] only consider the first `count` entries
 * @param {'rgb'|'ccir'} [options.metric='rgb']
 * @returns {number} best index, or -1 when no entry is eligible
 */
export function findNearestColor(colors, r, g, b, { usedOnly = false, exclude = -1, count = colors.length, metric = 'rgb' } = {}) {
  const dist = metric === 'ccir' ? colorDistanceCCIR : colorDistanceRGB;
  let best = -1;
  let bestDistance = Infinity;
  const n = Math.min(count, colors.length);
  for (let i = 0; i < n; i++) {
    if (i === exclude) continue;
    const c = colors[i];
    if (usedOnly && !c.used) continue;
    const dd = dist(r, g, b, c.r, c.g, c.b);
    if (dd < bestDistance) {
      bestDistance = dd;
      best = i;
    }
  }
  return best;
}

/** Number of entries with a non-zero `used` flag. */
export function countUsedColors(palette) {
  let n = 0;
  for (const c of palette.colors) if (c.used) n++;
  return n;
}

function freezePalette(p) {
  for (const c of p.colors) Object.freeze(c);
  Object.freeze(p.colors);
  return Object.freeze(p);
}

/**
 * The fixed EGA palette in Palette shape. Entries 0-15 are the EGA colours (used = 1); the 16 colours
 * repeat through the rest of the table with used = 0 (like the original's g_egaColorsExtended), so any
 * byte indexes a sensible colour while "used only" matching sees exactly 16 colours. Frozen: clone to edit.
 */
export const EGA_PALETTE = (() => {
  const p = createPalette();
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const [r, g, b] = EGA_COLORS[i & 15];
    p.colors[i] = { r, g, b, used: i < 16 ? 1 : 0 };
  }
  return freezePalette(p);
})();

// ---- global palette ------------------------------------------------------------------------------

/**
 * PaletteComponent::MergeFromOther: every entry of `palette` that is unused (used == 0) is replaced by
 * the global palette's entry (colour and flag). Returns a new palette; neither input is modified.
 * @param {Palette} palette
 * @param {Palette|null} globalPalette
 */
export function mergePalette(palette, globalPalette) {
  const out = clonePalette(palette);
  if (globalPalette) {
    for (let i = 0; i < PALETTE_SIZE; i++) {
      if (!out.colors[i].used) {
        const g = globalPalette.colors[i];
        out.colors[i] = { r: g.r, g: g.g, b: g.b, used: g.used };
      }
    }
  }
  return out;
}

/**
 * The palette a view or pic should be displayed with (CResourceMap::GetMergedPalette): its embedded
 * palette (or an empty one when it has none) with the unused entries filled in from the global palette.
 * @param {Palette|null} embedded the resource's own palette, if any
 * @param {Palette|null} globalPalette usually palette resource 999
 * @returns {Palette} always a fresh object
 */
export function getMergedPalette(embedded, globalPalette) {
  return mergePalette(embedded ?? createPalette(), globalPalette);
}

/**
 * Reads the game's global palette (palette resource 999 by default).
 * @param {{getData(type:number, number:number): Uint8Array|undefined}} game a core Game
 * @returns {Palette|null} null when the game has no such resource (e.g. EGA games) or it can't be read
 */
export function loadGlobalPalette(game, number = GLOBAL_PALETTE_NUMBER) {
  let data;
  try {
    data = game.getData(ResourceType.Palette, number);
  } catch {
    return null;
  }
  return data ? readPalette(data) : null;
}

/**
 * Convenience: the display palette for a view/pic of `game` - `EGA_PALETTE` for EGA resources without a
 * palette of their own in a game with no palette resources, otherwise the merged VGA palette.
 * @param {object} game core Game
 * @param {Palette|null} embedded
 * @param {number} [fallbackPaletteNumber=999]
 */
export function getDisplayPalette(game, embedded, fallbackPaletteNumber = GLOBAL_PALETTE_NUMBER) {
  const global = loadGlobalPalette(game, fallbackPaletteNumber);
  if (!embedded && !global) return EGA_PALETTE;
  return getMergedPalette(embedded, global);
}

// ---- palette editor operations (all return a new palette) -------------------------------------------

/**
 * Sets one entry. `used` defaults to keeping the entry's current flag, or 1 if it was unused.
 */
export function setPaletteColor(palette, index, r, g, b, used) {
  const out = clonePalette(palette);
  const prev = out.colors[index];
  out.colors[index] = { r: r & 0xff, g: g & 0xff, b: b & 0xff, used: used === undefined ? (prev.used || 1) : usedByte(used) };
  return out;
}

/** Sets the `used` flag of a set of entries. */
export function setPaletteUsed(palette, indices, used) {
  const out = clonePalette(palette);
  for (const i of indices) out.colors[i].used = usedByte(used);
  return out;
}

/**
 * Gradient across entries start..endInclusive (GradientDialog). `linear`: colorA at `start` blending to
 * colorB at the end. `center`: colorB in the middle of the range blending out to colorA at both edges.
 * @param {{r,g,b}} colorA @param {{r,g,b}} colorB
 * @param {'linear'|'center'} [type='linear']
 */
export function applyPaletteGradient(palette, start, endInclusive, colorA, colorB, type = 'linear') {
  const out = clonePalette(palette);
  const mix = (progression1000, dest, one, two) => {
    const p = Math.min(1000, progression1000);
    const inv = 1000 - p;
    dest.r = Math.trunc((p * one.r + inv * two.r) / 1000);
    dest.g = Math.trunc((p * one.g + inv * two.g) / 1000);
    dest.b = Math.trunc((p * one.b + inv * two.b) / 1000);
  };
  if (type === 'center') {
    const center = Math.trunc((start + endInclusive) / 2);
    const span = Math.max(1, center - start);
    for (let i = start; i <= endInclusive; i++) mix(Math.trunc((Math.abs(center - i) * 1000) / span), out.colors[i], colorA, colorB);
  } else {
    const span = Math.max(1, endInclusive - start);
    for (let i = start; i <= endInclusive; i++) mix(Math.trunc(((endInclusive - i) * 1000) / span), out.colors[i], colorA, colorB);
  }
  return out;
}

/**
 * Rotates the entries start..endInclusive by one position (palette cycling preview / "cycle left/right").
 * @param {boolean} [forward=true] forward: entry i takes the colour of entry i + 1 (as the original's
 *   "cycle forward"); backward: entry i takes the colour of entry i - 1. Both wrap inside the range.
 */
export function cyclePalette(palette, start, endInclusive, forward = true) {
  const out = clonePalette(palette);
  const offset = forward ? 1 : -1;
  for (let i = start; i <= endInclusive; i++) {
    let old = i + offset;
    if (old < start) old = endInclusive;
    if (old > endInclusive) old = start;
    const c = palette.colors[old];
    out.colors[i] = { r: c.r, g: c.g, b: c.b, used: c.used };
  }
  return out;
}

// ---- Microsoft RIFF .pal import / export --------------------------------------------------------------

/**
 * Loads a RIFF "PAL " file into a palette starting at `startIndex` (LoadPALFile). Loaded entries are marked used.
 * @returns {Palette} a new palette
 */
export function importPalFile(bytes, palette = createPalette(), startIndex = 0) {
  const r = new ByteReader(bytes);
  if (bytes.length < 24 || r.u32() !== 0x46464952) throw new Error('Not a RIFF palette (.pal) file');
  r.u32(); // file size
  if (r.u32() !== 0x204c4150) throw new Error('Not a RIFF palette (.pal) file');
  r.u32(); // "data"
  r.u32(); // chunk size
  r.u16(); // version
  const entries = r.u16();
  const out = clonePalette(palette);
  for (let i = 0; i < entries && r.remaining >= 4; i++) {
    const red = r.u8(), green = r.u8(), blue = r.u8();
    r.u8();
    if (i + startIndex < PALETTE_SIZE) out.colors[i + startIndex] = { r: red, g: green, b: blue, used: 1 };
  }
  return out;
}

/** Saves `count` entries starting at `startIndex` as a RIFF "PAL " file (SavePALFile). */
export function exportPalFile(palette, startIndex = 0, count = PALETTE_SIZE) {
  const w = new ByteWriter(24 + count * 4);
  const dataSize = count * 4 + 4;
  w.string('RIFF').u32(dataSize + 12).string('PAL ').string('data').u32(dataSize).u16(0x0300).u16(count);
  for (let i = 0; i < count; i++) {
    const c = palette.colors[i + startIndex];
    w.u8(c.r).u8(c.g).u8(c.b).u8(usedByte(c.used));
  }
  return w.toUint8Array();
}
