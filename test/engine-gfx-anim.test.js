// The "picture half" of the engine's graphics: palette, views, pictures, collision tests, animation,
// transitions and their kernel functions (src/lib/engine/gfx/{palette16,view,cache,picture,compare,animate,
// transitions}.js and src/lib/engine/kernel/graphics-anim.js).
//
// These modules are written against classes other people write at the same time (screen, ports, paint16,
// fonts...). So that this suite says something about the modules above only, it brings small stand-ins for
// everything they touch: a screen that follows ScummVM's GfxScreen, a ports object with the picture window
// at top 10, a recording paint16 and a fake engine state. The two modules that are *imported* by the code
// under test, gfx/helpers.js and gfx/scifont.js, are swapped through a module resolve hook: scifont.js always,
// helpers.js only when the real one is missing or does not pass a quick check.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { PicFormat, ViewFormat } from '../src/lib/core/version.js';
import { SciVersion, toSigned } from '../src/lib/engine/sci-version.js';
import { readView } from '../src/lib/resources/view.js';
import { readPic, writePic, createPic } from '../src/lib/resources/pic.js';
import { drawPic } from '../src/lib/resources/pic-render.js';

// ---- stand-ins for imported modules ----------------------------------------------------------------

const HELPERS_STANDIN = `
export class Point { constructor(x = 0, y = 0) { this.x = x; this.y = y; } }
export class Rect {
  constructor(a, b, c, d) {
    if (c === undefined) { this.left = 0; this.top = 0; this.right = a ?? 0; this.bottom = b ?? 0; }
    else { this.left = a; this.top = b; this.right = c; this.bottom = d; }
  }
  static from(o) { return new Rect(o.left, o.top, o.right, o.bottom); }
  width() { return this.right - this.left; }
  height() { return this.bottom - this.top; }
  clone() { return new Rect(this.left, this.top, this.right, this.bottom); }
  equals(r) { return this.left === r.left && this.top === r.top && this.right === r.right && this.bottom === r.bottom; }
  contains(x, y) { return this.left <= x && x < this.right && this.top <= y && y < this.bottom; }
  intersects(r) { return this.left < r.right && r.left < this.right && this.top < r.bottom && r.top < this.bottom; }
  extend(r) {
    this.left = Math.min(this.left, r.left); this.right = Math.max(this.right, r.right);
    this.top = Math.min(this.top, r.top); this.bottom = Math.max(this.bottom, r.bottom);
  }
  grow(n) { this.top -= n; this.left -= n; this.bottom += n; this.right += n; }
  clip(r) {
    if (this.top < r.top) this.top = r.top; else if (this.top > r.bottom) this.top = r.bottom;
    if (this.left < r.left) this.left = r.left; else if (this.left > r.right) this.left = r.right;
    if (this.bottom > r.bottom) this.bottom = r.bottom; else if (this.bottom < r.top) this.bottom = r.top;
    if (this.right > r.right) this.right = r.right; else if (this.right < r.left) this.right = r.left;
  }
  isEmpty() { return this.left >= this.right || this.top >= this.bottom; }
  isValidRect() { return this.left <= this.right && this.top <= this.bottom; }
  moveTo(x, y) { this.bottom += y - this.top; this.right += x - this.left; this.top = y; this.left = x; }
  translate(dx, dy) { this.left += dx; this.right += dx; this.top += dy; this.bottom += dy; }
}
export function CLIP(v, min, max) { return v < min ? min : v > max ? max : v; }
export const GFX_SCREEN_MASK_VISUAL = 1;
export const GFX_SCREEN_MASK_PRIORITY = 2;
export const GFX_SCREEN_MASK_CONTROL = 4;
export const GFX_SCREEN_MASK_ALL = 7;
export const MAX_CACHED_FONTS = 20;
export const MAX_CACHED_VIEWS = 50;
`;

const SCIFONT_STANDIN = `
export class GfxFont {
  constructor(gfx, resourceId) { this.gfx = gfx; this.resourceId = resourceId; }
  getResourceId() { return this.resourceId; }
}
`;

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const gfxDir = new URL('../src/lib/engine/gfx/', import.meta.url);

/** Is the real gfx/helpers.js there, and does its Rect do what Common::Rect does? */
async function realHelpersUsable() {
  try {
    const m = await import(new URL('helpers.js', gfxDir).href);
    const names = ['Rect', 'GFX_SCREEN_MASK_VISUAL', 'GFX_SCREEN_MASK_PRIORITY', 'GFX_SCREEN_MASK_CONTROL',
      'GFX_SCREEN_MASK_ALL', 'MAX_CACHED_FONTS', 'MAX_CACHED_VIEWS'];
    if (!names.every((name) => name in m)) return false;
    const r = new m.Rect();
    r.left = 5; r.top = 5; r.right = 20; r.bottom = 9;
    const c = r.clone();
    c.clip(Object.assign(new m.Rect(), { left: 0, top: 0, right: 10, bottom: 7 }));
    c.translate(1, 2);
    c.moveTo(c.left, 0);
    return c.left === 6 && c.right === 11 && c.top === 0 && c.bottom === 2 && c.width() === 5 && c.height() === 2
      && !c.isEmpty() && c.isValidRect() && c.contains(6, 1) && !c.contains(11, 1)
      && m.GFX_SCREEN_MASK_VISUAL === 1 && m.GFX_SCREEN_MASK_PRIORITY === 2 && m.GFX_SCREEN_MASK_CONTROL === 4
      && m.GFX_SCREEN_MASK_ALL === 7 && typeof r.extend === 'function';
  } catch {
    return false;
  }
}

const redirects = { 'scifont.js': dataUrl(SCIFONT_STANDIN) };
if (!(await realHelpersUsable())) redirects['helpers.js'] = dataUrl(HELPERS_STANDIN);

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && context.parentURL?.includes('/src/lib/engine/')) {
        const name = specifier.split('/').pop();
        if (Object.hasOwn(redirects, name)) return { url: redirects[name], shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
} else {
  nodeModule.register(dataUrl(`
    let redirects = {};
    export async function initialize(data) { redirects = data; }
    export async function resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && context.parentURL?.includes('/src/lib/engine/')) {
        const name = specifier.split('/').pop();
        if (Object.hasOwn(redirects, name)) return { url: redirects[name], shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `), { data: redirects });
}

const helpers = await import(redirects['helpers.js'] ?? new URL('helpers.js', gfxDir).href);
const { Rect, GFX_SCREEN_MASK_VISUAL, GFX_SCREEN_MASK_PRIORITY, GFX_SCREEN_MASK_CONTROL, GFX_SCREEN_MASK_ALL } = helpers;

const {
  GfxPalette, createPalette, SCI_PALETTE_MATCH_PERFECT,
} = await import('../src/lib/engine/gfx/palette16.js');
const { GfxView, createScalingTable, unpackCelData } = await import('../src/lib/engine/gfx/view.js');
const { GfxCache } = await import('../src/lib/engine/gfx/cache.js');
const { GfxPicture } = await import('../src/lib/engine/gfx/picture.js');
const { GfxCompare } = await import('../src/lib/engine/gfx/compare.js');
const animateModule = await import('../src/lib/engine/gfx/animate.js');
const { GfxAnimate } = animateModule;
const transitionsModule = await import('../src/lib/engine/gfx/transitions.js');
const { GfxTransitions } = transitionsModule;
const { animKernels, kDirLoopWorker } = await import('../src/lib/engine/kernel/graphics-anim.js');

const {
  kSignalStopUpdate, kSignalViewUpdated, kSignalNoUpdate, kSignalHidden, kSignalFixedPriority, kSignalAlwaysUpdate,
  kSignalForceUpdate, kSignalRemoveView, kSignalFrozen, kSignalDoesntTurn, kSignalIgnoreActor, kSignalDisposeMe,
  kScaleSignalDoScaling,
} = animateModule;

function rect(left, top, right, bottom) {
  const r = new Rect();
  r.left = left; r.top = top; r.right = right; r.bottom = bottom;
  return r;
}

// ---- stand-in screen (ScummVM's GfxScreen at 320x200, no upscaling) -----------------------------------

class TestScreen {
  constructor(gfx) {
    this.gfx = gfx;
    this._width = 320;
    this._height = 200;
    const n = this._width * this._height;
    this._visualScreen = new Uint8Array(n);
    this._priorityScreen = new Uint8Array(n);
    this._controlScreen = new Uint8Array(n);
    this._displayScreen = new Uint8Array(n);
    /** the frame buffer: what the user sees */
    this.displayScreen = new Uint8Array(n);
    this.width = 320;
    this.height = 200;
    this.dirty = false;
    this._picNotValid = 0;
    this._picNotValidSci11 = 0;
    this._backupScreen = null;
    const isEga = gfx.s.resMan.viewType === 'ega';
    this._colorWhite = isEga ? 15 : 255;
    this._colorDefaultVectorData = !isEga && gfx.s.sciVersion >= SciVersion.V1_1 ? 255 : 0;
    this.paletteSets = 0;
    this.shown = [];
    const screen = this;
    this._gfxDrv = {
      numColors: () => (isEga ? 16 : 256),
      clearRect(r) {
        for (let y = Math.max(0, r.top); y < Math.min(200, r.bottom); y++) {
          for (let x = Math.max(0, r.left); x < Math.min(320, r.right); x++) screen.displayScreen[y * 320 + x] = 0;
        }
        screen.dirty = true;
      },
    };
  }

  getWidth() { return this._width; }
  getHeight() { return this._height; }
  getScriptWidth() { return 320; }
  getScriptHeight() { return 200; }
  getDisplayWidth() { return 320; }
  getDisplayHeight() { return 200; }
  getColorWhite() { return this._colorWhite; }
  getColorDefaultVectorData() { return this._colorDefaultVectorData; }
  gfxDriver() { return this._gfxDrv; }

  clear(color) {
    this._visualScreen.fill(color);
    this._displayScreen.fill(color);
    this._priorityScreen.fill(0);
    this._controlScreen.fill(0);
  }

  putPixel(x, y, drawMask, color, priority, control) {
    const offset = y * this._width + x;
    if (drawMask & GFX_SCREEN_MASK_VISUAL) {
      this._visualScreen[offset] = color;
      this._displayScreen[offset] = color;
    }
    if (drawMask & GFX_SCREEN_MASK_PRIORITY) this._priorityScreen[offset] = priority;
    if (drawMask & GFX_SCREEN_MASK_CONTROL) this._controlScreen[offset] = control;
  }

  vectorPutPixel(x, y, drawMask, color, priority, control) {
    this.putPixel(x, y, drawMask, color, priority, control);
  }

  getVisual(x, y) { return this._visualScreen[y * this._width + x]; }
  getPriority(x, y) { return this._priorityScreen[y * this._width + x]; }
  getControl(x, y) { return this._controlScreen[y * this._width + x]; }

  getDrawingMask(color, prio, control) {
    let flag = 0;
    if (color !== 255) flag |= GFX_SCREEN_MASK_VISUAL;
    if (prio !== 255) flag |= GFX_SCREEN_MASK_PRIORITY;
    if (control !== 255) flag |= GFX_SCREEN_MASK_CONTROL;
    return flag;
  }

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
    if ((screenMask & GFX_SCREEN_MASK_PRIORITY) && this._priorityScreen[offset] === checkForPriority) match |= GFX_SCREEN_MASK_PRIORITY;
    if ((screenMask & GFX_SCREEN_MASK_CONTROL) && this._controlScreen[offset] === checkForControl) match |= GFX_SCREEN_MASK_CONTROL;
    return match;
  }

  /** Sierra's Bresenham line drawing (GfxScreen::drawLine). */
  drawLine(startPoint, endPoint, color, priority, control) {
    const clip = (v, max) => (v < 0 ? 0 : v > max ? max : v);
    let left = clip(startPoint.x, this._width - 1);
    let top = clip(startPoint.y, this._height - 1);
    let right = clip(endPoint.x, this._width - 1);
    let bottom = clip(endPoint.y, this._height - 1);
    const drawMask = this.getDrawingMask(color, priority, control);

    if (top === bottom) {
      if (right < left) [right, left] = [left, right];
      for (let i = left; i <= right; i++) this.putPixel(i, top, drawMask, color, priority, control);
      return;
    }
    if (left === right) {
      if (top > bottom) [top, bottom] = [bottom, top];
      for (let i = top; i <= bottom; i++) this.putPixel(left, i, drawMask, color, priority, control);
      return;
    }
    let dy = bottom - top;
    let dx = right - left;
    const stepy = dy < 0 ? -1 : 1;
    const stepx = dx < 0 ? -1 : 1;
    dy = Math.abs(dy) << 1;
    dx = Math.abs(dx) << 1;

    this.putPixel(left, top, drawMask, color, priority, control);
    this.putPixel(right, bottom, drawMask, color, priority, control);
    if (dx > dy) {
      let fraction = dy - (dx >> 1);
      while (left !== right) {
        if (fraction >= 0) {
          top += stepy;
          fraction -= dx;
        }
        left += stepx;
        fraction += dy;
        this.putPixel(left, top, drawMask, color, priority, control);
      }
    } else {
      let fraction = dx - (dy >> 1);
      while (top !== bottom) {
        if (fraction >= 0) {
          left += stepx;
          fraction -= dy;
        }
        top += stepy;
        fraction += dx;
        this.putPixel(left, top, drawMask, color, priority, control);
      }
    }
  }

  dither(addToFlag) {
    let p = 0;
    for (let y = 0; y < this._height; y++) {
      for (let x = 0; x < this._width; x++, p++) {
        let color = this._visualScreen[p];
        if (color & 0xf0) {
          color ^= (color << 4) & 0xff;
          color = ((x ^ y) & 1) ? color >> 4 : color & 0x0f;
          this._displayScreen[p] = color;
          this._visualScreen[p] = color;
        }
      }
    }
  }

  _blit(source, r, x, y) {
    for (let row = 0; row < r.bottom - r.top; row++) {
      for (let col = 0; col < r.right - r.left; col++) {
        const sx = r.left + col, sy = r.top + row, dx = x + col, dy = y + row;
        if (sx < 0 || sy < 0 || sx >= 320 || sy >= 200 || dx < 0 || dy < 0 || dx >= 320 || dy >= 200) continue;
        this.displayScreen[dy * 320 + dx] = source[sy * 320 + sx];
      }
    }
    this.dirty = true;
  }

  copyRectToScreen(r, x, y) {
    this.shown.push(r.clone());
    if (x === undefined) this._blit(this._displayScreen, r, r.left, r.top);
    else this._blit(this._displayScreen, r, x, y);
  }

  bakCreateBackup() { this._backupScreen = this.displayScreen.slice(); }
  bakCopyRectToScreen(r, x, y) { this._blit(this._backupScreen, r, x, y); }
  bakDiscard() { this._backupScreen = null; }

  grabPalette(buffer, start, num) {
    buffer.set(this.gfx.palette.getScreenRGB().subarray(start * 3, (start + num) * 3));
  }

  setPalette(buffer, start, num) {
    this.paletteSets++;
    this.gfx.palette.setScreenRGB(buffer, start, num);
    this.dirty = true;
  }

  * kernelShakeScreen(shakeCount, directions) {
    this.shakes = { shakeCount, directions };
    for (let i = 0; i < shakeCount; i++) yield this.gfx.s.delay(100);
  }
}

// ---- stand-in ports: the picture window is at the top of the screen below a 10 pixel menu bar --------

class TestPorts {
  constructor(gfx) {
    this.gfx = gfx;
    this._wmgrPort = { id: 1, left: 0, top: 10, rect: rect(0, 0, 320, 190) };
    this._picWind = { id: 2, left: 0, top: 10, rect: rect(0, 0, 320, 190) };
    this._curPort = this._picWind;
    this._priorityBands = new Uint8Array(200);
    this.calls = [];
    this.priorityBandsInit(gfx.s.features.usesOldGfxFunctions() ? 15 : 14, 42, gfx.s.features.usesOldGfxFunctions() ? 200 : 190);
  }

  getPort() { return this._curPort; }

  setPort(port) {
    const old = this._curPort;
    this._curPort = port;
    return old;
  }

  offsetRect(r) {
    r.top += this._curPort.top; r.bottom += this._curPort.top;
    r.left += this._curPort.left; r.right += this._curPort.left;
  }

  offsetLine(start, end) {
    start.x += this._curPort.left; start.y += this._curPort.top;
    end.x += this._curPort.left; end.y += this._curPort.top;
  }

  priorityBandsInit(bandCount, top, bottom) {
    if (typeof bandCount !== 'number') {
      const data = bandCount;
      this.calls.push(['priorityBandsInit(data)', [...data]]);
      let i = 0, inx;
      for (inx = 0; inx < 14; inx++) {
        while (i < data[inx] && i < 200) this._priorityBands[i++] = inx;
      }
      while (i < 200) this._priorityBands[i++] = inx;
      return;
    }
    this.calls.push(['priorityBandsInit', bandCount, top, bottom]);
    if (bandCount !== -1) this._priorityBandCount = bandCount;
    this._priorityTop = top;
    this._priorityBottom = bottom;
    const bandSize = Math.trunc(((bottom - top) * 2000) / this._priorityBandCount);
    this._priorityBands.fill(0, 0, top);
    for (let y = top; y < bottom; y++) this._priorityBands[y] = 1 + Math.trunc(((y - top) * 2000) / bandSize);
    if (this._priorityBandCount === 15) {
      let y = bottom;
      while (this._priorityBands[--y] === this._priorityBandCount) this._priorityBands[y]--;
    }
    for (let y = bottom; y < 200; y++) this._priorityBands[y] = this._priorityBandCount;
    if (this._priorityBottom === 200) this._priorityBottom--;
  }

  priorityBandsInitSci11(data) {
    const bands = new Uint8Array(14);
    for (let i = 0; i < 14; i++) bands[i] = data[i * 2] | (data[i * 2 + 1] << 8);
    this.priorityBandsInit(bands);
  }

  kernelCoordinateToPriority(y) {
    if (y < 0) return this._priorityBands[0];
    if (y > this._priorityBottom) return this._priorityBands[this._priorityBottom];
    return this._priorityBands[y];
  }

  kernelPriorityToCoordinate(priority) {
    if (priority <= this._priorityBandCount) {
      for (let y = 0; y <= this._priorityBottom; y++) {
        if (this._priorityBands[y] === priority) return y;
      }
    }
    return this._priorityBottom;
  }

  onControl(r) {
    const adjusted = r.clone();
    adjusted.clip(this._picWind.rect);
    adjusted.translate(this._picWind.left, this._picWind.top);
    return adjusted;
  }

  pictureGetDisplayArea() {
    const port = this._curPort;
    return rect(port.left, port.top, port.left + port.rect.right, port.top + port.rect.bottom);
  }

  beginUpdate(wnd) { this.calls.push(['beginUpdate', wnd.id]); }
  endUpdate(wnd) { this.calls.push(['endUpdate', wnd.id]); }
}

// ---- stand-in paint16: draws cels through the real GfxView and records what it was asked ---------------

class TestPaint16 {
  constructor(gfx) {
    this.gfx = gfx;
    this.log = [];
    this._bits = new Map();
    this._nextHandle = 0x100;
  }

