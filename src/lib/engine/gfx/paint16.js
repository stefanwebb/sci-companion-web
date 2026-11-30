// GfxPaint16: painting and drawing into the current port for SCI0 - SCI1.1 games.
// Ported from ScummVM engines/sci/graphics/paint16.cpp / paint16.h (no hires cels, no KQ6 portraits).
//
// Saved bits: ScummVM's bitsSave() returns a hunk reg_t. Here it returns a handle number (a nonzero uint16)
// and the saved pixels live in a table of this class, because scripts keep the handle in object properties
// (underBits) and kernel arguments. bitsRestore() and bitsFree() take the handle number; an unknown or
// stale handle is ignored, as in ScummVM and the original.

import { SciVersion, toSigned } from '../sci-version.js';
import {
  Rect, Point,
  GFX_SCREEN_MASK_VISUAL, GFX_SCREEN_MASK_PRIORITY, GFX_SCREEN_MASK_CONTROL, GFX_SCREEN_MASK_ALL,
  SCI_TEXT16_ALIGNMENT_LEFT,
} from './helpers.js';

export const SCI_DISPLAY_MOVEPEN = 100;
export const SCI_DISPLAY_SETALIGNMENT = 101;
export const SCI_DISPLAY_SETPENCOLOR = 102;
export const SCI_DISPLAY_SETBACKGROUNDCOLOR = 103;
export const SCI_DISPLAY_SETGREYEDOUTPUT = 104;
export const SCI_DISPLAY_SETFONT = 105;
export const SCI_DISPLAY_WIDTH = 106;
export const SCI_DISPLAY_SAVEUNDER = 107;
export const SCI_DISPLAY_RESTOREUNDER = 108;
export const SCI_DISPLAY_DONTSHOWBITS = 121;
export const SCI_DISPLAY_SETSTROKE = 122;

/** Saved-bits handles are 1..0xFFFE, handed out in rising order so that a stale handle is not reused soon. */
const BITS_HANDLE_MAX = 0xfffe;
/** More live saved areas than this means the game leaks them. */
const BITS_TABLE_LIMIT = 4096;

export class GfxPaint16 {
  /** @param {object} gfx the graphics container */
  constructor(gfx) {
    this.gfx = gfx;
    /** true means make EGA picture drawing visible */
    this._EGAdrawingVisualize = false;

    /** handle number -> block saved by GfxScreen.bitsSave() */
    this._bitsTable = new Map();
    this._lastBitsHandle = 0;
  }

  /** ScummVM hands over the animate and text classes here; they are reached through `gfx` instead. */
  init() {}

  debugSetEGAdrawingVisualize(state) {
    this._EGAdrawingVisualize = !!state;
  }

  /**
   * Draws a picture into the current port (the picture window).
   * @param {number} pictureId
   * @param {boolean} mirroredFlag
   * @param {boolean} addToFlag draw over the current picture instead of clearing it
   * @param {number} paletteId EGA palette of the picture
   */
  drawPicture(pictureId, mirroredFlag, addToFlag, paletteId) {
    const gfx = this.gfx;

    // do we add to a picture? if not -> clear screen with white
    if (!addToFlag) this.clearScreen(gfx.screen.getColorWhite());

    // Draw the picture. The class is handed over by createGfx() (gfx.GfxPicture) instead of being imported,
    // so that this file does not depend on the picture decoder.
    const GfxPicture = gfx.GfxPicture;
    if (!GfxPicture) throw new Error('The picture drawing class is not installed (gfx.GfxPicture)');
    const picture = new GfxPicture(gfx, pictureId);
    const drawing = picture.draw(mirroredFlag, addToFlag, paletteId);
    // Should a picture class draw step by step (a generator), finish the drawing here: nothing in
    // ScummVM's picture code waits unless the debug visualisation is on.
    if (drawing && typeof drawing.next === 'function') {
      let step = drawing.next();
      while (!step.done) step = drawing.next();
    }

    // We make a call to SciPalette here, for increasing sys timestamp and also loading targetpalette, if palvary active
    //  (SCI1.1 only)
    if (gfx.s.sciVersion === SciVersion.V1_1) gfx.palette.drewPicture(pictureId);

    // Reset custom per-picture palette mod
    gfx.screen.setCurPaletteMapValue(0);
  }

