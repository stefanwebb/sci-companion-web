// GfxScreen: the visual, priority and control maps plus the display buffer, and everything that reads or
// writes them directly. Ported from ScummVM engines/sci/graphics/screen.cpp / screen.h (16-bit games at
// 320x200 only: no upscaling, no hires fonts, no Mac/PC-98 paths).
//
// Three layers of "screen", as in ScummVM:
//  - the visual / priority / control maps the game draws into,
//  - `_displayScreen`, the display-format copy of the visual map (identical to it unless EGA undithering is
//    enabled), which is what ScummVM hands to its graphics driver,
//  - the frame buffer: what is on the monitor. ScummVM keeps it in the backend; here it is the public
//    `displayScreen`. Pixels reach it only through the copy-to-screen methods, so a picture that was drawn
//    but not yet "shown" stays invisible, exactly as in the original interpreter.

import { SciVersion } from '../sci-version.js';
import {
  Rect, CLIP,
  GFX_SCREEN_MASK_VISUAL, GFX_SCREEN_MASK_PRIORITY, GFX_SCREEN_MASK_CONTROL,
  DITHERED_BG_COLORS_SIZE, kShakeVertical, kShakeHorizontal,
} from './helpers.js';

export const GFX_SCREEN_UPSCALED_DISABLED = 0;

/** sizeof(Common::Rect) + sizeof(byte): the header of a saved-bits block in ScummVM. */
const BITS_HEADER_SIZE = 9;

export class GfxScreen {
  /** @param {object} gfx the graphics container (`gfx.s` is the engine state) */
  constructor(gfx) {
    this.gfx = gfx;
    const s = gfx.s;

    this._upscaledHires = GFX_SCREEN_UPSCALED_DISABLED;

    // scripts run at 320x200
    this._scriptWidth = 320;
    this._scriptHeight = 200;
    this._width = this._scriptWidth;
    this._height = this._scriptHeight;
    this._displayWidth = this._width;
    this._displayHeight = this._height;
    this._pixels = this._width * this._height;
    this._displayPixels = this._displayWidth * this._displayHeight;

    this._visualScreen = new Uint8Array(this._pixels);
    this._priorityScreen = new Uint8Array(this._pixels);
    this._controlScreen = new Uint8Array(this._pixels);
    this._displayScreen = new Uint8Array(this._displayPixels);

    /** The frame buffer: palette indices as the user sees them. Read by the host. */
    this.displayScreen = new Uint8Array(this._displayPixels);
    /** Width of `displayScreen`. */
    this.width = this._displayWidth;
    /** Height of `displayScreen`. */
    this.height = this._displayHeight;
    /** Set whenever the frame buffer, the palette or the shake offset changed; the host clears it. */
    this.dirty = true;
    /** Counts frame buffer changes, for hosts that prefer comparing a number. */
    this.version = 0;

    /** The hardware palette as handed over by GfxPalette (setPalette): 256 RGB triplets. */
    this.palette = new Uint8Array(256 * 3);
    /** Counts palette changes. */
    this.paletteVersion = 0;

    /** Screen shake offset in pixels (kShakeScreen); the host displaces the picture by it. */
    this.shakeXOffset = 0;
    this.shakeYOffset = 0;

    this._ditheredPicColors = new Int16Array(DITHERED_BG_COLORS_SIZE);

    // Sets display screen to be actually displayed
    this._activeScreen = this._displayScreen;

    /** possible values 0, 1 and 2 */
    this._picNotValid = 0;
    /** another variable that is used by kPicNotValid in sci1.1 */
    this._picNotValidSci11 = 0;
    // Undithering is a ScummVM enhancement; the original interpreter always showed dithered pixels.
    this._unditheringEnabled = false;
    this._fontIsUpscaled = false;

    this._curPaletteMapValue = 0;
    this._paletteModsEnabled = false;

    this._isEga = s.resMan.viewType === 'ega';
    if (!this._isEga) {
      this._colorWhite = 255;
      this._colorDefaultVectorData = s.sciVersion >= SciVersion.V1_1 ? 255 : 0;
    } else {
      this._colorWhite = 15;
      this._colorDefaultVectorData = 0;
    }

    this._backupScreen = null;

    const screen = this;
    /** Stand-in for ScummVM's GfxDriver: the few queries the 16-bit classes make of it. */
    this._gfxDrv = {
      numColors: () => (screen._isEga ? 16 : 256),
      supportsPalIntensity: () => true,
      supportsHiResGraphics: () => false,
      driverBasedTextRendering: () => false,
      /** Blanks a rect of the frame buffer (used by the blackout transitions). */
      clearRect(r) {
        const rect = Rect.from(r);
        rect.clip(new Rect(0, 0, screen._displayWidth, screen._displayHeight));
        if (rect.isEmpty()) return;
        for (let y = rect.top; y < rect.bottom; y++) {
          screen.displayScreen.fill(0, y * screen._displayWidth + rect.left, y * screen._displayWidth + rect.right);
        }
        screen._touch();
      },
      copyCurrentBitmap(dest) { dest.set(screen.displayScreen.subarray(0, dest.length)); },
      copyCurrentPalette(dest, start, num) { screen.grabPalette(dest, start, num); },
    };
  }

