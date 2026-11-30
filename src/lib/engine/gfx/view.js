// GfxView: one view resource as the interpreter uses it - loop / cel tables, the decoded cel bitmaps and
// drawing a cel (plain or scaled) onto the screen with priority clipping.
// Port of ScummVM's engines/sci/graphics/view.cpp (GPL-3.0-or-later). Amiga / Mac views, hires cels,
// undithering and ScummVM's injected "BOTH" icons are left out.

import { SciVersion } from '../sci-version.js';
import { ResourceType } from '../../core/resource-types.js';
import { GFX_SCREEN_MASK_VISUAL, GFX_SCREEN_MASK_PRIORITY } from './helpers.js';

export const SCI_VIEW_EGAMAPPING_SIZE = 16;
export const SCI_VIEW_EGAMAPPING_COUNT = 8;

function clip(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function int16(v) {
  return (v << 16) >> 16;
}

function u16(data, pos) {
  return (data[pos] | (data[pos + 1] << 8)) & 0xffff;
}

function s16(data, pos) {
  return ((data[pos] | (data[pos + 1] << 8)) << 16) >> 16;
}

function u32(data, pos) {
  return (data[pos] | (data[pos + 1] << 8) | (data[pos + 2] << 16) | (data[pos + 3] << 24)) >>> 0;
}

/**
 * Decodes the image data of a cel (also used for the cels embedded in pictures).
 *
 * EGA: each byte is XXXXYYYY: set the next XXXX pixels to YYYY.
 * VGA: each byte is XXYYYYYY:
 *   XX == 00  copy the next YYYYYY bytes as-is
 *   XX == 01  same, YYYYYY + 64 bytes
 *   XX == 10  set the next YYYYYY pixels to the next byte value
 *   XX == 11  skip the next YYYYYY pixels (transparency)
 * A literal position (SCI1.1) means the pixel values are in a stream of their own.
 *
 * @param {Uint8Array} inBuffer the resource
 * @param {Uint8Array} celBitmap output, width * height pixels (its length is the pixel count)
 * @param {number} clearColor colour the bitmap is filled with first
 * @param {number} rlePos @param {number} literalPos
 * @param {'ega'|'vga'|'vga11'} viewType
 */
export function unpackCelData(inBuffer, celBitmap, clearColor, rlePos, literalPos, viewType) {
  const pixelCount = celBitmap.length;
  const size = inBuffer.length;
  let rlePtr = rlePos;
  let literalPtr = literalPos;
  let pixelNr = 0;
  let curByte, runLength;

  celBitmap.fill(clearColor);

  // (the original reads whatever follows the resource when the data is short; here those bytes are 0)
  const copy = (from, count) => {
    const n = Math.min(count, pixelCount - pixelNr, Math.max(0, size - from));
    if (n > 0) celBitmap.set(inBuffer.subarray(from, from + n), pixelNr);
  };
  const fill = (color, count) => {
    const n = Math.min(count, pixelCount - pixelNr);
    if (n > 0) celBitmap.fill(color, pixelNr, pixelNr + n);
  };

  switch (viewType) {
    case 'ega':
      while (pixelNr < pixelCount && rlePtr < size) {
        curByte = inBuffer[rlePtr++];
        runLength = curByte >> 4;
        fill(curByte & 0x0f, runLength);
        pixelNr += runLength;
      }
      break;
    case 'vga':
    case 'vga11':
      // If we have no RLE data, the image is just uncompressed
      if (rlePos === 0) {
        copy(literalPtr, pixelCount);
        break;
      }

      while (pixelNr < pixelCount && rlePtr < size) {
        curByte = inBuffer[rlePtr++];
        runLength = curByte & 0x3f;

        switch (curByte & 0xc0) {
          case 0x40: // copy bytes as is (In copy case, runLength can go up to 127 i.e. pixel & 0x40)
            runLength += 64;
          // fall through
          case 0x00: // copy bytes as-is
            if (!literalPos) {
              copy(rlePtr, runLength);
              rlePtr += runLength;
            } else {
              copy(literalPtr, runLength);
              literalPtr += runLength;
            }
            break;
          case 0x80: // fill with color
            if (!literalPos) {
              fill(rlePtr < size ? inBuffer[rlePtr] : 0, runLength);
              rlePtr++;
            } else {
              fill(literalPtr < size ? inBuffer[literalPtr] : 0, runLength);
              literalPtr++;
            }
            break;
          case 0xc0: // skip the next pixels (transparency)
          default:
            break;
        }

        pixelNr += runLength;
      }
      break;
    default:
      throw new Error('Unsupported picture viewtype');
  }
}

/**
 * The table that maps each pixel of a scaled cel side to a pixel of the original (GfxView::createScalingTable).
 * @returns {number[]} one source index per scaled pixel; empty when nothing is left of the cel
 */
export function createScalingTable(celSize, maxSize, scale, mirrorFlag) {
  const scaledSize = int16((celSize * scale) >> 7);
  const clippedScaledSize = clip(scaledSize, 0, maxSize);
  const stepCount = scaledSize - 1;

  if (clippedScaledSize <= 0) return [];

  // Note that the table produced by this algorithm when mirroring
  // is slightly different than simply reversing the normal table.
  const start = mirrorFlag ? (celSize - 1) : 0;
  const end = mirrorFlag ? 0 : (celSize - 1);

  let acc;
  let inc;
  let negative = false;
  if (stepCount === 0) {
    acc = start << 16;
    inc = 0;
  } else {
    acc = start << 16;
    inc = end << 16;
    inc = (inc - acc) | 0;
    inc = Math.trunc(inc / stepCount);
    if (inc < 0) {
      inc = -inc;
      negative = true;
    }
    if ((inc & 0xffff8000) === 0) {
      acc = (acc & 0xffff0000) | 0x8000;
    } else {
      acc = (acc & 0xffff0000) | (inc & 0xffff);
    }
  }
  if (negative) inc = -inc;

  const table = new Array(clippedScaledSize);
  for (let i = 0; i < clippedScaledSize; ++i) {
    table[i] = (acc >> 16) & 0xffff;
    acc = (acc + inc) | 0;
  }
  return table;
}

/**
 * @typedef {object} CelInfo
 * @property {number} width
 * @property {number} height
 * @property {number} scriptWidth
 * @property {number} scriptHeight
 * @property {number} displaceX (already negated for a mirrored loop)
 * @property {number} displaceY
 * @property {number} clearKey transparent colour
 * @property {number} offsetEGA
 * @property {number} offsetRLE
 * @property {number} offsetLiteral
 * @property {Uint8Array|null} rawBitmap decoded pixels (see GfxView#getBitmap)
 */

export class GfxView {
  /**
   * @param {object} gfx the graphics container
   * @param {number} resourceId view number
   */
  constructor(gfx, resourceId) {
    this.gfx = gfx;
    this._resourceId = resourceId;
    /** @type {{mirrorFlag: boolean, cel: CelInfo[]}[]} */
    this._loop = [];
    this.initData();
  }

  initData() {
    const s = this.gfx.s;
    const resMan = s.resMan;
    const resource = resMan.find(ResourceType.View, this._resourceId);
    if (!resource) throw new Error(`view resource ${this._resourceId} not found`);
    this._resource = resource;

    this._loop = [];
    this._embeddedPal = false;
    this._viewPalette = null;
    /** @type {Uint8Array|null} SCI1 EGA: 8 tables of 16 colours */
    this._EGAmapping = null;
    this._isScaleable = true;

    // we adjust inside getCelRect for SCI0EARLY (that version didn't have the +1 when calculating bottom)
    this._adjustForSci0Early = s.sciVersion === SciVersion.V0_EARLY ? -1 : 0;

    // If we find an SCI1/SCI1.1 view (not amiga), we switch to that type for
    // EGA. This could get used to make view patches for EGA games, where the
    // new views include more colors.
    let curViewType = resMan.viewType;
    if (curViewType === 'ega') {
      if (resource[1] === 0x80) {
        curViewType = 'vga';
      } else if (u16(resource, 4) === 1) {
        curViewType = 'vga11';
      }
    }

    // (ScummVM decodes the cels with the game's view type even when the view itself is of a newer format,
    // which cannot work; the format found here is used instead)
    this._viewType = curViewType;

    let isEGA = false;
    switch (curViewType) {
      case 'ega': // SCI0
        isEGA = true;
      // fall through
      case 'vga': { // View-format SCI1
        // LoopCount:BYTE Flags:BYTE MirrorMask:WORD Version:WORD PaletteOffset:WORD LoopOffset0:WORD LoopOffset1:WORD...

        const loopCount = resource[0];
        // bit 0x8000 of _resourceData[1] means palette is set
        let isCompressed = true;
        if (resource[1] & 0x40) isCompressed = false;
        let mirrorBits = u16(resource, 2);
        const palOffset = u16(resource, 6);

        if (palOffset && palOffset !== 0x100) {
          // Some SCI0/SCI01 games also have an offset set. It seems that it
          // points to a 16-byte mapping table but on those games using that
          // mapping will actually screw things up. On the other side: VGA
          // SCI1 games have this pointing to a VGA palette and EGA SCI1 games
          // have this pointing to a 8x16 byte mapping table that needs to get
          // applied then.
          if (!isEGA) {
            this._viewPalette = this.gfx.palette.createFromData(resource.subarray(palOffset));
            this._embeddedPal = true;
          } else {
            // Only use the EGA-mapping, when being SCI1 EGA
            //  SCI1 VGA conversion games (which will get detected as SCI1EARLY/MIDDLE/LATE) have some views
            //  with broken mapping tables. I guess those games won't use the mapping, so I rather disable it
            //  for them
            if (s.sciVersion === SciVersion.V1_EGA_ONLY) {
              let straight = true;
              for (let i = 0; i < SCI_VIEW_EGAMAPPING_COUNT * SCI_VIEW_EGAMAPPING_SIZE; i++) {
                if (resource[palOffset + i] !== (i % SCI_VIEW_EGAMAPPING_SIZE)) {
                  straight = false;
                  break;
                }
              }
              // If all mappings are "straight", then we actually ignore the mapping
              if (!straight) {
                this._EGAmapping = new Uint8Array(SCI_VIEW_EGAMAPPING_COUNT * SCI_VIEW_EGAMAPPING_SIZE);
                this._EGAmapping.set(resource.subarray(palOffset, palOffset + this._EGAmapping.length));
              }
            }
          }
        }

        for (let loopNo = 0; loopNo < loopCount; loopNo++) {
          const loopOffset = u16(resource, 8 + loopNo * 2);
          // CelCount:WORD Unknown:WORD CelOffset0:WORD CelOffset1:WORD...

          const celCount = u16(resource, loopOffset);
          const loop = { mirrorFlag: !!(mirrorBits & 1), cel: new Array(celCount) };
          this._loop.push(loop);
          mirrorBits >>= 1;

          // read cel info
          for (let celNo = 0; celNo < celCount; celNo++) {
            const celOffset = u16(resource, loopOffset + 4 + celNo * 2);

            // For VGA
            // Width:WORD Height:WORD DisplaceX:BYTE DisplaceY:BYTE ClearKey:BYTE Unknown:BYTE RLEData starts now directly
            // For EGA
            // Width:WORD Height:WORD DisplaceX:BYTE DisplaceY:BYTE ClearKey:BYTE EGAData starts now directly
            const width = s16(resource, celOffset);
            const height = s16(resource, celOffset + 2);
            const cel = {
              width,
              height,
              scriptWidth: width,
              scriptHeight: height,
              displaceX: (resource[celOffset + 4] << 24) >> 24,
              displaceY: resource[celOffset + 5] ?? 0,
              clearKey: resource[celOffset + 6] ?? 0,
              offsetEGA: 0,
              offsetRLE: 0,
              offsetLiteral: 0,
              rawBitmap: null,
            };

            if (isEGA) {
              cel.offsetEGA = (celOffset + 7) & 0xffff;
            } else if (isCompressed) {
              cel.offsetRLE = celOffset + 8;
            } else {
              cel.offsetLiteral = celOffset + 8;
            }
            if (loop.mirrorFlag) cel.displaceX = 0 - cel.displaceX;
            loop.cel[celNo] = cel;
          }
        }
        break;
      }

      case 'vga11': { // View-format SCI1.1+
        // HeaderSize:WORD LoopCount:BYTE Flags:BYTE Version:WORD Unknown:WORD PaletteOffset:WORD
        const headerSize = u16(resource, 0) + 2; // headerSize is not part of the header, so it's added
        if (headerSize < 16) throw new Error(`view ${this._resourceId}: the header is too small for an SCI1.1 view`);
        const loopCount = resource[2];
        if (!loopCount) throw new Error(`view ${this._resourceId} has no loops`);
        const palOffset = u32(resource, 8);

        // flags is actually a bit-mask
        //  it seems it was only used for some early sci1.1 games (or even just laura bow 2)
        //  later interpreters dont support it at all anymore
        // we assume that if flags is 0h the view does not support flags and default to scalable
        // if it's 1h then we assume that the view is not to be scaled
        // if it's 40h then we assume that the view is scalable
        switch (resource[3]) {
          case 1:
            this._isScaleable = false;
            break;
          case 0x40:
          case 0:
            break; // don't do anything, we already have _isScaleable set
          default:
            throw new Error(`unsupported flags byte (${resource[3]}) inside sci1.1 view`);
        }

        const loopSize = resource[12];
        if (loopSize < 16) throw new Error(`view ${this._resourceId}: loop headers of ${loopSize} bytes are not supported`);
        const celSize = resource[13];
        if (celSize < 32) throw new Error(`view ${this._resourceId}: cel headers of ${celSize} bytes are not supported`);

        if (palOffset) {
          this._viewPalette = this.gfx.palette.createFromData(resource.subarray(palOffset));
          this._embeddedPal = true;
        }

        for (let loopNo = 0; loopNo < loopCount; loopNo++) {
          let loopData = headerSize + (loopNo * loopSize);
          let mirrorFlag = false;

          let seekEntry = resource[loopData];
          if (seekEntry !== 255) {
            mirrorFlag = true;

            // use the root loop for mirroring. this handles rare loops that
            //  mirror loops that mirror loops. (FPFP view 844, bug #10953)
            let guard = 0;
            do {
              if (seekEntry >= loopCount || guard++ > loopCount) throw new Error('Bad loop-pointer in sci 1.1 view');
              loopData = headerSize + (seekEntry * loopSize);
            } while ((seekEntry = resource[loopData]) !== 255);
          }

          const celCount = resource[loopData + 2];
          const loop = { mirrorFlag, cel: new Array(celCount) };
          this._loop.push(loop);

          const celDataOffset = u32(resource, loopData + 12);

          // read cel info
          for (let celNo = 0; celNo < celCount; celNo++) {
            const celData = celDataOffset + celNo * celSize;

            const width = s16(resource, celData);
            const height = s16(resource, celData + 2);
            const cel = {
              width,
              height,
              scriptWidth: width,
              scriptHeight: height,
              displaceX: s16(resource, celData + 4),
              displaceY: s16(resource, celData + 6),
              clearKey: resource[celData + 8],
              offsetEGA: 0,
              offsetRLE: u32(resource, celData + 24),
              offsetLiteral: u32(resource, celData + 28),
              rawBitmap: null,
            };
            if (cel.displaceY < 0) cel.displaceY += 255; // sierra did this adjust in their sci1.1 getCelRect()

            if (!(cel.width > 0 && cel.height > 0)) {
              throw new Error(`view ${this._resourceId}: loop ${loopNo} cel ${celNo} has no pixels`);
            }

            // GK1-hires content is actually uncompressed, we need to swap both so that we process it as such
            if ((cel.offsetRLE) && (!cel.offsetLiteral)) {
              cel.offsetLiteral = cel.offsetRLE;
              cel.offsetRLE = 0;
            }

            if (mirrorFlag) cel.displaceX = 0 - cel.displaceX;
            loop.cel[celNo] = cel;
          }
        }
        break;
      }

      default:
        throw new Error("ViewType was not detected, can't continue");
    }
  }

  getResourceId() {
    return this._resourceId;
  }

  getWidth(loopNo, celNo) {
    return this._loop.length ? this.getCelInfo(loopNo, celNo).width : 0;
  }

  getHeight(loopNo, celNo) {
    return this._loop.length ? this.getCelInfo(loopNo, celNo).height : 0;
  }

  /**
   * Loop and cel numbers are clipped to what the view has.
   * @returns {CelInfo}
   */
  getCelInfo(loopNo, celNo) {
    if (!this._loop.length) throw new Error(`view ${this._resourceId} has no loops`);
    loopNo = clip(int16(loopNo), 0, this._loop.length - 1);
    const cels = this._loop[loopNo].cel;
    if (!cels.length) throw new Error(`view ${this._resourceId}: loop ${loopNo} has no cels`);
    celNo = clip(int16(celNo), 0, cels.length - 1);
    return cels[celNo];
  }

  getLoopCount() {
    return this._loop.length;
  }

  getCelCount(loopNo) {
    if (!this._loop.length) throw new Error(`view ${this._resourceId} has no loops`);
    loopNo = clip(int16(loopNo), 0, this._loop.length - 1);
    return this._loop[loopNo].cel.length;
  }

  /** Is this loop stored as the mirror image of another one? */
  isMirrored(loopNo) {
    if (!this._loop.length) return false;
    return this._loop[clip(int16(loopNo), 0, this._loop.length - 1)].mirrorFlag;
  }

  /** @returns the palette embedded in a VGA view, or null */
  getPalette() {
    return this._embeddedPal ? this._viewPalette : null;
  }

  isScaleable() {
    return this._isScaleable;
  }

  /**
   * The rectangle a cel covers when its origin (bottom centre) is at x, y, z.
   * @param {import('./helpers.js').Rect} outRect filled in
   */
  getCelRect(loopNo, celNo, x, y, z, outRect) {
    const celInfo = this.getCelInfo(loopNo, celNo);
    outRect.left = int16(x + celInfo.displaceX - (celInfo.width >> 1));
    outRect.right = int16(outRect.left + celInfo.width);
    outRect.bottom = int16(y + celInfo.displaceY - z + 1 + this._adjustForSci0Early);
    outRect.top = int16(outRect.bottom - celInfo.height);
    return outRect;
  }

  getCelScaledRect(loopNo, celNo, x, y, z, scaleX, scaleY, outRect) {
    const celInfo = this.getCelInfo(loopNo, celNo);
    const screen = this.gfx.screen;

    // Scaling displaceX/Y, Width/Height
    const scaledDisplaceX = int16(Math.trunc((celInfo.displaceX * scaleX) / 128));
    const scaledDisplaceY = int16(Math.trunc((celInfo.displaceY * scaleY) / 128));
    let scaledWidth = int16((celInfo.width * scaleX) >> 7);
    let scaledHeight = int16((celInfo.height * scaleY) >> 7);
    scaledWidth = clip(scaledWidth, 0, screen.getWidth());
    scaledHeight = clip(scaledHeight, 0, screen.getHeight());

    outRect.left = int16(x + scaledDisplaceX - (scaledWidth >> 1));
    outRect.right = int16(outRect.left + scaledWidth);
    outRect.bottom = int16(y + scaledDisplaceY - z + 1);
    outRect.top = int16(outRect.bottom - scaledHeight);
    return outRect;
  }

  unpackCel(loopNo, celNo, outPtr) {
    const celInfo = this.getCelInfo(loopNo, celNo);
    const viewType = this._viewType;

    if (celInfo.offsetEGA) {
      // decompression for EGA views
      unpackCelData(this._resource, outPtr, 0, celInfo.offsetEGA, 0, 'ega');
    } else {
      // We fill the buffer with transparent pixels, so that we can later skip
      //  over pixels to automatically have them transparent
      // Also some RLE compressed cels are possibly ending with the last
      // non-transparent pixel (is this even possible with the current code?)
      unpackCelData(this._resource, outPtr, celInfo.clearKey, celInfo.offsetRLE, celInfo.offsetLiteral, viewType);
    }
  }

  /**
   * The pixels of a cel: width * height palette indices, top-down, already flipped for a mirrored loop.
   * Decoded on first use.
   * @returns {Uint8Array}
   */
  getBitmap(loopNo, celNo) {
    loopNo = clip(int16(loopNo), 0, this._loop.length - 1);
    celNo = clip(int16(celNo), 0, this._loop[loopNo].cel.length - 1);

    const cel = this._loop[loopNo].cel[celNo];

    if (cel.rawBitmap) return cel.rawBitmap;

    const width = cel.width & 0xffff;
    const height = cel.height & 0xffff;
    const pixelCount = width * height;

    const outBitmap = new Uint8Array(pixelCount);

    // unpack the actual cel bitmap data
    this.unpackCel(loopNo, celNo, outBitmap);

    // mirroring the cel if needed
    if (this._loop[loopNo].mirrorFlag) {
      for (let i = 0, row = 0; i < height; i++, row += width) {
        for (let j = 0, half = width >> 1; j < half; j++) {
          const a = row + j, b = row + width - j - 1;
          const t = outBitmap[a];
          outBitmap[a] = outBitmap[b];
          outBitmap[b] = t;
        }
      }
    }

    cel.rawBitmap = outBitmap;
    return outBitmap;
  }

  getMappedColor(color, scaleSignal, palette, x2, y2) {
    // (SCI16 colour remapping only exists in the QFG4 demo and in fan-made games)
    return palette.mapping[color];
  }

  /**
   * Draws a cel.
   * @param {import('./helpers.js').Rect} rect where the whole cel is, in port coordinates
   * @param {import('./helpers.js').Rect} clipRect the part of `rect` to draw
   * @param {import('./helpers.js').Rect} clipRectTranslated `clipRect` in screen coordinates
   * @param {number} priority pixels are only drawn where the screen's priority is not higher; above 15 the
   *   priority screen is left alone
   * @param {number} EGAmappingNr SCI1 EGA: which of the view's colour mapping tables to use (the `palette` property)
   * @param {boolean} [upscaledHires] ignored (hires cels are not supported)
   * @param {number} [scaleSignal]
   */
  draw(rect, clipRect, clipRectTranslated, loopNo, celNo, priority, EGAmappingNr, upscaledHires = false, scaleSignal = 0) {
    const screen = this.gfx.screen;
    const palette = this._embeddedPal ? this._viewPalette : this.gfx.palette.getSys();
    const celInfo = this.getCelInfo(loopNo, celNo);
    const bitmap = this.getBitmap(loopNo, celNo);
    const celHeight = celInfo.height;
    const celWidth = celInfo.width;
    const clearKey = celInfo.clearKey;
    priority &= 0xff;
    const drawMask = priority > 15 ? GFX_SCREEN_MASK_VISUAL : GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_PRIORITY;

    if (this._embeddedPal) {
      // Merge view palette in...
      this.gfx.palette.set(this._viewPalette, false);
    }

    const width = Math.min(clipRect.width(), celWidth);
    const height = Math.min(clipRect.height(), celHeight);

    if (width <= 0 || height <= 0) return;

    let bitmapData = (clipRect.top - rect.top) * celWidth + (clipRect.left - rect.left);
    const left = clipRectTranslated.left;
    const top = clipRectTranslated.top;

    if (this._EGAmapping) {
      // (a table number beyond the 8 tables stops ScummVM; the first table is used instead)
      const mapOffset = (EGAmappingNr >= 0 && EGAmappingNr < SCI_VIEW_EGAMAPPING_COUNT ? EGAmappingNr : 0) * SCI_VIEW_EGAMAPPING_SIZE;
      const EGAmapping = this._EGAmapping;
      for (let y = 0; y < height; y++, bitmapData += celWidth) {
        for (let x = 0; x < width; x++) {
          const color = EGAmapping[mapOffset + bitmap[bitmapData + x]];
          const x2 = left + x;
          const y2 = top + y;
          if (color !== clearKey && priority >= screen.getPriority(x2, y2)) {
            screen.putPixel(x2, y2, drawMask, color, priority, 0);
          }
        }
      }
    } else {
      for (let y = 0; y < height; y++, bitmapData += celWidth) {
        for (let x = 0; x < width; x++) {
          const color = bitmap[bitmapData + x];
          if (color !== clearKey) {
            const x2 = left + x;
            const y2 = top + y;
            if (priority >= screen.getPriority(x2, y2)) {
              screen.putPixel(x2, y2, drawMask, this.getMappedColor(color, scaleSignal, palette, x2, y2), priority, 0);
            }
          }
        }
      }
    }
  }

  /**
   * Draws a cel scaled by scaleX / 128 horizontally and scaleY / 128 vertically (SCI1.1).
   * `rect` is the scaled cel's rectangle (see getCelScaledRect).
   */
  drawScaled(rect, clipRect, clipRectTranslated, loopNo, celNo, priority, scaleX, scaleY, scaleSignal = 0) {
    const screen = this.gfx.screen;
    const palette = this._embeddedPal ? this._viewPalette : this.gfx.palette.getSys();
    const celInfo = this.getCelInfo(loopNo, celNo);
    const bitmap = this.getBitmap(loopNo, celNo);
    const celHeight = celInfo.height;
    const celWidth = celInfo.width;
    const clearKey = celInfo.clearKey;
    priority &= 0xff;
    const drawMask = priority > 15 ? GFX_SCREEN_MASK_VISUAL : GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_PRIORITY;

    if (this._embeddedPal) {
      // Merge view palette in...
      this.gfx.palette.set(this._viewPalette, false);
    }

    const mirrorFlag = this._loop[clip(int16(loopNo), 0, this._loop.length - 1)].mirrorFlag;
    const scalingX = createScalingTable(celWidth, screen.getWidth(), int16(scaleX), mirrorFlag);
    if (mirrorFlag) {
      // reverse the table when mirroring; we already reversed the bitmap
      scalingX.reverse();
    }
    const scalingY = createScalingTable(celHeight, screen.getHeight(), int16(scaleY), false);

    const scaledWidth = Math.min(clipRect.width(), scalingX.length);
    const scaledHeight = Math.min(clipRect.height(), scalingY.length);

    const offsetY = clipRect.top - rect.top;
    const offsetX = clipRect.left - rect.left;

    for (let y = 0; y < scaledHeight; y++) {
      const sourceY = scalingY[y + offsetY];
      if (sourceY === undefined) break; // (the original reads past the table here)
      for (let x = 0; x < scaledWidth; x++) {
        const sourceX = scalingX[x + offsetX];
        if (sourceX === undefined) break;
        const color = bitmap[sourceY * celWidth + sourceX];
        const x2 = clipRectTranslated.left + x;
        const y2 = clipRectTranslated.top + y;
        if (color !== clearKey && priority >= screen.getPriority(x2, y2)) {
          screen.putPixel(x2, y2, drawMask, this.getMappedColor(color, scaleSignal, palette, x2, y2), priority, 0);
        }
      }
    }
  }
}