  /** This one is the only one that updates screen! */
  drawCelAndShow(viewId, loopNo, celNo, leftPos, topPos, priority, paletteNo, scaleX = 128, scaleY = 128, scaleSignal = 0) {
    const gfx = this.gfx;
    const view = gfx.cache.getView(viewId);

    if (view) {
      const celRect = new Rect();
      celRect.left = toSigned(leftPos);
      celRect.top = toSigned(topPos);
      celRect.right = celRect.left + view.getWidth(loopNo, celNo);
      celRect.bottom = celRect.top + view.getHeight(loopNo, celNo);

      this.drawCel(view, loopNo, celNo, celRect, priority, paletteNo, scaleX, scaleY, scaleSignal);

      if (gfx.s.sciVersion >= SciVersion.V1_1) {
        if (!gfx.screen._picNotValidSci11) this.bitsShow(celRect);
      } else if (!gfx.screen._picNotValid) {
        this.bitsShow(celRect);
      }
    }
  }

  /**
   * Draws a cel into the current port. It is not supposed to call bitsShow()!
   * @param {number|object} view a view number, or a GfxView
   * @param {Rect} celRect where the cel goes, in port coordinates
   */
  drawCel(view, loopNo, celNo, celRect, priority, paletteNo, scaleX = 128, scaleY = 128, scaleSignal = 0) {
    const ports = this.gfx.ports;
    if (typeof view === 'number') view = this.gfx.cache.getView(view);

    const clipRect = Rect.from(celRect);
    clipRect.clip(ports._curPort.rect);
    if (clipRect.isEmpty()) return; // nothing to draw

    const clipRectTranslated = clipRect.clone();
    ports.offsetRect(clipRectTranslated);
    priority &= 0xff;
    if (scaleX === 128 && scaleY === 128) {
      view.draw(celRect, clipRect, clipRectTranslated, loopNo, celNo, priority, paletteNo, false, scaleSignal);
    } else {
      view.drawScaled(celRect, clipRect, clipRectTranslated, loopNo, celNo, priority, scaleX, scaleY, scaleSignal);
    }
  }

  /** Hires cels exist only in KQ6 for Windows: nothing to do. */
  drawHiresCelAndShow() {}

  redrawHiresCels() {}

  clearScreen(color = 255) {
    this.fillRect(this.gfx.ports._curPort.rect, GFX_SCREEN_MASK_ALL, color, 0, 0);
  }

  /** Swaps the pen and the back colour of the port inside `rect`. */
  invertRect(rect) {
    const curPort = this.gfx.ports._curPort;
    const oldpenmode = curPort.penMode;
    curPort.penMode = 2;
    this.fillRect(rect, GFX_SCREEN_MASK_VISUAL, curPort.penClr, curPort.backClr);
    curPort.penMode = oldpenmode;
  }

  /** used in SCI0early exclusively */
  invertRectViaXOR(rect) {
    const ports = this.gfx.ports;
    const screen = this.gfx.screen;
    const r = Rect.from(rect);

    r.clip(ports._curPort.rect);
    if (r.isEmpty()) return; // nothing to invert

    ports.offsetRect(r);
    for (let y = r.top; y < r.bottom; y++) {
      for (let x = r.left; x < r.right; x++) {
        const curVisual = screen.getVisual(x, y);
        screen.putPixel(x, y, GFX_SCREEN_MASK_VISUAL, curVisual ^ 0x0f, 0, 0);
      }
    }
  }

  eraseRect(rect) {
    this.fillRect(rect, GFX_SCREEN_MASK_VISUAL, this.gfx.ports._curPort.backClr);
  }

  paintRect(rect) {
    this.fillRect(rect, GFX_SCREEN_MASK_VISUAL, this.gfx.ports._curPort.penClr);
  }