  // ScummVM keeps these two public with their underscore; both spellings work.
  get picNotValid() { return this._picNotValid; }

  set picNotValid(v) { this._picNotValid = v; }

  get picNotValidSci11() { return this._picNotValidSci11; }

  set picNotValidSci11(v) { this._picNotValidSci11 = v; }

  getWidth() { return this._width; }

  getHeight() { return this._height; }

  getScriptWidth() { return this._scriptWidth; }

  getScriptHeight() { return this._scriptHeight; }

  getDisplayWidth() { return this._displayWidth; }

  getDisplayHeight() { return this._displayHeight; }

  getColorWhite() { return this._colorWhite; }

  getColorDefaultVectorData() { return this._colorDefaultVectorData; }

  getUpscaledHires() { return this._upscaledHires; }

  gfxDriver() { return this._gfxDrv; }

  getCurPaletteMapValue() { return this._curPaletteMapValue; }

  setCurPaletteMapValue(val) { this._curPaletteMapValue = val; }

  paletteModsEnabled() { return this._paletteModsEnabled; }

  setFontIsUpscaled(isUpscaled) { this._fontIsUpscaled = isUpscaled; }

  fontIsUpscaled() { return this._fontIsUpscaled; }

  _touch() {
    this.dirty = true;
    this.version++;
  }

  /**
   * Copies `rect` of `source` (a display-sized buffer) to the frame buffer at (x, y).
   * ScummVM assumes the caller clipped; here anything outside the screen is dropped.
   */
  _blit(source, rect, x, y) {
    let srcX = rect.left;
    let srcY = rect.top;
    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    if (srcX < 0) { w += srcX; x -= srcX; srcX = 0; }
    if (srcY < 0) { h += srcY; y -= srcY; srcY = 0; }
    if (x < 0) { w += x; srcX -= x; x = 0; }
    if (y < 0) { h += y; srcY -= y; y = 0; }
    w = Math.min(w, this._displayWidth - srcX, this._displayWidth - x);
    h = Math.min(h, this._displayHeight - srcY, this._displayHeight - y);
    if (w <= 0 || h <= 0) return;
    const pitch = this._displayWidth;
    const dest = this.displayScreen;
    for (let row = 0; row < h; row++) {
      const from = (srcY + row) * pitch + srcX;
      dest.set(source.subarray(from, from + w), (y + row) * pitch + x);
    }
    this._touch();
  }

  /** Display rect from _activeScreen to screen location x, y. */
  displayRect(rect, x, y) {
    this._blit(this._activeScreen, rect, x, y);
  }

  /** should not be used regularly; only meant for restore game */
  clearForRestoreGame() {
    this._visualScreen.fill(0);
    this._priorityScreen.fill(0);
    this._controlScreen.fill(0);
    this._displayScreen.fill(0);
    this._ditheredPicColors.fill(0);
    this._fontIsUpscaled = false;
    this.copyToScreen();
  }

  /** Shows the whole display screen. */
  copyToScreen() {
    this.displayRect(new Rect(0, 0, this._displayWidth, this._displayHeight), 0, 0);
  }

