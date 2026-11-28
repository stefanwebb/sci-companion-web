// Font resources (1 bit per pixel bitmap fonts), identical in SCI0 - SCI1.1 apart from the number of characters.
// Port of SCICompanion's Resources/Font.cpp and FontOperations.cpp (GPL-2.0-or-later, (c) Philip Fortier).
//
// Model (plain data, structured-cloneable):
//
//   Font = {
//     lineHeight: number,          vertical advance between lines of text, in pixels (1..128 is sensible).
//     chars: FontChar[],           index = character code. SCI0 fonts always have 128 characters;
//                                  later versions (version.FontExtendedChars) allow 1..256.
//   }
//   FontChar = {
//     width, height: number,       0..255 each (the editor limits them to 1..127). Characters need not
//                                  share a height; text is drawn with their top edges aligned.
//     pixels: Uint8Array(width * height)   top-down, row-major; 1 = ink, 0 = background.
//   }
//
// A FontChar has the same {width, height, pixels} shape as a view cel, so the drawing primitives in
// raster-ops.js work on it directly (draw with colour 1, erase with colour 0).

import { ByteReader, ByteWriter } from '../core/stream.js';

export const SCI0_FONT_CHAR_COUNT = 128;
export const MAX_FONT_CHAR_COUNT = 256;
export const MAX_FONT_CHAR_SIZE = 127;
export const MAX_FONT_LINE_HEIGHT = 128;
/** Ink / background pixel values of FontChar.pixels. */
export const FontPixel = Object.freeze({ Background: 0, Ink: 1 });

const CHAR_TABLE_OFFSET = 6;

/** @returns {FontChar} a blank character */
export function createFontChar(width = 8, height = 8) {
  return { width, height, pixels: new Uint8Array(width * height) };
}

export function cloneFontChar(ch) {
  return { ...ch, pixels: ch.pixels.slice() };
}

export function cloneFont(font) {
  return { ...font, chars: font.chars.map(cloneFontChar) };
}

/**
 * The number of characters a font may have in a game version (FontTraits::ValidateCharCount):
 * always 128 without extended character support, otherwise `wanted` clamped to 1..256.
 */
export function validFontCharCount(version, wanted = SCI0_FONT_CHAR_COUNT) {
  if (!version?.FontExtendedChars) return SCI0_FONT_CHAR_COUNT;
  return Math.max(1, Math.min(MAX_FONT_CHAR_COUNT, wanted));
}

/**
 * A new font of blank 8x8 characters (CreateDefaultFontResource), line height 8.
 * @param {object} version SCI version traits
 * @param {number} [charCount=128] honoured only when the version supports extended fonts
 */
export function createFont(version, charCount = SCI0_FONT_CHAR_COUNT) {
  const n = validFontCharCount(version, charCount);
  const chars = [];
  for (let i = 0; i < n; i++) chars.push(createFontChar(8, 8));
  return { lineHeight: 8, chars };
}

/**
 * Parses a font resource.
 * @param {Uint8Array} bytes decompressed resource data
 * @param {object} [version] unused (the format doesn't vary); accepted for codec uniformity
 * @returns {Font}
 */
export function readFont(bytes, version) { // eslint-disable-line no-unused-vars
  const r = new ByteReader(bytes);
  let count, lineHeight;
  try {
    r.u16(); // always 0, purpose unknown
    count = Math.min(MAX_FONT_CHAR_COUNT, r.u16());
    lineHeight = r.u16();
  } catch {
    throw new Error('Corrupt font: the data ends unexpectedly');
  }
  const font = { lineHeight, chars: [] };
  const d = bytes;
  for (let i = 0; i < count; i++) {
    const at = CHAR_TABLE_OFFSET + i * 2;
    const offset = at + 1 < d.length ? d[at] | (d[at + 1] << 8) : d.length;
    if (offset + 2 > d.length) {
      // Truncated: keep the character slot so indices still match character codes.
      font.chars.push(createFontChar(0, 0));
      continue;
    }
    // (Width comes before height, contrary to some old format documentation.)
    const width = d[offset];
    const height = d[offset + 1];
    const pixels = new Uint8Array(width * height);
    const bytesPerRow = (width + 7) >> 3;
    let p = offset + 2;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let b = 0; b < bytesPerRow; b++, p++) {
        if (p >= d.length) break;
        const value = d[p];
        const end = Math.min(width, (b + 1) * 8);
        for (let x = b * 8, bit = 7; x < end; x++, bit--) pixels[row + x] = (value >> bit) & 1;
      }
    }
    font.chars.push({ width, height, pixels });
  }
  return font;
}

/**
 * Serialises a font. Any non-zero pixel counts as ink.
 * @param {Font} font
 * @param {object} [version] when given, the character count is checked against what the version supports
 * @returns {Uint8Array}
 */