  /**
   * Fills `rect` (port coordinates, clipped to the port) in the maps named by `drawFlags`.
   * In the port's invert pen mode (2) the visual map swaps `color` and `priority` instead.
   */
  fillRect(rect, drawFlags, color, priority = 0, control = 0) {
    const ports = this.gfx.ports;
    const screen = this.gfx.screen;
    const r = Rect.from(rect);
    r.clip(ports._curPort.rect);
    if (r.isEmpty()) return; // nothing to fill

    color &= 0xff;
    priority &= 0xff;
    control &= 0xff;
    drawFlags = toSigned(drawFlags);

    const oldPenMode = ports._curPort.penMode;
    ports.offsetRect(r);
    let x;
    let y;

    // Doing visual first
    if (drawFlags & GFX_SCREEN_MASK_VISUAL) {
      if (oldPenMode === 2) { // invert mode
        for (y = r.top; y < r.bottom; y++) {
          for (x = r.left; x < r.right; x++) {
            const curVisual = screen.getVisual(x, y);
            if (curVisual === color) {
              screen.putPixel(x, y, GFX_SCREEN_MASK_VISUAL, priority, 0, 0);
            } else if (curVisual === priority) {
              screen.putPixel(x, y, GFX_SCREEN_MASK_VISUAL, color, 0, 0);
            }
          }
        }
      } else { // just fill rect with color
        for (y = r.top; y < r.bottom; y++) {
          for (x = r.left; x < r.right; x++) {
            screen.putPixel(x, y, GFX_SCREEN_MASK_VISUAL, color, 0, 0);
          }
        }
      }
    }

    if (drawFlags < 2) return;
    drawFlags &= GFX_SCREEN_MASK_PRIORITY | GFX_SCREEN_MASK_CONTROL;

    // we need to isolate the bits, sierra sci saved priority and control inside one byte, we don't
    priority &= 0x0f;
    control &= 0x0f;

    if (oldPenMode !== 2) {
      for (y = r.top; y < r.bottom; y++) {
        for (x = r.left; x < r.right; x++) {
          screen.putPixel(x, y, drawFlags, 0, priority, control);
        }
      }
    } else {
      for (y = r.top; y < r.bottom; y++) {
        for (x = r.left; x < r.right; x++) {
          screen.putPixel(x, y, drawFlags, 0, screen.getPriority(x, y) ? 0 : 1, screen.getControl(x, y) ? 0 : 1);
        }
      }
    }
  }

  /** A one pixel frame just inside `rect`, in the pen colour. */
  frameRect(rect) {
    const r = Rect.from(rect);
    // left
    r.right = rect.left + 1;
    this.paintRect(r);
    // right
    r.right = rect.right;
    r.left = rect.right - 1;
    this.paintRect(r);
    // top
    r.left = rect.left;
    r.bottom = rect.top + 1;
    this.paintRect(r);
    // bottom
    r.bottom = rect.bottom;
    r.top = rect.bottom - 1;
    this.paintRect(r);
  }

  /** Shows `rect` of the current port on the monitor. */
  bitsShow(rect) {
    const ports = this.gfx.ports;
    const workerRect = new Rect(rect.left, rect.top, rect.right, rect.bottom);

    workerRect.clip(ports._curPort.rect);
    if (workerRect.isEmpty()) return; // nothing to show

    ports.offsetRect(workerRect);

    // We adjust the left/right coordinates to even coordinates
    workerRect.left &= ~1; // round down
    workerRect.right = (workerRect.right + 1) & ~1; // round up

    this.gfx.screen.copyRectToScreen(workerRect);
  }

  /**
   * Saves the maps named by `screenMask` under `rect` (port coordinates, clipped to the port).
   * @returns {number} a handle for bitsRestore() / bitsFree(); 0 when there was nothing to save
   */
  bitsSave(rect, screenMask) {
    const ports = this.gfx.ports;
    const workerRect = new Rect(rect.left, rect.top, rect.right, rect.bottom);
    workerRect.clip(ports._curPort.rect);
    if (workerRect.isEmpty()) return 0; // nothing to save
    ports.offsetRect(workerRect);

    return this._allocateBits(this.gfx.screen.bitsSave(workerRect, screenMask & 0xff));
  }

  /**
   * Copies the rect of a saved block (screen coordinates) into `destRect`; leaves it alone for an unknown handle.
   * @returns {Rect} destRect
   */
  bitsGetRect(memoryHandle, destRect = new Rect()) {
    const memory = this._bitsTable.get(memoryHandle & 0xffff);
    if (memory) destRect.copyFrom(this.gfx.screen.bitsGetRect(memory));
    return destRect;
  }

  /** Puts saved bits back into the maps (without showing them) and frees the handle. */
  bitsRestore(memoryHandle) {
    memoryHandle &= 0xffff;
    if (memoryHandle) {
      const memory = this._bitsTable.get(memoryHandle);
      if (memory) {
        this.gfx.screen.bitsRestore(memory);
        this.bitsFree(memoryHandle);
      }
    }
  }

  bitsFree(memoryHandle) {
    memoryHandle &= 0xffff;
    if (memoryHandle) this._bitsTable.delete(memoryHandle); // 0 happens in KQ5CD
  }

