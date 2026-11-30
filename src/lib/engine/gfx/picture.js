// GfxPicture: draws a picture resource (vector data of SCI0 - SCI1, the bitmap + vector format of SCI1.1)
// onto the visual, priority and control screens.
// Port of ScummVM's engines/sci/graphics/picture.cpp (GPL-3.0-or-later). Amiga pictures, SCI32 pictures
// and the "visualize EGA drawing" debug mode are left out.

import { SciVersion } from '../sci-version.js';
import { ResourceType } from '../../core/resource-types.js';
import {
  Rect, GFX_SCREEN_MASK_VISUAL, GFX_SCREEN_MASK_PRIORITY, GFX_SCREEN_MASK_CONTROL,
} from './helpers.js';
import { createPalette } from './palette16.js';
import { unpackCelData } from './view.js';

export const SCI_PATTERN_CODE_RECTANGLE = 0x10;
export const SCI_PATTERN_CODE_USE_TEXTURE = 0x20;
export const SCI_PATTERN_CODE_PENSIZE = 0x07;

export const SCI_PICTURE_TYPE_REGULAR = 0;
export const SCI_PICTURE_TYPE_SCI11 = 1;

const PIC_OP_SET_COLOR = 0xf0;
const PIC_OP_DISABLE_VISUAL = 0xf1;
const PIC_OP_SET_PRIORITY = 0xf2;
const PIC_OP_DISABLE_PRIORITY = 0xf3;
const PIC_OP_SHORT_PATTERNS = 0xf4;
const PIC_OP_MEDIUM_LINES = 0xf5;
const PIC_OP_LONG_LINES = 0xf6;
const PIC_OP_SHORT_LINES = 0xf7;
const PIC_OP_FILL = 0xf8;
const PIC_OP_SET_PATTERN = 0xf9;
const PIC_OP_ABSOLUTE_PATTERN = 0xfa;
const PIC_OP_SET_CONTROL = 0xfb;
const PIC_OP_DISABLE_CONTROL = 0xfc;
const PIC_OP_MEDIUM_PATTERNS = 0xfd;
const PIC_OP_OPX = 0xfe;
const PIC_OP_TERMINATE = 0xff;

const PIC_OP_FIRST = PIC_OP_SET_COLOR;

const PIC_OPX_EGA_SET_PALETTE_ENTRIES = 0;
const PIC_OPX_EGA_SET_PALETTE = 1;
const PIC_OPX_EGA_MONO0 = 2;
const PIC_OPX_EGA_MONO1 = 3;
const PIC_OPX_EGA_MONO2 = 4;
const PIC_OPX_EGA_MONO3 = 5;
const PIC_OPX_EGA_MONO4 = 6;
const PIC_OPX_EGA_EMBEDDED_VIEW = 7;
const PIC_OPX_EGA_SET_PRIORITY_TABLE = 8;

const PIC_OPX_VGA_SET_PALETTE_ENTRIES = 0;
const PIC_OPX_VGA_EMBEDDED_VIEW = 1;
const PIC_OPX_VGA_SET_PALETTE = 2;
const PIC_OPX_VGA_PRIORITY_TABLE_EQDIST = 3;
const PIC_OPX_VGA_PRIORITY_TABLE_EXPLICIT = 4;

const PIC_EGAPALETTE_COUNT = 4;
const PIC_EGAPALETTE_SIZE = 40;
const PIC_EGAPALETTE_TOTALSIZE = PIC_EGAPALETTE_COUNT * PIC_EGAPALETTE_SIZE;
const PIC_EGAPRIORITY_SIZE = PIC_EGAPALETTE_SIZE;

const vector_defaultEGApalette = new Uint8Array([
  0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
  0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x88,
  0x88, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x88,
  0x88, 0xf9, 0xfa, 0xfb, 0xfc, 0xfd, 0xfe, 0xff,
  0x08, 0x19, 0x2a, 0x3b, 0x4c, 0x5d, 0x6e, 0x88,
]);

const vector_defaultEGApriority = new Uint8Array([
  0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
  0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
  0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
  0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
  0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
]);

// Bitmap for drawing sierra circles
const vectorPatternCircles = [
  [0x01],
  [0x72, 0x02],
  [0xce, 0xf7, 0x7d, 0x0e],
  [0x1c, 0x3e, 0x7f, 0x7f, 0x7f, 0x3e, 0x1c, 0x00],
  [0x38, 0xf8, 0xf3, 0xdf, 0x7f, 0xff, 0xfd, 0xf7, 0x9f, 0x3f, 0x38],
  [0x70, 0xc0, 0x1f, 0xfe, 0xe3, 0x3f, 0xff, 0xf7, 0x7f, 0xff, 0xe7, 0x3f, 0xfe, 0xc3, 0x1f, 0xf8, 0x00],
  [0xf0, 0x01, 0xff, 0xe1, 0xff, 0xf8, 0x3f, 0xff, 0xdf, 0xff, 0xf7, 0xff, 0xfd, 0x7f, 0xff, 0x9f, 0xff,
    0xe3, 0xff, 0xf0, 0x1f, 0xf0, 0x01],
  [0xe0, 0x03, 0xf8, 0x0f, 0xfc, 0x1f, 0xfe, 0x3f, 0xfe, 0x3f, 0xff, 0x7f, 0xff, 0x7f, 0xff, 0x7f, 0xff,
    0x7f, 0xff, 0x7f, 0xfe, 0x3f, 0xfe, 0x3f, 0xfc, 0x1f, 0xf8, 0x0f, 0xe0, 0x03],
].map((row) => new Uint8Array(row));