  /** Makes the display screen equal to what is currently on the monitor. */
  kernelSyncWithFramebuffer() {
    this._displayScreen.set(this.displayScreen);
  }

  /**
   * copyRectToScreen(rect): shows that part of the display screen in place.
   * copyRectToScreen(rect, x, y): shows it at another position (scrolling transitions).
   */
  copyRectToScreen(rect, x, y) {
    if (x === undefined) this.displayRect(rect, rect.left, rect.top);
    else this.displayRect(rect, x, y);
  }

  // functions to manipulate a backup copy of the screen (for transitions)

  bakCreateBackup() {
    this._backupScreen = this.displayScreen.slice();
  }

  bakCopyRectToScreen(rect, x, y) {
    if (!this._backupScreen) throw new Error('GfxScreen.bakCopyRectToScreen() called without a backup of the screen');
    this._blit(this._backupScreen, rect, x, y);
  }

  bakDiscard() {
    this._backupScreen = null;
  }

  getDrawingMask(color, prio, control) {
    let flag = 0;
    if (color !== 255) flag |= GFX_SCREEN_MASK_VISUAL;
    if (prio !== 255) flag |= GFX_SCREEN_MASK_PRIORITY;
    if (control !== 255) flag |= GFX_SCREEN_MASK_CONTROL;
    return flag;
  }

  /**
   * Only the Mac 480x300 mode adjusts line coordinates; at 320x200 this returns them unchanged.
   * @returns {{left:number, top:number, right:number, bottom:number}}
   */
  vectorAdjustLineCoordinates(left, top, right, bottom, drawMask, color, priority, control) {
    return { left, top, right, bottom };
  }

  /** Only the upscaled modes adjust; returns the point unchanged. */
  vectorAdjustCoordinate(x, y) {
    return { x, y };
  }

  /** This is called from vector drawing to put a pixel at a certain location (line drawing). */
  vectorPutLinePixel(x, y, drawMask, color, priority, control) {
    this.putPixel(x, y, drawMask, color, priority, control);
  }

  /**
   * Returns the subset of `screenMask` whose map matches the given value at (x, y) (flood fill test).
   * In EGA the visual map holds two nibbles per pixel until it is dithered: only the nibble that will be
   * visible at this position is compared.
   */
  vectorIsFillMatch(x, y, screenMask, checkForColor, checkForPriority, checkForControl, isEGA) {
    const offset = y * this._width + x;
    let match = 0;

    if (screenMask & GFX_SCREEN_MASK_VISUAL) {
      if (!isEGA) {
        if (this._visualScreen[offset] === checkForColor) match |= GFX_SCREEN_MASK_VISUAL;
      } else {
        let EGAcolor = this._visualScreen[offset];
        if ((x ^ y) & 1) EGAcolor = (EGAcolor ^ (EGAcolor >> 4)) & 0x0f;
        else EGAcolor &= 0x0f;
        if (EGAcolor === checkForColor) match |= GFX_SCREEN_MASK_VISUAL;
      }
    }
    if ((screenMask & GFX_SCREEN_MASK_PRIORITY) && this._priorityScreen[offset] === checkForPriority) {
      match |= GFX_SCREEN_MASK_PRIORITY;
    }
    if ((screenMask & GFX_SCREEN_MASK_CONTROL) && this._controlScreen[offset] === checkForControl) {
      match |= GFX_SCREEN_MASK_CONTROL;
    }
    return match;
  }

