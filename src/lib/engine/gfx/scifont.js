// GfxFont: a font resource and the drawing of its glyphs.
// Ported from ScummVM engines/sci/graphics/scifont.cpp (GfxFontFromResource).
//
// Font resource layout: word 0 unused, word 2 number of characters, word 4 font height, then one word per
// character with the offset of its glyph; a glyph is a width byte, a height byte and height rows of
// (width + 7) / 8 bytes, most significant bit first.

import { ResourceType } from '../../core/resource-types.js';

export class GfxFont {
  /**
   * @param {object} gfx the graphics container
   * @param {number} resourceId font number
   */
  constructor(gfx, resourceId) {
    this.gfx = gfx;
    this._resourceId = resourceId;
    const s = gfx.s;
    const resMan = s.resMan;

    // Workaround: lsl1sci mixes its own internal fonts with the global
    // SCI ones, so we translate them here, by removing their extra bits
    let data = resMan.find(ResourceType.Font, resourceId);
    if (!data) data = resMan.find(ResourceType.Font, resourceId & 0x7ff);
    if (!data) {
      // a font the game does not have: use the system font
      data = resMan.find(ResourceType.Font, 0);
      if (!data) throw new Error(`Font ${resourceId} was not found, and neither was font 0`);
      s.warn(`Font ${resourceId} not found, using font 0`);
    }
    this._resourceData = data;

    const size = data.length;
    const u16 = (offset) => (offset + 1 < size ? data[offset] | (data[offset + 1] << 8) : 0);

    this._numChars = u16(2);
    this._fontHeight = u16(4) & 0xff;
    /** per character: width, height and the offset of the glyph in the resource */
    this._chars = new Array(this._numChars);
    // filling info for every char
    for (let i = 0; i < this._numChars; i++) {
      const offset = u16(6 + i * 2);

      // WORKAROUND: validate the character offset. several fan games have
      // invalid offsets for character 127. SSCI only uses an offset when
      // drawing, so it is unaffected as long as the character isn't used.
      if (6 + i * 2 + 1 >= size || !(offset + 2 <= size)) {
        this._chars[i] = { width: 0, height: 0, offset: 0 };
        continue;
      }

      this._chars[i] = { width: data[offset], height: data[offset + 1], offset };
    }
  }

  getResourceId() {
    return this._resourceId;
  }

  getHeight() {
    return this._fontHeight;
  }

  /** No double-byte (Shift-JIS, Korean) fonts here. */
  isDoubleByte() {
    return false;
  }

  getCharWidth(chr) {
    return chr < this._numChars ? this._chars[chr].width : 0;
  }

  getCharHeight(chr) {
    return chr < this._numChars ? this._chars[chr].height : 0;
  }

  /** The rows of a glyph: a view into the resource, possibly shorter than expected in a damaged font. */
  getCharData(chr) {
    if (chr >= this._numChars) return new Uint8Array(0);
    const info = this._chars[chr];
    const bytesPerRow = (info.width + 7) >> 3;
    const charDataSize = bytesPerRow * info.height;
    return this._resourceData.subarray(info.offset + 2, info.offset + 2 + charDataSize);
  }

  /**
   * Draws a character with its top left corner at (left, top) in screen coordinates.
   * @param {number} chr character code
   * @param {number} color palette index
   * @param {boolean} greyedOutput draw every other pixel only
   */
  draw(chr, top, left, color, greyedOutput) {
    // SSCI silently ignores attempts to draw characters that do not exist in the font
    if (chr >= this._numChars) return;

    const screen = this.gfx.screen;
    const screenWidth = screen.getWidth();
    const screenHeight = screen.getHeight();

    const charWidth = this.getCharWidth(chr);
    const charHeight = this.getCharHeight(chr);
    let b = 0;
    let mask = 0xff;
    let greyedTop = top;

    const charData = this.getCharData(chr);
    let dataPos = 0;
    for (let y = 0; y < charHeight; y++) {
      if (greyedOutput) mask = ((greyedTop++) % 2) ? 0xaa : 0x55;
      for (let x = 0; x < charWidth; x++) {
        if ((x & 7) === 0) b = (charData[dataPos++] ?? 0) & mask; // fetching next data byte
        if (b & 0x80) { // if MSB is set - paint it
          const screenX = left + x;
          const screenY = top + y;
          if (screenX >= 0 && screenX < screenWidth && screenY >= 0 && screenY < screenHeight) {
            screen.putFontPixel(top, screenX, y, color);
          }
        }
        b = (b << 1) & 0xff;
      }
    }
  }
}

export { GfxFont as GfxFontFromResource };