// The texture of the "spray" patterns: 32 bytes, used bit by bit upwards (from bit0 to bit7; sierra's
// original table went down the bits). The last bit of the last byte is left out, because the original
// interpreter also ignores that bit, and the table is there twice, so that we won't need to wrap around.
const patternTextureBytes = [
  0x04, 0x29, 0x40, 0x24, 0x09, 0x41, 0x25, 0x45,
  0x41, 0x90, 0x50, 0x44, 0x48, 0x08, 0x42, 0x28,
  0x89, 0x52, 0x89, 0x88, 0x10, 0x48, 0xa4, 0x08,
  0x44, 0x15, 0x28, 0x24, 0x00, 0x0a, 0x24, 0x20,
];
const vectorPatternTextures = (() => {
  // (ScummVM declares bool[32 * 8 * 2] and lists 255 + 255 values: the last two entries are false)
  const table = new Uint8Array(32 * 8 * 2);
  let n = 0;
  for (let copy = 0; copy < 2; copy++) {
    for (let bit = 0; bit < 32 * 8 - 1; bit++) {
      table[n++] = (patternTextureBytes[bit >> 3] >> (bit & 7)) & 1;
    }
  }
  return table;
})();

// Bit offsets into pattern_textures
const vectorPatternTextureOffset = (() => {
  const table = new Uint8Array(128);
  table.set([
    0x00, 0x18, 0x30, 0xc4, 0xdc, 0x65, 0xeb, 0x48,
    0x60, 0xbd, 0x89, 0x04, 0x0a, 0xf4, 0x7d, 0x6d,
    0x85, 0xb0, 0x8e, 0x95, 0x1f, 0x22, 0x0d, 0xdf,
    0x2a, 0x78, 0xd5, 0x73, 0x1c, 0xb4, 0x40, 0xa1,
    0xb9, 0x3c, 0xca, 0x58, 0x92, 0x34, 0xcc, 0xce,
    0xd7, 0x42, 0x90, 0x0f, 0x8b, 0x7f, 0x32, 0xed,
    0x5c, 0x9d, 0xc8, 0x99, 0xad, 0x4e, 0x56, 0xa6,
    0xf7, 0x68, 0xb7, 0x25, 0x82, 0x37, 0x3a, 0x51,
    0x69, 0x26, 0x38, 0x52, 0x9e, 0x9a, 0x4f, 0xa7,
    0x43, 0x10, 0x80, 0xee, 0x3d, 0x59, 0x35, 0xcf,
    0x79, 0x74, 0xb5, 0xa2, 0xb1, 0x96, 0x23, 0xe0,
    0xbe, 0x05, 0xf5, 0x6e, 0x19, 0xc5, 0x66, 0x49,
    0xf0, 0xd1, 0x54, 0xa9, 0x70, 0x4b, 0xa4, 0xe2,
    0xe6, 0xe5, 0xab, 0xe4, 0xd2, 0xaa, 0x4c, 0xe3,
    0x06, 0x6f, 0xc6, 0x4a, 0x75, 0xa3, 0x97, 0xe1,
  ]);
  return table;
})();

function u16(data, pos) {
  return ((data[pos] ?? 0) | ((data[pos + 1] ?? 0) << 8)) & 0xffff;
}

function u32(data, pos) {
  return (u16(data, pos) | (u16(data, pos + 2) << 16)) >>> 0;
}

function int16(v) {
  return (v << 16) >> 16;
}

export class GfxPicture {
  /**
   * @param {object} gfx the graphics container
   * @param {number} resourceId picture number
   * @param {number} [EGApaletteNo] which of the four palettes of an EGA picture to draw with
   * @param {boolean} [mirroredFlag] draw the picture flipped left-right
   */
  constructor(gfx, resourceId, EGApaletteNo = 0, mirroredFlag = false) {
    this.gfx = gfx;
    this._resourceId = resourceId;
    this._resourceType = SCI_PICTURE_TYPE_REGULAR;
    this._mirroredFlag = !!mirroredFlag;
    this._addToFlag = false;
    this._EGApaletteNo = typeof EGApaletteNo === 'number' ? EGApaletteNo : 0;
    this._priority = 0;
    this._pos = 0; // read position inside the vector data being drawn
    this.initData(resourceId);
  }

  initData(resourceId) {
    this._resource = this.gfx.s.resMan.find(ResourceType.Pic, resourceId);
    if (!this._resource) throw new Error(`picture resource ${resourceId} not found`);
  }

  getResourceId() {
    return this._resourceId;
  }

  // differentiation between various picture formats can NOT get done using sci-version checks.
  //  Games like PQ1 use the "old" vector data picture format, but are actually SCI1.1
  //  We should leave this that way to decide the format on-the-fly instead of hardcoding it in any way
  /**
   * Draws the picture into the current port (the picture window).
   * @param {boolean} [mirroredFlag] @param {boolean} [addToFlag] draw on top of what is there (an overlay)
   * @param {number} [EGApaletteNo]
   */
  draw(mirroredFlag = this._mirroredFlag, addToFlag = false, EGApaletteNo = this._EGApaletteNo) {
    this._mirroredFlag = !!mirroredFlag;
    this._addToFlag = !!addToFlag;
    this._EGApaletteNo = int16(EGApaletteNo);
    this._priority = 0;

    const headerSize = u16(this._resource, 0);
    switch (headerSize) {
      case 0x26: // SCI 1.1 VGA picture
        this._resourceType = SCI_PICTURE_TYPE_SCI11;
        this.drawSci11Vga();
        break;
      default:
        // VGA, EGA or Amiga vector data
        this._resourceType = SCI_PICTURE_TYPE_REGULAR;
        this.drawVectorData(this._resource);
    }
  }