  /**
   * Sierra's Bresenham line drawing. Do not replace it with another line algorithm: flood fills depend on
   * exactly these pixels.
   *
   * drawLine(startPoint, endPoint, color, prio, control) or
   * drawLine(left, top, right, bottom, color, prio, control).
   */
  drawLine(a, b, c, d, e, f, g) {
    let left;
    let top;
    let right;
    let bottom;
    let color;
    let priority;
    let control;
    if (typeof a === 'object') {
      left = a.x; top = a.y; right = b.x; bottom = b.y;
      color = c; priority = d; control = e;
    } else {
      left = a; top = b; right = c; bottom = d;
      color = e; priority = f; control = g;
    }
    color &= 0xff;
    priority &= 0xff;
    control &= 0xff;

    const maxWidth = this._width - 1;
    const maxHeight = this._height - 1;
    // we need to clip values here, lsl3 room 620 background picture draws a line from 0, 199 to 320, 199
    left = CLIP(left, 0, maxWidth);
    top = CLIP(top, 0, maxHeight);
    right = CLIP(right, 0, maxWidth);
    bottom = CLIP(bottom, 0, maxHeight);

    const drawMask = this.getDrawingMask(color, priority, control);

    // horizontal line
    if (top === bottom) {
      if (right < left) [right, left] = [left, right];
      for (let i = left; i <= right; i++) this.vectorPutLinePixel(i, top, drawMask, color, priority, control);
      return;
    }
    // vertical line
    if (left === right) {
      if (top > bottom) [top, bottom] = [bottom, top];
      for (let i = top; i <= bottom; i++) this.vectorPutLinePixel(left, i, drawMask, color, priority, control);
      return;
    }
    // sloped line - draw with Bresenham algorithm
    let dy = bottom - top;
    let dx = right - left;
    const stepy = dy < 0 ? -1 : 1;
    const stepx = dx < 0 ? -1 : 1;
    dy = Math.abs(dy) << 1;
    dx = Math.abs(dx) << 1;

    // setting the 1st and last pixel
    this.vectorPutLinePixel(left, top, drawMask, color, priority, control);
    this.vectorPutLinePixel(right, bottom, drawMask, color, priority, control);
    // drawing the line
    if (dx > dy) { // going horizontal
      let fraction = dy - (dx >> 1);
      while (left !== right) {
        if (fraction >= 0) {
          top += stepy;
          fraction -= dx;
        }
        left += stepx;
        fraction += dy;
        this.vectorPutLinePixel(left, top, drawMask, color, priority, control);
      }
    } else { // going vertical
      let fraction = dx - (dy >> 1);
      while (top !== bottom) {
        if (fraction >= 0) {
          left += stepx;
          fraction -= dy;
        }
        top += stepy;
        fraction += dx;
        this.vectorPutLinePixel(left, top, drawMask, color, priority, control);
      }
    }
  }

  // ---- saved bits ("SaveBits" memory). ScummVM writes rect, mask and pixel rows into a hunk block; here
  // the block is a plain object { left, top, right, bottom, mask, data } that GfxPaint16 keeps in its
  // handle table.

  /** The number of bytes ScummVM would allocate for this save. */
  bitsGetDataSize(rect, mask) {
    let byteCount = BITS_HEADER_SIZE;
    const pixels = rect.width() * rect.height();
    if (mask & GFX_SCREEN_MASK_VISUAL) {
      byteCount += pixels; // _visualScreen
      byteCount += pixels; // _displayScreen
    }
    if (mask & GFX_SCREEN_MASK_PRIORITY) byteCount += pixels; // _priorityScreen
    if (mask & GFX_SCREEN_MASK_CONTROL) byteCount += pixels; // _controlScreen
    return byteCount;
  }

  /**
   * Saves the maps named by `mask` inside `rect` (screen coordinates, already clipped to the screen).
   * @returns {{left:number, top:number, right:number, bottom:number, mask:number, data:Uint8Array}}
   */
  bitsSave(rect, mask) {
    const size = Math.max(0, this.bitsGetDataSize(rect, mask) - BITS_HEADER_SIZE);
    const memory = {
      left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, mask: mask & 0xff, data: new Uint8Array(size),
    };
    const pos = { offset: 0 };
    if (mask & GFX_SCREEN_MASK_VISUAL) {
      this.bitsSaveScreen(rect, this._visualScreen, this._width, memory.data, pos);
      this.bitsSaveDisplayScreen(rect, this._displayScreen, memory.data, pos);
    }
    if (mask & GFX_SCREEN_MASK_PRIORITY) this.bitsSaveScreen(rect, this._priorityScreen, this._width, memory.data, pos);
    if (mask & GFX_SCREEN_MASK_CONTROL) this.bitsSaveScreen(rect, this._controlScreen, this._width, memory.data, pos);
    return memory;
  }