  drawCel(viewId, loopNo, celNo, celRect, priority, paletteNo, scaleX = 128, scaleY = 128, scaleSignal = 0) {
    this.log.push(['drawCel', viewId, loopNo, celNo, celRect.clone(), priority, paletteNo, scaleX, scaleY, scaleSignal]);
    const view = this.gfx.cache.getView(viewId);
    const clipRect = celRect.clone();
    clipRect.clip(this.gfx.ports._curPort.rect);
    if (clipRect.isEmpty()) return;
    const clipRectTranslated = clipRect.clone();
    this.gfx.ports.offsetRect(clipRectTranslated);
    if (scaleX === 128 && scaleY === 128) {
      view.draw(celRect, clipRect, clipRectTranslated, loopNo, celNo, priority, paletteNo, false, scaleSignal);
    } else {
      view.drawScaled(celRect, clipRect, clipRectTranslated, loopNo, celNo, priority, scaleX, scaleY, scaleSignal);
    }
  }

  fillRect(r, drawFlags, color, priority = 0, control = 0) {
    this.log.push(['fillRect', r.clone(), drawFlags, color, priority, control]);
    const screen = this.gfx.screen;
    const port = this.gfx.ports._curPort;
    const c = r.clone();
    c.clip(port.rect);
    for (let y = c.top; y < c.bottom; y++) {
      for (let x = c.left; x < c.right; x++) screen.putPixel(x + port.left, y + port.top, drawFlags, color, priority, control);
    }
  }

  bitsSave(r, mask) {
    const handle = this._nextHandle++;
    this._bits.set(handle, { rect: r.clone(), mask });
    this.log.push(['bitsSave', handle, r.clone(), mask]);
    return handle;
  }

  bitsRestore(handle) {
    this.log.push(['bitsRestore', handle]);
    this._bits.delete(handle);
  }

  bitsFree(handle) {
    this.log.push(['bitsFree', handle]);
    this._bits.delete(handle);
  }

  bitsShow(r) {
    this.log.push(['bitsShow', r.clone()]);
  }

  kernelDrawPicture(...args) { this.log.push(['kernelDrawPicture', ...args]); }
  kernelDrawCel(...args) { this.log.push(['kernelDrawCel', ...args]); }

  names() { return this.log.map((entry) => entry[0]); }
  of(name) { return this.log.filter((entry) => entry[0] === name); }
}

class TestCursor {
  constructor() {
    this.visible = true;
    this.log = [];
  }

  isVisible() { return this.visible; }
  kernelHide() { this.visible = false; this.log.push('hide'); }
  kernelShow() { this.visible = true; this.log.push('show'); }
}

// ---- a fake engine state ---------------------------------------------------------------------------

const SELECTOR_NAMES = [
  'x', 'y', 'z', 'view', 'loop', 'cel', 'priority', 'signal', 'palette', 'underBits', 'illegalBits', 'yStep',
  'nsLeft', 'nsTop', 'nsRight', 'nsBottom', 'lsLeft', 'lsTop', 'lsRight', 'lsBottom',
  'brLeft', 'brTop', 'brRight', 'brBottom', 'doit', 'delete', 'scaleSignal', 'scaleX', 'scaleY', 'maxScale',
  'vanishingY',
];

const games = new Map();
function templateGame(which) {
  if (!games.has(which)) games.set(which, loadTemplateGame(which));
  return games.get(which);
}

/**
 * @param {'sci0'|'sci11'|Game} which
 * @param {object} [options] `sciVersion`, `gameId`
 */
function makeState(which, options = {}) {
  const game = typeof which === 'string' ? templateGame(which) : which;
  const isSci0 = game.version.ViewFormat === ViewFormat.EGA;
  const listeners = new Set();
  const sel = {};
  SELECTOR_NAMES.forEach((name, i) => { sel[name] = i + 10; });
  const heap = new Uint8Array(0x10000);
  let heapTop = 0x1000;
  const r16 = (addr) => heap[addr] | (heap[addr + 1] << 8);
  const w16 = (addr, value) => { heap[addr] = value & 0xff; heap[addr + 1] = (value >> 8) & 0xff; };
  const alloc = (size) => { const addr = heapTop; heapTop += size; return addr; };

  const s = {
    game,
    version: game.version,
    sciVersion: options.sciVersion ?? (isSci0 ? SciVersion.V0_LATE : SciVersion.V1_1),
    gameId: options.gameId ?? 'sci-fanmade',
    gameObject: 0,
    heap: { bytes: heap, r16, w16, r8: (addr) => heap[addr], w8: (addr, v) => { heap[addr] = v; } },
    resMan: {
      find: (type, number) => game.get(type, number)?.data ?? null,
      has: (type, number) => !!game.get(type, number),
      list: (type) => game.list(type).map((r) => r.number),
      isVGA: !isSci0,
      viewType: isSci0 ? 'ega' : game.version.ViewFormat === ViewFormat.VGA1 ? 'vga' : 'vga11',
      onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      emit(change) { for (const fn of listeners) fn(change); },
    },
    features: { usesOldGfxFunctions: () => options.oldGfxFunctions ?? isSci0 },
    sel: new Proxy(sel, { get: (target, key) => (key in target ? target[key] : -1) }),

    // objects are property bags keyed by a made-up address
    objects: new Map(),
    nextObject: 0x4000,
    newObject(properties = {}) {
      const addr = s.nextObject;
      s.nextObject += 0x40;
      s.objects.set(addr, { ...properties });
      return addr;
    },
    prop(obj, name) { return s.objects.get(obj)?.[name] ?? 0; },
    sprop(obj, name) { return toSigned(s.prop(obj, name)); },
    readSelector(obj, selector) {
      const bag = s.objects.get(obj);
      if (!bag || selector < 0) return 0;
      return (bag[SELECTOR_NAMES[selector - 10]] ?? 0) & 0xffff;
    },
    readSelectorSigned(obj, selector) { return toSigned(s.readSelector(obj, selector)); },
    writeSelector(obj, selector, value) {
      const bag = s.objects.get(obj);
      const name = SELECTOR_NAMES[selector - 10];
      if (!bag || selector < 0 || !(name in bag)) return;
      assert.ok(Number.isInteger(value) && value >= 0 && value <= 0xffff, `writeSelector(${name}) got ${value}`);
      bag[name] = value;
    },
    lookupSelector(obj, selector) {
      const bag = s.objects.get(obj);
      const name = SELECTOR_NAMES[selector - 10];
      if (!bag || selector < 0 || !(name in bag)) return 0;
      return name === 'doit' || name === 'delete' ? 2 : 1;
    },
    isObject: (addr) => s.objects.has(addr),
    getObjectName: () => 'obj',

    // lists live in the heap: a list is (first, last), a node (pred, succ, key, value)
    lists: {
      lookupList: (addr) => (addr ? { first: r16(addr), last: r16(addr + 2) } : null),
      lookupNode: (addr) => (addr ? { pred: r16(addr), succ: r16(addr + 2), key: r16(addr + 4), value: r16(addr + 6) } : null),
      values(addr) {
        const out = [];
        for (let node = r16(addr); node; node = r16(node + 2)) out.push(r16(node + 6));
        return out;
      },
    },
    newList(values) {
      const list = alloc(4);
      let last = 0;
      for (const value of values) {
        const node = alloc(8);
        w16(node, last);
        w16(node + 4, value);
        w16(node + 6, value);
        if (last) w16(last + 2, node);
        else w16(list, node);
        last = node;
      }
      w16(list + 2, last);
      return list;
    },

    globals: new Map(),
    global: (n) => s.globals.get(n) ?? 0,

    // the clock is virtual: it only moves when a delay is run
    millis: 0,
    getMillis: () => s.millis,
    getTicks: () => Math.floor(s.millis * 60 / 1000),
    delay: (ms) => ({ op: 'delay', ms }),
    invoke: (obj, selector, args = []) => ({ op: 'invoke', obj, selector, args }),

    throttleTrigger: false,
    throttleLastTime: 0,
    paletteSetIntensityCounter: 0,
    gameIsRestarting: 0,
    warnings: [],
    warn(message) { s.warnings.push(message); },
  };
  return s;
}

/**
 * Builds the graphics container around a fake state: the real classes under test plus the stand-ins.
 * @returns {{s, gfx}}
 */
function makeGfx(which, options = {}) {
  const s = makeState(which, options);
  const gfx = { s, GfxPicture };
  s.gfx = gfx;
  gfx.screen = new TestScreen(gfx);
  gfx.palette = new GfxPalette(gfx);
  gfx.cache = new GfxCache(gfx);
  gfx.cursor = new TestCursor();
  gfx.ports = new TestPorts(gfx);
  gfx.transitions = new GfxTransitions(gfx);
  gfx.paint16 = new TestPaint16(gfx);
  gfx.compare = new GfxCompare(gfx);
  gfx.animate = new GfxAnimate(gfx);
  gfx.palette.setDefault();
  return { s, gfx };
}

/**
 * Runs a generator of the engine to its end: delays advance the virtual clock, invocations are answered by
 * `onInvoke` (and logged).
 * @returns {{value: any, delays: number[], invokes: object[]}}
 */
function run(s, gen, onInvoke) {
  const delays = [];
  const invokes = [];
  let step = gen.next();
  let guard = 0;
  while (!step.done) {
    assert.ok(++guard < 1e6, 'the generator does not end');
    const request = step.value;
    if (request.op === 'delay') {
      assert.ok(request.ms > 0, 'a delay must let time pass');
      delays.push(request.ms);
      s.millis += request.ms;
      step = gen.next();
    } else if (request.op === 'invoke') {
      invokes.push(request);
      step = gen.next(onInvoke ? (onInvoke(request) ?? 0) : 0);
    } else {
      assert.fail(`unknown request ${JSON.stringify(request)}`);
    }
  }
  return { value: step.value, delays, invokes };
}

/** Runs a kernel function whether or not it is a generator. */
function callKernel(s, name, args, onInvoke) {
  const result = animKernels[name](s, args);
  if (result && typeof result.next === 'function') return run(s, result, onInvoke).value;
  return result;
}

function sysRGB(palette, i) {
  const c = palette.getSys().colors[i];
  return [c.r, c.g, c.b];
}

function screenRGB(palette, i) {
  return [...palette.getScreenRGB().subarray(i * 3, i * 3 + 3)];
}

/** An "old format" (SCI1) palette resource: 256 mapping bytes, 4 zero bytes, then used/r/g/b per colour. */
function oldFormatPalette(entries) {
  const data = new Uint8Array(260 + 1024);
  for (let i = 0; i < 256; i++) data[i] = i;
  for (const [index, used, r, g, b] of entries) data.set([used, r, g, b], 260 + index * 4);
  return data;
}

/** A "new format" (SCI1.1) palette resource. */
function newFormatPalette(start, colors, { constant = true } = {}) {
  const data = new Uint8Array(37 + colors.length * (constant ? 3 : 4));
  data[0] = 0x0e;
  data[25] = start;
  data[29] = colors.length & 0xff;
  data[30] = colors.length >> 8;
  data[32] = constant ? 1 : 0;
  let p = 37;
  for (const color of colors) {
    if (!constant) data[p++] = color[3] ?? 1;
    data[p++] = color[0]; data[p++] = color[1]; data[p++] = color[2];
  }
  return data;
}

// =====================================================================================================
// Palette
// =====================================================================================================

test('palette: an EGA game gets the EGA colours and the mixed colours of undithered pairs', () => {
  const { gfx } = makeGfx('sci0');
  const palette = gfx.palette;
  assert.equal(palette.isMerging(), true);
  assert.equal(palette.isUsing16bitColorMatch(), true);
  assert.deepEqual(sysRGB(palette, 0), [0, 0, 0]);
  assert.deepEqual(sysRGB(palette, 1), [0, 0, 0xaa]);
  assert.deepEqual(sysRGB(palette, 6), [0xaa, 0x55, 0]);
  assert.deepEqual(sysRGB(palette, 15), [255, 255, 255]);
  // 0x1f: blue mixed with white, gamma 2.2
  const mix = (a, b) => Math.trunc(0.5 + Math.pow(0.5 * (Math.pow(a / 255, 2.2) * 255 + Math.pow(b / 255, 2.2) * 255) / 255, 1 / 2.2) * 255);
  assert.deepEqual(sysRGB(palette, 0x1f), [mix(255, 0), mix(255, 0), mix(255, 0xaa)]);
  assert.equal(palette.getSys().colors[0xfe].used, 1);
  assert.equal(palette.getSys().timestamp, 1);
  // ...and they are on screen
  assert.deepEqual(screenRGB(palette, 4), [0xaa, 0, 0]);
  assert.deepEqual(screenRGB(palette, 255), [255, 255, 255]);
  assert.ok(palette.version > 0);
  assert.ok(gfx.screen.paletteSets > 0, 'the palette goes to the screen through GfxScreen::setPalette');
});

test('palette: both resource formats are read', () => {
  const { gfx } = makeGfx('sci0');
  const palette = gfx.palette;

  const old = palette.createFromData(oldFormatPalette([[1, 1, 10, 20, 30], [200, 3, 1, 2, 3]]));
  assert.deepEqual(old.colors[1], { used: 1, r: 10, g: 20, b: 30 });
  assert.deepEqual(old.colors[200], { used: 3, r: 1, g: 2, b: 3 });
  assert.equal(old.colors[2].used, 0);
  assert.equal(old.mapping[77], 77);

  // The same without the 0/1 marker bytes: recognised by the zero word at 29
  const old2data = oldFormatPalette([[5, 1, 9, 8, 7]]);
  old2data[0] = 0; old2data[1] = 0; old2data[29] = 0; old2data[30] = 0;
  assert.deepEqual(palette.createFromData(old2data).colors[5], { used: 1, r: 9, g: 8, b: 7 });

  const constant = palette.createFromData(newFormatPalette(64, [[1, 2, 3], [4, 5, 6]]));
  assert.deepEqual(constant.colors[64], { used: 1, r: 1, g: 2, b: 3 });
  assert.deepEqual(constant.colors[65], { used: 1, r: 4, g: 5, b: 6 });
  assert.equal(constant.colors[63].used, 0);
  assert.equal(constant.colors[66].used, 0);

  const variable = palette.createFromData(newFormatPalette(10, [[1, 2, 3, 0], [4, 5, 6, 1]], { constant: false }));
  assert.deepEqual(variable.colors[10], { used: 0, r: 1, g: 2, b: 3 });
  assert.deepEqual(variable.colors[11], { used: 1, r: 4, g: 5, b: 6 });

  // too short for a header: an empty palette; too short for its colours: a warning
  assert.equal(palette.createFromData(new Uint8Array(20)).colors.some((c) => c.used), false);
  const cut = newFormatPalette(0, [[1, 2, 3], [4, 5, 6]]).subarray(0, 40);
  assert.equal(palette.createFromData(cut).colors.some((c) => c.used), false);
  assert.equal(gfx.s.warnings.length, 1);

  // an existing palette object is reset and reused
  const again = palette.createFromData(newFormatPalette(64, [[9, 9, 9]]), old);
  assert.equal(again, old);
  assert.equal(old.colors[1].used, 0);
  assert.deepEqual(old.colors[64], { used: 1, r: 9, g: 9, b: 9 });
});

test('palette: the palette resource of the SCI1.1 template game becomes the system palette', () => {
  const { gfx, s } = makeGfx('sci11');
  const palette = gfx.palette;
  const data = s.resMan.find(ResourceType.Palette, 999);
  const parsed = palette.createFromData(data);
  assert.equal(palette.isMerging(), false, 'a new format palette 999 means the game copies palettes');
  assert.equal(palette.isUsing16bitColorMatch(), false);
  let used = 0;
  for (let i = 1; i < 255; i++) {
    if (!parsed.colors[i].used) continue;
    used++;
    assert.deepEqual(sysRGB(palette, i), [parsed.colors[i].r, parsed.colors[i].g, parsed.colors[i].b]);
    assert.deepEqual(screenRGB(palette, i), [parsed.colors[i].r, parsed.colors[i].g, parsed.colors[i].b]);
  }
  assert.ok(used > 16);
  assert.deepEqual(sysRGB(palette, 255), [255, 255, 255]);
});

test('palette: merging (SCI0 - SCI1) keeps, shares, allocates and approximates colours', () => {
  const { gfx } = makeGfx('sci0', { sciVersion: SciVersion.V1_LATE });
  const palette = gfx.palette;
  const sys = palette.getSys();
  // start from an almost empty system palette: black, white and colour 1
  for (let i = 1; i < 255; i++) Object.assign(sys.colors[i], { used: 0, r: 0, g: 0, b: 0 });
  Object.assign(sys.colors[1], { used: 1, r: 100, g: 100, b: 100 });

  const incoming = createPalette();
  Object.assign(incoming.colors[1], { used: 1, r: 100, g: 100, b: 100 }); // same colour, same place
  Object.assign(incoming.colors[2], { used: 1, r: 1, g: 2, b: 3 }); // free slot
  Object.assign(incoming.colors[3], { used: 1, r: 100, g: 100, b: 100 }); // free slot as well: forced or unused wins
  incoming.timestamp = 12345;
  gfx.s.millis = 5000;
  palette.set(incoming, false);
  assert.equal(incoming.mapping[1], 1);
  assert.equal(incoming.mapping[2], 2);
  assert.equal(incoming.mapping[3], 3);
  assert.deepEqual(sysRGB(palette, 2), [1, 2, 3]);
  assert.equal(sys.timestamp, 300, 'the system palette is stamped with the tick count');
  assert.equal(incoming.timestamp, 300);
  assert.deepEqual(screenRGB(palette, 2), [1, 2, 3], 'a changed palette is put on screen');

  // A second palette whose slots are taken: exact matches are shared, new colours get free slots
  const second = createPalette();
  Object.assign(second.colors[1], { used: 1, r: 1, g: 2, b: 3 }); // exists as colour 2
  Object.assign(second.colors[2], { used: 1, r: 50, g: 60, b: 70 }); // new: first free slot is 4
  gfx.s.millis = 6000;
  palette.set(second, false);
  assert.equal(second.mapping[1], 2);
  assert.equal(second.mapping[2], 4);
  assert.deepEqual(sysRGB(palette, 4), [50, 60, 70]);
  assert.deepEqual(sysRGB(palette, 1), [100, 100, 100], 'used colours stay');

  // the same palette again (same timestamp): nothing happens
  const versionBefore = palette.version;
  second.mapping[1] = 99;
  palette.set(second, false);
  assert.equal(second.mapping[1], 99);
  assert.equal(palette.version, versionBefore);

  // forced: the colours take their own slots
  palette.set(second, true);
  assert.equal(second.mapping[1], 1);
  assert.deepEqual(sysRGB(palette, 1), [1, 2, 3]);
  assert.deepEqual(sysRGB(palette, 2), [50, 60, 70]);

  // a full palette: the closest colour is used and marked
  for (let i = 1; i < 255; i++) Object.assign(sys.colors[i], { used: 1, r: i, g: i, b: i });
  const third = createPalette();
  Object.assign(third.colors[9], { used: 1, r: 201, g: 200, b: 200 });
  third.timestamp = -1;
  palette.set(third, false);
  assert.equal(third.mapping[9], 200);
  assert.equal(sys.colors[200].used, 0x11);
  assert.deepEqual(sysRGB(palette, 200), [200, 200, 200]);
});

test('palette: nothing reaches the screen while a picture is not valid', () => {
  const { gfx } = makeGfx('sci0', { sciVersion: SciVersion.V1_LATE });
  const palette = gfx.palette;
  const incoming = createPalette();
  Object.assign(incoming.colors[20], { used: 1, r: 1, g: 2, b: 3 });
  gfx.screen._picNotValid = 1;
  palette.set(incoming, true);
  assert.deepEqual(sysRGB(palette, 20), [1, 2, 3]);
  assert.notDeepEqual(screenRGB(palette, 20), [1, 2, 3]);
  // the pending change goes out with the next palette that is set on a valid picture
  gfx.screen._picNotValid = 0;
  palette.set(createPalette(), true);
  assert.deepEqual(screenRGB(palette, 20), [1, 2, 3]);
});