  drawSci11Vga() {
    const inbuffer = this._resource;
    const priorityBandCount = inbuffer[3];
    const has_cel = inbuffer[4];
    const vector_dataPos = u32(inbuffer, 16);
    const palette_data_ptr = u32(inbuffer, 28);
    const cel_headerPos = u32(inbuffer, 32);
    const cel_RlePos = u32(inbuffer, cel_headerPos + 24);
    const cel_LiteralPos = u32(inbuffer, cel_headerPos + 28);

    // Header
    // [headerSize:WORD] [unknown:BYTE] [priorityBandCount:BYTE] [hasCel:BYTE] [unknown:BYTE]
    // [unknown:WORD] [unknown:WORD] [unknown:WORD] [unknown:WORD] [unknown:WORD]
    // Offset 16
    // [vectorDataOffset:DWORD] [unknown:DWORD] [unknown:DWORD] [paletteDataOffset:DWORD]
    // Offset 32
    // [celHeaderOffset:DWORD] [unknown:DWORD]
    // [priorityBandData:WORD] * priorityBandCount
    // [priority:BYTE] [unknown:BYTE]

    // priority bands are supposed to be 14 for sci1.1 pictures
    if (priorityBandCount !== 14) {
      throw new Error(`invalid priorityBandCount for sci1.1 pic: ${priorityBandCount}`);
    }

    if (this._addToFlag) {
      this._priority = inbuffer[40 + priorityBandCount * 2] & 0xf;
    }

    // display Cel-data
    if (has_cel) {
      // Create palette and set it
      const palette = this.gfx.palette.createFromData(inbuffer.subarray(palette_data_ptr));
      this.gfx.palette.set(palette, true);

      this.drawCelData(inbuffer, cel_headerPos, cel_RlePos, cel_LiteralPos, 0, 0, 0, 0, false);
    }

    // process vector data
    this.drawVectorData(inbuffer.subarray(vector_dataPos));

    // Set priority band information
    this.gfx.ports.priorityBandsInitSci11(inbuffer.subarray(40));
  }

  /**
   * Draws a cel that is part of the picture data.
   * @param {Uint8Array} inbuffer @param {number} headerPos @param {number} rlePos @param {number} literalPos
   * @param {number} drawX @param {number} drawY position inside the picture window
   * @param {number} pictureX @param {number} pictureY scroll position of the picture
   * @param {boolean} isEGA
   */
  drawCelData(inbuffer, headerPos, rlePos, literalPos, drawX, drawY, pictureX, pictureY, isEGA) {
    const screen = this.gfx.screen;
    // if the picture is not an overlay and we are also not in EGA mode, use priority 0
    const priority = (!isEGA && !this._addToFlag) ? 0 : this._priority;

    const width = u16(inbuffer, headerPos);
    const height = u16(inbuffer, headerPos + 2);

    // displaceX, displaceY fields are ignored, and may contain garbage
    // (e.g. pic 261 in Dr. Brain 1 Spanish - bug #6388)

    let clearColor;
    if (this._resourceType === SCI_PICTURE_TYPE_SCI11) {
      // SCI1.1 uses hardcoded clearcolor for pictures, even if cel header specifies otherwise
      clearColor = screen.getColorWhite();
    } else {
      clearColor = inbuffer[headerPos + 6] ?? 0;
    }

    // We will unpack cel-data into a temporary buffer and then plot it to screen
    //  That needs to be done cause a mirrored picture may be requested
    const pixelCount = width * height;
    const celBitmap = new Uint8Array(pixelCount);
    unpackCelData(inbuffer, celBitmap, clearColor, rlePos, literalPos, this.gfx.s.resMan.viewType);

    const displayArea = this.gfx.ports.pictureGetDisplayArea();

    // Horizontal clipping
    let skipCelBitmapPixels = 0;
    let displayWidth = int16(width);
    if (pictureX) {
      // horizontal scroll position for picture active, we need to adjust drawX accordingly
      drawX -= pictureX;
      if (drawX < 0) {
        skipCelBitmapPixels = -drawX;
        displayWidth -= skipCelBitmapPixels;
        drawX = 0;
      }
    }

    // Vertical clipping
    const skipCelBitmapLines = 0;
    const displayHeight = int16(height);
    // (a vertical scroll position is not handled, as in ScummVM)

    if (displayWidth > 0 && displayHeight > 0) {
      let y = displayArea.top + drawY;
      const lastY = Math.min(height + y, displayArea.bottom);
      const leftX = displayArea.left + drawX;
      const rightX = Math.min(displayWidth + leftX, displayArea.right);
      // (a cel that starts at or beyond the right edge makes the original loop over garbage)
      if (rightX <= leftX) return;

      let sourcePixelSkipPerRow = 0;
      if (width > rightX - leftX) sourcePixelSkipPerRow = width - (rightX - leftX);

      // Change clearcolor to white, if we dont add to an existing picture. That way we will paint everything on
      // screen but white and that won't matter because the screen is supposed to be already white. It seems that
      // most (if not all) SCI1.1 games use color 0 as transparency and SCI1 games use color 255 as transparency.
      // Sierra SCI seems to paint the whole data to screen and won't skip over transparent pixels. So this will
      // actually make it work like Sierra.
      if (!this._addToFlag) clearColor = screen.getColorWhite();

      const drawMask = priority > 15 ? GFX_SCREEN_MASK_VISUAL : GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_PRIORITY;

      let ptr = skipCelBitmapPixels + skipCelBitmapLines * width;

      if ((!isEGA) || (priority < 16)) {
        // VGA + EGA, EGA only checks priority, when given priority is below 16
        if (!this._mirroredFlag) {
          // Draw bitmap to screen
          let x = leftX;
          while (y < lastY) {
            const curByte = celBitmap[ptr++];
            if ((curByte !== clearColor) && (priority >= screen.getPriority(x, y))) {
              screen.putPixel(x, y, drawMask, curByte, priority, 0);
            }

            x++;

            if (x >= rightX) {
              ptr += sourcePixelSkipPerRow;
              x = leftX;
              y++;
            }
          }
        } else {
          // Draw bitmap to screen (mirrored)
          let x = rightX - 1;
          while (y < lastY) {
            const curByte = celBitmap[ptr++];
            if ((curByte !== clearColor) && (priority >= screen.getPriority(x, y))) {
              screen.putPixel(x, y, drawMask, curByte, priority, 0);
            }

            if (x === leftX) {
              ptr += sourcePixelSkipPerRow;
              x = rightX;
              y++;
            }

            x--;
          }
        }
      } else {
        // EGA, when priority is above 15
        //  we don't check priority and also won't set priority at all
        //  fixes picture 48 of kq5 (island overview). Bug #5182
        if (!this._mirroredFlag) {
          // EGA+priority>15: Draw bitmap to screen
          let x = leftX;
          while (y < lastY) {
            const curByte = celBitmap[ptr++];
            if (curByte !== clearColor) screen.putPixel(x, y, GFX_SCREEN_MASK_VISUAL, curByte, 0, 0);

            x++;

            if (x >= rightX) {
              ptr += sourcePixelSkipPerRow;
              x = leftX;
              y++;
            }
          }
        } else {
          // EGA+priority>15: Draw bitmap to screen (mirrored)
          let x = rightX - 1;
          while (y < lastY) {
            const curByte = celBitmap[ptr++];
            if (curByte !== clearColor) screen.putPixel(x, y, GFX_SCREEN_MASK_VISUAL, curByte, 0, 0);

            if (x === leftX) {
              ptr += sourcePixelSkipPerRow;
              x = rightX;
              y++;
            }

            x--;
          }
        }
      }
    }
  }