  bitsSaveScreen(rect, screen, screenWidth, data, pos) {
    const width = rect.width();
    if (width <= 0) return;
    // Rows and columns outside the screen (a port may reach beyond it) are left as zeroes.
    const x0 = Math.max(rect.left, 0);
    const x1 = Math.min(rect.right, screenWidth);
    const rows = screen.length / screenWidth;
    for (let y = rect.top; y < rect.bottom; y++) {
      if (y >= 0 && y < rows && x0 < x1) {
        data.set(screen.subarray(y * screenWidth + x0, y * screenWidth + x1), pos.offset + (x0 - rect.left));
      }
      pos.offset += width;
    }
  }

  bitsSaveDisplayScreen(rect, screen, data, pos) {
    this.bitsSaveScreen(rect, screen, this._displayWidth, data, pos);
  }

  /** The rect a saved block covers, in screen coordinates. */
  bitsGetRect(memory) {
    return new Rect(memory.left, memory.top, memory.right, memory.bottom);
  }

  bitsGetMask(memory) {
    return memory.mask;
  }

  /** Puts a block saved by bitsSave() back into the maps (it does not show it). */
  bitsRestore(memory) {
    const rect = this.bitsGetRect(memory);
    const mask = memory.mask;
    const pos = { offset: 0 };
    if (mask & GFX_SCREEN_MASK_VISUAL) {
      this.bitsRestoreScreen(rect, memory.data, pos, this._visualScreen, this._width);
      this.bitsRestoreDisplayScreen(rect, memory.data, pos, this._displayScreen);
    }
    if (mask & GFX_SCREEN_MASK_PRIORITY) this.bitsRestoreScreen(rect, memory.data, pos, this._priorityScreen, this._width);
    if (mask & GFX_SCREEN_MASK_CONTROL) this.bitsRestoreScreen(rect, memory.data, pos, this._controlScreen, this._width);
  }

  bitsRestoreScreen(rect, data, pos, screen, screenWidth) {
    const width = rect.width();
    if (width <= 0) return;
    const x0 = Math.max(rect.left, 0);
    const x1 = Math.min(rect.right, screenWidth);
    const rows = screen.length / screenWidth;
    for (let y = rect.top; y < rect.bottom; y++) {
      if (y >= 0 && y < rows && x0 < x1) {
        const from = pos.offset + (x0 - rect.left);
        screen.set(data.subarray(from, from + (x1 - x0)), y * screenWidth + x0);
      }
      pos.offset += width;
    }
  }

  bitsRestoreDisplayScreen(rect, data, pos, screen) {
    this.bitsRestoreScreen(rect, data, pos, screen, this._displayWidth);
  }

  setShakePos(shakeXOffset, shakeYOffset) {
    this.shakeXOffset = shakeXOffset;
    this.shakeYOffset = shakeYOffset;
    this._touch();
  }

  /**
   * Shakes the screen `shakeCount` times: 10 pixels down and/or right for 3 ticks, back for 3 ticks.
   * A generator: `yield* screen.kernelShakeScreen(count, directions)`.
   */
  *kernelShakeScreen(shakeCount, directions) {
    const s = this.gfx.s;
    while (shakeCount--) {
      let shakeXOffset = 0;
      if (directions & kShakeHorizontal) shakeXOffset = 10;

      let shakeYOffset = 0;
      if (directions & kShakeVertical) shakeYOffset = 10;

      this.setShakePos(shakeXOffset, shakeYOffset);
      yield s.delay(50); // EngineState::sleep(3): three ticks

      this.setShakePos(0, 0);
      yield s.delay(50);
    }
  }