test('palette: SCI1.1 copies used colours over (insert) instead of merging', () => {
  const { gfx } = makeGfx('sci11');
  const palette = gfx.palette;
  const before = sysRGB(palette, 30);
  const incoming = createPalette();
  Object.assign(incoming.colors[0], { used: 1, r: 9, g: 9, b: 9 });
  Object.assign(incoming.colors[30], { used: 1, r: 1, g: 2, b: 3 });
  Object.assign(incoming.colors[31], { used: 0, r: 7, g: 7, b: 7 });
  Object.assign(incoming.colors[255], { used: 1, r: 7, g: 7, b: 7 });
  const colour31 = sysRGB(palette, 31);
  palette.set(incoming, true);
  assert.notDeepEqual(before, [1, 2, 3]);
  assert.deepEqual(sysRGB(palette, 30), [1, 2, 3]);
  assert.deepEqual(sysRGB(palette, 31), colour31, 'unused colours are not copied');
  assert.deepEqual(sysRGB(palette, 0), [9, 9, 9], 'the first colour is included by default');
  assert.deepEqual(sysRGB(palette, 255), [255, 255, 255], 'white is never touched');

  // restoring a saved palette leaves the first colour alone
  const handle = palette.kernelSave();
  assert.ok(handle > 0 && handle <= 0xffff);
  Object.assign(palette.getSys().colors[0], { r: 1, g: 1, b: 1 });
  Object.assign(palette.getSys().colors[30], { r: 50, g: 50, b: 50 });
  palette.kernelRestore(handle);
  assert.deepEqual(sysRGB(palette, 30), [1, 2, 3]);
  assert.deepEqual(sysRGB(palette, 0), [1, 1, 1]);
  palette.kernelRestore(0);
  assert.throws(() => palette.kernelRestore(0x7777), /Bad handle/);

  // the timestamp only moves when a picture was drawn
  const stamp = palette.getSys().timestamp;
  palette.drewPicture(100);
  assert.equal(palette.getSys().timestamp, stamp + 1);
});

test('palette: matchColor finds the closest used colour; SCI1.1 has the 8-bit difference bug', () => {
  const { gfx } = makeGfx('sci0');
  const palette = gfx.palette;
  // of several equally good colours the last one wins: EGA red is colour 4 and the "mixed" colour 0x44
  assert.equal(palette.matchColor(0xaa, 0, 0) & 0xff, 0x44);
  assert.ok(palette.matchColor(0xaa, 0, 0) & SCI_PALETTE_MATCH_PERFECT);
  assert.equal(palette.matchColor(0xab, 1, 0), 0x44, 'an approximate match carries no flag');
  assert.equal(palette.kernelFindColor(0x55, 0xff, 0x55), 0xaa);
  assert.equal(palette.kernelFindColor(255, 255, 255), 255);
  for (let i = 16; i < 255; i++) palette.getSys().colors[i].used = 0;
  assert.equal(palette.matchColor(0xaa, 0, 0), 4 | SCI_PALETTE_MATCH_PERFECT);
  assert.equal(palette.kernelFindColor(0x50, 0xf0, 0x50), 10);
  assert.equal(palette.kernelFindColor(0x150, 0x1f0, 0x150), 10, 'only the low byte of each component counts');

  const eleven = makeGfx('sci11').gfx.palette;
  const sys = eleven.getSys();
  for (let i = 0; i < 256; i++) Object.assign(sys.colors[i], { used: 0, r: 0, g: 0, b: 0 });
  Object.assign(sys.colors[1], { used: 1, r: 0, g: 0, b: 0 });
  Object.assign(sys.colors[2], { used: 1, r: 200, g: 0, b: 0 });
  // Looking for (70, 0, 0): black is 70 away, colour 2 is 130 away. As signed bytes the 130 turns into
  // -126, whose absolute value 126 still loses...
  assert.equal(eleven.kernelFindColor(70, 0, 0), 1);
  // ...but for (60, 0, 0) the distance 140 wraps to 116 only when it is taken as a byte, and for
  // (0, 0, 0) against (255, 0, 0) the distance 255 becomes 1.
  Object.assign(sys.colors[2], { used: 1, r: 255, g: 0, b: 0 });
  Object.assign(sys.colors[1], { used: 1, r: 10, g: 0, b: 0 });
  assert.equal(eleven.kernelFindColor(0, 0, 0), 2, 'the buggy match prefers pure red to dark red for black');
  assert.equal(eleven.kernelFindColor(0, 0, 0, true), 1, 'the 16-bit match can be forced');
});

test('palette: flags and intensity', () => {
  const { gfx } = makeGfx('sci11');
  const palette = gfx.palette;
  const sys = palette.getSys();
  palette.kernelSetFlag(10, 13, 0x20);
  assert.equal(sys.colors[9].used & 0x20, 0);
  assert.equal(sys.colors[10].used & 0x20, 0x20);
  assert.equal(sys.colors[12].used & 0x20, 0x20);
  assert.equal(sys.colors[13].used & 0x20, 0, 'the range excludes its end');
  palette.kernelUnsetFlag(10, 12, 0x20);
  assert.equal(sys.colors[10].used & 0x20, 0);
  assert.equal(sys.colors[12].used & 0x20, 0x20);

  Object.assign(sys.colors[40], { used: 1, r: 200, g: 100, b: 51 });
  Object.assign(sys.colors[41], { used: 1, r: 200, g: 100, b: 51 });
  palette.kernelSetIntensity(40, 41, 50, false);
  assert.equal(sys.intensity[40], 50);
  assert.equal(sys.intensity[41], 100);
  assert.notDeepEqual(screenRGB(palette, 40), [100, 50, 25], 'not on screen before it is asked for');
  palette.kernelSetIntensity(41, 42, 150, true);
  assert.deepEqual(screenRGB(palette, 40), [100, 50, 25]);
  assert.deepEqual(screenRGB(palette, 41), [255, 150, 76], 'colours are clipped at 255');

  // the class does it for EGA colours as well (the palette fade transition uses that); it is the kernel
  // function that leaves EGA games alone
  const ega = makeGfx('sci0').gfx.palette;
  ega.kernelSetIntensity(1, 255, 50, true);
  assert.equal(ega.getSys().intensity[4], 50);
  assert.deepEqual(screenRGB(ega, 4), [0x55, 0, 0]);
  assert.deepEqual(screenRGB(ega, 255), [255, 255, 255]);
});

test('palette: cycling rotates a range when its schedule is due', () => {
  const { gfx, s } = makeGfx('sci11');
  const palette = gfx.palette;
  const sys = palette.getSys();
  for (let i = 100; i < 105; i++) Object.assign(sys.colors[i], { used: 1, r: i, g: 0, b: 0 });
  const reds = () => [100, 101, 102, 103, 104].map((i) => sys.colors[i].r);

  s.millis = 1000; // tick 60
  s.throttleTrigger = false;
  assert.equal(palette.kernelAnimate(100, 104, 3), false, 'the first call only schedules');
  assert.equal(s.throttleTrigger, true);
  assert.deepEqual(reds(), [100, 101, 102, 103, 104]);
  s.millis = 1000 + 34; // tick 62
  assert.equal(palette.kernelAnimate(100, 104, 3), false);
  s.millis = 1000 + 50; // tick 63: due
  assert.equal(palette.kernelAnimate(100, 104, 3), true);
  assert.deepEqual(reds(), [101, 102, 103, 100, 104], 'forwards: the first colour goes to the end; toColor is excluded');
  assert.equal(palette.kernelAnimate(100, 104, 3), false, 'and it is scheduled again');
  assert.notDeepEqual(screenRGB(palette, 100), [101, 0, 0], 'nothing is shown until kernelAnimateSet');
  palette.kernelAnimateSet();
  assert.deepEqual(screenRGB(palette, 100), [101, 0, 0]);

  s.millis += 100;
  assert.equal(palette.kernelAnimate(100, 104, -3), true);
  assert.deepEqual(reds(), [100, 101, 102, 103, 104], 'backwards undoes it');
  // every colour object stays distinct (the values move, not the references)
  assert.equal(new Set(sys.colors).size, 256);

  // a second range has its own schedule
  assert.equal(palette.kernelAnimate(110, 112, 1), false);
  s.millis += 17;
  assert.equal(palette.kernelAnimate(110, 112, 1), true);
  assert.equal(palette.kernelAnimate(100, 104, 3), false);

  // schedules do not survive a restored game: the clock they refer to is gone
  const state = structuredClone(palette.saveState());
  palette.loadState(state);
  assert.equal(palette.kernelAnimate(100, 104, 3), false);
});

test('palette: palVary fades towards another palette on the engine clock', () => {
  const { gfx, s } = makeGfx('sci11');
  const palette = gfx.palette;
  const sys = palette.getSys();
  const game = s.game;
  // a target palette resource: colour 50 = (128, 64, 0)
  s.resMan.find = (type, number) => {
    if (type === ResourceType.Palette && number === 500) return newFormatPalette(50, [[128, 64, 0]]);
    if (type === ResourceType.Palette && number === 501) return newFormatPalette(50, [[0, 0, 255]]);
    return game.get(type, number)?.data ?? null;
  };
  Object.assign(sys.colors[50], { used: 1, r: 0, g: 0, b: 0 });
  palette.setOnScreen();

  assert.equal(palette.kernelPalVaryInit(777, 2, 64, 1), false, 'no such palette');
  palette.kernelPalVaryDeinit();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 0);
  assert.equal(palette.kernelPalVaryInit(500, 2, 64, 1), true);
  assert.equal(palette.kernelPalVaryInit(501, 2, 64, 1), false, 'one palVary at a time');
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 1);

  // every 2 ticks the signal goes up by one; palVaryUpdate (kAnimate) applies it
  s.millis = 100; // tick 6: 3 callbacks
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 4);
  assert.deepEqual(sysRGB(palette, 50), [Math.trunc(128 * 4 / 64), Math.trunc(64 * 4 / 64), 0]);
  assert.deepEqual(screenRGB(palette, 50), [8, 4, 0]);
  palette.palVaryTick();
  palette.palVaryTick();
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 4, 'polling the timer more often changes nothing');

  // paused: the timer runs but does not count
  palette.kernelPalVaryPause(true);
  palette.kernelPalVaryPause(true);
  s.millis = 200;
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 4);
  palette.kernelPalVaryPause(false);
  s.millis = 300;
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 4, 'pauses are counted');
  palette.kernelPalVaryPause(false);
  s.millis = 400; // 6 ticks later: 3 callbacks
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 7);

  // a colour set while it runs goes into the origin palette, and the in-between colour is recomputed
  const extra = createPalette();
  Object.assign(extra.colors[60], { used: 1, r: 64, g: 64, b: 64 });
  Object.assign(extra.colors[0], { used: 1, r: 5, g: 5, b: 5 });
  palette.set(extra, true);
  assert.deepEqual(sysRGB(palette, 0), [0, 0, 0], 'the first colour is left alone while a palVary runs');
  // target colour 60 is unused = black: 64 + (0 - 64) * 7 / 64
  assert.deepEqual(sysRGB(palette, 60), [57, 57, 57]);

  // changing the target merges another palette into it
  assert.equal(palette.kernelPalVaryChangeTarget(501), 7);
  assert.deepEqual(sysRGB(palette, 50), [0, 0, Math.trunc(255 * 7 / 64)]);

  // faster
  palette.kernelPalVaryChangeTicks(1);
  s.millis += 1000; // 60 ticks: runs into the stop
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 64);
  assert.deepEqual(sysRGB(palette, 50), [0, 0, 255]);
  s.millis += 1000;
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 64, 'the timer stopped at the end');

  // survives a saved game
  const saved = structuredClone(palette.saveState());

  // and back: reverse towards step 0 in one go (no ticks)
  assert.equal(palette.kernelPalVaryReverse(0, 0, 1), -64);
  s.millis += 17;
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 0);
  assert.deepEqual(sysRGB(palette, 50), [0, 0, 0]);
  assert.equal(palette.kernelPalVaryInit(500, 0, 32, 1), true, 'reaching step 0 ends the palVary');
  // zero ticks: jumps to the stop with the first callback
  s.millis += 17;
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 32);
  assert.deepEqual(sysRGB(palette, 50), [64, 32, 0]);

  palette.loadState(saved);
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 64);
  assert.deepEqual(sysRGB(palette, 50), [0, 0, 255]);
  assert.deepEqual(screenRGB(palette, 50), [0, 0, 255]);
  assert.equal(palette.kernelPalVaryReverse(-1, 60, -1), -64);
  s.millis += 34; // ticks stayed 1: two callbacks
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), -62);
  palette.kernelPalVaryDeinit();
  assert.equal(palette.kernelPalVaryInit(500, 2, 64, 1), true);
});

test('palette: a zero-tick palVary gets a moment before the first kAnimate', () => {
  const { gfx, s } = makeGfx('sci11');
  const palette = gfx.palette;
  const game = s.game;
  s.resMan.find = (type, number) => (type === ResourceType.Palette && number === 500
    ? newFormatPalette(50, [[128, 64, 0]]) : game.get(type, number)?.data ?? null);
  assert.deepEqual(run(s, palette.delayForPalVaryWorkaround()).delays, [], 'nothing to wait for');
  palette.kernelPalVaryInit(500, 0, 64, 1);
  const { delays } = run(s, palette.delayForPalVaryWorkaround());
  assert.deepEqual(delays, [17]);
  palette.palVaryUpdate();
  assert.equal(palette.kernelPalVaryGetCurrentStep(), 64);
});

test('palette: kernelAssertPalette brings a view palette in; saveState is a plain snapshot', () => {
  const { gfx, s } = makeGfx('sci11');
  const palette = gfx.palette;
  const withPalette = s.resMan.list(ResourceType.View).find((n) => gfx.cache.getView(n).getPalette());
  if (withPalette !== undefined) {
    const viewPalette = gfx.cache.getView(withPalette).getPalette();
    let index = viewPalette.colors.findIndex((c, i) => c.used && i > 0 && i < 255);
    if (index === -1) {
      // (the palette of the template game's view has no colours: give it one)
      index = 40;
      Object.assign(viewPalette.colors[40], { used: 1, r: 11, g: 22, b: 33 });
    }
    Object.assign(palette.getSys().colors[index], { r: 1, g: 1, b: 1 });
    palette.kernelAssertPalette(withPalette);
    assert.deepEqual(sysRGB(palette, index), [viewPalette.colors[index].r, viewPalette.colors[index].g, viewPalette.colors[index].b]);
  }

  const state = palette.saveState();
  const copy = structuredClone(state);
  Object.assign(palette.getSys().colors[77], { used: 1, r: 1, g: 2, b: 3 });
  palette.getSys().intensity[77] = 20;
  palette.setOnScreen();
  const version = palette.version;
  palette.loadState(copy);
  assert.deepEqual(palette.saveState(), state);
  assert.ok(palette.version > version, 'the host is told the colours changed');
});

// =====================================================================================================
// Views
// =====================================================================================================

for (const which of ['sci0', 'sci11']) {
  test(`views: every view of the ${which} template game loads; cels have the right size and pixels`, () => {
    const { gfx, s } = makeGfx(which);
    const numbers = s.resMan.list(ResourceType.View);
    assert.ok(numbers.length > 0);
    let cels = 0;
    for (const number of numbers) {
      const view = new GfxView(gfx, number);
      assert.equal(view.getResourceId(), number);
      // the editor's reader is the oracle for the decoded pixels
      const model = readView(s.resMan.find(ResourceType.View, number), s.version);
      assert.equal(view.getLoopCount(), model.loops.length, `view ${number}: loop count`);
      for (let loopNo = 0; loopNo < view.getLoopCount(); loopNo++) {
        assert.equal(view.getCelCount(loopNo), model.loops[loopNo].cels.length, `view ${number} loop ${loopNo}: cel count`);
        assert.equal(view.isMirrored(loopNo), model.loops[loopNo].isMirror);
        for (let celNo = 0; celNo < view.getCelCount(loopNo); celNo++) {
          const info = view.getCelInfo(loopNo, celNo);
          const cel = model.loops[loopNo].cels[celNo];
          const where = `view ${number} loop ${loopNo} cel ${celNo}`;
          assert.equal(info.width, cel.width, where);
          assert.equal(info.height, cel.height, where);
          assert.equal(view.getWidth(loopNo, celNo), cel.width);
          assert.equal(view.getHeight(loopNo, celNo), cel.height);
          assert.equal(info.scriptWidth, cel.width);
          assert.equal(info.scriptHeight, cel.height);
          assert.equal(info.displaceX, cel.placement.x, `${where}: displaceX`);
          assert.equal(info.clearKey, cel.transparentColor, where);
          const bitmap = view.getBitmap(loopNo, celNo);
          assert.equal(bitmap.length, cel.width * cel.height, `${where}: bitmap size`);
          assert.deepEqual(bitmap, cel.pixels, `${where}: pixels`);
          assert.equal(view.getBitmap(loopNo, celNo), bitmap, 'decoded once');
          cels++;
        }
      }
      // out of range loop and cel numbers are clipped
      assert.equal(view.getCelInfo(999, 999), view.getCelInfo(view.getLoopCount() - 1, view.getCelCount(view.getLoopCount() - 1) - 1));
      assert.equal(view.getCelInfo(-1, -1), view.getCelInfo(0, 0));
      assert.equal(view.getCelCount(0xffff), view.getCelCount(0), '0xffff is -1');
    }
    assert.ok(cels > numbers.length);
  });
}

test('views: a mirrored loop shows the flipped cels of its source with the displacement negated', () => {
  for (const which of ['sci0', 'sci11']) {
    const { gfx, s } = makeGfx(which);
    const view = gfx.cache.getView(0);
    const model = readView(s.resMan.find(ResourceType.View, 0), s.version);
    const mirror = model.loops.findIndex((loop) => loop.isMirror);
    assert.ok(mirror > 0);
    const source = model.loops[mirror].mirrorOf;
    assert.equal(view.isMirrored(mirror), true);
    assert.equal(view.isMirrored(source), false);
    assert.equal(view.getCelCount(mirror), view.getCelCount(source));
    for (let celNo = 0; celNo < view.getCelCount(source); celNo++) {
      const a = view.getCelInfo(source, celNo);
      const b = view.getCelInfo(mirror, celNo);
      assert.equal(b.width, a.width);
      assert.equal(b.displaceX, -a.displaceX || 0);
      assert.equal(b.displaceY, a.displaceY);
      const straight = view.getBitmap(source, celNo);
      const flipped = view.getBitmap(mirror, celNo);
      for (let y = 0; y < a.height; y++) {
        for (let x = 0; x < a.width; x++) {
          assert.equal(flipped[y * a.width + x], straight[y * a.width + a.width - 1 - x]);
        }
      }
    }
  }
});

test('views: cel rectangles (SCI0 early has no +1 at the bottom)', () => {
  const { gfx } = makeGfx('sci0');
  const view = gfx.cache.getView(0);
  const info = view.getCelInfo(0, 0);
  const r = new Rect();
  assert.equal(view.getCelRect(0, 0, 100, 150, 0, r), r);
  assert.equal(r.left, 100 + info.displaceX - (info.width >> 1));
  assert.equal(r.right, r.left + info.width);
  assert.equal(r.bottom, 150 + info.displaceY + 1);
  assert.equal(r.top, r.bottom - info.height);
  view.getCelRect(0, 0, 100, 150, 20, r);
  assert.equal(r.bottom, 150 + info.displaceY - 20 + 1);

  const early = makeGfx('sci0', { sciVersion: SciVersion.V0_EARLY }).gfx.cache.getView(0);
  early.getCelRect(0, 0, 100, 150, 0, r);
  assert.equal(r.bottom, 150 + info.displaceY);
  assert.equal(r.height(), info.height);
});