  /**
   * Runs the drawing commands of a picture.
   * @param {Uint8Array} data
   */
  drawVectorData(data) {
    const s = this.gfx.s;
    const screen = this.gfx.screen;
    const ports = this.gfx.ports;
    const size = data.length;
    let pic_op;
    let pic_color = screen.getColorDefaultVectorData();
    let pic_priority = 255, pic_control = 255;
    let x = 0, y = 0, oldx, oldy;
    const EGApalettes = new Uint8Array(PIC_EGAPALETTE_TOTALSIZE);
    const EGApriority = new Uint8Array(PIC_EGAPRIORITY_SIZE);
    let isEGA = false;
    let pixel;
    let pattern_Code = 0, pattern_Texture = 0;
    // coordinates are returned through this object by the vectorGet...Coords helpers
    const p = { x: 0, y: 0 };
    const isNonOpcode = () => this._pos < size && data[this._pos] < PIC_OP_FIRST;
    const drawLineTo = () => {
      const startPoint = { x: oldx, y: oldy };
      const endPoint = { x, y };
      ports.offsetLine(startPoint, endPoint);
      screen.drawLine(startPoint, endPoint, pic_color, pic_priority, pic_control);
    };

    this._pos = 0;

    if (this._EGApaletteNo >= PIC_EGAPALETTE_COUNT || this._EGApaletteNo < 0) {
      this._EGApaletteNo = 0;
    }
    const EGApalette = this._EGApaletteNo * PIC_EGAPALETTE_SIZE;

    if (s.resMan.viewType === 'ega') {
      isEGA = true;
      // setup default mapping tables
      for (let i = 0; i < PIC_EGAPALETTE_TOTALSIZE; i += PIC_EGAPALETTE_SIZE) EGApalettes.set(vector_defaultEGApalette, i);
      EGApriority.set(vector_defaultEGApriority);
    }

    // Drawing
    while (this._pos < size) {
      switch (pic_op = data[this._pos++]) {
        case PIC_OP_SET_COLOR:
          pic_color = data[this._pos++];
          if (isEGA) {
            pic_color = EGApalettes[EGApalette + pic_color] ?? 0;
            pic_color = (pic_color ^ (pic_color << 4)) & 0xff;
          }
          break;
        case PIC_OP_DISABLE_VISUAL:
          pic_color = 0xff;
          break;

        case PIC_OP_SET_PRIORITY:
          pic_priority = data[this._pos++] & 0x0f;
          if (isEGA) pic_priority = EGApriority[pic_priority];
          break;
        case PIC_OP_DISABLE_PRIORITY:
          pic_priority = 255;
          break;

        case PIC_OP_SET_CONTROL:
          pic_control = data[this._pos++] & 0x0f;
          break;
        case PIC_OP_DISABLE_CONTROL:
          pic_control = 255;
          break;

        case PIC_OP_SHORT_LINES: // short line
          this.vectorGetAbsCoords(data, p); x = p.x; y = p.y;
          while (isNonOpcode()) {
            oldx = x; oldy = y;
            this.vectorGetRelCoords(data, p); x = p.x; y = p.y;
            drawLineTo();
          }
          break;
        case PIC_OP_MEDIUM_LINES: // medium line
          this.vectorGetAbsCoords(data, p); x = p.x; y = p.y;
          while (isNonOpcode()) {
            oldx = x; oldy = y;
            this.vectorGetRelCoordsMed(data, p); x = p.x; y = p.y;
            drawLineTo();
          }
          break;
        case PIC_OP_LONG_LINES: // long line
          this.vectorGetAbsCoords(data, p); x = p.x; y = p.y;
          while (isNonOpcode()) {
            oldx = x; oldy = y;
            this.vectorGetAbsCoords(data, p); x = p.x; y = p.y;
            drawLineTo();
          }
          break;

        case PIC_OP_FILL: // fill
          while (isNonOpcode()) {
            this.vectorGetAbsCoords(data, p); x = p.x; y = p.y;
            this.vectorFloodFill(x, y, pic_color, pic_priority, pic_control, isEGA);
          }
          break;

        // Pattern opcodes are handled in sierra sci1.1+ as actual NOPs and
        // normally they definitely should not occur inside picture data for
        // such games.
        case PIC_OP_SET_PATTERN:
          if (this._resourceType >= SCI_PICTURE_TYPE_SCI11) {
            if (s.gameId === 'sq4') {
              // WORKAROUND: For SQ4 / for some pictures handle this like
              // a terminator. This picture includes garbage data, first a
              // set pattern w/o parameter and then short pattern. I guess
              // that garbage is a left over from the sq4-floppy (sci1) to
              // sq4-cd (sci1.1) conversion.
              switch (this._resourceId) {
                case 35:
                case 381:
                case 376:
                case 390: // NRS SQ4 Update patch
                  return;
                default:
                  break;
              }
            }
            throw new Error('pic-operation set pattern inside sci1.1+ vector data');
          }
          pattern_Code = data[this._pos++];
          break;
        case PIC_OP_SHORT_PATTERNS:
          if (this._resourceType >= SCI_PICTURE_TYPE_SCI11) throw new Error('pic-operation short pattern inside sci1.1+ vector data');
          pattern_Texture = this.vectorGetPatternTexture(data, pattern_Code, pattern_Texture);
          this.vectorGetAbsCoords(data, p); x = p.x; y = p.y;
          this.vectorPattern(x, y, pic_color, pic_priority, pic_control, pattern_Code, pattern_Texture);
          while (isNonOpcode()) {
            pattern_Texture = this.vectorGetPatternTexture(data, pattern_Code, pattern_Texture);
            this.vectorGetRelCoords(data, p); x = p.x; y = p.y;
            this.vectorPattern(x, y, pic_color, pic_priority, pic_control, pattern_Code, pattern_Texture);
          }
          break;
        case PIC_OP_MEDIUM_PATTERNS:
          if (this._resourceType >= SCI_PICTURE_TYPE_SCI11) throw new Error('pic-operation medium pattern inside sci1.1+ vector data');
          pattern_Texture = this.vectorGetPatternTexture(data, pattern_Code, pattern_Texture);
          this.vectorGetAbsCoords(data, p); x = p.x; y = p.y;
          this.vectorPattern(x, y, pic_color, pic_priority, pic_control, pattern_Code, pattern_Texture);
          while (isNonOpcode()) {
            pattern_Texture = this.vectorGetPatternTexture(data, pattern_Code, pattern_Texture);
            this.vectorGetRelCoordsMed(data, p); x = p.x; y = p.y;
            this.vectorPattern(x, y, pic_color, pic_priority, pic_control, pattern_Code, pattern_Texture);
          }
          break;
        case PIC_OP_ABSOLUTE_PATTERN:
          if (this._resourceType >= SCI_PICTURE_TYPE_SCI11) throw new Error('pic-operation absolute pattern inside sci1.1+ vector data');
          while (isNonOpcode()) {
            pattern_Texture = this.vectorGetPatternTexture(data, pattern_Code, pattern_Texture);
            this.vectorGetAbsCoords(data, p); x = p.x; y = p.y;
            this.vectorPattern(x, y, pic_color, pic_priority, pic_control, pattern_Code, pattern_Texture);
          }
          break;

        case PIC_OP_OPX: // Extended functions
          if (isEGA) {
            switch (pic_op = data[this._pos++]) {
              case PIC_OPX_EGA_SET_PALETTE_ENTRIES:
                while (isNonOpcode()) {
                  pixel = data[this._pos++];
                  if (pixel >= PIC_EGAPALETTE_TOTALSIZE) {
                    throw new Error('picture trying to write to invalid EGA-palette');
                  }
                  EGApalettes[pixel] = data[this._pos++];
                }
                break;
              case PIC_OPX_EGA_SET_PALETTE:
                pixel = data[this._pos++];
                if (pixel >= PIC_EGAPALETTE_COUNT) {
                  throw new Error(`picture trying to write to invalid palette ${pixel}`);
                }
                pixel *= PIC_EGAPALETTE_SIZE;
                for (let i = 0; i < PIC_EGAPALETTE_SIZE; i++) {
                  EGApalettes[pixel + i] = data[this._pos++];
                }
                break;
              case PIC_OPX_EGA_MONO0:
                this._pos += 41;
                break;
              case PIC_OPX_EGA_MONO1:
              case PIC_OPX_EGA_MONO3:
                this._pos++;
                break;
              case PIC_OPX_EGA_MONO2:
              case PIC_OPX_EGA_MONO4:
                break;
              case PIC_OPX_EGA_EMBEDDED_VIEW: {
                this.vectorGetAbsCoordsNoMirror(data, p); x = p.x; y = p.y;
                const celSize = u16(data, this._pos); this._pos += 2;
                // hardcoded in SSCI, 16 for SCI1early excluding Space Quest 4, 0 for anything else
                //  fixes sq4 pictures 546+547 (Vohaul's head and Roger Jr trapped). Bug #5250
                //  fixes sq4 picture 631 (SQ1 view from cockpit). Bug 5249
                if ((s.sciVersion <= SciVersion.V1_EARLY) && (s.gameId !== 'sq4')) {
                  this._priority = 16;
                } else {
                  this._priority = 0;
                }
                this.drawCelData(data, this._pos, this._pos + 8, 0, x, y, 0, 0, true);
                this._pos += celSize;
                break;
              }
              case PIC_OPX_EGA_SET_PRIORITY_TABLE:
                ports.priorityBandsInit(data.subarray(this._pos, this._pos + 14));
                this._pos += 14;
                break;
              default:
                throw new Error(`Unsupported sci1 extended pic-operation ${pic_op.toString(16).toUpperCase()}`);
            }
          } else {
            switch (pic_op = data[this._pos++]) {
              case PIC_OPX_VGA_SET_PALETTE_ENTRIES:
                while (isNonOpcode()) {
                  this._pos++; // skip commands
                }
                break;
              case PIC_OPX_VGA_SET_PALETTE: {
                const palette = createPalette();
                this._pos += 256 + 4; // Skip over mapping and timestamp
                for (let i = 0; i < 256; i++) {
                  const c = palette.colors[i];
                  c.used = data[this._pos++] ?? 0;
                  c.r = data[this._pos++] ?? 0;
                  c.g = data[this._pos++] ?? 0;
                  c.b = data[this._pos++] ?? 0;
                }
                this.gfx.palette.set(palette, true);
                break;
              }
              case PIC_OPX_VGA_EMBEDDED_VIEW: { // draw cel
                this.vectorGetAbsCoordsNoMirror(data, p); x = p.x; y = p.y;
                const celSize = u16(data, this._pos);
                this._pos += 2;
                if (s.sciVersion <= SciVersion.V1_EARLY) {
                  // During SCI1Early sierra always used 0 as priority for cels inside picture resources
                  //  fixes Space Quest 4 orange ship lifting off (bug #6446)
                  this._priority = 0;
                } else {
                  this._priority = pic_priority; // set global priority so the cel gets drawn using current priority as well
                }
                this.drawCelData(data, this._pos, this._pos + 8, 0, x, y, 0, 0, false);
                this._pos += celSize;
                break;
              }
              case PIC_OPX_VGA_PRIORITY_TABLE_EQDIST:
                ports.priorityBandsInit(-1, int16(u16(data, this._pos)), int16(u16(data, this._pos + 2)));
                this._pos += 4;
                break;
              case PIC_OPX_VGA_PRIORITY_TABLE_EXPLICIT:
                ports.priorityBandsInit(data.subarray(this._pos, this._pos + 14));
                this._pos += 14;
                break;
              default:
                throw new Error(`Unsupported sci1 extended pic-operation ${pic_op.toString(16).toUpperCase()}`);
            }
          }
          break;
        case PIC_OP_TERMINATE:
          this._priority = pic_priority;
          // Dithering EGA pictures
          if (isEGA) screen.dither(this._addToFlag);
          return;
        default:
          throw new Error(`Unsupported pic-operation ${pic_op.toString(16).toUpperCase()} at position ${this._pos - 1}`);
      }
    }
    // ScummVM stops the game here ("picture vector data without terminator"). A picture that was cut short
    // is finished like one that ends properly instead.
    s.warn(`picture ${this._resourceId}: vector data without terminator`);
    this._priority = pic_priority;
    if (isEGA) screen.dither(this._addToFlag);
  }