  _allocateBits(memory) {
    if (this._bitsTable.size >= BITS_TABLE_LIMIT) this._dropOldestBits();
    let handle = this._lastBitsHandle;
    for (let tries = 0; tries < BITS_HANDLE_MAX; tries++) {
      handle = handle >= BITS_HANDLE_MAX ? 1 : handle + 1;
      if (!this._bitsTable.has(handle)) {
        this._bitsTable.set(handle, memory);
        this._lastBitsHandle = handle;
        return handle;
      }
    }
    throw new Error('Out of handles for saved screen areas');
  }

  /**
   * A game that keeps saving screen areas without ever restoring or freeing them would grow the table
   * without bound (the original ran out of hunk space; ScummVM garbage-collects). Forget the oldest
   * blocks that no window owns.
   */
  _dropOldestBits() {
    const ports = this.gfx.ports;
    const owned = new Set(ports && ports.getSavedBitsHandles ? ports.getSavedBitsHandles() : []);
    for (const handle of this._bitsTable.keys()) {
      if (this._bitsTable.size <= BITS_TABLE_LIMIT / 2) break;
      if (!owned.has(handle)) this._bitsTable.delete(handle);
    }
    this.gfx.s.warn('The game leaks saved screen areas; the oldest ones were dropped');
  }

  /**
   * kDrawPic. The transition is only set up here; kAnimate runs it when it shows the picture.
   */
  kernelDrawPicture(pictureId, animationNr, animationBlackoutFlag, mirroredFlag, addToFlag, EGApaletteNo) {
    const gfx = this.gfx;
    const ports = gfx.ports;
    const oldPort = ports.setPort(ports._picWind);

    if (ports.isFrontWindow(ports._picWind)) {
      gfx.screen._picNotValid = 1;
      this.drawPicture(pictureId, mirroredFlag, addToFlag, EGApaletteNo);
      gfx.transitions.setup(animationNr, animationBlackoutFlag);
    } else {
      // We need to set it for SCI1EARLY+ (sierra sci also did so), otherwise we get at least the following issues:
      //  LSL5 (english) - last wakeup (taj mahal flute dream)
      //  SQ5 (english v1.03) - during the scene following the scrubbing
      //   in both situations a window is shown when kDrawPic is called, which would result otherwise in
      //   no showpic getting called from kAnimate and we would get graphic corruption
      // XMAS1990 EGA did not set it in this case, VGA did
      if (gfx.s.sciVersion >= SciVersion.V1_EARLY) gfx.screen._picNotValid = 1;
      ports.beginUpdate(ports._picWind);
      this.drawPicture(pictureId, mirroredFlag, addToFlag, EGApaletteNo);
      ports.endUpdate(ports._picWind);
    }
    ports.setPort(oldPort);
  }

  /** kDrawCel (hires mode exists only in KQ6 for Windows and is ignored). */
  kernelDrawCel(viewId, loopNo, celNo, leftPos, topPos, priority, paletteNo, scaleX = 128, scaleY = 128) {
    this.drawCelAndShow(viewId, loopNo, celNo, leftPos, topPos, priority, paletteNo, scaleX, scaleY);
  }

  kernelGraphFillBoxForeground(rect) {
    this.paintRect(rect);
  }

  kernelGraphFillBoxBackground(rect) {
    this.eraseRect(rect);
  }

  kernelGraphFillBox(rect, colorMask, color, priority, control) {
    this.fillRect(rect, colorMask, color, priority, control);
  }

  kernelGraphFrameBox(rect, color) {
    const ports = this.gfx.ports;
    const oldColor = ports.getPort().penClr;
    ports.penColor(color);
    this.frameRect(rect);
    ports.penColor(oldColor);
  }

  kernelGraphDrawLine(startPoint, endPoint, color, priority, control) {
    const ports = this.gfx.ports;
    const start = new Point(startPoint.x, startPoint.y);
    const end = new Point(endPoint.x, endPoint.y);
    ports.clipLine(start, end);
    ports.offsetLine(start, end);
    this.gfx.screen.drawLine(start.x, start.y, end.x, end.y, color, priority, control);
  }

  /** @returns {number} saved-bits handle */
  kernelGraphSaveBox(rect, screenMask) {
    return this.bitsSave(rect, screenMask);
  }

  kernelGraphRestoreBox(handle) {
    this.bitsRestore(handle);
  }

  kernelGraphUpdateBox(rect) {
    this.bitsShow(rect);
  }