test('views: the cel decoder handles every run type and short data', () => {
  // EGA: (count << 4) | colour
  const ega = new Uint8Array(8);
  unpackCelData(new Uint8Array([0x31, 0x22, 0xf7]), ega, 0, 0, 0, 'ega');
  assert.deepEqual([...ega], [1, 1, 1, 2, 2, 7, 7, 7], 'the last run is cut at the end of the cel');
  const shortEga = new Uint8Array(4);
  unpackCelData(new Uint8Array([0x15]), shortEga, 9, 0, 0, 'ega');
  assert.deepEqual([...shortEga], [5, 9, 9, 9], 'missing data leaves the fill colour');

  // VGA, one stream: copy 2, fill 3 with 7, skip 2, copy 65 (cut)
  const vga = new Uint8Array(10);
  unpackCelData(new Uint8Array([0xee, 0x02, 4, 5, 0x83, 7, 0xc2, 0x41, 1, 2, 3, 4]), vga, 0xee, 1, 0, 'vga');
  assert.deepEqual([...vga], [4, 5, 7, 7, 7, 0xee, 0xee, 1, 2, 3]);

  // SCI1.1: run lengths and pixel values in separate streams
  const vga11 = new Uint8Array(8);
  const data = new Uint8Array([0, 0x02, 0x83, 0xc1, 0x02, /* literals */ 10, 11, 12, 13, 14]);
  unpackCelData(data, vga11, 99, 1, 5, 'vga11');
  assert.deepEqual([...vga11], [10, 11, 12, 12, 12, 99, 13, 14]);

  // no run-length stream at all: plain pixels
  const raw = new Uint8Array(4);
  unpackCelData(new Uint8Array([0, 0, 5, 6, 7, 8]), raw, 0, 0, 2, 'vga11');
  assert.deepEqual([...raw], [5, 6, 7, 8]);
});

/** A view number and cel of the game that has both opaque and transparent pixels. */
function findCel(gfx, s, minWidth = 8, minHeight = 8) {
  for (const number of s.resMan.list(ResourceType.View)) {
    const view = gfx.cache.getView(number);
    for (let loopNo = 0; loopNo < view.getLoopCount(); loopNo++) {
      for (let celNo = 0; celNo < view.getCelCount(loopNo); celNo++) {
        const info = view.getCelInfo(loopNo, celNo);
        if (info.width < minWidth || info.height < minHeight || info.width > 100 || info.height > 100) continue;
        const bitmap = view.getBitmap(loopNo, celNo);
        const transparent = bitmap.filter((p) => p === info.clearKey).length;
        if (transparent > 0 && transparent < bitmap.length) return { number, loopNo, celNo, view, info, bitmap };
      }
    }
  }
  throw new Error('no suitable cel in the template game');
}

for (const which of ['sci0', 'sci11']) {
  test(`views: drawing a cel honours transparency, priority and the clip rectangle (${which})`, () => {
    const { gfx, s } = makeGfx(which);
    const screen = gfx.screen;
    const { view, loopNo, celNo, info, bitmap } = findCel(gfx, s);
    const palette = view.getPalette() ?? gfx.palette.getSys();
    const background = 201;
    screen._visualScreen.fill(background);
    screen._priorityScreen.fill(4);
    // a wall of priority 12 from x = 50 + half the cel on
    const wall = 50 + (info.width >> 1);
    for (let y = 0; y < 200; y++) screen._priorityScreen.fill(12, y * 320 + wall, y * 320 + 320);

    const celRect = rect(50, 30, 50 + info.width, 30 + info.height);
    const translated = rect(50, 40, 50 + info.width, 40 + info.height); // port at top 10
    view.draw(celRect, celRect, translated, loopNo, celNo, 8, 0, false);
    if (view.getPalette()) assert.equal(view.getPalette().mapping[info.clearKey] !== undefined, true);

    let drawn = 0;
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        const pixel = bitmap[y * info.width + x];
        const sx = 50 + x, sy = 40 + y;
        const where = `pixel ${x},${y}`;
        if (pixel === info.clearKey || sx >= wall) {
          assert.equal(screen.getVisual(sx, sy), background, `${where} is left alone`);
          assert.equal(screen.getPriority(sx, sy), sx >= wall ? 12 : 4, where);
        } else {
          assert.equal(screen.getVisual(sx, sy), palette.mapping[pixel], where);
          assert.equal(screen.getPriority(sx, sy), 8, where);
          drawn++;
        }
        assert.equal(screen.getControl(sx, sy), 0);
      }
    }
    assert.ok(drawn > 0);
    // nothing outside the cel
    assert.equal(screen.getVisual(49, 45), background);
    assert.equal(screen.getVisual(50 + info.width, 45), background);
    assert.equal(screen.getVisual(55, 39), background);
    assert.equal(screen.getVisual(55, 40 + info.height), background);

    // priority above 15: draws over everything and leaves the priority screen alone
    screen._visualScreen.fill(background);
    view.draw(celRect, celRect, translated, loopNo, celNo, 255, 0, false);
    let over = 0;
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        const sx = 50 + x, sy = 40 + y;
        if (bitmap[y * info.width + x] !== info.clearKey) {
          assert.equal(screen.getVisual(sx, sy), palette.mapping[bitmap[y * info.width + x]]);
          if (sx >= wall) over++;
        }
        const opaque = bitmap[y * info.width + x] !== info.clearKey;
        assert.equal(screen.getPriority(sx, sy), sx >= wall ? 12 : opaque ? 8 : 4);
      }
    }
    assert.ok(over > 0);

    // a clip rectangle: only the lower right quarter
    screen._visualScreen.fill(background);
    screen._priorityScreen.fill(0);
    const halfW = info.width >> 1, halfH = info.height >> 1;
    const clipRect = rect(50 + halfW, 30 + halfH, 50 + info.width, 30 + info.height);
    const clipTranslated = rect(50 + halfW, 40 + halfH, 50 + info.width, 40 + info.height);
    view.draw(celRect, clipRect, clipTranslated, loopNo, celNo, 8, 0, false);
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        const pixel = bitmap[y * info.width + x];
        const expected = (x >= halfW && y >= halfH && pixel !== info.clearKey) ? palette.mapping[pixel] : background;
        assert.equal(screen.getVisual(50 + x, 40 + y), expected, `clipped pixel ${x},${y}`);
      }
    }

    // an empty clip rectangle draws nothing
    screen._visualScreen.fill(background);
    view.draw(celRect, rect(60, 40, 60, 40), rect(60, 50, 60, 50), loopNo, celNo, 8, 0, false);
    assert.ok(screen._visualScreen.every((p) => p === background));
  });
}

test('views: an SCI1 EGA view draws through its colour mapping tables', () => {
  const { gfx, s } = makeGfx('sci0', { sciVersion: SciVersion.V1_EGA_ONLY });
  // a hand-made view: 1 loop, 1 cel of 2x1 pixels (colours 1 and 2), mapping table 1 swaps them
  const data = new Uint8Array(8 + 2 + 6 + 7 + 2 + 128);
  data[0] = 1; // loops
  data[6] = 25; // offset of the mapping tables
  data[8] = 10; // loop offset
  data[10] = 1; // cels
  data[14] = 16; // cel offset
  data[16] = 2; data[18] = 1; // width, height
  data[22] = 0; // transparent colour
  data[23] = 0x11; data[24] = 0x12; // 1 x colour 1, 1 x colour 2
  for (let i = 0; i < 128; i++) data[25 + i] = i % 16;
  data[25 + 16 + 1] = 2;
  data[25 + 16 + 2] = 1;
  const real = s.resMan.find;
  s.resMan.find = (type, number) => (type === ResourceType.View && number === 4242 ? data : real(type, number));
  const view = new GfxView(gfx, 4242);
  assert.deepEqual([...view.getBitmap(0, 0)], [1, 2]);
  const r = rect(10, 10, 12, 11);
  view.draw(r, r, r, 0, 0, 3, 0);
  assert.deepEqual([gfx.screen.getVisual(10, 10), gfx.screen.getVisual(11, 10)], [1, 2]);
  view.draw(r, r, r, 0, 0, 3, 1);
  assert.deepEqual([gfx.screen.getVisual(10, 10), gfx.screen.getVisual(11, 10)], [2, 1]);

  // an SCI0 game ignores the tables
  const plain = makeGfx('sci0');
  plain.s.resMan.find = (type, number) => (type === ResourceType.View && number === 4242 ? data : real(type, number));
  const plainView = new GfxView(plain.gfx, 4242);
  plainView.draw(r, r, r, 0, 0, 3, 1);
  assert.deepEqual([plain.gfx.screen.getVisual(10, 10), plain.gfx.screen.getVisual(11, 10)], [1, 2]);
});

