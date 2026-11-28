// Cursor resources: 16x16, two bit planes (SCI0, SCI01 and SCI1; SCI1.1 uses views as cursors).
// Port of SCICompanion's Resources/Cursor.cpp (GPL-2.0-or-later, (c) Philip Fortier).
//
// Model (plain data, structured-cloneable):
//
//   Cursor = {
//     hotspot: { x, y },          the pixel that is "the pointer". SCI0 can only express (0,0) or (8,8);
//                                  later versions (version.GrayScaleCursors) store any position.
//     pixels: Uint8Array(256),    16x16, top-down, row-major, one CursorPixel value per pixel:
//                                    0 = black, 1 = white, 2 = transparent,
//                                    3 = grey in versions with GrayScaleCursors. SCI0 has no grey: the
//                                        bit pattern exists in a few files and is displayed as white.
//     hotspotWords: [n, n] | undefined
//                                  the two raw header words as read (SCI0 keeps junk in them); only used
//                                  to write an unmodified SCI0 cursor back byte-for-byte.
//   }
//
// On disk each pixel is a "mask" bit and a "colour" bit: 00 black, 01 white, 10 transparent, 11 grey.

import { ByteReader, ByteWriter } from '../core/stream.js';
import { EGA_COLORS } from '../core/ega.js';

export const CURSOR_SIZE = 16;
export const CURSOR_RESOURCE_SIZE = 68;
export const CursorPixel = Object.freeze({ Black: 0, White: 1, Transparent: 2, Grey: 3 });

/** A fully transparent cursor with the hot spot at the top left (CreateCursorResource). */
export function createCursor() {
  return { hotspot: { x: 0, y: 0 }, pixels: new Uint8Array(CURSOR_SIZE * CURSOR_SIZE).fill(CursorPixel.Transparent) };
}

export function cloneCursor(cursor) {
  const out = { ...cursor, hotspot: { x: cursor.hotspot.x, y: cursor.hotspot.y }, pixels: cursor.pixels.slice() };
  if (cursor.hotspotWords) out.hotspotWords = [...cursor.hotspotWords];
  return out;
}

function sci0Hotspot(yWord) {
  // Only two choices in SCI0, selected by the low byte of the second word.
  const v = yWord & 0x00ff ? 8 : 0;
  return { x: v, y: v };
}

/**
 * Parses a cursor resource.
 * @param {Uint8Array} bytes decompressed resource data (68 bytes; short data leaves the rest black)
 * @param {object} version SCI version traits (uses `GrayScaleCursors`)
 * @returns {Cursor}
 */
export function readCursor(bytes, version) {
  if (bytes.length < 4) throw new Error('Corrupt cursor: the data ends unexpectedly');
  const r = new ByteReader(bytes);
  const xWord = r.u16();
  const yWord = r.u16();
  const cursor = {
    hotspot: version?.GrayScaleCursors ? { x: xWord, y: yWord } : sci0Hotspot(yWord),
    pixels: new Uint8Array(CURSOR_SIZE * CURSOR_SIZE),
    hotspotWords: [xWord, yWord],
  };
  const pixels = cursor.pixels;
  // 16 rows of mask bits, then 16 rows of colour bits; bit 15 is the leftmost pixel.
  for (let plane = 0; plane < 2; plane++) {
    for (let row = 0; row < CURSOR_SIZE && r.remaining >= 2; row++) {
      const bits = r.u16();
      for (let x = 0; x < CURSOR_SIZE; x++) {
        if (bits & (0x8000 >> x)) pixels[row * CURSOR_SIZE + x] |= plane === 0 ? 2 : 1;
      }
    }
  }
  return cursor;
}

/**
 * The hot spot a cursor will really have once saved for `version` (SetPlacement's rule for SCI0:
 * anything left of / above 4 snaps to (0,0), everything else to (8,8)). Use it to constrain editing.
 */
export function constrainCursorHotspot(x, y, version) {
  if (version?.GrayScaleCursors) {
    return { x: Math.max(0, Math.min(CURSOR_SIZE - 1, x)), y: Math.max(0, Math.min(CURSOR_SIZE - 1, y)) };
  }
  const v = x < 4 && y < 4 ? 0 : 8;
  return { x: v, y: v };
}

/**
 * Serialises a cursor.
 * @param {Cursor} cursor
 * @param {object} version SCI version traits (uses `GrayScaleCursors`)
 * @returns {Uint8Array} 68 bytes
 */
export function writeCursor(cursor, version) {
  const w = new ByteWriter(CURSOR_RESOURCE_SIZE);
  const { x, y } = cursor.hotspot;
  if (version?.GrayScaleCursors) {
    w.u16(x).u16(y);
  } else {
    const raw = cursor.hotspotWords;
    const snapped = y >= 4 || x >= 4 ? 8 : 0;
    // Keep the original header words when they still say the same thing; otherwise write what SCICompanion does.
    if (raw && sci0Hotspot(raw[1]).y === snapped) w.u16(raw[0]).u16(raw[1]);
    else w.u16(0).u16(snapped ? 0x00ff : 0);
  }
  const pixels = cursor.pixels;
  for (let plane = 0; plane < 2; plane++) {
    const flag = plane === 0 ? 2 : 1;
    for (let row = 0; row < CURSOR_SIZE; row++) {
      let bits = 0;
      for (let col = 0; col < CURSOR_SIZE; col++) if (pixels[row * CURSOR_SIZE + col] & flag) bits |= 0x8000 >> col;
      w.u16(bits);
    }
  }
  return w.toUint8Array();
}

/**
 * Colours for displaying CursorPixel values, as 0xAABBGGRR words (see core/ega.js). Transparent pixels
 * get alpha 0. Grey is light grey where the version has grey-scale cursors and white otherwise.
 * @returns {Uint32Array} 4 entries indexed by CursorPixel
 */
export function cursorRGBA32(version) {
  const rgba = ([r, g, b]) => (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
  return Uint32Array.of(rgba(EGA_COLORS[0]), rgba(EGA_COLORS[15]), 0, rgba(EGA_COLORS[version?.GrayScaleCursors ? 7 : 15]));
}

/** The cursor as a {width, height, pixels} buffer (sharing `pixels`) for the drawing primitives in raster-ops.js. */
export function cursorBuffer(cursor) {
  return { width: CURSOR_SIZE, height: CURSOR_SIZE, pixels: cursor.pixels };
}