  /**
   * EGA: the picture code stores two colours per pixel (one per nibble) in the visual map while it draws;
   * this turns them into the final checkerboard. With undithering enabled the display screen keeps the
   * colour pair and the combinations in use are counted (cels are undithered against that table).
   */
  dither(addToFlag) {
    const visual = this._visualScreen;
    const display = this._displayScreen;
    let offset = 0;

    if (!this._unditheringEnabled) {
      // Do dithering on visual and display-screen
      for (let y = 0; y < this._height; y++) {
        for (let x = 0; x < this._width; x++) {
          let color = visual[offset];
          if (color & 0xf0) {
            color ^= (color << 4) & 0xff;
            color = ((x ^ y) & 1) ? color >> 4 : color & 0x0f;
            display[offset] = color;
            visual[offset] = color;
          }
          offset++;
        }
      }
    } else {
      if (!addToFlag) this._ditheredPicColors.fill(0);
      // Do dithering on visual screen and put decoded but undithered byte onto display-screen
      for (let y = 0; y < this._height; y++) {
        for (let x = 0; x < this._width; x++) {
          let color = visual[offset];
          if (color & 0xf0) {
            color ^= (color << 4) & 0xff;
            // remember dither combination for cel-undithering
            this._ditheredPicColors[color]++;
            // if decoded color wants do dither with black on left side, we turn it around
            //  otherwise the normal ega color would get used for display
            const ditheredColor = (color & 0xf0) ? color : (color << 4) & 0xff;
            display[offset] = ditheredColor;
            color = ((x ^ y) & 1) ? color >> 4 : color & 0x0f;
            visual[offset] = color;
          }
          offset++;
        }
      }
    }
  }

  /** Force a color combination as a dithered color */
  ditherForceDitheredColor(color) {
    this._ditheredPicColors[color & 0xff] = 256;
  }

  isUnditheringEnabled() { return this._unditheringEnabled; }

  enableUndithering(flag) { this._unditheringEnabled = !!flag; }

  /** The dithered colour-pair counters of the current picture, or null when undithering is off. */
  unditherGetDitheredBgColors() {
    return this._unditheringEnabled ? this._ditheredPicColors : null;
  }

  /** Debug (kShow): shows one of the maps instead of the display screen. 0 visual, 1 priority, 2 control, 3 display. */
  debugShowMap(mapNo) {
    switch (mapNo) {
    case 0:
      this._activeScreen = this._visualScreen;
      break;
    case 1:
      this._activeScreen = this._priorityScreen;
      break;
    case 2:
      this._activeScreen = this._controlScreen;
      break;
    case 3:
      this._activeScreen = this._displayScreen;
      break;
    default:
      break;
    }
    this.copyToScreen();
  }

  /** No upscaling: returns the coordinates unchanged. */
  adjustToUpscaledCoordinates(y, x) { return { y, x }; }

  /** No upscaling: returns the coordinates unchanged. */
  adjustBackUpscaledCoordinates(y, x) { return { y, x }; }

  /**
   * kPicNotValid: returns the old value and, unless `newPicNotValid` is -1, sets the new one.
   * SCI1.1 keeps a separate variable for the kernel call.
   */
  kernelPicNotValid(newPicNotValid) {
    let oldPicNotValid;
    if (this.gfx.s.sciVersion >= SciVersion.V1_1) {
      oldPicNotValid = this._picNotValidSci11;
      if (newPicNotValid !== -1) this._picNotValidSci11 = newPicNotValid;
    } else {
      oldPicNotValid = this._picNotValid;
      if (newPicNotValid !== -1) this._picNotValid = newPicNotValid;
    }
    return oldPicNotValid;
  }

  /**
   * Copies `num` colours of the hardware palette, starting at `start`, into `buffer` (RGB triplets).
   * The colours on screen are kept by GfxPalette when it offers `getScreenRGB()`; `this.palette` otherwise.
   */
  grabPalette(buffer, start, num) {
    const palette = this.gfx.palette;
    const source = palette && palette.getScreenRGB ? palette.getScreenRGB() : this.palette;
    buffer.set(source.subarray(start * 3, (start + num) * 3));
  }

  /**
   * Hands `num` colours (RGB triplets in `buffer`) to the hardware palette, from index `start`.
   * They go to GfxPalette's screen palette (`setScreenRGB`) when it has one, else to `this.palette`;
   * with `update` the screen is flagged for presentation.
   */
  setPalette(buffer, start, num, update = true) {
    if (start + num > 256) throw new Error(`GfxScreen.setPalette(): colours ${start}..${start + num - 1} are out of range`);
    const palette = this.gfx.palette;
    if (palette && palette.setScreenRGB) {
      palette.setScreenRGB(buffer, start, num);
    } else {
      this.palette.set(buffer.subarray(0, num * 3), start * 3);
    }
    this.paletteVersion++;
    if (update) this.dirty = true;
  }