test('views: scaling tables and scaled drawing', () => {
  // half size: every second pixel, starting in the middle of a step
  assert.deepEqual(createScalingTable(8, 320, 64, false), [0, 2, 4, 7]);
  assert.deepEqual(createScalingTable(8, 320, 128, false), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(createScalingTable(8, 320, 256, false).length, 16);
  assert.deepEqual(createScalingTable(8, 320, 0, false), []);
  assert.deepEqual(createScalingTable(8, 320, 16, false), [0], 'a single pixel shows the first one');
  assert.equal(createScalingTable(100, 320, 1024, false).length, 320, 'clipped to the screen');
  // mirrored tables run backwards and are not simply the reverse
  const mirrored = createScalingTable(8, 320, 64, true);
  assert.equal(mirrored.length, 4);
  assert.equal(mirrored[0], 7);
  assert.ok(mirrored.every((v, i) => i === 0 || v < mirrored[i - 1]));
  for (const scale of [1, 37, 64, 100, 128, 190, 255, 400]) {
    for (const size of [1, 2, 7, 30, 64]) {
      const table = createScalingTable(size, 320, scale, false);
      assert.equal(table.length, Math.min(320, (size * scale) >> 7), `size ${size} at scale ${scale}`);
      assert.ok(table.every((v, i) => v >= 0 && v < size && (i === 0 || v >= table[i - 1])), `size ${size} at scale ${scale}`);
    }
  }

  const { gfx, s } = makeGfx('sci11');
  const screen = gfx.screen;
  const { view, loopNo, celNo, info, bitmap } = findCel(gfx, s, 16, 16);
  const palette = view.getPalette() ?? gfx.palette.getSys();
  assert.equal(view.isScaleable(), true);
  for (const [scaleX, scaleY] of [[64, 64], [200, 90], [128, 128]]) {
    const r = new Rect();
    view.getCelScaledRect(loopNo, celNo, 160, 150, 0, scaleX, scaleY, r);
    const scaledWidth = (info.width * scaleX) >> 7;
    const scaledHeight = (info.height * scaleY) >> 7;
    assert.equal(r.width(), scaledWidth);
    assert.equal(r.height(), scaledHeight);
    assert.equal(r.left, 160 + Math.trunc(info.displaceX * scaleX / 128) - (scaledWidth >> 1));
    assert.equal(r.bottom, 150 + Math.trunc(info.displaceY * scaleY / 128) + 1);

    const background = 201;
    screen._visualScreen.fill(background);
    screen._priorityScreen.fill(0);
    const translated = r.clone();
    translated.translate(0, 10);
    view.drawScaled(r, r, translated, loopNo, celNo, 9, scaleX, scaleY);
    const tableX = createScalingTable(info.width, 320, scaleX, view.isMirrored(loopNo));
    if (view.isMirrored(loopNo)) tableX.reverse();
    const tableY = createScalingTable(info.height, 200, scaleY, false);
    let drawn = 0;
    for (let y = 0; y < 200; y++) {
      for (let x = 0; x < 320; x++) {
        const inside = x >= translated.left && x < translated.right && y >= translated.top && y < translated.bottom;
        let expected = background;
        if (inside) {
          const pixel = bitmap[tableY[y - translated.top] * info.width + tableX[x - translated.left]];
          if (pixel !== info.clearKey) {
            expected = palette.mapping[pixel];
            drawn++;
          }
        }
        if (screen.getVisual(x, y) !== expected) assert.fail(`scale ${scaleX}/${scaleY}: pixel ${x},${y}`);
        assert.equal(screen.getPriority(x, y), expected === background ? 0 : 9);
      }
    }
    assert.ok(drawn > 0, `scale ${scaleX}/${scaleY} draws something`);
  }
});

test('cache: views and fonts are kept, dropped when full and when their resource is edited', () => {
  const { gfx, s } = makeGfx('sci11');
  const cache = gfx.cache;
  const view = cache.getView(0);
  assert.equal(cache.getView(0), view);
  const info = view.getCelInfo(0, 0);
  assert.equal(cache.kernelViewGetCelWidth(0, 0, 0), info.width);
  assert.equal(cache.kernelViewGetCelHeight(0, 0, 0), info.height);
  assert.equal(cache.kernelViewGetLoopCount(0), view.getLoopCount());
  assert.equal(cache.kernelViewGetCelCount(0, 0), view.getCelCount(0));
  assert.throws(() => cache.getView(31999), /view resource 31999 not found/);

  const font = cache.getFont(0);
  assert.equal(cache.getFont(0), font);
  assert.equal(font.gfx, gfx);
  assert.equal(font.resourceId, 0);

  // live edits
  s.resMan.emit({ type: ResourceType.Font, number: 0 });
  assert.equal(cache.getView(0), view);
  assert.notEqual(cache.getFont(0), font);
  s.resMan.emit({ type: ResourceType.View, number: 900 });
  assert.equal(cache.getView(0), view);
  s.resMan.emit({ type: ResourceType.View, number: 0 });
  const reloaded = cache.getView(0);
  assert.notEqual(reloaded, view);
  s.resMan.emit({ type: -1, number: -1 });
  assert.notEqual(cache.getView(0), reloaded);

  cache.purgeCache();
  assert.notEqual(cache.getFont(0), font);

  // the cache is emptied when it is full (20 fonts, 50 views), whatever is asked for next
  cache.purgeCache();
  const first = cache.getFont(1000);
  for (let i = 1; i < 19; i++) cache.getFont(1000 + i);
  assert.equal(cache.getFont(1000), first);
  cache.getFont(1019);
  assert.notEqual(cache.getFont(1000), first);
  assert.equal(cache._cachedFonts.size, 1);
});

// =====================================================================================================
// Pictures
// =====================================================================================================

/** Draws a picture the way GfxPaint16::drawPicture does: on a screen cleared to white. */
function drawPicture(gfx, number, { mirrored = false, addTo = false, paletteNo = 0 } = {}) {
  if (!addTo) gfx.screen.clear(gfx.screen.getColorWhite());
  gfx.ports.setPort(gfx.ports._picWind);
  const picture = new GfxPicture(gfx, number);
  picture.draw(mirrored, addTo, paletteNo);
  return picture;
}

/** Compares the picture window of the screen with the editor's renderer; returns the mismatch counts. */
function compareWithOracle(gfx, pic, options = {}) {
  const oracle = drawPic(pic, options);
  const screen = gfx.screen;
  const counts = { visual: 0, priority: 0, control: 0, first: null };
  for (let y = 0; y < 190; y++) {
    for (let x = 0; x < 320; x++) {
      const mine = (y + 10) * 320 + x;
      const theirs = y * 320 + x;
      for (const [name, a, b] of [
        ['visual', screen._visualScreen[mine], oracle.visual[theirs]],
        ['priority', screen._priorityScreen[mine], oracle.priority[theirs]],
        ['control', screen._controlScreen[mine], oracle.control[theirs]],
      ]) {
        if (a !== b) {
          counts[name]++;
          counts.first ??= `${name} at ${x},${y}: ${a} instead of ${b}`;
        }
      }
    }
  }
  return counts;
}

test('pictures: every SCI0 template picture equals the editor\'s renderer pixel for pixel', () => {
  const { gfx, s } = makeGfx('sci0');
  const numbers = s.resMan.list(ResourceType.Pic);
  assert.ok(numbers.length > 0);
  for (const number of numbers) {
    const pic = readPic(s.resMan.find(ResourceType.Pic, number), s.version);
    for (const paletteNo of [0, 1, 2, 3]) {
      drawPicture(gfx, number, { paletteNo });
      const counts = compareWithOracle(gfx, pic, { paletteNumber: paletteNo });
      assert.deepEqual(counts, { visual: 0, priority: 0, control: 0, first: null }, `pic ${number} with palette ${paletteNo}`);
      // the menu bar area above the picture window is untouched
      assert.ok(gfx.screen._visualScreen.subarray(0, 3200).every((p) => p === 15));
      // dithered: only real EGA colours are left, on both the visual and the display screen
      assert.ok(gfx.screen._visualScreen.every((p) => p < 16), `pic ${number} is dithered`);
      assert.deepEqual(gfx.screen._displayScreen, gfx.screen._visualScreen);
    }
  }
  assert.deepEqual(s.warnings, []);
});

test('pictures: a mirrored picture is the left-right flip of the plain one (lines and fills)', () => {
  // a hand-made picture: a box outline, a diagonal and a fill, in a colour without dithering
  const data = [
    0xf0, 0x04, // colour 4
    0xf2, 0x05, // priority 5
    0xfb, 0x03, // control 3
    0xf6, 0x00, 10, 20, 0x00, 60, 20, 0x00, 60, 70, 0x00, 10, 70, 0x00, 10, 20, // long lines: a box
    0xf7, 0x00, 100, 20, 0x23, 0x23, 0xa3, // short lines from 100,20
    0xf5, 0x00, 200, 100, 10, 20, 0x85, 0x85, // medium lines
    0xf8, 0x00, 30, 40, // fill inside the box
    0xff,
  ];
  const { gfx, s } = makeGfx('sci0');
  const real = s.resMan.find;
  s.resMan.find = (type, number) => (type === ResourceType.Pic && number === 4242 ? new Uint8Array(data) : real(type, number));
  drawPicture(gfx, 4242);
  const plain = {
    visual: gfx.screen._visualScreen.slice(), priority: gfx.screen._priorityScreen.slice(), control: gfx.screen._controlScreen.slice(),
  };
  assert.equal(gfx.screen.getVisual(30, 50), 4, 'the box is filled');
  assert.equal(gfx.screen.getPriority(30, 50), 5);
  assert.equal(gfx.screen.getControl(30, 50), 3);
  assert.equal(gfx.screen.getVisual(5, 50), 15, 'the fill stays inside');
  assert.equal(gfx.screen.getVisual(100, 30), 4, 'the lines are relative to the picture window');
  assert.equal(gfx.screen.getVisual(104, 36), 4);

  drawPicture(gfx, 4242, { mirrored: true });
  let differences = 0;
  for (let y = 0; y < 200; y++) {
    for (let x = 0; x < 320; x++) {
      if (gfx.screen._visualScreen[y * 320 + x] !== plain.visual[y * 320 + 319 - x]) differences++;
      if (gfx.screen._priorityScreen[y * 320 + x] !== plain.priority[y * 320 + 319 - x]) differences++;
      if (gfx.screen._controlScreen[y * 320 + x] !== plain.control[y * 320 + 319 - x]) differences++;
    }
  }
  assert.equal(differences, 0);

  // the constructor's mirror flag and palette are what draw() uses when it is called without arguments
  gfx.screen.clear(15);
  new GfxPicture(gfx, 4242, 0, true).draw();
  assert.equal(gfx.screen.getVisual(319 - 30, 50), 4);
});

test('pictures: fills obey the original\'s rules', () => {
  const { gfx, s } = makeGfx('sci0');
  const real = s.resMan.find;
  let data;
  s.resMan.find = (type, number) => (type === ResourceType.Pic && number === 4242 ? new Uint8Array(data) : real(type, number));

  // a white fill does nothing; a fill on a non-white pixel does nothing
  data = [0xf0, 0x1f /* palette entry 31: white */, 0xf8, 0x00, 50, 50, 0xf0, 0x02, 0xf6, 0x00, 0, 100, 0x00, 255, 100, 0xf0, 0x04, 0xf8, 0x00, 20, 100, 0xff];
  drawPicture(gfx, 4242);
  assert.equal(gfx.screen.getVisual(50, 60), 15);
  assert.equal(gfx.screen.getVisual(20, 110), 2, 'the line is not flooded');
  assert.equal(gfx.screen.getVisual(20, 111), 15);

  // priority only: fills where priority is 0, stops at other priorities; priority 0 never fills
  data = [0xf1, 0xf2, 0x06, 0xf6, 0x00, 0, 100, 0x10, 0x3f, 100, 0xf2, 0x09, 0xf8, 0x00, 5, 5, 0xf2, 0x00, 0xf8, 0x00, 5, 150, 0xff];
  drawPicture(gfx, 4242);
  assert.equal(gfx.screen.getPriority(5, 15), 9);
  assert.equal(gfx.screen.getPriority(319, 10), 9);
  assert.equal(gfx.screen.getPriority(319, 109), 9);
  assert.equal(gfx.screen.getPriority(100, 110), 6, 'the line stays');
  assert.equal(gfx.screen.getPriority(5, 160), 0);
  assert.equal(gfx.screen.getVisual(5, 15), 15, 'the visual screen is untouched');
  assert.equal(gfx.screen.getPriority(5, 9), 0, 'the fill does not leave the picture window');

  // a dithered fill: the two colours alternate
  data = [0xf0, 0x11 /* palette entry 17: black + blue */, 0xf8, 0x00, 50, 50, 0xff];
  drawPicture(gfx, 4242);
  const pair = new Set([gfx.screen.getVisual(50, 60), gfx.screen.getVisual(51, 60)]);
  assert.deepEqual([...pair].sort(), [0, 1]);
  assert.equal(gfx.screen.getVisual(50, 60), gfx.screen.getVisual(51, 61));
});

test('pictures: patterns, EGA palettes and priority tables', () => {
  const { gfx, s } = makeGfx('sci0');
  const real = s.resMan.find;
  let data;
  s.resMan.find = (type, number) => (type === ResourceType.Pic && number === 4242 ? new Uint8Array(data) : real(type, number));

  // solid rectangle of size 2 at 100,100: 6 wide (one wider than high), 5 high
  data = [0xf0, 0x02, 0xf9, 0x12, 0xfa, 0x00, 100, 100, 0xff];
  drawPicture(gfx, 4242);
  const green = [];
  for (let y = 0; y < 200; y++) for (let x = 0; x < 320; x++) if (gfx.screen.getVisual(x, y) === 2) green.push([x, y]);
  assert.equal(green.length, 30);
  assert.deepEqual(green[0], [98, 108]);
  assert.deepEqual(green.at(-1), [103, 112]);

  // solid circle of size 1: the 0x72, 0x02 bitmap = 2 + 3 + 2... pixels
  data = [0xf0, 0x02, 0xf9, 0x01, 0xfa, 0x00, 100, 100, 0xff];
  drawPicture(gfx, 4242);
  const circle = [];
  for (let y = 105; y < 115; y++) for (let x = 95; x < 106; x++) if (gfx.screen.getVisual(x, y) === 2) circle.push([x - 99, y - 109]);
  // bits of 0x72, 0x02 over a 4 x 3 box: . # . . / # # # . / . # . .
  assert.deepEqual(circle, [[1, 0], [0, 1], [1, 1], [2, 1], [1, 2]]);

  // textured rectangle: fewer pixels than the solid one, and the texture number matters
  const count = (texture) => {
    data = [0xf0, 0x02, 0xf9, 0x37, 0xfa, texture << 1, 0x00, 100, 100, 0xff];
    drawPicture(gfx, 4242);
    let n = 0;
    const cells = [];
    for (let y = 0; y < 200; y++) for (let x = 0; x < 320; x++) if (gfx.screen.getVisual(x, y) === 2) { n++; cells.push(y * 320 + x); }
    return { n, cells };
  };
  const a = count(0), b = count(5);
  assert.ok(a.n > 20 && a.n < 16 * 15);
  assert.notDeepEqual(a.cells, b.cells);

  // short and medium patterns move relative to the last position
  data = [0xf0, 0x02, 0xf9, 0x10, 0xf4, 0x00, 10, 10, 0x22, 0xfd, 0x00, 50, 50, 5, 3, 0xff];
  drawPicture(gfx, 4242);
  assert.equal(gfx.screen.getVisual(10, 20), 2);
  assert.equal(gfx.screen.getVisual(12, 22), 2);
  assert.equal(gfx.screen.getVisual(50, 60), 2);
  assert.equal(gfx.screen.getVisual(53, 65), 2);

  // a pattern at the right edge wraps its last column to the next row (the original's quirk)
  data = [0xf0, 0x02, 0xf9, 0x10, 0xfa, 0x10, 0x3f, 50, 0xff]; // x = 319
  drawPicture(gfx, 4242);
  assert.equal(gfx.screen.getVisual(319, 60), 2);
  assert.equal(gfx.screen.getVisual(0, 61), 2);

  // setting palette entries: entry 2 of palette 0 becomes colour 0x44; drawing with palette 1 is unaffected
  data = [0xfe, 0x00, 2, 0x44, 0xf0, 0x02, 0xf6, 0x00, 0, 5, 0x00, 20, 5, 0xff];
  drawPicture(gfx, 4242);
  assert.equal(gfx.screen.getVisual(10, 15), 4);
  drawPicture(gfx, 4242, { paletteNo: 1 });
  assert.equal(gfx.screen.getVisual(10, 15), 2);
  // a whole palette
  data = [0xfe, 0x01, 0, ...new Array(40).fill(0x33), 0xf0, 0x02, 0xf6, 0x00, 0, 5, 0x00, 20, 5, 0xff];
  drawPicture(gfx, 4242);
  assert.equal(gfx.screen.getVisual(10, 15), 3);

  // the priority table opcode reaches the ports
  gfx.ports.calls.length = 0;
  data = [0xfe, 0x08, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 0xff];
  drawPicture(gfx, 4242);
  assert.deepEqual(gfx.ports.calls, [['priorityBandsInit(data)', [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140]]]);

  // unknown opcodes stop with a message; a missing terminator only warns
  data = [0xfe, 0x55];
  assert.throws(() => drawPicture(gfx, 4242), /extended pic-operation 55/);
  data = [0xf0, 0x02, 0xf6, 0x00, 0, 5, 0x00, 20, 5];
  drawPicture(gfx, 4242);
  assert.equal(gfx.screen.getVisual(10, 15), 2);
  assert.match(s.warnings.at(-1), /without terminator/);
  assert.throws(() => new GfxPicture(gfx, 31999), /picture resource 31999 not found/);
});

test('pictures: the SCI1.1 template pictures draw a real image and set palette and priority bands', () => {
  const { gfx, s } = makeGfx('sci11');
  const numbers = s.resMan.list(ResourceType.Pic);
  assert.ok(numbers.length > 0);
  let nonTrivial = 0;
  for (const number of numbers) {
    const data = s.resMan.find(ResourceType.Pic, number);
    gfx.ports.calls.length = 0;
    gfx.screen._picNotValid = 1; // as kDrawPic does: the palette waits for the transition
    const versionBefore = gfx.palette.version;
    drawPicture(gfx, number);
    assert.equal(gfx.palette.version, versionBefore, 'the palette is not shown before the picture is');
    assert.ok(gfx.screen._visualScreen.subarray(0, 3200).every((p) => p === 255), 'the menu bar area is untouched');
    assert.ok(gfx.screen._priorityScreen.every((p) => p < 16));
    assert.equal(gfx.ports.calls.at(-1)[0], 'priorityBandsInit(data)');
    const bands = [];
    for (let i = 0; i < 14; i++) bands.push((data[40 + i * 2] | (data[41 + i * 2] << 8)) & 0xff);
    assert.deepEqual(gfx.ports.calls.at(-1)[1], bands);

    const colours = new Set(gfx.screen._visualScreen.subarray(3200));
    if (data[4]) {
      // has a bitmap: its palette is in the system palette
      const palette = gfx.palette.createFromData(data.subarray(data[28] | (data[29] << 8) | (data[30] << 16)));
      for (let i = 1; i < 255; i++) {
        if (palette.colors[i].used) assert.deepEqual(sysRGB(gfx.palette, i), [palette.colors[i].r, palette.colors[i].g, palette.colors[i].b]);
      }
    }
    if (colours.size > 8) nonTrivial++;

    // mirrored: the flip of the plain picture
    const plain = gfx.screen._visualScreen.slice();
    drawPicture(gfx, number, { mirrored: true });
    for (let y = 10; y < 200; y += 7) {
      for (let x = 0; x < 320; x++) {
        if (gfx.screen._visualScreen[y * 320 + x] !== plain[y * 320 + 319 - x]) assert.fail(`pic ${number} mirrored differs at ${x},${y}`);
      }
    }
  }
  assert.ok(nonTrivial > 0, 'at least one template picture has a real image');
  assert.deepEqual(s.warnings, []);
});

test('pictures: an overlay only draws what is not transparent, at the picture\'s priority', () => {
  const { gfx, s } = makeGfx('sci11');
  const number = s.resMan.list(ResourceType.Pic).find((n) => s.resMan.find(ResourceType.Pic, n)[4]);
  if (number === undefined) return;
  const data = s.resMan.find(ResourceType.Pic, number);
  drawPicture(gfx, number);
  const plain = gfx.screen._visualScreen.slice();
  // on a screen of colour 7 and priority 15 nothing of an overlay with a lower priority shows
  const overlayPriority = data[40 + 28] & 0xf;
  gfx.screen._visualScreen.fill(7);
  gfx.screen._priorityScreen.fill(15);
  drawPicture(gfx, number, { addTo: true });
  if (overlayPriority < 15) assert.ok(gfx.screen._visualScreen.every((p) => p === 7));
  // on priority 0 everything but white pixels is drawn
  gfx.screen._visualScreen.fill(7);
  gfx.screen._priorityScreen.fill(0);
  drawPicture(gfx, number, { addTo: true });
  for (let i = 3200; i < 64000; i++) {
    const expected = plain[i] === 255 ? 7 : plain[i];
    if (gfx.screen._visualScreen[i] !== expected) assert.fail(`overlay pixel ${i % 320},${Math.floor(i / 320)}`);
  }
});

// Where GfxPicture (ScummVM's code) and the editor's renderer (SCICompanion's code) are known to differ:
//  - the default EGA palette: entry 33 is 0x19 (as in every original interpreter binary), 0x91 in the editor;
//  - the start of the spray texture for patterns 11, 15, 116 and 117;
//  - a square pattern whose last column is beyond the right edge wraps that column to the next row;
//  - fills: ScummVM compares pixel values of one screen where the editor keeps a mask of "drawn" pixels,
//    which gives different results when a fill starts on a pixel that was drawn on, when a boundary was
//    drawn on another screen only, or when a colour pair contains white.
// The pictures below stay clear of those.

/** A small deterministic random number generator (mulberry32). */
function randomSource(seed) {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

/** A random EGA picture: lines of every length, all kinds of patterns, fills, palette changes. */
function randomPicture(version, seed) {
  const random = randomSource(seed);
  const pic = createPic(version);
  const commands = pic.commands;
  // palette entries without white in the pair, and not entry 33
  const entries = [];
  for (let i = 0; i < 40; i++) if (i !== 33 && i !== 15 && !(i >= 25 && i <= 31)) entries.push(i);
  const colour = () => commands.push({ type: 'setVisual', palette: 0, index: entries[random(entries.length)] });
  const patternNumbers = [];
  for (let i = 0; i < 120; i++) if (![11, 15, 116, 117].includes(i)) patternNumbers.push(i);
  commands.push({ type: 'setPaletteEntry', palette: 0, index: 2, color: 0x2c }, { type: 'setPaletteEntry', palette: 0, index: 20, color: 0x63 });
  colour();
  commands.push({ type: 'setPriority', value: 1 + random(15) }, { type: 'setControl', value: 1 + random(15) });
  // a grid first, so that the fills further down have many separate areas to fill
  for (let gx = 39 + random(8); gx < 320; gx += 40 + random(30)) commands.push({ type: 'line', xFrom: gx, yFrom: 0, xTo: gx, yTo: 189 });
  for (let gy = 30 + random(8); gy < 190; gy += 35 + random(30)) commands.push({ type: 'line', xFrom: 0, yFrom: gy, xTo: 319, yTo: gy });
  let x = random(320), y = random(190);
  for (let i = 0; i < 260; i++) {
    const kind = random(100);
    if (kind < 8) {
      colour();
    } else if (kind < 12) {
      commands.push({ type: 'setPriority', value: 1 + random(15) });
    } else if (kind < 16) {
      commands.push({ type: 'setControl', value: 1 + random(15) });
    } else if (kind < 60) {
      // lines: short, medium and long steps, sometimes starting somewhere else
      if (random(4) === 0) { x = random(320); y = random(190); }
      const reach = [6, 6, 60, 300][random(4)];
      const xTo = Math.min(319, Math.max(0, x + random(2 * reach + 1) - reach));
      const yTo = Math.min(189, Math.max(0, y + random(2 * reach + 1) - reach));
      commands.push({ type: 'line', xFrom: x, yFrom: y, xTo, yTo });
      x = xTo; y = yTo;
    } else if (kind < (i < 120 ? 75 : 90)) {
      const size = random(8);
      commands.push({
        type: 'pattern',
        x: Math.min(317 - size, Math.max(0, random(320))),
        y: random(190),
        size,
        patternNR: patternNumbers[random(patternNumbers.length)],
        usePattern: random(2) === 1,
        rectangle: random(2) === 1,
      });
    } else {
      commands.push({ type: 'fill', x: random(320), y: random(190), candidate: true });
    }
  }
  // keep only the fills that start on an untouched pixel (the editor's renderer, following along, tells)
  const kept = [];
  for (const command of commands) {
    if (command.candidate) {
      const sofar = drawPic({ ...pic, commands: kept });
      const p = command.y * 320 + command.x;
      if (sofar.visual[p] !== 15 || sofar.priority[p] !== 0 || sofar.control[p] !== 0) continue;
      delete command.candidate;
    }
    kept.push(command);
  }
  pic.commands = kept;
  return pic;
}

test('pictures: random EGA pictures equal the editor\'s renderer pixel for pixel', () => {
  const { gfx, s } = makeGfx('sci0');
  const real = s.resMan.find;
  let data;
  s.resMan.find = (type, number) => (type === ResourceType.Pic && number === 4242 ? data : real(type, number));
  const seen = { line: 0, pattern: 0, fill: 0 };
  for (let seed = 1; seed <= 12; seed++) {
    const pic = randomPicture(s.version, seed);
    for (const command of pic.commands) if (command.type in seen) seen[command.type]++;
    data = writePic(pic, s.version);
    // (what is drawn is what the editor reads back from the bytes)
    const reread = readPic(data, s.version);
    drawPicture(gfx, 4242);
    assert.deepEqual(compareWithOracle(gfx, reread), { visual: 0, priority: 0, control: 0, first: null }, `random picture ${seed}`);
    assert.ok(new Set(gfx.screen._visualScreen).size > 8, `random picture ${seed} is colourful`);
    assert.ok(new Set(gfx.screen._priorityScreen).size > 2);
    assert.ok(new Set(gfx.screen._controlScreen).size > 2);
  }
  assert.ok(seen.line > 500 && seen.pattern > 300 && seen.fill > 30, JSON.stringify(seen));
  assert.deepEqual(s.warnings, []);
});

test('pictures: where the editor\'s renderer differs, GfxPicture does what the original interpreter did', () => {
  const { gfx, s } = makeGfx('sci0');
  const real = s.resMan.find;
  let data;
  s.resMan.find = (type, number) => (type === ResourceType.Pic && number === 4242 ? new Uint8Array(data) : real(type, number));
  // default palette entry 33 is the pair (1, 9): blue where x ^ y is odd
  data = [0xf0, 33, 0xf6, 0x00, 0, 5, 0x00, 9, 5, 0xff];
  drawPicture(gfx, 4242);
  assert.deepEqual([0, 1, 2, 3].map((x) => gfx.screen.getVisual(x, 15)), [1, 9, 1, 9]);
});

// Opt-in: the pictures of real SCI0 games against the editor's renderer (SCI_TEST_GAMES=<folder of games>).
// Because of the differences listed above not every picture can be equal; the test asserts that the
// great majority is, and that nothing fails to draw.
const extraGames = listExtraGameFolders();
test('pictures: SCI0 pictures of extra games mostly equal the editor\'s renderer', { skip: extraGames.length === 0 }, () => {
  let compared = 0, equal = 0;
  for (const folder of extraGames) {
    const game = new Game(readFolder(folder));
    if (game.version.PicFormat !== PicFormat.EGA || game.version.ViewFormat !== ViewFormat.EGA) continue;
    const { gfx, s } = makeGfx(game);
    for (const number of s.resMan.list(ResourceType.Pic)) {
      const data = s.resMan.find(ResourceType.Pic, number);
      let pic;
      try {
        pic = readPic(data, s.version);
        drawPic(pic);
      } catch {
        continue;
      }
      // Pictures with features the editor's SCI0 renderer does not model the same way are left out:
      // embedded cels and priority tables (SCI01 / SCI1 EGA)
      if (pic.commands.some((c) => c.type === 'drawBitmap' || c.type === 'setPriorityBars')) continue;
      // the two table differences are taken out of the comparison
      if (pic.commands.some((c) => (c.type === 'setVisual' && c.index === 33)
        || (c.type === 'pattern' && c.usePattern && [11, 15, 116, 117].includes(c.patternNR)))) continue;
      drawPicture(gfx, number);
      const counts = compareWithOracle(gfx, pic);
      compared++;
      if (counts.first === null) equal++;
    }
  }
  assert.ok(compared > 0);
  assert.ok(equal / compared > 0.85, `${equal} of ${compared} pictures are equal`);
});

// =====================================================================================================
// Collision tests
// =====================================================================================================

test('compare: OnControl reads the control or the priority screen inside the picture window', () => {
  const { gfx } = makeGfx('sci0');
  const screen = gfx.screen;
  const compare = gfx.compare;
  // picture coordinates 20..29 x 30..39 have control 3, the pixel at 50,60 control 9 and priority 5
  for (let y = 30; y < 40; y++) for (let x = 20; x < 30; x++) screen.putPixel(x, y + 10, GFX_SCREEN_MASK_CONTROL, 0, 0, 3);
  screen.putPixel(50, 70, GFX_SCREEN_MASK_CONTROL | GFX_SCREEN_MASK_PRIORITY, 0, 5, 9);

  assert.equal(compare.kernelOnControl(GFX_SCREEN_MASK_CONTROL, rect(25, 35, 26, 36)), 1 << 3);
  assert.equal(compare.kernelOnControl(GFX_SCREEN_MASK_CONTROL, rect(0, 0, 1, 1)), 1);
  assert.equal(compare.kernelOnControl(GFX_SCREEN_MASK_CONTROL, rect(19, 29, 21, 31)), (1 << 3) | 1);
  assert.equal(compare.kernelOnControl(GFX_SCREEN_MASK_CONTROL, rect(0, 0, 320, 190)), (1 << 9) | (1 << 3) | 1);
  assert.equal(compare.kernelOnControl(GFX_SCREEN_MASK_PRIORITY, rect(50, 60, 51, 61)), 1 << 5);
  assert.equal(compare.kernelOnControl(GFX_SCREEN_MASK_VISUAL, rect(50, 60, 51, 61)), 1 << 9, 'anything but priority means control');
  assert.equal(compare.kernelOnControl(GFX_SCREEN_MASK_CONTROL, rect(25, 35, 25, 36)), 0, 'an empty rectangle');
  assert.equal(compare.kernelOnControl(GFX_SCREEN_MASK_CONTROL, rect(400, 300, 410, 310)), 0, 'outside the picture');
  assert.equal(compare.kernelOnControl(GFX_SCREEN_MASK_CONTROL, rect(-10, -10, 21, 31)), (1 << 3) | 1, 'clipped to the picture');

  // the kernel function: 2 or 4 arguments mean the control screen, a leading argument selects the screen
  const { s } = { s: gfx.s };
  assert.equal(callKernel(s, 'OnControl', [25, 35]), 1 << 3);
  assert.equal(callKernel(s, 'OnControl', [19, 29, 21, 31]), (1 << 3) | 1);
  assert.equal(callKernel(s, 'OnControl', [GFX_SCREEN_MASK_PRIORITY, 50, 60]), 1 << 5);
  assert.equal(callKernel(s, 'OnControl', [GFX_SCREEN_MASK_CONTROL, 49, 59, 51, 61]), (1 << 9) | 1);
  assert.equal(callKernel(s, 'OnControl', [0xfff6, 0xfff6, 21, 31]), (1 << 3) | 1, 'negative coordinates');
});

test('compare: CanBeHere checks illegal control colours, then the other actors', () => {
  const { gfx, s } = makeGfx('sci0');
  const screen = gfx.screen;
  const compare = gfx.compare;
  for (let y = 100; y < 110; y++) for (let x = 100; x < 120; x++) screen.putPixel(x, y + 10, GFX_SCREEN_MASK_CONTROL, 0, 0, 2);

  const actor = (brLeft, brTop, brRight, brBottom, more = {}) => s.newObject({
    brLeft, brTop, brRight, brBottom, signal: 0, illegalBits: 0x8004, ...more,
  });
  const ego = actor(90, 95, 105, 105);
  const far = actor(200, 100, 210, 110);
  const cast = s.newList([ego, far]);

  // on control colour 2, which is illegal
  assert.equal(compare.kernelCanBeHere(ego, cast), 1 << 2);
  assert.equal(callKernel(s, 'CanBeHere', [ego, cast]), 0);
  assert.equal(callKernel(s, 'CantBeHere', [ego, cast]), 1 << 2);
  // legal for an actor that does not mind colour 2
  s.objects.get(ego).illegalBits = 0x8000;
  assert.equal(compare.kernelCanBeHere(ego, cast), 0);
  assert.equal(callKernel(s, 'CanBeHere', [ego, cast]), 1);
  assert.equal(callKernel(s, 'CantBeHere', [ego, cast]), 0);
  assert.equal(callKernel(s, 'CanBeHere', [ego]), 1, 'without a cast only the control screen counts');

  // another actor in the way: its address is the answer
  const near = actor(104, 104, 130, 120);
  const cast2 = s.newList([ego, far, near]);
  assert.equal(compare.kernelCanBeHere(ego, cast2), near);
  assert.equal(callKernel(s, 'CanBeHere', [ego, cast2]), 0);
  // rectangles that only touch do not collide
  Object.assign(s.objects.get(near), { brLeft: 105, brTop: 95 });
  assert.equal(compare.kernelCanBeHere(ego, cast2), 0);
  Object.assign(s.objects.get(near), { brLeft: 104, brTop: 105 });
  assert.equal(compare.kernelCanBeHere(ego, cast2), 0);
  Object.assign(s.objects.get(near), { brLeft: 104, brTop: 104 });
  assert.equal(compare.kernelCanBeHere(ego, cast2), near);

  // actors that are ignored, removed or not updating are not obstacles
  for (const signal of [kSignalIgnoreActor, kSignalRemoveView, kSignalNoUpdate]) {
    s.objects.get(near).signal = signal;
    assert.equal(compare.kernelCanBeHere(ego, cast2), 0);
  }
  s.objects.get(near).signal = kSignalHidden | kSignalStopUpdate;
  assert.equal(compare.kernelCanBeHere(ego, cast2), near);
  // and an actor that ignores others (or is being removed) never bumps into anything
  for (const signal of [kSignalIgnoreActor, kSignalRemoveView]) {
    s.objects.get(ego).signal = signal;
    assert.equal(compare.kernelCanBeHere(ego, cast2), 0);
  }
  s.objects.get(ego).signal = kSignalNoUpdate;
  assert.equal(compare.kernelCanBeHere(ego, cast2), near);

  // an upside-down rectangle "can be here" (with a warning)
  const broken = actor(50, 50, 40, 60);
  assert.equal(compare.kernelCanBeHere(broken, cast2), 0);
  assert.match(s.warnings.at(-1), /invalid rect/);
  // negative coordinates are signed
  const left = actor(0xfff0, 100, 5, 105);
  assert.equal(compare.kernelCanBeHere(left, s.newList([left, actor(0xfff8, 101, 0xfffc, 103)])) !== 0, true);
});

test('compare: nsRect, brRect and IsItSkip', () => {
  const { gfx, s } = makeGfx('sci0');
  const compare = gfx.compare;
  const { number, loopNo, celNo, view, info, bitmap } = findCel(gfx, s);
  const object = s.newObject({
    view: number, loop: loopNo, cel: celNo, x: 100, y: 120, z: 0, yStep: 2, signal: 0,
    nsLeft: 0, nsTop: 0, nsRight: 0, nsBottom: 0, brLeft: 0, brTop: 0, brRight: 0, brBottom: 0,
  });
  const expected = new Rect();
  view.getCelRect(loopNo, celNo, 100, 120, 0, expected);

  callKernel(s, 'SetNowSeen', [object]);
  assert.deepEqual(compare.getNSRect(object), expected);
  assert.equal(s.prop(object, 'nsBottom'), 120 + info.displaceY + 1);

  callKernel(s, 'BaseSetter', [object]);
  assert.equal(s.prop(object, 'brLeft'), expected.left);
  assert.equal(s.prop(object, 'brRight'), expected.right);
  assert.equal(s.prop(object, 'brBottom'), 121);
  assert.equal(s.prop(object, 'brTop'), 119);

  // z lifts the nsRect; a position left of the screen gives negative (two's complement) values
  Object.assign(s.objects.get(object), { z: 30, x: 0xfff0 });
  compare.kernelSetNowSeen(object);
  assert.equal(s.sprop(object, 'nsBottom'), 120 + info.displaceY - 30 + 1);
  assert.equal(s.sprop(object, 'nsLeft'), -16 + info.displaceX - (info.width >> 1));
  // an object without these properties is left alone
  const bare = s.newObject({ view: number, x: 1, y: 1 });
  compare.kernelSetNowSeen(bare);
  compare.kernelBaseSetter(bare);
  assert.deepEqual(Object.keys(s.objects.get(bare)), ['view', 'x', 'y']);

  // IsItSkip(view loop cel y x)
  const transparent = bitmap.indexOf(info.clearKey);
  const opaque = bitmap.findIndex((p) => p !== info.clearKey);
  const at = (index) => [Math.floor(index / info.width), index % info.width];
  assert.equal(callKernel(s, 'IsItSkip', [number, loopNo, celNo, ...at(transparent)]), 1);
  assert.equal(callKernel(s, 'IsItSkip', [number, loopNo, celNo, ...at(opaque)]), 0);
  // positions outside the cel are clipped to it
  const corner = bitmap[bitmap.length - 1] === info.clearKey ? 1 : 0;
  assert.equal(callKernel(s, 'IsItSkip', [number, loopNo, celNo, 1000, 1000]), corner);
  assert.equal(callKernel(s, 'IsItSkip', [number, loopNo, celNo, 0xffff, 0xfff0]), bitmap[0] === info.clearKey ? 1 : 0, 'negative positions');
});

test('compare: SCI1.1 takes the brRect of a scaled actor from its nsRect', () => {
  const { gfx, s } = makeGfx('sci11');
  const object = s.newObject({
    view: 0, loop: 0, cel: 0, x: 100, y: 120, z: 0, yStep: 3, signal: 0, scaleSignal: kScaleSignalDoScaling,
    nsLeft: 80, nsTop: 60, nsRight: 95, nsBottom: 121, brLeft: 0, brTop: 0, brRight: 0, brBottom: 0,
  });
  gfx.compare.kernelBaseSetter(object);
  assert.deepEqual(['brLeft', 'brTop', 'brRight', 'brBottom'].map((n) => s.prop(object, n)), [80, 118, 95, 121]);
  s.objects.get(object).scaleSignal = 0;
  gfx.compare.kernelBaseSetter(object);
  const r = new Rect();
  gfx.cache.getView(0).getCelRect(0, 0, 100, 120, 0, r);
  assert.deepEqual(['brLeft', 'brTop', 'brRight', 'brBottom'].map((n) => s.prop(object, n)), [r.left, 118, r.right, 121]);
});

// =====================================================================================================
// Animate
// =====================================================================================================

function castMember(s, properties = {}) {
  return s.newObject({
    view: 0, loop: 0, cel: 0, x: 100, y: 100, z: 0, priority: 0, signal: 0, palette: 0, underBits: 0,
    nsLeft: 0, nsTop: 0, nsRight: 0, nsBottom: 0, lsLeft: 0, lsTop: 0, lsRight: 0, lsBottom: 0,
    doit: 0, delete: 0, ...properties,
  });
}

test('animate: a normal actor is saved, drawn, shown and restored on every cycle', () => {
  const { gfx, s } = makeGfx('sci0');
  const paint16 = gfx.paint16;
  const actor = castMember(s, { x: 100, y: 100 });
  const cast = s.newList([actor]);
  const view = gfx.cache.getView(0);
  const celRect = new Rect();
  view.getCelRect(0, 0, 100, 100, 0, celRect);

  const { invokes, delays } = run(s, gfx.animate.kernelAnimate(cast, true));
  assert.deepEqual(invokes.map((i) => [i.obj, i.selector, i.args]), [[actor, s.sel.doit, []]]);
  assert.deepEqual(delays, []);
  assert.deepEqual(paint16.names(), ['bitsSave', 'drawCel', 'bitsShow', 'bitsShow', 'bitsRestore']);
  const [, handle, savedRect, mask] = paint16.of('bitsSave')[0];
  assert.deepEqual(savedRect, celRect);
  assert.equal(mask, GFX_SCREEN_MASK_ALL);
  const drawn = paint16.of('drawCel')[0];
  assert.deepEqual(drawn.slice(1, 5), [0, 0, 0, celRect]);
  assert.equal(drawn[5], gfx.ports.kernelCoordinateToPriority(100), 'priority comes from y');
  // nothing was shown before (lsRect empty): the old rectangle, then the new one
  assert.deepEqual(paint16.of('bitsShow').map((e) => e[1]), [rect(0, 0, 0, 0), celRect]);
  assert.deepEqual(paint16.of('bitsRestore')[0], ['bitsRestore', handle]);
  assert.equal(s.prop(actor, 'underBits'), 0);
  assert.equal(s.prop(actor, 'priority'), gfx.ports.kernelCoordinateToPriority(100));
  assert.deepEqual(gfx.compare.getNSRect(actor), celRect);
  assert.deepEqual(['lsLeft', 'lsTop', 'lsRight', 'lsBottom'].map((n) => s.prop(actor, n)), [celRect.left, celRect.top, celRect.right, celRect.bottom]);
  assert.equal(s.prop(actor, 'signal'), 0);
  assert.equal(s.throttleTrigger, true);
  assert.equal(gfx.ports.getPort(), gfx.ports._picWind);
  assert.deepEqual(gfx.ports.calls.filter((c) => c[0].endsWith('Update')), [], 'no full update');

  // moved a little: old and new rectangle overlap and are shown as one
  paint16.log.length = 0;
  s.objects.get(actor).x = 104;
  run(s, gfx.animate.kernelAnimate(cast, false));
  const moved = celRect.clone();
  moved.translate(4, 0);
  const union = celRect.clone();
  union.extend(moved);
  assert.deepEqual(paint16.of('bitsShow').map((e) => e[1]), [union]);

  // moved far away: both are shown
  paint16.log.length = 0;
  s.objects.get(actor).x = 250;
  run(s, gfx.animate.kernelAnimate(cast, false));
  const farRect = celRect.clone();
  farRect.translate(150, 0);
  assert.deepEqual(paint16.of('bitsShow').map((e) => e[1]), [moved, farRect]);
});

test('animate: the cast is drawn in the order of y, then z, then the cast; doit sees frozen actors skipped', () => {
  const { gfx, s } = makeGfx('sci0');
  const a = castMember(s, { y: 150 });
  const b = castMember(s, { y: 50, signal: kSignalFrozen });
  const c = castMember(s, { y: 150, z: 0 });
  const d = castMember(s, { y: 150, z: 0xfff6 }); // z = -10
  const e = castMember(s, { y: 100, priority: 3, signal: kSignalFixedPriority });
  const cast = s.newList([a, b, c, d, e]);
  const { invokes } = run(s, gfx.animate.kernelAnimate(cast, true));
  assert.deepEqual(invokes.map((i) => i.obj), [a, c, d, e]);
  const order = gfx.paint16.of('drawCel').map((entry) => entry[4].bottom + entry[5] * 1000);
  const expectedObjects = [b, e, d, a, c];
  const view = gfx.cache.getView(0);
  const expected = expectedObjects.map((obj) => {
    const r = new Rect();
    view.getCelRect(0, 0, 100, s.sprop(obj, 'y'), s.sprop(obj, 'z'), r);
    return r.bottom + s.prop(obj, 'priority') * 1000;
  });
  assert.deepEqual(order, expected);
  assert.equal(s.prop(e, 'priority'), 3, 'a fixed priority stays');
  assert.equal(gfx.paint16.of('drawCel')[1][5], 3);
  // backgrounds are restored in reverse order
  assert.deepEqual(gfx.paint16.of('bitsRestore').map((x) => x[1]), gfx.paint16.of('bitsSave').map((x) => x[1]).reverse());
});

test('animate: invalid loop and cel numbers are fixed the way the original did', () => {
  const { gfx, s } = makeGfx('sci0');
  const view = gfx.cache.getView(0);
  const tooHigh = castMember(s, { loop: 99, cel: 99 });
  const negative = castMember(s, { loop: 0xffff, cel: 0xfff0 });
  run(s, gfx.animate.kernelAnimate(s.newList([tooHigh, negative]), false));
  assert.equal(s.prop(tooHigh, 'loop'), 0, 'too high: reset to 0, and written back');
  assert.equal(s.prop(tooHigh, 'cel'), 0);
  assert.equal(s.prop(negative, 'loop'), 0xffff, 'negative: the last one is used, the property stays');
  assert.equal(s.prop(negative, 'cel'), 0xfff0);
  const drawn = gfx.paint16.of('drawCel');
  assert.deepEqual(drawn[0].slice(2, 4), [0, 0]);
  const lastLoop = view.getLoopCount() - 1;
  assert.deepEqual(drawn[1].slice(2, 4), [lastLoop, view.getCelCount(lastLoop) - 1]);
});

test('animate: stopUpdate turns an actor into part of the background; forceUpdate redraws it', () => {
  const { gfx, s } = makeGfx('sci0');
  const paint16 = gfx.paint16;
  const actor = castMember(s);
  const walker = castMember(s, { x: 200 });
  const cast = s.newList([actor, walker]);
  const cycle = () => {
    paint16.log.length = 0;
    gfx.ports.calls.length = 0;
    run(s, gfx.animate.kernelAnimate(cast, false));
    return paint16.log.filter((entry) => entry[0] !== 'bitsShow').map((entry) => entry[0]).join(' ');
  };
  cycle();

  // 1. the script asks to stop updating: this cycle the actor becomes "no update" and is drawn for good,
  //    with its feet on the control screen (colour 15), after the background of both was put back
  s.objects.get(actor).signal = kSignalStopUpdate;
  assert.equal(cycle(), 'bitsSave drawCel fillRect bitsSave drawCel bitsRestore');
  assert.equal(s.prop(actor, 'signal'), kSignalNoUpdate);
  const stoppedBits = s.prop(actor, 'underBits');
  assert.notEqual(stoppedBits, 0, 'the background under a stopped actor is kept');
  const fill = paint16.of('fillRect')[0];
  assert.deepEqual(fill.slice(2), [GFX_SCREEN_MASK_CONTROL, 0, 0, 15]);
  const ns = gfx.compare.getNSRect(actor);
  const priorityY = gfx.ports.kernelPriorityToCoordinate(s.prop(actor, 'priority'));
  assert.deepEqual(fill[1], rect(ns.left, Math.min(Math.max(priorityY - 1, ns.top), ns.bottom - 1), ns.right, ns.bottom));
  assert.deepEqual(gfx.ports.calls, [], 'SCI0 has no beginUpdate / endUpdate');

  // 2. from now on it is left alone
  assert.equal(cycle(), 'bitsSave drawCel bitsRestore');
  assert.equal(s.prop(actor, 'signal'), kSignalNoUpdate);
  assert.equal(s.prop(actor, 'underBits'), stoppedBits);
  assert.equal(paint16.of('bitsShow').length, 1, 'only the walking actor is shown');

  // 3. forceUpdate: one full update, the stopped actor is erased and drawn again, and stays stopped
  s.objects.get(actor).signal = kSignalNoUpdate | kSignalForceUpdate;
  assert.equal(cycle(), 'bitsRestore bitsSave drawCel fillRect bitsSave drawCel bitsRestore');
  assert.deepEqual(paint16.log.find((entry) => entry[0] === 'bitsRestore'), ['bitsRestore', stoppedBits]);
  assert.equal(s.prop(actor, 'signal'), kSignalNoUpdate);
  assert.notEqual(s.prop(actor, 'underBits'), stoppedBits);

  // 4. startUpd (the view was updated): it joins the animated actors again
  s.objects.get(actor).signal = kSignalNoUpdate | kSignalViewUpdated;
  assert.equal(cycle(), 'bitsRestore bitsSave drawCel bitsSave drawCel bitsRestore bitsRestore');
  assert.equal(s.prop(actor, 'signal'), 0);
  assert.equal(s.prop(actor, 'underBits'), 0);

  // an actor that ignores other actors leaves the control screen alone and saves no control pixels
  s.objects.get(actor).signal = kSignalStopUpdate | kSignalIgnoreActor;
  cycle();
  assert.equal(paint16.of('fillRect').length, 0);
  assert.equal(paint16.of('bitsSave').find((entry) => entry[1] === s.prop(actor, 'underBits'))[3], GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_PRIORITY);
});

test('animate: hidden actors, always-update actors and disposal', () => {
  const { gfx, s } = makeGfx('sci0');
  const paint16 = gfx.paint16;
  const actor = castMember(s);
  const cast = s.newList([actor]);
  const cycle = (onInvoke) => {
    paint16.log.length = 0;
    const result = run(s, gfx.animate.kernelAnimate(cast, false), onInvoke);
    return { names: paint16.names().join(' '), ...result };
  };
  cycle();

  // hide: not drawn; its old place is shown once (erasing it on screen), then it is marked removed
  s.objects.get(actor).signal = kSignalHidden;
  assert.equal(cycle().names, 'bitsShow');
  assert.equal(s.prop(actor, 'signal'), kSignalHidden | kSignalRemoveView);
  assert.equal(cycle().names, '');
  // show again
  s.objects.get(actor).signal = kSignalRemoveView;
  assert.equal(cycle().names, 'bitsSave drawCel bitsShow bitsRestore');
  assert.equal(s.prop(actor, 'signal'), 0);

  // a hidden actor that had stopped updating: the full update frees its background and marks it removed
  s.objects.get(actor).signal = kSignalNoUpdate | kSignalHidden;
  s.objects.get(actor).underBits = 0x99;
  assert.equal(cycle().names, 'bitsRestore bitsShow');
  assert.equal(s.prop(actor, 'signal'), kSignalNoUpdate | kSignalHidden | kSignalRemoveView);
  assert.equal(s.prop(actor, 'underBits'), 0);
  assert.equal(cycle().names, '', 'a removed, hidden, stopped actor costs nothing');
  // while a new picture is waiting (picNotValid 1) saved backgrounds are thrown away, not restored
  s.objects.get(actor).signal = kSignalNoUpdate | kSignalForceUpdate;
  s.objects.get(actor).underBits = 0x98;
  gfx.screen._picNotValid = 1;
  gfx.transitions.setup(100, false);
  const shown = cycle();
  assert.ok(shown.names.startsWith('bitsFree bitsSave drawCel fillRect'));
  assert.equal(gfx.screen._picNotValid, 0, 'the picture was shown');
  assert.deepEqual(gfx.cursor.log, ['hide', 'show']);

  // alwaysUpdate: drawn in every full update without saving a background (the restore at the end of the
  // cycle is for whatever handle underBits still holds)
  s.objects.get(actor).signal = kSignalAlwaysUpdate;
  assert.equal(cycle().names, 'drawCel fillRect bitsShow bitsRestore');
  assert.equal(s.prop(actor, 'signal'), kSignalAlwaysUpdate);

  // disposeMe: the delete method is called after the last cycle
  s.objects.get(actor).signal = kSignalDisposeMe;
  const disposed = cycle();
  assert.deepEqual(disposed.invokes.map((i) => [i.obj, i.selector, i.args]), [[actor, s.sel.delete, []]]);
  assert.equal(disposed.names, 'bitsSave drawCel bitsShow bitsRestore');

  // signals changed by a delete method of another actor are not overwritten (the SQ1 case)
  const other = castMember(s, { x: 250, signal: kSignalDisposeMe });
  const cast2 = s.newList([actor, other]);
  s.objects.get(actor).signal = 0;
  run(s, gfx.animate.kernelAnimate(cast2, false), (request) => {
    if (request.obj === other) s.objects.get(actor).signal = 0x0800;
  });
  assert.equal(s.prop(actor, 'signal'), 0x0800);
});

test('animate: SCI1 brackets a full update with beginUpdate / endUpdate; doit can end the cycle early', () => {
  const { gfx, s } = makeGfx('sci0', { sciVersion: SciVersion.V1_EGA_ONLY });
  const actor = castMember(s, { signal: kSignalStopUpdate });
  const second = castMember(s, { x: 200 });
  const cast = s.newList([actor, second]);
  gfx.ports.calls.length = 0;
  run(s, gfx.animate.kernelAnimate(cast, false));
  assert.deepEqual(gfx.ports.calls, [['beginUpdate', 2], ['endUpdate', 2]]);
  assert.equal(gfx.animate.isFastCastEnabled(), false);

  // SCI1.1 has "fast cast": when global 84 is set, kAnimate stops right after noticing it
  const eleven = makeGfx('sci11');
  const a = castMember(eleven.s, { scaleSignal: 0, scaleX: 128, scaleY: 128, maxScale: 128 });
  const b = castMember(eleven.s, { scaleSignal: 0, scaleX: 128, scaleY: 128, maxScale: 128, x: 200 });
  const list = eleven.s.newList([a, b]);
  assert.equal(eleven.gfx.animate.isFastCastEnabled(), true);
  const { invokes } = run(eleven.s, eleven.gfx.animate.kernelAnimate(list, true), (request) => {
    if (request.obj === a) eleven.s.globals.set(84, 0x1234);
  });
  assert.deepEqual(invokes.map((i) => i.obj), [a]);
  assert.deepEqual(eleven.gfx.paint16.log, [], 'nothing is drawn in that cycle');
  eleven.s.globals.set(84, 0);
  run(eleven.s, eleven.gfx.animate.kernelAnimate(list, true));
  assert.equal(eleven.gfx.paint16.of('drawCel').length, 2);

  // a node that is taken out of the cast by a doit method ends the walk through the list
  const three = makeGfx('sci0');
  const members = [castMember(three.s), castMember(three.s, { x: 150 }), castMember(three.s, { x: 200 })];
  const castList = three.s.newList(members);
  const walked = run(three.s, three.gfx.animate.kernelAnimate(castList, true), (request) => {
    if (request.obj === members[0] && request.selector === three.s.sel.doit) {
      // unlink the first node the way kDeleteKey does: its successor is gone
      const first = three.s.heap.r16(castList);
      const next = three.s.heap.r16(first + 2);
      three.s.heap.w16(castList, next);
      three.s.heap.w16(first + 2, 0);
    }
  });
  assert.deepEqual(walked.invokes.map((i) => i.obj), [members[0]]);
  assert.equal(three.gfx.paint16.of('drawCel').length, 2, 'the cast is read again after the doit calls');
});

test('animate: fast cast detection looks for "ldi 0, sag 84" in the Game class script', () => {
  const { gfx, s } = makeGfx('sci0', { sciVersion: SciVersion.V1_LATE });
  const real = s.resMan.find;
  let script = new Uint8Array([1, 2, 3, 0x35, 0x00, 0xa1, 84, 9]);
  s.resMan.find = (type, number) => (type === ResourceType.Script && number === 994 ? script : real(type, number));
  assert.equal(gfx.animate.detectFastCast(), true);
  script = new Uint8Array([1, 2, 3, 0x35, 0x00, 0xa1, 85, 9]);
  assert.equal(gfx.animate.detectFastCast(), false);
  // the engine can hand over the right script itself
  s.getGameSuperClassScript = () => new Uint8Array([0x35, 0x00, 0xa1, 84]);
  assert.equal(gfx.animate.detectFastCast(), true);
  assert.equal(gfx.animate.isFastCastEnabled(), true);
});

test('animate: kAnimate without a cast shows a waiting picture; with one, after drawing the cast', () => {
  const { gfx, s } = makeGfx('sci0');
  const screen = gfx.screen;
  drawPicture(gfx, 1);
  screen._picNotValid = 1;
  gfx.transitions.setup(100, false); // "none"
  assert.ok(screen.displayScreen.every((p) => p === 0), 'nothing is on the monitor yet');
  run(s, gfx.animate.kernelAnimate(0, false));
  assert.equal(screen._picNotValid, 0);
  assert.deepEqual(screen.displayScreen.subarray(3200), screen._visualScreen.subarray(3200));
  assert.ok(screen.displayScreen.subarray(0, 3200).every((p) => p === 0), 'only the picture window is shown');
  assert.equal(gfx.cursor.visible, true);
  assert.deepEqual(gfx.cursor.log, ['hide', 'show']);
  assert.deepEqual(gfx.paint16.log, []);

  // with a cast: the actor is on the picture when it is shown
  const actor = castMember(s, { x: 160, y: 120 });
  screen._picNotValid = 1;
  screen.displayScreen.fill(0);
  gfx.cursor.visible = false;
  gfx.cursor.log.length = 0;
  run(s, gfx.animate.kernelAnimate(s.newList([actor]), false));
  assert.deepEqual(gfx.cursor.log, [], 'a hidden cursor stays hidden');
  const ns = gfx.compare.getNSRect(actor);
  const { view, bitmap, info } = { view: gfx.cache.getView(0), bitmap: gfx.cache.getView(0).getBitmap(0, 0), info: gfx.cache.getView(0).getCelInfo(0, 0) };
  assert.ok(view);
  let onScreen = 0;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const pixel = bitmap[y * info.width + x];
      if (pixel !== info.clearKey && screen.displayScreen[(ns.top + 10 + y) * 320 + ns.left + x] === pixel) onScreen++;
    }
  }
  assert.ok(onScreen > 0);
});