  /** Redraws the cast inside `rect` (coordinates of the current port) and shows it. */
  kernelGraphRedrawBox(rect) {
    const ports = this.gfx.ports;
    const r = Rect.from(rect);
    let p = ports.kernelLocalToGlobal(r.left, r.top);
    r.left = p.x; r.top = p.y;
    p = ports.kernelLocalToGlobal(r.right, r.bottom);
    r.right = p.x; r.bottom = p.y;
    const oldPort = ports.setPort(ports._picWind);
    p = ports.kernelGlobalToLocal(r.left, r.top);
    r.left = p.x; r.top = p.y;
    p = ports.kernelGlobalToLocal(r.right, r.bottom);
    r.right = p.x; r.bottom = p.y;

    this.gfx.animate.reAnimate(r);

    ports.setPort(oldPort);
  }

  /**
   * kDisplay: prints `text` at the pen position of the current port.
   * @param {string} text
   * @param {number} languageSplitter
   * @param {number[]} argv the arguments after the text: option codes with their parameters
   * @returns {number} the saved-bits handle when the options asked to save what is under the text, else 0
   */
  kernelDisplay(text, languageSplitter, argv) {
    const gfx = this.gfx;
    const ports = gfx.ports;
    const text16 = gfx.text16;
    const screen = gfx.screen;
    let alignment = SCI_TEXT16_ALIGNMENT_LEFT;
    let colorPen = -1;
    let colorBack = -1;
    let width = -1;
    let bRedraw = 1;
    let doSaveUnder = false;
    const rect = new Rect();
    let result = 0;
    let stroke = 0; // Kawa's SCI11+

    // Make a "backup" of the port settings (required for some SCI0LATE and
    // SCI01+ only)
    const oldPort = ports.getPort().clonePort();

    // setting defaults
    ports.penMode(0);
    ports.penColor(0);
    ports.textGreyedOutput(false);
    // processing codes in argv
    let i = 0;
    const argc = argv.length;
    const arg = (n) => argv[i + n] ?? 0;
    while (i < argc) {
      const displayArg = argv[i++];
      switch (displayArg) {
      case SCI_DISPLAY_MOVEPEN:
        ports.moveTo(toSigned(arg(0)), toSigned(arg(1)));
        i += 2;
        break;
      case SCI_DISPLAY_SETALIGNMENT:
        alignment = toSigned(arg(0));
        i++;
        break;
      case SCI_DISPLAY_SETPENCOLOR:
        colorPen = toSigned(arg(0));
        ports.penColor(colorPen);
        i++;
        break;
      case SCI_DISPLAY_SETBACKGROUNDCOLOR:
        colorBack = toSigned(arg(0));
        i++;
        break;
      case SCI_DISPLAY_SETGREYEDOUTPUT:
        ports.textGreyedOutput(arg(0) !== 0);
        i++;
        break;
      case SCI_DISPLAY_SETFONT:
        text16.SetFont(arg(0));
        i++;
        break;
      case SCI_DISPLAY_WIDTH:
        width = toSigned(arg(0));
        i++;
        break;
      case SCI_DISPLAY_SAVEUNDER:
        doSaveUnder = true;
        break;
      case SCI_DISPLAY_RESTOREUNDER:
        this.bitsGetRect(arg(0), rect);
        rect.translate(-ports.getPort().left, -ports.getPort().top);
        this.bitsRestore(arg(0));
        this.kernelGraphRedrawBox(rect);
        // finishing loop
        i = argc;
        break;
      case SCI_DISPLAY_DONTSHOWBITS:
        bRedraw = 0;
        break;
      case SCI_DISPLAY_SETSTROKE: // From Kawa's SCI11+
        stroke = arg(0);
        i++;
        break;
      default:
        // The original interpreter skips anything it does not know (objects passed by mistake, 0x75 in
        // PQ2 and the QFG1 demo...). ScummVM stops with an error unless it has a per-game exception.
        break;
      }
    }

    // now drawing the text
    text16.Size(rect, text, languageSplitter, -1, width);
    rect.moveTo(ports.getPort().curLeft, ports.getPort().curTop);
    // Note: This code has been found in SCI1 middle and newer games. It was
    // previously only for SCI1 late and newer, but the LSL1 interpreter contains
    // this code.
    if (gfx.s.sciVersion >= SciVersion.V1_MIDDLE) {
      const leftPos = rect.right <= screen.getWidth() ? 0 : screen.getWidth() - rect.right;
      const topPos = rect.bottom <= screen.getHeight() ? 0 : screen.getHeight() - rect.bottom;
      ports.move(leftPos, topPos);
      rect.moveTo(ports.getPort().curLeft, ports.getPort().curTop);
    }

    // Kawa's SCI11+
    if (stroke) rect.grow(1);

    if (doSaveUnder) result = this.bitsSave(rect, GFX_SCREEN_MASK_VISUAL);
    if (colorBack !== -1) this.fillRect(rect, GFX_SCREEN_MASK_VISUAL, colorBack, 0, 0);

    // Kawa's SCI11+
    if (stroke) {
      ports.penColor(0);
      rect.translate(1, 0); if (stroke & 1) text16.Box(text, languageSplitter, false, rect, alignment, -1); // right
      rect.translate(0, 1); if (stroke & 2) text16.Box(text, languageSplitter, false, rect, alignment, -1); // bottom right
      rect.translate(-1, 0); if (stroke & 4) text16.Box(text, languageSplitter, false, rect, alignment, -1); // bottom
      rect.translate(-1, 0); if (stroke & 8) text16.Box(text, languageSplitter, false, rect, alignment, -1); // bottom left
      rect.translate(0, -1); if (stroke & 16) text16.Box(text, languageSplitter, false, rect, alignment, -1); // left
      rect.translate(0, -1); if (stroke & 32) text16.Box(text, languageSplitter, false, rect, alignment, -1); // top left
      rect.translate(1, 0); if (stroke & 64) text16.Box(text, languageSplitter, false, rect, alignment, -1); // top
      rect.translate(1, 0); if (stroke & 128) text16.Box(text, languageSplitter, false, rect, alignment, -1); // top right
      rect.translate(-1, 1); // and back to center
      ports.penColor(colorPen);
    }

    text16.Box(text, languageSplitter, false, rect, alignment, -1);

    if (screen._picNotValid === 0 && bRedraw) this.bitsShow(rect);

    // restoring port and cursor pos
    const currport = ports.getPort();
    const tTop = currport.curTop;
    const tLeft = currport.curLeft;
    if (!gfx.s.features.usesOldGfxFunctions()) {
      // Restore port settings for some SCI0LATE and SCI01+ only.
      //
      // The change actually happened inbetween .530 (hoyle1) and .566 (heros
      // quest). We don't have any detection for that currently, so we are
      // using oldGfxFunctions (.502). The only games that could get
      // regressions because of this are hoyle1, kq4 and funseeker. If there
      // are regressions, we should use interpreter version (which would
      // require exe version detection).
      //
      // If we restore the port for whole SCI0LATE, at least sq3old will get
      // an issue - font 0 will get used when scanning for planets instead of
      // font 600 - a setfont parameter is missing in one of the kDisplay
      // calls in script 19. I assume this is a script bug, because it was
      // added in sq3new.
      currport.assignPort(oldPort);
    }
    currport.curTop = tTop;
    currport.curLeft = tLeft;
    return result;
  }