  vectorIsNonOpcode(pixel) {
    return pixel < PIC_OP_FIRST;
  }

  // The coordinate readers take the vector data and advance this._pos; x and y are passed in and
  // returned through `p` (reference parameters in the original).

  vectorGetAbsCoords(data, p) {
    const pixel = data[this._pos++];
    p.x = data[this._pos++] + ((pixel & 0xf0) << 4);
    p.y = data[this._pos++] + ((pixel & 0x0f) << 8);
    if (this._mirroredFlag) p.x = 319 - p.x;
  }

  vectorGetAbsCoordsNoMirror(data, p) {
    const pixel = data[this._pos++];
    p.x = data[this._pos++] + ((pixel & 0xf0) << 4);
    p.y = data[this._pos++] + ((pixel & 0x0f) << 8);
  }

  vectorGetRelCoords(data, p) {
    const pixel = data[this._pos++];
    if (pixel & 0x80) {
      p.x -= ((pixel >> 4) & 7) * (this._mirroredFlag ? -1 : 1);
    } else {
      p.x += (pixel >> 4) * (this._mirroredFlag ? -1 : 1);
    }

    if (pixel & 0x08) {
      p.y -= (pixel & 7);
    } else {
      p.y += (pixel & 7);
    }
  }

  vectorGetRelCoordsMed(data, p) {
    let pixel = data[this._pos++];
    if (pixel & 0x80) {
      p.y -= (pixel & 0x7f);
    } else {
      p.y += pixel;
    }
    pixel = data[this._pos++];
    if (pixel & 0x80) {
      p.x -= (128 - (pixel & 0x7f)) * (this._mirroredFlag ? -1 : 1);
    } else {
      p.x += pixel * (this._mirroredFlag ? -1 : 1);
    }
  }