test('animate: SCI1.1 scaling - explicit and global', () => {
  const { gfx, s } = makeGfx('sci11');
  const view = gfx.cache.getView(0);
  const info = view.getCelInfo(0, 0);
  const room = s.newObject({ vanishingY: 0xffe2 }); // -30
  s.globals.set(2, room);
  const actor = castMember(s, { x: 160, y: 100, scaleSignal: kScaleSignalDoScaling, scaleX: 64, scaleY: 64, maxScale: 128 });
  const cast = s.newList([actor]);
  run(s, gfx.animate.kernelAnimate(cast, false));
  const scaled = new Rect();
  view.getCelScaledRect(0, 0, 160, 100, 0, 64, 64, scaled);
  assert.deepEqual(gfx.compare.getNSRect(actor), scaled);
  const drawn = gfx.paint16.of('drawCel')[0];
  assert.deepEqual(drawn.slice(4, 5), [scaled]);
  assert.deepEqual(drawn.slice(7, 10), [64, 64, kScaleSignalDoScaling]);

  // global scaling: the size follows y between the vanishing point and the bottom of the picture
  Object.assign(s.objects.get(actor), { scaleSignal: 3, maxScale: 100 });
  gfx.paint16.log.length = 0;
  run(s, gfx.animate.kernelAnimate(cast, false));
  const maxCelHeight = (100 * info.height) >> 7;
  const expectedScale = Math.trunc(Math.trunc(maxCelHeight * (100 + 30) / (190 + 30)) * 128 / info.height);
  assert.equal(s.prop(actor, 'scaleX'), expectedScale);
  assert.equal(s.prop(actor, 'scaleY'), expectedScale);
  assert.deepEqual(gfx.paint16.of('drawCel')[0].slice(7, 9), [expectedScale, expectedScale]);

  // a hidden scaled actor keeps its nsRect
  Object.assign(s.objects.get(actor), { scaleSignal: 1, scaleX: 32, scaleY: 32, signal: kSignalHidden });
  const before = gfx.compare.getNSRect(actor);
  run(s, gfx.animate.kernelAnimate(cast, false));
  assert.deepEqual(gfx.compare.getNSRect(actor), before);
});