export function writeFont(font, version) {
  const count = font.chars.length;
  if (count < 1 || count > MAX_FONT_CHAR_COUNT) throw new Error(`A font needs between 1 and ${MAX_FONT_CHAR_COUNT} characters (this one has ${count})`);
  if (version && !version.FontExtendedChars && count !== SCI0_FONT_CHAR_COUNT) {
    throw new Error(`Fonts in this version of SCI must have exactly ${SCI0_FONT_CHAR_COUNT} characters (this one has ${count})`);
  }
  const w = new ByteWriter(2048);
  w.u16(0);
  w.u16(count);
  w.u16(font.lineHeight);
  w.fill(0, count * 2);
  for (let i = 0; i < count; i++) {
    const ch = font.chars[i];
    if (ch.width > 255 || ch.height > 255) throw new Error(`Character ${i} is ${ch.width}x${ch.height}; the limit is 255x255`);
    w.setU16(CHAR_TABLE_OFFSET + i * 2, w.tell());
    w.u8(ch.width).u8(ch.height);
    const bytesPerRow = (ch.width + 7) >> 3;
    for (let y = 0; y < ch.height; y++) {
      const row = y * ch.width;
      for (let b = 0; b < bytesPerRow; b++) {
        let out = 0;
        const end = Math.min(ch.width, (b + 1) * 8);
        for (let x = b * 8, bit = 7; x < end; x++, bit--) if (ch.pixels[row + x]) out |= 1 << bit;
        w.u8(out);
      }
    }
  }
  if (w.length > 0xffff) throw new Error(`Font is too large (${w.length} bytes; the limit is 65535)`);
  return w.toUint8Array();
}

/** Label for a character in an editor list, like the original's: "A (65)", or "(10)" for control codes. */
export function fontCharLabel(code) {
  return code < 32 ? `(${code})` : `${String.fromCharCode(code)} (${code})`;
}

/**
 * Measures a string: width is the sum of character widths (SCI draws glyphs edge to edge),
 * height is one line. Characters missing from the font measure 0.
 * @param {string} text single-byte text; '\n' is not interpreted
 */
export function measureText(font, text) {
  let width = 0;
  for (let i = 0; i < text.length; i++) width += font.chars[text.charCodeAt(i) & 0xff]?.width ?? 0;
  return { width, height: font.lineHeight };
}

/**
 * Renders text into a 1-bit buffer (1 = ink), for font previews. Lines are split on '\n' and placed
 * `lineHeight` apart; glyphs are top-aligned within their line, as the interpreter draws them.
 * @returns {{width:number, height:number, pixels:Uint8Array}}
 */
export function renderText(font, text) {
  const lines = text.split('\n');
  const width = Math.max(1, ...lines.map((l) => measureText(font, l).width));
  let height = 1;
  lines.forEach((line, n) => {
    for (let i = 0; i < line.length; i++) {
      const ch = font.chars[line.charCodeAt(i) & 0xff];
      if (ch) height = Math.max(height, n * font.lineHeight + ch.height);
    }
  });
  height = Math.max(height, lines.length * font.lineHeight);
  const pixels = new Uint8Array(width * height);
  lines.forEach((line, n) => {
    let x0 = 0;
    const y0 = n * font.lineHeight;
    for (let i = 0; i < line.length; i++) {
      const ch = font.chars[line.charCodeAt(i) & 0xff];
      if (!ch) continue;
      for (let y = 0; y < ch.height; y++) {
        for (let x = 0; x < ch.width; x++) {
          if (ch.pixels[y * ch.width + x]) pixels[(y0 + y) * width + x0 + x] = 1;
        }
      }
      x0 += ch.width;
    }
  });
  return { width, height, pixels };
}

/**
 * Builds a font from glyph bitmaps rendered elsewhere - e.g. by drawing each character of a system font
 * to a canvas - the way the original's "make font from Windows font" does (InitFontFromLOGFONT): the rows
 * that are blank in *every* glyph are trimmed from the top and bottom of all of them, the line height
 * becomes the tallest glyph's remaining height, and glyphs that end up empty (or that are missing or
 * larger than 127x127) become a single blank pixel.
 * @param {Array<{width:number,height:number,pixels:Uint8Array}|null>} glyphs index = character code;
 *   pixels are top-down, non-zero = ink
 * @returns {Font}
 */
export function fontFromGlyphs(glyphs) {
  const usable = (g) => g && g.width > 0 && g.height > 0 && g.width <= MAX_FONT_CHAR_SIZE && g.height <= MAX_FONT_CHAR_SIZE;
  const rowEmpty = (g, y) => {
    for (let x = 0; x < g.width; x++) if (g.pixels[y * g.width + x]) return false;
    return true;
  };
  let top = MAX_FONT_CHAR_SIZE, bottom = MAX_FONT_CHAR_SIZE, maxHeight = 0;
  for (const g of glyphs) {
    if (!usable(g)) continue;
    maxHeight = Math.max(maxHeight, g.height);
    let t = 0;
    while (t < g.height && rowEmpty(g, t)) t++;
    let b = 0;
    while (b < g.height && rowEmpty(g, g.height - 1 - b)) b++;
    top = Math.min(top, t);
    bottom = Math.min(bottom, b);
  }
  if (maxHeight === 0) top = bottom = 0;
  const chars = glyphs.map((g) => {
    const height = usable(g) ? g.height - top - bottom : 0;
    if (height <= 0) return createFontChar(1, 1);
    const pixels = new Uint8Array(g.width * height);
    for (let i = 0; i < pixels.length; i++) pixels[i] = g.pixels[top * g.width + i] ? 1 : 0;
    return { width: g.width, height, pixels };
  });
  return { lineHeight: Math.max(1, maxHeight - top - bottom), chars };
}