  /** @returns {number} the texture number to use (read from the data when the pattern is textured) */
  vectorGetPatternTexture(data, pattern_Code, pattern_Texture) {
    if (pattern_Code & SCI_PATTERN_CODE_USE_TEXTURE) {
      return (data[this._pos++] >> 1) & 0x7f;
    }
    return pattern_Texture;
  }

  // WARNING: Do not replace the following code with something else, like generic
  // code. This algo really needs to behave exactly as the one from sierra.
  vectorFloodFill(x, y, color, priority, control, isEGA) {
    const screen = this.gfx.screen;
    const curPort = this.gfx.ports.getPort();
    const stack = [];
    let screenMask = screen.getDrawingMask(color, priority, control);
    let matchMask;

    let px = x + curPort.left;
    let py = y + curPort.top;

    let searchColor = screen.getVisual(px, py);
    const searchPriority = screen.getPriority(px, py);
    const searchControl = screen.getControl(px, py);
    const colorWhite = screen.getColorWhite();

    if (isEGA) {
      // In EGA games a pixel in the framebuffer is only 4 bits. We store
      // a full byte per pixel to allow undithering, but when comparing
      // pixels for flood-fill purposes, we should only compare the
      // visible color of a pixel.

      if ((x ^ y) & 1) searchColor = (searchColor ^ (searchColor >> 4)) & 0x0f;
      else searchColor = searchColor & 0x0f;
    }

    // This logic was taken directly from sierra sci, floodfill will get aborted on various occasions
    if (screenMask & GFX_SCREEN_MASK_VISUAL) {
      if ((color === colorWhite) || (searchColor !== colorWhite)) return;
    } else if (screenMask & GFX_SCREEN_MASK_PRIORITY) {
      if ((priority === 0) || (searchPriority !== 0)) return;
    } else if (screenMask & GFX_SCREEN_MASK_CONTROL) {
      if ((control === 0) || (searchControl !== 0)) return;
    }

    // Now remove screens, that already got the right color/priority/control
    if ((screenMask & GFX_SCREEN_MASK_VISUAL) && (searchColor === color)) screenMask &= ~GFX_SCREEN_MASK_VISUAL;
    if ((screenMask & GFX_SCREEN_MASK_PRIORITY) && (searchPriority === priority)) screenMask &= ~GFX_SCREEN_MASK_PRIORITY;
    if ((screenMask & GFX_SCREEN_MASK_CONTROL) && (searchControl === control)) screenMask &= ~GFX_SCREEN_MASK_CONTROL;

    // Exit, if no screens left
    if (!screenMask) return;

    if (screenMask & GFX_SCREEN_MASK_VISUAL) {
      matchMask = GFX_SCREEN_MASK_VISUAL;
    } else if (screenMask & GFX_SCREEN_MASK_PRIORITY) {
      matchMask = GFX_SCREEN_MASK_PRIORITY;
    } else {
      matchMask = GFX_SCREEN_MASK_CONTROL;
    }

    // hard borders for filling
    const borderLeft = curPort.rect.left + curPort.left;
    const borderTop = curPort.rect.top + curPort.top;
    const borderRight = curPort.rect.right + curPort.left - 1;
    const borderBottom = curPort.rect.bottom + curPort.top - 1;
    let curToLeft, curToRight, a_set, b_set;

    stack.push(px, py);

    while (stack.length) {
      py = stack.pop();
      px = stack.pop();
      if (screen.vectorIsFillMatch(px, py, matchMask, searchColor, searchPriority, searchControl, isEGA) === 0) // already filled
        continue;
      screen.vectorPutPixel(px, py, screenMask, color, priority, control);
      curToLeft = px;
      curToRight = px;
      // moving west and east pointers as long as there is a matching color to fill
      while (curToLeft > borderLeft && screen.vectorIsFillMatch(curToLeft - 1, py, matchMask, searchColor, searchPriority, searchControl, isEGA)) {
        screen.vectorPutPixel(--curToLeft, py, screenMask, color, priority, control);
      }
      while (curToRight < borderRight && screen.vectorIsFillMatch(curToRight + 1, py, matchMask, searchColor, searchPriority, searchControl, isEGA)) {
        screen.vectorPutPixel(++curToRight, py, screenMask, color, priority, control);
      }

      // checking lines above and below for possible flood targets
      a_set = b_set = 0;
      while (curToLeft <= curToRight) {
        if (py > borderTop && screen.vectorIsFillMatch(curToLeft, py - 1, matchMask, searchColor, searchPriority, searchControl, isEGA)) { // one line above
          if (a_set === 0) {
            stack.push(curToLeft, py - 1);
            a_set = 1;
          }
        } else {
          a_set = 0;
        }

        if (py < borderBottom && screen.vectorIsFillMatch(curToLeft, py + 1, matchMask, searchColor, searchPriority, searchControl, isEGA)) { // one line below
          if (b_set === 0) {
            stack.push(curToLeft, py + 1);
            b_set = 1;
          }
        } else {
          b_set = 0;
        }
        curToLeft++;
      }
    }
  }