test('animate: AddToPic draws views into the picture and asks for it to be shown again', () => {
  const { gfx, s } = makeGfx('sci0');
  const paint16 = gfx.paint16;
  const view = gfx.cache.getView(0);
  const a = castMember(s, { x: 50, y: 150, priority: 0xffff, signal: 0 });
  const b = castMember(s, { x: 150, y: 60, priority: 7, signal: kSignalIgnoreActor });
  gfx.ports.setPort(gfx.ports._wmgrPort);
  assert.equal(callKernel(s, 'AddToPic', [0]), undefined);
  assert.equal(gfx.screen._picNotValid, 0);
  callKernel(s, 'AddToPic', [s.newList([a, b])]);
  assert.equal(gfx.screen._picNotValid, 1, 'SCI0 - SCI1 early: 1');
  assert.equal(gfx.ports.getPort(), gfx.ports._picWind, 'the picture window stays the current port');
  assert.deepEqual(paint16.names(), ['drawCel', 'drawCel', 'fillRect']);
  // sorted by y: b first, with its own priority and no control rectangle
  assert.equal(paint16.of('drawCel')[0][5], 7);
  assert.equal(paint16.of('drawCel')[1][5], gfx.ports.kernelCoordinateToPriority(150));
  const ra = new Rect();
  view.getCelRect(0, 0, 50, 150, 0, ra);
  const top = Math.min(Math.max(gfx.ports.kernelPriorityToCoordinate(gfx.ports.kernelCoordinateToPriority(150)) - 1, ra.top), ra.bottom - 1);
  assert.deepEqual(paint16.of('fillRect')[0].slice(1), [rect(ra.left, top, ra.right, ra.bottom), GFX_SCREEN_MASK_CONTROL, 0, 0, 15]);

  // the seven argument form
  paint16.log.length = 0;
  gfx.screen._picNotValid = 0;
  callKernel(s, 'AddToPic', [0, 0, 0, 80, 90, 0xffff, 0xffff]);
  assert.deepEqual(paint16.names(), ['drawCel'], 'control -1: no control rectangle');
  assert.equal(paint16.of('drawCel')[0][5], gfx.ports.kernelCoordinateToPriority(90));
  paint16.log.length = 0;
  callKernel(s, 'AddToPic', [0, 0, 0, 80, 90, 5, 9]);
  assert.equal(paint16.of('drawCel')[0][5], 5);
  assert.deepEqual(paint16.of('fillRect')[0].slice(2), [GFX_SCREEN_MASK_CONTROL, 0, 0, 9]);
  assert.throws(() => callKernel(s, 'AddToPic', [1, 2, 3]), /unsupported parameter count/);

  const late = makeGfx('sci0', { sciVersion: SciVersion.V1_LATE });
  callKernel(late.s, 'AddToPic', [0, 0, 0, 80, 90, 5, 9]);
  assert.equal(late.gfx.screen._picNotValid, 2, 'later interpreters: 2');
});

test('animate: reAnimate shows a rectangle with the last cast on top and puts the background back', () => {
  const { gfx, s } = makeGfx('sci0');
  const paint16 = gfx.paint16;
  const stopped = castMember(s, { signal: kSignalNoUpdate, x: 60 });
  const a = castMember(s, { x: 100 });
  const b = castMember(s, { x: 200 });
  const area = rect(0, 0, 320, 190);
  gfx.animate.reAnimate(area);
  assert.deepEqual(paint16.log, [['bitsShow', area]]);
  run(s, gfx.animate.kernelAnimate(s.newList([stopped, a, b]), false));
  paint16.log.length = 0;
  gfx.animate.reAnimate(area);
  assert.deepEqual(paint16.names(), ['bitsSave', 'drawCel', 'bitsSave', 'drawCel', 'bitsShow', 'bitsRestore', 'bitsRestore']);
  const saves = paint16.of('bitsSave');
  assert.ok(saves.every((entry) => entry[3] === (GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_PRIORITY)));
  assert.deepEqual(paint16.of('bitsRestore').map((entry) => entry[1]), [saves[1][1], saves[0][1]]);

  // survives a saved game
  const state = structuredClone(gfx.animate.saveState());
  gfx.animate.disposeLastCast();
  gfx.animate.loadState(state);
  paint16.log.length = 0;
  gfx.animate.reAnimate(area);
  assert.equal(paint16.of('drawCel').length, 2);
  assert.deepEqual(paint16.of('drawCel')[0][4], saves[0][2]);
});

// =====================================================================================================
// Transitions
// =====================================================================================================

/** Runs a transition on a freshly drawn "new picture" over an "old" one already on the monitor. */
function showWith(which, number, blackout, options = {}) {
  const { gfx, s } = makeGfx(which, options);
  const screen = gfx.screen;
  // the old picture: a pattern on the monitor (and nowhere else)
  for (let i = 0; i < 64000; i++) screen.displayScreen[i] = 1 + (i % 7);
  // the new one: another pattern on the visual / display screens
  for (let y = 0; y < 200; y++) {
    for (let x = 0; x < 320; x++) {
      const color = 8 + ((x >> 3) + (y >> 3)) % 8;
      screen._visualScreen[y * 320 + x] = color;
      screen._displayScreen[y * 320 + x] = color;
    }
  }
  screen._picNotValid = 1;
  screen.dirty = false;
  const picRect = rect(0, 10, 320, 200);
  gfx.transitions.setup(number, blackout);
  const start = s.millis;
  const { delays } = run(s, gfx.transitions.doit(picRect));
  return { gfx, s, screen, delays, duration: s.millis - start };
}

function assertShown(screen, label) {
  for (let i = 3200; i < 64000; i++) {
    if (screen.displayScreen[i] !== screen._visualScreen[i]) assert.fail(`${label}: pixel ${i % 320},${Math.floor(i / 320)} is not the new picture`);
  }
  for (let i = 0; i < 3200; i++) {
    if (screen.displayScreen[i] !== 1 + (i % 7)) assert.fail(`${label}: the area above the picture window changed`);
  }
  assert.equal(screen._picNotValid, 0, label);
  assert.equal(screen.dirty, true, label);
  assert.equal(screen._backupScreen, null, label);
}

test('transitions: every SCI0 / SCI1 show style ends with the new picture on screen', () => {
  // [old id, expected duration in ms]
  const styles = [
    [0, 160 * 3], // vertical roll from centre
    [1, 95 * 4], // horizontal roll from centre
    [2, 320], [3, 320], // straight from right / left: 2 ms every second column
    [4, 190 * 4], [5, 190 * 4], // straight from bottom / top
    [6, 95 * 4], // diagonal roll to centre
    [7, 96 * 4], // diagonal roll from centre
    [8, 125 * 5], // blocks: 1000 blocks, a frame every 8
    [9, 160 * 3], [10, 95 * 4], // rolls to centre
    [18, 63 * 9], // pixelation: 63999 pixels, a frame every 1024
    [40, 160 * 5], [41, 160 * 5], // scroll right / left
    [42, 190 * 5], [43, 190 * 5], // scroll up / down
    [100, 0],
  ];
  for (const [number, expected] of styles) {
    const { screen, duration, delays } = showWith('sci0', number, false);
    assertShown(screen, `style ${number}`);
    assert.equal(duration, expected, `style ${number} takes ${expected} ms`);
    assert.ok(delays.every((ms) => ms > 0 && ms <= 9), `style ${number} moves in small steps`);
  }
  // an unknown style shows the picture at once, with a warning
  const unknown = showWith('sci0', 77, false);
  assertShown(unknown.screen, 'unknown style');
  assert.equal(unknown.duration, 0);
  assert.match(unknown.s.warnings[0], /old ID 77 not supported/);
});

test('transitions: blackout variants clear the old picture first, in the opposite direction', () => {
  // old ids 11 - 17 and 27 are "black out, then show"
  for (const [number, plain] of [[11, 2], [12, 3], [13, 4], [14, 5], [15, 6], [16, 7], [17, 8], [27, 18]]) {
    const withBlackout = showWith('sci0', number, false);
    assertShown(withBlackout.screen, `style ${number}`);
    const without = showWith('sci0', plain, false);
    assert.ok(withBlackout.duration >= without.duration * 2 - 4, `style ${number} runs twice (${withBlackout.duration} ms)`);
  }

  // half way through a blackout the screen is partly black, partly old, and nothing of the new picture shows
  const { gfx, s } = makeGfx('sci0');
  const screen = gfx.screen;
  screen.displayScreen.fill(5);
  screen._visualScreen.fill(9);
  screen._displayScreen.fill(9);
  gfx.transitions.setup(13, false); // straight from bottom, blackout: the black comes from the top
  const gen = gfx.transitions.doit(rect(0, 10, 320, 200));
  for (let i = 0; i < 95; i++) {
    const step = gen.next();
    assert.equal(step.done, false);
    s.millis += step.value.ms;
  }
  assert.equal(screen.displayScreen[0], 5, 'the menu bar is not part of it');
  assert.equal(screen.displayScreen[10 * 320 + 5], 0);
  assert.equal(screen.displayScreen[199 * 320 + 5], 5);
  assert.ok(!screen.displayScreen.includes(9));
  let rest = gen.next();
  while (!rest.done) {
    s.millis += rest.value.ms;
    rest = gen.next();
  }
  assert.deepEqual(screen.displayScreen.subarray(3200), screen._visualScreen.subarray(3200));
});