  // ---- pixel access (in screen.h in ScummVM, inlined for speed)

  putPixel(x, y, drawMask, color, priority, control) {
    // Set pixel for visual, priority and control map directly, those are not upscaled
    const offset = y * this._width + x;

    if (drawMask & GFX_SCREEN_MASK_VISUAL) {
      this._visualScreen[offset] = color;
      this._displayScreen[offset] = color;
    }
    if (drawMask & GFX_SCREEN_MASK_PRIORITY) this._priorityScreen[offset] = priority;
    if (drawMask & GFX_SCREEN_MASK_CONTROL) this._controlScreen[offset] = control;
  }

  /** This is called from vector drawing to put a pixel at a certain location */
  vectorPutPixel(x, y, drawMask, color, priority, control) {
    const offset = y * this._width + x;

    if (drawMask & GFX_SCREEN_MASK_VISUAL) {
      this._visualScreen[offset] = color;
      this._displayScreen[offset] = color;
    }
    if (drawMask & GFX_SCREEN_MASK_PRIORITY) this._priorityScreen[offset] = priority;
    if (drawMask & GFX_SCREEN_MASK_CONTROL) this._controlScreen[offset] = control;
  }

  /** Changes a pixel of the display screen only. */
  putPixelOnDisplay(x, y, color) {
    this._displayScreen[y * this._displayWidth + x] = color;
  }

  /** Puts a font pixel: row `y` of a glyph whose top is at `startingY`. */
  putFontPixel(startingY, x, y, color) {
    const offset = (startingY + y) * this._width + x;
    this._visualScreen[offset] = color;
    this._displayScreen[offset] = color;
  }

  getPixel(screen, x, y) {
    return screen[y * this._width + x];
  }

  getVisual(x, y) { return this._visualScreen[y * this._width + x]; }

  getPriority(x, y) { return this._priorityScreen[y * this._width + x]; }

  getControl(x, y) { return this._controlScreen[y * this._width + x]; }

  vectorGetPixel(screen, x, y) { return screen[y * this._width + x]; }

  vectorGetVisual(x, y) { return this._visualScreen[y * this._width + x]; }

  vectorGetPriority(x, y) { return this._priorityScreen[y * this._width + x]; }

  vectorGetControl(x, y) { return this._controlScreen[y * this._width + x]; }

  // ---- save games

  saveState() {
    return {
      visualScreen: this._visualScreen.slice(),
      priorityScreen: this._priorityScreen.slice(),
      controlScreen: this._controlScreen.slice(),
      displayScreen: this._displayScreen.slice(),
      frameBuffer: this.displayScreen.slice(),
      backupScreen: this._backupScreen ? this._backupScreen.slice() : null,
      ditheredPicColors: this._ditheredPicColors.slice(),
      picNotValid: this._picNotValid,
      picNotValidSci11: this._picNotValidSci11,
      unditheringEnabled: this._unditheringEnabled,
      curPaletteMapValue: this._curPaletteMapValue,
      palette: this.palette.slice(),
      shakeXOffset: this.shakeXOffset,
      shakeYOffset: this.shakeYOffset,
    };
  }

  loadState(state) {
    this._visualScreen.set(state.visualScreen);
    this._priorityScreen.set(state.priorityScreen);
    this._controlScreen.set(state.controlScreen);
    this._displayScreen.set(state.displayScreen);
    this.displayScreen.set(state.frameBuffer);
    this._backupScreen = state.backupScreen ? state.backupScreen.slice() : null;
    this._ditheredPicColors.set(state.ditheredPicColors);
    this._picNotValid = state.picNotValid;
    this._picNotValidSci11 = state.picNotValidSci11;
    this._unditheringEnabled = state.unditheringEnabled;
    this._curPaletteMapValue = state.curPaletteMapValue;
    this.palette.set(state.palette);
    this.paletteVersion++;
    this.shakeXOffset = state.shakeXOffset;
    this.shakeYOffset = state.shakeYOffset;
    this._activeScreen = this._displayScreen;
    this._touch();
  }
}