  vectorPatternBox(box, clipBox, color, prio, control) {
    const drawMask = this.gfx.screen.getDrawingMask(color, prio, control);

    for (let y = box.top; y < box.bottom; y++) {
      for (let x = box.left; x < box.right; x++) {
        this.vectorPatternBoxPixel(x, y, clipBox, drawMask, color, prio, control);
      }
    }
  }

  vectorPatternTexturedBox(box, clipBox, color, prio, control, texture) {
    const drawMask = this.gfx.screen.getDrawingMask(color, prio, control);
    let textureData = vectorPatternTextureOffset[texture];

    for (let y = box.top; y < box.bottom; y++) {
      for (let x = box.left; x < box.right; x++) {
        if (vectorPatternTextures[textureData]) {
          this.vectorPatternBoxPixel(x, y, clipBox, drawMask, color, prio, control);
        }
        textureData++;
      }
    }
  }

  /**
   * Draw a rectangle pattern pixel. Includes wrap-around behavior from the original.
   * Patterns can be placed at the right edge of the picture with their last column
   * going beyond the edge. These pixels wrap around to the next row with the opposite
   * dither color than what would normally be drawn at that coordinate. This does
   * not apply to circles because their last column only contains transparent pixels.
   */
  vectorPatternBoxPixel(x, y, clipBox, drawMask, color, prio, control) {
    if (!(clipBox.left <= x && clipBox.top <= y && y < clipBox.bottom)) return;

    if (x < clipBox.right) {
      // draw pixel normally if x is within bounds
      this.gfx.screen.vectorPutPixel(x, y, drawMask, color, prio, control);
    } else if (y < clipBox.bottom - 1) {
      // wrap pixel around to next row with opposite dither color
      if (color & 0xf0) {
        color = (color ^ (color << 4)) & 0xff; // decode
        color = ((color << 4) | (color >> 4)) & 0xff; // swap
        color = (color ^ (color << 4)) & 0xff; // re-encode
      }
      this.gfx.screen.vectorPutPixel(0, y + 1, drawMask, color, prio, control);
    }
  }