  /**
   * kShakeScreen. A generator: `yield* paint16.kernelShakeScreen(count, directions)`.
   * (In current ScummVM the function lives in GfxScreen; this forwards to it.)
   */
  *kernelShakeScreen(shakeCount, directions) {
    yield* this.gfx.screen.kernelShakeScreen(shakeCount, directions);
  }

  // ---- save games

  /** Frees every saved block whose handle is not in `liveHandles` (an iterable of numbers). */
  collectBits(liveHandles) {
    const live = new Set(liveHandles);
    for (const handle of this._bitsTable.keys()) {
      if (!live.has(handle)) this._bitsTable.delete(handle);
    }
  }

  saveState() {
    const bits = [];
    for (const [handle, memory] of this._bitsTable) {
      bits.push({
        handle, left: memory.left, top: memory.top, right: memory.right, bottom: memory.bottom, mask: memory.mask, data: memory.data.slice(),
      });
    }
    return { bits, lastBitsHandle: this._lastBitsHandle, EGAdrawingVisualize: this._EGAdrawingVisualize };
  }

  loadState(state) {
    this._bitsTable = new Map();
    for (const entry of state.bits) {
      this._bitsTable.set(entry.handle, {
        left: entry.left, top: entry.top, right: entry.right, bottom: entry.bottom, mask: entry.mask, data: entry.data.slice(),
      });
    }
    this._lastBitsHandle = state.lastBitsHandle;
    this._EGAdrawingVisualize = state.EGAdrawingVisualize;
  }
}