test('transitions: the picture stays put half way through a wipe and a scroll', () => {
  const half = (number, steps) => {
    const { gfx, s } = makeGfx('sci0');
    const screen = gfx.screen;
    screen.displayScreen.fill(5);
    for (let y = 0; y < 200; y++) for (let x = 0; x < 320; x++) screen._displayScreen[y * 320 + x] = screen._visualScreen[y * 320 + x] = 100 + (x % 100);
    gfx.transitions.setup(number, false);
    const gen = gfx.transitions.doit(rect(0, 10, 320, 200));
    for (let i = 0; i < steps; i++) s.millis += gen.next().value.ms;
    return screen;
  };
  // straight from left after 80 frames (160 columns): left half new, right half old
  const wipe = half(3, 80);
  assert.equal(wipe.displayScreen[50 * 320 + 100], 100);
  assert.equal(wipe.displayScreen[50 * 320 + 158], 158 % 100 + 100);
  assert.equal(wipe.displayScreen[50 * 320 + 200], 5);
  // scroll left after 80 frames: the new picture comes in from the right, its left edge at x = 160
  const scroll = half(41, 80);
  assert.equal(scroll.displayScreen[50 * 320 + 161], 100);
  assert.equal(scroll.displayScreen[50 * 320 + 260], 100 + 99);
  assert.equal(scroll.displayScreen[50 * 320 + 100], 5, 'the old picture moved left');
});

test('transitions: the palette fade', () => {
  const { gfx, s } = makeGfx('sci11');
  const screen = gfx.screen;
  const palette = gfx.palette;
  const before = palette.getScreenRGB().slice();
  screen.displayScreen.fill(3);
  screen._visualScreen.fill(20);
  screen._displayScreen.fill(20);
  screen._picNotValid = 1;
  gfx.transitions.setup(10, false); // SCI1.1 numbering: fade
  const gen = gfx.transitions.doit(rect(0, 10, 320, 200));
  let step = gen.next();
  const levels = [];
  let frames = 0;
  const index = [...before.keys()].find((i) => i >= 3 && before[i] > 100);
  while (!step.done) {
    assert.deepEqual(step.value, { op: 'delay', ms: 33 });
    levels.push(palette.getScreenRGB()[index]);
    frames++;
    if (frames === 11) {
      assert.equal(screen.displayScreen[5000], 3, 'the old picture is still there when the screen is black');
      assert.ok(palette.getScreenRGB().subarray(3, 255 * 3 + 3).every((v) => v === 0), 'colours 1 - 255 are black');
    }
    if (frames === 12) assert.equal(screen.displayScreen[5000], 20, 'the new picture comes up from black');
    s.millis += step.value.ms;
    step = gen.next();
  }
  assert.equal(frames, 22);
  const down = levels.slice(0, 11), up = levels.slice(11);
  assert.ok(down.every((v, i) => i === 0 || v <= down[i - 1]) && down[0] === before[index] && down[10] === 0);
  assert.ok(up.every((v, i) => i === 0 || v >= up[i - 1]) && up[10] === before[index]);
  assert.deepEqual(palette.getScreenRGB(), before);
  assert.deepEqual(screen.displayScreen.subarray(3200), screen._visualScreen.subarray(3200));
  assert.equal(screen._picNotValid, 0);

  // before SCI1.1 colour 255 keeps out of the fade
  const old = makeGfx('sci0', { sciVersion: SciVersion.V1_LATE });
  old.gfx.transitions.setup(10, false);
  const oldGen = old.gfx.transitions.doit(rect(0, 10, 320, 200));
  for (let i = 0; i < 11; i++) old.s.millis += oldGen.next().value.ms;
  assert.deepEqual(screenRGB(old.gfx.palette, 255), [255, 255, 255]);
  assert.deepEqual(screenRGB(old.gfx.palette, 254), [0, 0, 0]);
});

test('transitions: SCI1 late and SCI1.1 use the new numbering and the blackout flag of kDrawPic', () => {
  for (const number of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 100]) {
    const plain = showWith('sci11', number, false);
    assertShown(plain.screen, `new style ${number}`);
    const dark = showWith('sci11', number, true);
    assertShown(dark.screen, `new style ${number} with blackout`);
    assert.ok(dark.duration >= plain.duration, `new style ${number}`);
  }
  // 9 is pixelation in the new numbering, a roll in the old one
  assert.equal(showWith('sci11', 9, false).duration, 63 * 9);
  assert.equal(showWith('sci0', 9, false).duration, 160 * 3);
  assert.equal(showWith('sci11', 8, true).duration, 2 * 125 * 5);

  // -1 keeps the style; the style survives being used, and a saved game
  const { gfx, s } = makeGfx('sci0');
  gfx.transitions.setup(18, false);
  gfx.transitions.setup(-1, true);
  const first = s.millis;
  run(s, gfx.transitions.doit(rect(0, 10, 320, 200)));
  const once = s.millis - first;
  assert.equal(once, 63 * 9);
  run(s, gfx.transitions.doit(rect(0, 10, 320, 200)));
  assert.equal(s.millis - first, 2 * once, 'showing again uses the same style');
  const state = structuredClone(gfx.transitions.saveState());
  gfx.transitions.setup(100, false);
  gfx.transitions.loadState(state);
  const again = s.millis;
  run(s, gfx.transitions.doit(rect(0, 10, 320, 200)));
  assert.equal(s.millis - again, once);
  assert.deepEqual(s.warnings, []);
});

test('transitions: a slow machine drops frames instead of taking longer', () => {
  const { gfx, s } = makeGfx('sci0');
  gfx.screen._visualScreen.fill(9);
  gfx.screen._displayScreen.fill(9);
  gfx.transitions.setup(5, false); // straight from top: 190 steps of 4 ms
  const gen = gfx.transitions.doit(rect(0, 10, 320, 200));
  let step = gen.next();
  let frames = 0;
  while (!step.done) {
    frames++;
    s.millis += step.value.ms + 40; // every frame takes 40 ms too long
    step = gen.next();
  }
  assert.ok(frames < 30, `only ${frames} frames were presented`);
  assert.ok(s.millis <= 190 * 4 + 50);
  assert.deepEqual(gfx.screen.displayScreen.subarray(3200), gfx.screen._visualScreen.subarray(3200));
});

// =====================================================================================================
// Kernel functions
// =====================================================================================================

test('kernel: DrawPic argument forms', () => {
  const { gfx, s } = makeGfx('sci0');
  const calls = () => gfx.paint16.of('kernelDrawPicture').map((entry) => entry.slice(1));
  assert.equal(callKernel(s, 'DrawPic', [5]), undefined);
  callKernel(s, 'DrawPic', [5, 7]);
  callKernel(s, 'DrawPic', [5, 0x8000 | 0x4000 | 3]);
  callKernel(s, 'DrawPic', [5, 100, 0]);
  callKernel(s, 'DrawPic', [5, 100, 1]);
  callKernel(s, 'DrawPic', [5, 100, 1, 2]);
  // pictureId, animationNr, blackout, mirrored, addTo, EGApaletteNo
  assert.deepEqual(calls(), [
    [5, -1, false, false, false, 0],
    [5, 7, false, false, false, 0],
    [5, 3, true, true, false, 0],
    [5, 100, false, false, false, 0],
    [5, 100, false, false, true, 0],
    [5, 100, false, false, true, 2],
  ]);

  // newer interpreters: the third argument means "clear" instead of "add to"
  const newer = makeGfx('sci11');
  callKernel(newer.s, 'DrawPic', [5, 100, 0]);
  callKernel(newer.s, 'DrawPic', [5, 100, 1]);
  callKernel(newer.s, 'DrawPic', [5, 100]);
  assert.deepEqual(newer.gfx.paint16.of('kernelDrawPicture').map((entry) => entry[5]), [true, false, false]);
});

test('kernel: DrawCel argument forms', () => {
  const { gfx, s } = makeGfx('sci11');
  callKernel(s, 'DrawCel', [3, 1, 2, 100, 50]);
  callKernel(s, 'DrawCel', [3, 1, 2, 100, 50, 7]);
  callKernel(s, 'DrawCel', [3, 1, 2, 100, 50, 0xffff, 2]);
  callKernel(s, 'DrawCel', [3, 1, 2, 100, 50, 7, 64, 96]);
  assert.deepEqual(gfx.paint16.of('kernelDrawCel').map((entry) => entry.slice(1, 10)), [
    [3, 1, 2, 100, 50, -1, 0, 128, 128],
    [3, 1, 2, 100, 50, 7, 0, 128, 128],
    [3, 1, 2, 100, 50, -1, 2, 128, 128],
    [3, 1, 2, 100, 50, 7, 0, 64, 96],
  ]);
});

test('kernel: view queries, DirLoop and priority bands', () => {
  const { gfx, s } = makeGfx('sci0');
  const view = gfx.cache.getView(0);
  const info = view.getCelInfo(0, 1);
  assert.equal(callKernel(s, 'CelWide', [0, 0, 1]), info.width);
  assert.equal(callKernel(s, 'CelHigh', [0, 0, 1]), info.height);
  assert.equal(callKernel(s, 'CelWide', [0, 0]), view.getCelInfo(0, 0).width);
  assert.equal(callKernel(s, 'CelWide', [0xffff, 0, 0]), 0);
  const object = s.newObject({ view: 0, loop: 1, signal: 0 });
  assert.equal(callKernel(s, 'NumLoops', [object]), view.getLoopCount());
  assert.equal(callKernel(s, 'NumCels', [object]), view.getCelCount(1));

  // DirLoop: east 0, west 1, south 2, north 3 (only for views with at least 4 loops)
  assert.ok(view.getLoopCount() >= 4);
  const loopFor = (angle, state = s, obj = object) => {
    state.objects.get(obj).loop = 77;
    assert.equal(callKernel(state, 'DirLoop', [obj, angle]), undefined);
    return state.prop(obj, 'loop');
  };
  assert.deepEqual([0, 44, 45, 90, 135, 136, 180, 224, 225, 270, 315, 316, 359].map((a) => loopFor(a)),
    [3, 3, 0, 0, 0, 2, 2, 2, 1, 1, 1, 3, 3]);
  s.objects.get(object).signal = kSignalDoesntTurn;
  assert.equal(loopFor(0), 77);
  // SCI0 early uses narrower north / south sectors
  const early = makeGfx('sci0', { sciVersion: SciVersion.V0_EARLY });
  const earlyObject = early.s.newObject({ view: 0, loop: 0, signal: 0 });
  assert.deepEqual([29, 30, 150, 151, 209, 210, 330, 331].map((a) => loopFor(a, early.s, earlyObject)), [3, 0, 0, 2, 2, 1, 1, 3]);
  // a view with fewer than 4 loops only turns east / west
  const few = s.resMan.list(ResourceType.View).find((n) => gfx.cache.getView(n).getLoopCount() < 4);
  if (few !== undefined) {
    const small = s.newObject({ view: few, loop: 0, signal: 0 });
    assert.equal(loopFor(0, s, small), 77);
    assert.equal(loopFor(200, s, small), 77);
    assert.equal(loopFor(270, s, small), 1);
    assert.equal(loopFor(100, s, small), 0);
  }
  kDirLoopWorker(s, object, 270);
  assert.equal(s.prop(object, 'loop'), 77, 'the signal still forbids turning');

  // priorities
  assert.equal(callKernel(s, 'CoordPri', [100]), gfx.ports.kernelCoordinateToPriority(100));
  assert.equal(callKernel(s, 'CoordPri', [0xffff]), gfx.ports.kernelCoordinateToPriority(-1));
  assert.equal(callKernel(s, 'CoordPri', [1, 5]), gfx.ports.kernelPriorityToCoordinate(5));
  assert.equal(callKernel(s, 'CoordPri', [2, 5]), gfx.ports.kernelCoordinateToPriority(2));
  assert.equal(callKernel(s, 'PriCoord', [9]), gfx.ports.kernelPriorityToCoordinate(9));
});

test('kernel: Palette subfunctions', () => {
  const { gfx, s } = makeGfx('sci11');
  const palette = gfx.palette;
  const sys = palette.getSys();
  const game = s.game;
  s.resMan.find = (type, number) => (type === ResourceType.Palette && number === 500
    ? newFormatPalette(50, [[128, 64, 0]]) : game.get(type, number)?.data ?? null);

  // 1: set from resource
  assert.equal(callKernel(s, 'Palette', [1, 500]), undefined);
  assert.deepEqual(sysRGB(palette, 50), [128, 64, 0]);
  callKernel(s, 'Palette', [1, 31999]);
  // 2, 3: flags (the range is clipped to 1 - 255)
  callKernel(s, 'Palette', [2, 0, 300, 0x40]);
  assert.equal(sys.colors[0].used & 0x40, 0);
  assert.equal(sys.colors[1].used & 0x40, 0x40);
  assert.equal(sys.colors[254].used & 0x40, 0x40);
  assert.equal(sys.colors[255].used & 0x40, 0);
  callKernel(s, 'Palette', [3, 1, 255, 0x40]);
  assert.equal(sys.colors[100].used & 0x40, 0);
  // 4: intensity, shown at once unless the fourth argument says otherwise
  const version = palette.version;
  callKernel(s, 'Palette', [4, 50, 51, 50, 1]);
  assert.equal(sys.intensity[50], 50);
  assert.equal(palette.version, version);
  assert.equal(s.paletteSetIntensityCounter, 0);
  s.throttleTrigger = false;
  callKernel(s, 'Palette', [4, 50, 51, 25]);
  assert.deepEqual(screenRGB(palette, 50), [32, 16, 0]);
  assert.equal(s.paletteSetIntensityCounter, 1);
  assert.equal(s.throttleTrigger, true);
  // a second call in the same game cycle is slowed down, so that the fade can be seen
  const result = animKernels.Palette(s, [4, 50, 51, 100, 0]);
  const { delays } = run(s, result);
  assert.deepEqual(delays, [30]);
  assert.equal(s.paletteSetIntensityCounter, 2);
  // 5: find colour
  assert.equal(callKernel(s, 'Palette', [5, 255, 255, 255]), 255);
  // 6: animate (triplets of from, to, speed)
  for (let i = 100; i < 104; i++) Object.assign(sys.colors[i], { used: 1, r: i, g: 0, b: 0 });
  for (let i = 110; i < 114; i++) Object.assign(sys.colors[i], { used: 1, r: i, g: 0, b: 0 });
  callKernel(s, 'Palette', [6, 100, 104, 1, 110, 114, 0xffff]);
  s.millis += 50;
  assert.equal(callKernel(s, 'Palette', [6, 100, 104, 1, 110, 114, 0xffff]), undefined);
  assert.deepEqual([100, 103, 110, 113].map((i) => sys.colors[i].r), [101, 100, 113, 112]);
  assert.deepEqual(screenRGB(palette, 100), [101, 0, 0]);
  // 7, 8: save and restore
  const handle = callKernel(s, 'Palette', [7]);
  Object.assign(sys.colors[100], { r: 5 });
  assert.equal(callKernel(s, 'Palette', [8, handle]), handle);
  assert.equal(sys.colors[100].r, 101);
  assert.throws(() => callKernel(s, 'Palette', [9]), /subfunction 9/);

  // EGA games: palette resources, intensity and cycling do nothing
  const ega = makeGfx('sci0');
  const before = structuredClone(ega.gfx.palette.getSys());
  callKernel(ega.s, 'Palette', [1, 999]);
  callKernel(ega.s, 'Palette', [4, 1, 255, 0]);
  callKernel(ega.s, 'Palette', [6, 1, 15, 1]);
  ega.s.millis += 100;
  callKernel(ega.s, 'Palette', [6, 1, 15, 1]);
  assert.deepEqual(ega.gfx.palette.getSys(), before);
  assert.equal(callKernel(ega.s, 'Palette', [5, 0xaa, 0, 0]), 0x44);

  // AssertPalette takes a view number
  callKernel(s, 'AssertPalette', [0]);
});

test('kernel: PalVary subfunctions', () => {
  const { gfx, s } = makeGfx('sci11');
  const palette = gfx.palette;
  const game = s.game;
  s.resMan.find = (type, number) => (type === ResourceType.Palette && number === 500
    ? newFormatPalette(50, [[128, 64, 0]]) : game.get(type, number)?.data ?? null);
  Object.assign(palette.getSys().colors[50], { used: 1, r: 0, g: 0, b: 0 });

  assert.equal(callKernel(s, 'PalVary', [0, 31999, 1]), 0);
  callKernel(s, 'PalVary', [3]);
  assert.equal(callKernel(s, 'PalVary', [0, 500, 1]), 0xffff, 'init answers -1 when it started');
  assert.equal(callKernel(s, 'PalVary', [2]), 1);
  s.millis += 100; // 6 ticks
  run(s, gfx.animate.kernelAnimate(0, false)); // kAnimate applies the timer
  assert.equal(callKernel(s, 'PalVary', [2]), 7);
  assert.equal(callKernel(s, 'PalVary', [6, 1]), 0);
  s.millis += 100;
  run(s, gfx.animate.kernelAnimate(0, false));
  assert.equal(callKernel(s, 'PalVary', [2]), 7, 'paused');
  callKernel(s, 'PalVary', [6, 0]);
  callKernel(s, 'PalVary', [5, 3]); // 3 ticks per step
  s.millis += 100;
  run(s, gfx.animate.kernelAnimate(0, false));
  assert.equal(callKernel(s, 'PalVary', [2]), 9);
  assert.equal(callKernel(s, 'PalVary', [4, 500]), 9);
  // reverse: back to 0 with 1 tick per step; the step is reported negative on the way down
  assert.equal(callKernel(s, 'PalVary', [1, 1, 0, 1]), 0xffff - 9 + 1);
  s.millis += 50; // 3 ticks
  run(s, gfx.animate.kernelAnimate(0, false));
  assert.equal(toSigned(callKernel(s, 'PalVary', [2])), -6);
  callKernel(s, 'PalVary', [3]);
  assert.equal(callKernel(s, 'PalVary', [0, 500, 0, 20]), 0xffff, 'a new one can start after deinit');
  assert.throws(() => callKernel(s, 'PalVary', [7]), /subfunction 7/);
});

test('kernel: Animate, ShakeScreen and Show', () => {
  const { gfx, s } = makeGfx('sci0');
  const actor = castMember(s);
  const cast = s.newList([actor]);
  const result = animKernels.Animate(s, [cast, 1]);
  const { invokes, value } = run(s, result);
  assert.equal(value, undefined);
  assert.equal(invokes.length, 1);
  gfx.paint16.log.length = 0;
  callKernel(s, 'Animate', [cast]);
  assert.equal(gfx.paint16.of('drawCel').length, 1);
  callKernel(s, 'Animate', []);

  const start = s.millis;
  assert.equal(callKernel(s, 'ShakeScreen', [3, 2]), undefined);
  assert.deepEqual(gfx.screen.shakes, { shakeCount: 3, directions: 2 });
  assert.equal(s.millis - start, 300);
  callKernel(s, 'ShakeScreen', []);
  assert.deepEqual(gfx.screen.shakes, { shakeCount: 1, directions: 1 });

  const shown = [];
  gfx.screen.debugShowMap = (map) => shown.push(map);
  for (const map of [1, 2, 3, 4]) callKernel(s, 'Show', [map]);
  assert.deepEqual(shown, [3, 1, 2, 2]);
  callKernel(s, 'Show', [9]);
  assert.match(s.warnings.at(-1), /Map 9/);
});