  vectorPatternCircle(box, clipBox, size, color, prio, control) {
    const screen = this.gfx.screen;
    const drawMask = screen.getDrawingMask(color, prio, control);
    const circleData = vectorPatternCircles[size];
    let circlePos = 0;
    let bitmap = circleData[0];
    let bitNo = 0;

    for (let y = box.top; y < box.bottom; y++) {
      for (let x = box.left; x < box.right; x++) {
        if (bitNo === 8) {
          circlePos++;
          bitmap = circleData[circlePos] ?? 0;
          bitNo = 0;
        }
        if (bitmap & 1) {
          if (clipBox.contains(x, y)) {
            screen.vectorPutPixel(x, y, drawMask, color, prio, control);
          }
        }
        bitNo++;
        bitmap >>= 1;
      }
    }
  }

  vectorPatternTexturedCircle(box, clipBox, size, color, prio, control, texture) {
    const screen = this.gfx.screen;
    const drawMask = screen.getDrawingMask(color, prio, control);
    const circleData = vectorPatternCircles[size];
    let circlePos = 0;
    let bitmap = circleData[0];
    let bitNo = 0;
    let textureData = vectorPatternTextureOffset[texture];

    for (let y = box.top; y < box.bottom; y++) {
      for (let x = box.left; x < box.right; x++) {
        if (bitNo === 8) {
          circlePos++;
          bitmap = circleData[circlePos] ?? 0;
          bitNo = 0;
        }
        if (bitmap & 1) {
          if (vectorPatternTextures[textureData]) {
            if (clipBox.contains(x, y)) {
              screen.vectorPutPixel(x, y, drawMask, color, prio, control);
            }
          }
          textureData++;
        }
        bitNo++;
        bitmap >>= 1;
      }
    }
  }

  /** Draws one "brush stroke": a solid or textured, round or square pattern of a given size around x, y. */
  vectorPattern(x, y, color, priority, control, code, texture) {
    const screen = this.gfx.screen;
    const size = code & SCI_PATTERN_CODE_PENSIZE;
    const scriptWidth = screen.getScriptWidth();
    const scriptHeight = screen.getScriptHeight();

    // The pattern box is centered on x,y and one pixel wider than high
    const box = new Rect();
    box.left = x - size;
    box.top = y - size;
    box.right = x + size + 2;
    box.bottom = y + size + 1;

    // Move the pattern box if it goes off of the left or top of the picture
    if (box.left < 0) box.moveTo(0, box.top);
    if (box.top < 0) box.moveTo(box.left, 0);

    // Adjust the pattern box to the current port
    this.gfx.ports.offsetRect(box);

    // Move the pattern box if it goes off of the right or bottom of the screen.
    // Although, if it goes off the right edge, leave the last column
    // beyond the screen edge even though it won't get drawn.
    // We also can't just clip the box to the screen here, because the
    // texture and circle data can only be properly consumed by evaluating
    // every pixel during drawing, even the pixels that are then skipped
    // for being out of bounds. (Example: SQ3 picture 2)
    if (box.right > scriptWidth + 1) box.moveTo(scriptWidth + 1 - box.width(), box.top);
    if (box.bottom > scriptHeight) box.moveTo(box.left, scriptHeight - box.height());

    // Create a box for the pattern drawing functions to clip to
    const clipBox = new Rect();
    clipBox.right = scriptWidth;
    clipBox.bottom = scriptHeight;

    if (code & SCI_PATTERN_CODE_RECTANGLE) {
      // Rectangle
      if (code & SCI_PATTERN_CODE_USE_TEXTURE) {
        this.vectorPatternTexturedBox(box, clipBox, color, priority, control, texture);
      } else {
        this.vectorPatternBox(box, clipBox, color, priority, control);
      }
    } else {
      // Circle
      if (code & SCI_PATTERN_CODE_USE_TEXTURE) {
        this.vectorPatternTexturedCircle(box, clipBox, size, color, priority, control, texture);
      } else {
        this.vectorPatternCircle(box, clipBox, size, color, priority, control);
      }
    }
  }
}
