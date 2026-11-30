// The "UI half" of the engine's graphics: screen, ports and windows, painting, fonts and text, controls,
// menus, cursor and their kernel functions. The classes are wired together by hand with small stubs for
// the parts other modules provide (views, pictures, animation, palette), on the two template games.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion0, sciVersion1_1 } from '../src/lib/core/version.js';
import { readFont } from '../src/lib/resources/font.js';
import { SciVersion, toSigned } from '../src/lib/engine/sci-version.js';
import {
  Rect, Point, CLIP,
  GFX_SCREEN_MASK_VISUAL, GFX_SCREEN_MASK_PRIORITY, GFX_SCREEN_MASK_CONTROL, GFX_SCREEN_MASK_ALL,
  SCI_TEXT16_ALIGNMENT_CENTER, SCI_TEXT16_ALIGNMENT_LEFT, SCI_TEXT16_ALIGNMENT_RIGHT,
  kSciEvent, kSciKey, kSciKeyMod,
} from '../src/lib/engine/gfx/helpers.js';
import { GfxScreen } from '../src/lib/engine/gfx/screen.js';
import {
  GfxPorts, Port, Window,
  SCI_WINDOWMGR_STYLE_TRANSPARENT, SCI_WINDOWMGR_STYLE_NOFRAME, SCI_WINDOWMGR_STYLE_TITLE, SCI_WINDOWMGR_STYLE_USER,
} from '../src/lib/engine/gfx/ports.js';
import {
  GfxPaint16, SCI_DISPLAY_MOVEPEN, SCI_DISPLAY_SETPENCOLOR, SCI_DISPLAY_SETBACKGROUNDCOLOR, SCI_DISPLAY_SAVEUNDER,
  SCI_DISPLAY_RESTOREUNDER, SCI_DISPLAY_SETFONT, SCI_DISPLAY_WIDTH, SCI_DISPLAY_DONTSHOWBITS,
} from '../src/lib/engine/gfx/paint16.js';
import { GfxFont } from '../src/lib/engine/gfx/scifont.js';
import { GfxText16, strSplitLanguage, getSciLanguageString, K_LANG_GERMAN, K_LANG_ENGLISH } from '../src/lib/engine/gfx/text16.js';
import { GfxControls16, SCI_CONTROLS_STYLE_ENABLED, SCI_CONTROLS_STYLE_SELECTED } from '../src/lib/engine/gfx/controls16.js';
import {
  GfxMenu, SCI_MENU_ATTRIBUTE_ENABLED, SCI_MENU_ATTRIBUTE_TEXT, SCI_MENU_ATTRIBUTE_TAG, SCI_MENU_ATTRIBUTE_KEYPRESS,
  SCI_MENU_ATTRIBUTE_SAID,
} from '../src/lib/engine/gfx/menu.js';
import { GfxCursor } from '../src/lib/engine/gfx/cursor.js';
import { uiKernels } from '../src/lib/engine/kernel/graphics-ui.js';

const games = { sci0: loadTemplateGame('sci0'), sci11: loadTemplateGame('sci11') };

const selectorNames = [
  'type', 'message', 'modifiers', 'claimed', 'x', 'y', 'nsLeft', 'nsTop', 'nsRight', 'nsBottom', 'state', 'font',
  'text', 'mode', 'max', 'cursor', 'view', 'loop', 'cel', 'priority', 'lsTop', 'brTop',
];

/** A minimal engine state: a heap, fake objects (a map of selector values), an event queue, a virtual clock. */
function makeState(which, options = {}) {
  const game = games[which];
  const bytes = new Uint8Array(0x10000);
  let nextFree = 0x2000;
  const heap = {
    bytes,
    r8: (a) => bytes[a & 0xffff],
    w8: (a, v) => { bytes[a & 0xffff] = v; },
    r16: (a) => bytes[a & 0xffff] | (bytes[(a + 1) & 0xffff] << 8),
    w16: (a, v) => { bytes[a & 0xffff] = v; bytes[(a + 1) & 0xffff] = v >> 8; },
    getString(a) {
      let str = '';
      for (let i = a; bytes[i] !== 0; i++) str += String.fromCharCode(bytes[i]);
      return str;
    },
    setString(a, str) {
      for (let i = 0; i < str.length; i++) bytes[a + i] = str.charCodeAt(i);
      bytes[a + str.length] = 0;
    },
    alloc(size) {
      const addr = nextFree;
      nextFree += (size + 1) & ~1;
      return addr;
    },
    free() {},
  };
  const sel = {};
  selectorNames.forEach((name, i) => { sel[name] = i + 1; });
  sel.topString = -1;
  sel.printLang = -1;
  sel.subtitleLang = -1;
  const objects = new Map();
  const queue = [];
  const s = {
    sciVersion: options.sciVersion ?? (which === 'sci0' ? SciVersion.V0_LATE : SciVersion.V1_1),
    version: which === 'sci0' ? sciVersion0 : sciVersion1_1,
    gameId: 'sci-fanmade',
    resMan: {
      find: (type, number) => game.get(type, number)?.data ?? null,
      has: (type, number) => !!game.get(type, number),
      viewType: which === 'sci0' ? 'ega' : 'vga11',
      isVGA: which !== 'sci0',
    },
    features: {
      usesOldGfxFunctions: () => !!options.oldGfx,
      detectSetCursorType: () => (which === 'sci0' ? SciVersion.V0_EARLY : SciVersion.V1_1),
    },
    heap,
    sel,
    gameObject: 0,
    objects,
    /** Creates a fake object from { selectorName: value }. */
    newObject(props) {
      const addr = heap.alloc(2);
      const values = new Map();
      for (const [name, value] of Object.entries(props)) values.set(sel[name], value & 0xffff);
      objects.set(addr, values);
      return addr;
    },
    newString(str) {
      const addr = heap.alloc(str.length + 1);
      heap.setString(addr, str);
      return addr;
    },
    readSelector: (obj, selector) => objects.get(obj)?.get(selector) ?? 0,
    readSelectorSigned: (obj, selector) => toSigned(objects.get(obj)?.get(selector) ?? 0),
    writeSelector: (obj, selector, value) => { objects.get(obj)?.set(selector, value & 0xffff); },
    lookupSelector: (obj, selector) => (objects.get(obj)?.has(selector) ? 1 : 0),
    isObject: (addr) => objects.has(addr),
    getObjectName: () => '',
    lookupText: (addr) => heap.getString(addr),
    events: {
      mousePos: { x: 160, y: 100 },
      queue,
      getSciEvent(mask) {
        const i = queue.findIndex((e) => (e.type & mask) !== 0);
        if (i < 0) return { type: kSciEvent.None, modifiers: 0, character: 0, mousePos: { ...this.mousePos } };
        const event = queue[i];
        if (!(mask & kSciEvent.Peek)) queue.splice(i, 1);
        return event;
      },
    },
    millis: 0,
    getMillis() { return this.millis; },
    getTicks() { return Math.trunc(this.millis * 60 / 1000); },
    delay(ms) { return { delay: ms }; },
    warnings: [],
    warn(message) { this.warnings.push(message); },
  };
  return s;
}

/** The graphics container built by hand from the UI classes, with stubs for the rest. */
function makeGfx(which, options = {}) {
  const s = makeState(which, options);
  const gfx = { s };
  s.gfx = gfx;
  const fonts = new Map();
  const views = new Map();
  gfx.screen = new GfxScreen(gfx);
  gfx.palette = { drewPicture() {} };
  gfx.cache = {
    getFont(id) {
      if (!fonts.has(id)) fonts.set(id, new GfxFont(gfx, id));
      return fonts.get(id);
    },
    getView: (id) => views.get(id) ?? null,
    views,
  };
  gfx.ports = new GfxPorts(gfx);
  gfx.cursor = new GfxCursor(gfx);
  gfx.compare = {
    getNSRect: (obj) => new Rect(
      s.readSelectorSigned(obj, s.sel.nsLeft), s.readSelectorSigned(obj, s.sel.nsTop),
      s.readSelectorSigned(obj, s.sel.nsRight), s.readSelectorSigned(obj, s.sel.nsBottom),
    ),
  };
  gfx.transitions = { setups: [], setup(number, blackout) { this.setups.push([number, blackout]); } };
  gfx.paint16 = new GfxPaint16(gfx);
  // ScummVM's reAnimate() with an empty cast: just show the rect
  gfx.animate = { reAnimate(rect) { gfx.paint16.bitsShow(rect); } };
  gfx.text16 = new GfxText16(gfx);
  gfx.controls16 = new GfxControls16(gfx);
  gfx.menu = new GfxMenu(gfx);
  gfx.menu.reset();
  gfx.ports.init(s.features.usesOldGfxFunctions());
  gfx.paint16.init();
  return gfx;
}

/** Runs a generator to its end with a virtual clock; `onDelay(ms)` may post events. */
function run(s, generator, onDelay = () => {}) {
  let steps = 0;
  let step = generator.next();
  while (!step.done) {
    assert.ok(step.value && typeof step.value.delay === 'number', 'the generator must yield s.delay(ms)');
    s.millis += step.value.delay;
    onDelay(step.value.delay);
    if (++steps > 100000) throw new Error('the generator does not end');
    step = generator.next();
  }
  return step.value;
}

function countColor(buffer, color, rect = new Rect(0, 0, 320, 200)) {
  let n = 0;
  for (let y = rect.top; y < rect.bottom; y++) {
    for (let x = rect.left; x < rect.right; x++) if (buffer[y * 320 + x] === color) n++;
  }
  return n;
}

// ---- Rect ---------------------------------------------------------------------------------------------

test('Rect mirrors Common::Rect: constructors, exclusive right/bottom, clip, grow, moveTo, extend', () => {
  const empty = new Rect();
  assert.deepEqual([empty.left, empty.top, empty.right, empty.bottom], [0, 0, 0, 0]);
  assert.ok(empty.isEmpty());
  assert.ok(empty.isValidRect());

  const wh = new Rect(320, 200);
  assert.deepEqual([wh.left, wh.top, wh.right, wh.bottom], [0, 0, 320, 200]);

  const r = new Rect(10, 20, 30, 50);
  assert.equal(r.width(), 20);
  assert.equal(r.height(), 30);
  assert.ok(r.contains(10, 20));
  assert.ok(r.contains(29, 49));
  assert.ok(!r.contains(30, 49), 'right is exclusive');
  assert.ok(!r.contains(29, 50), 'bottom is exclusive');
  assert.ok(r.contains(new Point(15, 25)));
  assert.ok(r.contains(new Rect(10, 20, 30, 50)), 'a rect contains itself');
  assert.ok(!r.contains(new Rect(10, 20, 31, 50)));

  assert.ok(r.intersects(new Rect(29, 49, 40, 60)));
  assert.ok(!r.intersects(new Rect(30, 20, 40, 50)), 'touching edges do not intersect');

  // clip: inside, partly outside, and completely outside (collapses onto the nearest edge)
  let c = new Rect(0, 0, 100, 100);
  c.clip(r);
  assert.ok(c.equals(r));
  c = new Rect(15, 10, 25, 30);
  c.clip(r);
  assert.deepEqual([c.left, c.top, c.right, c.bottom], [15, 20, 25, 30]);
  c = new Rect(100, 100, 120, 130);
  c.clip(r);
  assert.deepEqual([c.left, c.top, c.right, c.bottom], [30, 50, 30, 50]);
  assert.ok(c.isEmpty());
  c = new Rect(-50, -50, -10, -10);
  c.clip(r);
  assert.deepEqual([c.left, c.top, c.right, c.bottom], [10, 20, 10, 20]);
  assert.ok(c.isEmpty());

  const g = r.clone();
  g.grow(2);
  assert.deepEqual([g.left, g.top, g.right, g.bottom], [8, 18, 32, 52]);
  g.grow(-2);
  assert.ok(g.equals(r));
  assert.notEqual(g, r);

  g.moveTo(0, 5);
  assert.deepEqual([g.left, g.top, g.right, g.bottom], [0, 5, 20, 35]);
  g.translate(-3, 4);
  assert.deepEqual([g.left, g.top, g.right, g.bottom], [-3, 9, 17, 39]);
  g.extend(new Rect(0, 0, 50, 10));
  assert.deepEqual([g.left, g.top, g.right, g.bottom], [-3, 0, 50, 39]);
  g.setWidth(5);
  g.setHeight(6);
  assert.deepEqual([g.right, g.bottom], [2, 6]);

  assert.ok(!new Rect(5, 5, 4, 9).isValidRect());
  assert.ok(new Rect(5, 5, 5, 9).isEmpty());
  assert.equal(CLIP(5, 0, 3), 3);
  assert.equal(CLIP(-5, 0, 3), 0);
  assert.equal(CLIP(2, 0, 3), 2);
  assert.equal(GFX_SCREEN_MASK_ALL, 7);
});

// ---- screen -------------------------------------------------------------------------------------------

test('screen: putPixel honours the draw mask, and nothing is visible before it is copied to the screen', () => {
  const { screen } = makeGfx('sci0');
  assert.equal(screen.width, 320);
  assert.equal(screen.height, 200);
  assert.equal(screen.displayScreen.length, 320 * 200);
  assert.equal(screen.getColorWhite(), 15);

  screen.putPixel(10, 20, GFX_SCREEN_MASK_VISUAL, 5, 9, 3);
  assert.deepEqual([screen.getVisual(10, 20), screen.getPriority(10, 20), screen.getControl(10, 20)], [5, 0, 0]);
  screen.putPixel(11, 20, GFX_SCREEN_MASK_PRIORITY, 5, 9, 3);
  assert.deepEqual([screen.getVisual(11, 20), screen.getPriority(11, 20), screen.getControl(11, 20)], [0, 9, 0]);
  screen.putPixel(12, 20, GFX_SCREEN_MASK_CONTROL, 5, 9, 3);
  assert.deepEqual([screen.getVisual(12, 20), screen.getPriority(12, 20), screen.getControl(12, 20)], [0, 0, 3]);
  screen.vectorPutPixel(13, 20, GFX_SCREEN_MASK_ALL, 6, 10, 4);
  assert.deepEqual([screen.getVisual(13, 20), screen.getPriority(13, 20), screen.getControl(13, 20)], [6, 10, 4]);

  assert.equal(screen.getDrawingMask(255, 255, 255), 0);
  assert.equal(screen.getDrawingMask(1, 255, 2), GFX_SCREEN_MASK_VISUAL | GFX_SCREEN_MASK_CONTROL);

  // the frame buffer is untouched until a copy-to-screen call
  assert.equal(screen.displayScreen[20 * 320 + 10], 0);
  screen.dirty = false;
  screen.copyRectToScreen(new Rect(10, 20, 11, 21));
  assert.equal(screen.displayScreen[20 * 320 + 10], 5);
  assert.equal(screen.displayScreen[20 * 320 + 13], 0);
  assert.ok(screen.dirty);
  screen.copyToScreen();
  assert.equal(screen.displayScreen[20 * 320 + 13], 6);

  // copying to another place, and the backup used by scrolling transitions
  screen.bakCreateBackup();
  screen.copyRectToScreen(new Rect(13, 20, 14, 21), 100, 100);
  assert.equal(screen.displayScreen[100 * 320 + 100], 6);
  screen.bakCopyRectToScreen(new Rect(100, 100, 101, 101), 100, 100);
  assert.equal(screen.displayScreen[100 * 320 + 100], 0);
  screen.bakDiscard();

  // rects that reach outside the screen are clipped instead of wrapping around
  screen.copyRectToScreen(new Rect(310, 190, 330, 210), 315, 195);
  screen.gfxDriver().clearRect(new Rect(0, 0, 320, 200));
  assert.equal(countColor(screen.displayScreen, 0), 320 * 200);
  assert.equal(screen.gfxDriver().numColors(), 16);
});

test('screen: EGA dithering turns colour pairs into a checkerboard', () => {
  const { screen } = makeGfx('sci0');
  // colour byte 0x21 as the picture code stores it: both nibbles different -> dithered pixel
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) screen.putPixel(x, y, GFX_SCREEN_MASK_VISUAL, 0x21, 0, 0);
  screen.putPixel(10, 0, GFX_SCREEN_MASK_VISUAL, 0x07, 0, 0); // a plain colour stays
  screen.dither(false);
  // color ^= color << 4 -> 0x31; odd (x ^ y) takes the high nibble (3), even the low one (1)
  assert.equal(screen.getVisual(0, 0), 1);
  assert.equal(screen.getVisual(1, 0), 3);
  assert.equal(screen.getVisual(0, 1), 3);
  assert.equal(screen.getVisual(1, 1), 1);
  assert.equal(screen.getVisual(10, 0), 7);
  assert.equal(screen.unditherGetDitheredBgColors(), null);
  screen.copyToScreen();
  assert.equal(screen.displayScreen[0], 1);
  assert.equal(screen.displayScreen[1], 3);

  // with undithering on, the colour pairs are counted and the display keeps the pair
  screen.enableUndithering(true);
  screen.putPixel(20, 0, GFX_SCREEN_MASK_VISUAL, 0x21, 0, 0);
  screen.putPixel(21, 0, GFX_SCREEN_MASK_VISUAL, 0x21, 0, 0);
  screen.dither(false);
  const counts = screen.unditherGetDitheredBgColors();
  assert.equal(counts[0x31], 2);
  assert.equal(screen.getVisual(20, 0), 1);
  assert.equal(screen.getVisual(21, 0), 3);
  screen.ditherForceDitheredColor(0xd0);
  assert.equal(counts[0xd0], 256);

  // the flood fill test compares the visible nibble of an undithered EGA byte
  screen.putPixel(30, 0, GFX_SCREEN_MASK_VISUAL, 0x21, 0, 0);
  assert.equal(screen.vectorIsFillMatch(30, 0, GFX_SCREEN_MASK_VISUAL, 1, 0, 0, true), GFX_SCREEN_MASK_VISUAL);
  assert.equal(screen.vectorIsFillMatch(30, 0, GFX_SCREEN_MASK_VISUAL, 0x21, 0, 0, true), 0);
  assert.equal(screen.vectorIsFillMatch(30, 0, GFX_SCREEN_MASK_VISUAL, 0x21, 0, 0, false), GFX_SCREEN_MASK_VISUAL);
  assert.equal(screen.vectorIsFillMatch(30, 0, GFX_SCREEN_MASK_ALL, 0x21, 0, 0, false), GFX_SCREEN_MASK_ALL);
});

test('screen: drawLine draws Sierra\'s Bresenham lines, clipped to the screen', () => {
  const { screen } = makeGfx('sci11');
  screen.drawLine(new Point(0, 0), new Point(9, 0), 7, 255, 255);
  assert.equal(countColor(screen._visualScreen, 7), 10);
  assert.equal(screen.getPriority(3, 0), 0, 'priority 255 means: do not draw priority');
  screen.drawLine(5, 5, 5, 2, 8, 3, 255);
  assert.deepEqual([2, 3, 4, 5].map((y) => screen.getVisual(5, y)), [8, 8, 8, 8]);
  assert.equal(screen.getPriority(5, 3), 3);
  // a sloped line touches both end points and has one pixel per step of the longer axis
  screen.drawLine(10, 10, 20, 14, 9, 255, 255);
  assert.equal(screen.getVisual(10, 10), 9);
  assert.equal(screen.getVisual(20, 14), 9);
  assert.equal(countColor(screen._visualScreen, 9), 11);
  // lsl3 room 620: a line to x = 320 must not leave the screen
  screen.drawLine(0, 199, 320, 199, 4, 255, 255);
  assert.equal(countColor(screen._visualScreen, 4), 320);
});

test('screen: bitsSave / bitsRestore round trip, per map', () => {
  const { screen } = makeGfx('sci11');
  const rect = new Rect(10, 10, 20, 15);
  for (let y = 0; y < 30; y++) {
    for (let x = 0; x < 30; x++) screen.putPixel(x, y, GFX_SCREEN_MASK_ALL, (x + y) & 0xff, y & 0x0f, x & 0x0f);
  }
  const visual = screen._visualScreen.slice();
  const priority = screen._priorityScreen.slice();
  const control = screen._controlScreen.slice();

  assert.equal(screen.bitsGetDataSize(rect, GFX_SCREEN_MASK_ALL), 9 + 50 * 4);
  const all = screen.bitsSave(rect, GFX_SCREEN_MASK_ALL);
  assert.equal(all.data.length, 50 * 4);
  assert.ok(screen.bitsGetRect(all).equals(rect));
  assert.equal(screen.bitsGetMask(all), GFX_SCREEN_MASK_ALL);
  const visualOnly = screen.bitsSave(rect, GFX_SCREEN_MASK_VISUAL);
  assert.equal(visualOnly.data.length, 50 * 2);

  for (let y = 0; y < 30; y++) for (let x = 0; x < 30; x++) screen.putPixel(x, y, GFX_SCREEN_MASK_ALL, 99, 9, 9);
  screen.bitsRestore(visualOnly);
  for (let y = 0; y < 30; y++) {
    for (let x = 0; x < 30; x++) {
      const inside = rect.contains(x, y);
      assert.equal(screen.getVisual(x, y), inside ? visual[y * 320 + x] : 99);
      assert.equal(screen.getPriority(x, y), 9);
    }
  }
  screen.bitsRestore(structuredClone(all));
  for (let y = rect.top; y < rect.bottom; y++) {
    for (let x = rect.left; x < rect.right; x++) {
      assert.equal(screen.getPriority(x, y), priority[y * 320 + x]);
      assert.equal(screen.getControl(x, y), control[y * 320 + x]);
    }
  }
  assert.equal(screen.getControl(9, 10), 9);

  // a rect that reaches beyond the screen is saved and restored without touching other rows
  const edge = new Rect(315, 198, 325, 203);
  const saved = screen.bitsSave(edge, GFX_SCREEN_MASK_VISUAL);
  const before = screen._visualScreen.slice();
  screen.bitsRestore(saved);
  assert.deepEqual(screen._visualScreen, before);
});

test('screen: picNotValid, shake and state', () => {
  const sci0 = makeGfx('sci0');
  assert.equal(sci0.screen.kernelPicNotValid(-1), 0);
  assert.equal(sci0.screen.kernelPicNotValid(1), 0);
  assert.equal(sci0.screen._picNotValid, 1);
  assert.equal(sci0.screen.picNotValid, 1);
  const sci11 = makeGfx('sci11');
  assert.equal(sci11.screen.kernelPicNotValid(2), 0);
  assert.equal(sci11.screen._picNotValid, 0, 'SCI1.1 keeps a separate variable for the kernel call');
  assert.equal(sci11.screen._picNotValidSci11, 2);

  // shaking: offset on for 3 ticks, off for 3 ticks, per shake
  const offsets = [];
  const { s, screen } = sci0;
  const total = run(s, screen.kernelShakeScreen(2, 1 | 2), () => offsets.push([screen.shakeXOffset, screen.shakeYOffset]));
  assert.equal(total, undefined);
  assert.deepEqual(offsets, [[10, 10], [0, 0], [10, 10], [0, 0]]);
  assert.equal(s.millis, 200);
  offsets.length = 0;
  run(s, screen.kernelShakeScreen(1, 1), () => offsets.push([screen.shakeXOffset, screen.shakeYOffset]));
  assert.deepEqual(offsets, [[0, 10], [0, 0]]);

  screen.putPixel(1, 1, GFX_SCREEN_MASK_ALL, 3, 4, 5);
  screen.copyToScreen();
  const state = structuredClone(screen.saveState());
  screen.putPixel(1, 1, GFX_SCREEN_MASK_ALL, 9, 9, 9);
  screen.copyToScreen();
  screen._picNotValid = 2;
  screen.loadState(state);
  assert.deepEqual([screen.getVisual(1, 1), screen.getPriority(1, 1), screen.getControl(1, 1)], [3, 4, 5]);
  assert.equal(screen.displayScreen[321], 3);
  assert.equal(screen._picNotValid, 1);
});

// ---- ports --------------------------------------------------------------------------------------------

test('ports: the initial ports, and coordinate conversion between port and screen', () => {
  const gfx = makeGfx('sci0');
  const { ports } = gfx;
  assert.equal(ports._wmgrPort.id, 1);
  assert.equal(ports.getPortById(0), ports._wmgrPort);
  assert.equal(ports.getPortById(1), ports._wmgrPort);
  assert.equal(ports._picWind.id, 2);
  assert.equal(ports._menuPort.id, 0xffff);
  assert.equal(ports.picWind, ports._picWind);
  assert.ok(ports._picWind instanceof Window);
  assert.ok(ports._wmgrPort instanceof Port);
  assert.ok(!ports._wmgrPort.isWindow());
  assert.ok(ports._picWind.isWindow());
  assert.ok(!ports._menuPort.isWindow());

  // the window manager port and the picture window sit below the 10 pixel menu bar
  assert.deepEqual([ports._wmgrPort.left, ports._wmgrPort.top], [0, 10]);
  assert.ok(ports._wmgrPort.rect.equals(new Rect(0, 0, 320, 190)));
  assert.deepEqual([ports._picWind.left, ports._picWind.top], [0, 10]);
  assert.ok(ports._picWind.rect.equals(new Rect(0, 0, 320, 190)));
  assert.ok(ports._menuPort.rect.equals(new Rect(0, 0, 320, 200)));
  assert.ok(ports._menuBarRect.equals(new Rect(0, 0, 320, 9)));
  assert.ok(ports._menuLine.equals(new Rect(0, 9, 320, 10)));
  assert.equal(ports.getPort(), ports._picWind);
  assert.equal(ports.kernelGetActive(), 2);
  assert.equal(ports._picWind.fontHeight, gfx.cache.getFont(0).getHeight());
  assert.equal(ports._picWind.backClr, 15);

  let p = ports.kernelGlobalToLocal(100, 50);
  assert.deepEqual([p.x, p.y], [100, 40]);
  p = ports.kernelLocalToGlobal(100, 40);
  assert.deepEqual([p.x, p.y], [100, 50]);

  const r = new Rect(5, 6, 7, 8);
  ports.offsetRect(r);
  assert.ok(r.equals(new Rect(5, 16, 7, 18)));

  const a = new Point(-5, 300);
  const b = new Point(400, -3);
  ports.clipLine(a, b);
  assert.deepEqual([a.x, a.y, b.x, b.y], [0, 189, 319, 0]);
  ports.offsetLine(a, b);
  assert.deepEqual([a.x, a.y, b.x, b.y], [0, 199, 319, 10]);

  // onControl: clipped to the picture window, in screen coordinates, whatever the current port
  ports.setPort(ports._menuPort);
  const c = ports.onControl(new Rect(-10, 180, 330, 195));
  assert.ok(c.equals(new Rect(0, 190, 320, 200)));
  assert.equal(ports.getPort(), ports._menuPort);
  ports.setPort(ports._picWind);
  assert.ok(ports.pictureGetDisplayArea().equals(new Rect(0, 10, 320, 200)));

  const pos = new Point(10, 20);
  ports.setCursorPos(pos);
  assert.deepEqual([pos.x, pos.y], [10, 30]);
  const far = new Point(500, 500);
  ports.moveCursor(far);
  assert.deepEqual([far.x, far.y], [319, 189]);

  // SetPort to the picture window, the window manager and the menu port; a port that does not exist is fatal
  ports.kernelSetActive(0);
  assert.equal(ports.getPort(), ports._wmgrPort);
  ports.kernelSetActive(0xffff);
  assert.equal(ports.getPort(), ports._menuPort);
  ports.kernelSetActive(2);
  assert.equal(ports.getPort(), ports._picWind);
  assert.throws(() => ports.kernelSetActive(77), /port 77/);

  ports.setOrigin(11, 7);
  assert.deepEqual([ports._picWind.left, ports._picWind.top], [10, 7], 'the origin is kept on even x');
  ports.setOrigin(-3, 7);
  assert.equal(ports._picWind.left, -4);

  ports.kernelSetPicWindow(new Rect(0, 0, 300, 150), 20, 10, false);
  const pic = ports.kernelGetPicWindow();
  assert.ok(pic.rect.equals(new Rect(0, 0, 300, 150)));
  assert.deepEqual([pic.picTop, pic.picLeft], [20, 10]);
});

test('ports: SCI0 interpreters with the old graphics functions leave the window manager port at the top', () => {
  const { ports } = makeGfx('sci0', { oldGfx: true, sciVersion: SciVersion.V0_EARLY });
  assert.deepEqual([ports._wmgrPort.left, ports._wmgrPort.top], [0, 0]);
  assert.ok(ports._wmgrPort.rect.equals(new Rect(0, 0, 320, 200)));
  assert.equal(ports._picWind.top, 10);
  assert.ok(ports._picWind.rect.equals(new Rect(0, 0, 320, 190)));
});

test('ports: priority bands, new algorithm (SCI0 late and later: 14 bands from 42 to 190)', () => {
  const { ports } = makeGfx('sci0');
  const bandSize = Math.trunc(((190 - 42) * 2000) / 14);
  for (let y = 0; y < 200; y++) {
    let expected;
    if (y < 42) expected = 0;
    else if (y < 190) expected = 1 + Math.trunc(((y - 42) * 2000) / bandSize);
    else expected = 14;
    assert.equal(ports.kernelCoordinateToPriority(y), expected, `y ${y}`);
  }
  assert.equal(ports.kernelCoordinateToPriority(41), 0);
  assert.equal(ports.kernelCoordinateToPriority(42), 1);
  assert.equal(ports.kernelCoordinateToPriority(52), 1);
  assert.equal(ports.kernelCoordinateToPriority(53), 2);
  assert.equal(ports.kernelCoordinateToPriority(189), 14);
  assert.equal(ports.kernelCoordinateToPriority(199), 14);
  assert.equal(ports.kernelCoordinateToPriority(-5), 0);
  assert.equal(ports.kernelCoordinateToPriority(500), 14);
  // the first line of each band
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((p) => ports.kernelPriorityToCoordinate(p)),
    [42, 53, 64, 74, 85, 95, 106, 116, 127, 138, 148, 159, 169, 180]);
  assert.equal(ports.kernelPriorityToCoordinate(0), 0);
  assert.equal(ports.kernelPriorityToCoordinate(15), 190);

  // SCI1.1 starts the bands at the top of the picture
  const sci11 = makeGfx('sci11').ports;
  assert.equal(sci11.kernelCoordinateToPriority(0), 1);
  assert.equal(sci11.kernelCoordinateToPriority(13), 1);
  assert.equal(sci11.kernelCoordinateToPriority(14), 2);
  assert.equal(sci11.kernelCoordinateToPriority(189), 14);

  // kGraph(AdjustPriority) and the tables in picture data
  ports.kernelGraphAdjustPriority(100, 170);
  assert.equal(ports.kernelCoordinateToPriority(99), 0);
  assert.equal(ports.kernelCoordinateToPriority(100), 1);
  assert.equal(ports.kernelCoordinateToPriority(169), 14);
  assert.equal(ports.kernelCoordinateToPriority(199), 14);
  assert.equal(ports.kernelPriorityToCoordinate(1), 100);

  const table = Uint8Array.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140]);
  ports.priorityBandsInit(table);
  assert.equal(ports.kernelCoordinateToPriority(0), 0);
  assert.equal(ports.kernelCoordinateToPriority(9), 0);
  assert.equal(ports.kernelCoordinateToPriority(10), 1);
  assert.equal(ports.kernelCoordinateToPriority(139), 13);
  assert.equal(ports.kernelCoordinateToPriority(140), 14);
  const words = new Uint8Array(28);
  table.forEach((v, i) => { words[i * 2] = v + 1; });
  ports.priorityBandsInitSci11(words);
  assert.equal(ports.kernelCoordinateToPriority(10), 0);
  assert.equal(ports.kernelCoordinateToPriority(11), 1);
  // bandCount -1 keeps the count
  ports.priorityBandsInit(-1, 42, 190);
  assert.equal(ports.kernelCoordinateToPriority(53), 2);
});

test('ports: priority bands, old algorithm (15 bands from 42 to 200, band 15 folded into 14)', () => {
  const { ports } = makeGfx('sci0', { oldGfx: true, sciVersion: SciVersion.V0_EARLY });
  const bandSize = Math.trunc(((200 - 42) * 2000) / 15);
  for (let y = 0; y < 200; y++) {
    let expected = y < 42 ? 0 : 1 + Math.trunc(((y - 42) * 2000) / bandSize);
    if (expected === 15) expected = 14;
    assert.equal(ports.kernelCoordinateToPriority(y), expected, `y ${y}`);
  }
  assert.equal(ports.kernelCoordinateToPriority(42), 1);
  assert.equal(ports.kernelCoordinateToPriority(52), 1);
  assert.equal(ports.kernelCoordinateToPriority(53), 2);
  assert.equal(ports.kernelCoordinateToPriority(189), 14);
  assert.equal(ports.kernelCoordinateToPriority(199), 14);
  assert.equal(ports.kernelCoordinateToPriority(300), 14);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((p) => ports.kernelPriorityToCoordinate(p)),
    [42, 53, 64, 74, 85, 95, 106, 116, 127, 137, 148, 158, 169, 179]);
  // there is no line with priority 15: the bottom of the table is returned (200 was pulled back to 199)
  assert.equal(ports.kernelPriorityToCoordinate(15), 199);
});

// ---- painting -----------------------------------------------------------------------------------------

test('paint16: fill, invert, erase, frame and show work in port coordinates and clip to the port', () => {
  const gfx = makeGfx('sci0');
  const { paint16, screen, ports } = gfx;

  paint16.fillRect(new Rect(0, 0, 4, 3), GFX_SCREEN_MASK_ALL, 5, 0x1c, 0x23);
  // the picture window starts at y = 10
  assert.equal(countColor(screen._visualScreen, 5), 12);
  assert.equal(screen.getVisual(0, 10), 5);
  assert.equal(screen.getVisual(0, 9), 0);
  assert.equal(screen.getPriority(3, 12), 0x0c, 'priority and control keep their low nibble');
  assert.equal(screen.getControl(3, 12), 0x03);
  // visual only
  paint16.fillRect(new Rect(10, 0, 12, 1), GFX_SCREEN_MASK_VISUAL, 6, 9, 9);
  assert.equal(screen.getPriority(10, 10), 0);
  // clipping against the port
  paint16.fillRect(new Rect(-10, -10, 2, 2), GFX_SCREEN_MASK_VISUAL, 7);
  assert.equal(countColor(screen._visualScreen, 7), 4);
  paint16.fillRect(new Rect(400, 0, 500, 10), GFX_SCREEN_MASK_VISUAL, 8);
  assert.equal(countColor(screen._visualScreen, 8), 0);

  ports.penColor(1);
  ports.backColor(14);
  paint16.paintRect(new Rect(20, 20, 30, 30));
  assert.equal(countColor(screen._visualScreen, 1), 100);
  paint16.eraseRect(new Rect(22, 22, 28, 28));
  assert.equal(countColor(screen._visualScreen, 14), 36);
  // invert swaps pen and back colour and leaves other colours alone
  screen.putPixel(25, 35, GFX_SCREEN_MASK_VISUAL, 3, 0, 0);
  paint16.invertRect(new Rect(20, 20, 30, 30));
  assert.equal(countColor(screen._visualScreen, 1), 35);
  assert.equal(countColor(screen._visualScreen, 14), 64);
  assert.equal(screen.getVisual(25, 35), 3);
  assert.equal(ports.getPort().penMode, 0);
  paint16.invertRectViaXOR(new Rect(25, 25, 26, 26));
  assert.equal(screen.getVisual(25, 35), 3 ^ 0x0f);

  ports.penColor(9);
  paint16.frameRect(new Rect(40, 40, 50, 46));
  assert.equal(countColor(screen._visualScreen, 9), 2 * 10 + 2 * 4);
  assert.equal(screen.getVisual(40, 50), 9);
  assert.equal(screen.getVisual(49, 55), 9);
  assert.equal(screen.getVisual(41, 51), 0);
  assert.equal(screen.getVisual(50, 50), 0);

  paint16.kernelGraphFrameBox(new Rect(60, 40, 70, 46), 2);
  assert.equal(countColor(screen._visualScreen, 2), 28);
  assert.equal(ports.getPort().penClr, 9);

  // bitsShow rounds to even x like the original
  assert.equal(countColor(screen.displayScreen, 9), 0);
  paint16.bitsShow(new Rect(41, 40, 43, 41));
  assert.equal(screen.displayScreen[50 * 320 + 40], 9);
  assert.equal(screen.displayScreen[50 * 320 + 43], 9);
  assert.equal(screen.displayScreen[50 * 320 + 44], 0);
  assert.equal(screen.displayScreen[51 * 320 + 40], 0);

  paint16.kernelGraphDrawLine(new Point(0, 100), new Point(500, 100), 13, -1, -1);
  assert.equal(countColor(screen._visualScreen, 13), 320);
  assert.equal(screen.getVisual(0, 110), 13);
});

test('paint16: saved bits are numbered handles that survive a save game', () => {
  const gfx = makeGfx('sci11');
  const { paint16, screen } = gfx;
  paint16.fillRect(new Rect(0, 0, 50, 50), GFX_SCREEN_MASK_ALL, 33, 4, 2);

  const handle = paint16.bitsSave(new Rect(10, 10, 20, 20), GFX_SCREEN_MASK_ALL);
  assert.ok(Number.isInteger(handle) && handle > 0 && handle <= 0xffff);
  const handle2 = paint16.bitsSave(new Rect(0, 0, 5, 5), GFX_SCREEN_MASK_VISUAL);
  assert.notEqual(handle2, handle);
  assert.notEqual(handle2, 0);
  assert.equal(paint16.bitsSave(new Rect(500, 500, 510, 510), GFX_SCREEN_MASK_VISUAL), 0, 'nothing to save outside the port');
  assert.equal(paint16.bitsSave(new Rect(5, 5, 5, 9), GFX_SCREEN_MASK_VISUAL), 0);
  // the rect of a saved block is in screen coordinates
  assert.ok(paint16.bitsGetRect(handle).equals(new Rect(10, 20, 20, 30)));
  const untouched = new Rect(1, 2, 3, 4);
  paint16.bitsGetRect(0x4321, untouched);
  assert.ok(untouched.equals(new Rect(1, 2, 3, 4)));

  paint16.fillRect(new Rect(0, 0, 50, 50), GFX_SCREEN_MASK_ALL, 77, 9, 9);

  const state = structuredClone(paint16.saveState());
  const restored = makeGfx('sci11');
  restored.paint16.fillRect(new Rect(0, 0, 50, 50), GFX_SCREEN_MASK_ALL, 77, 9, 9);
  restored.paint16.loadState(state);
  restored.paint16.bitsRestore(handle);
  assert.equal(countColor(restored.screen._visualScreen, 33), 100);
  assert.equal(restored.screen.getPriority(10, 20), 4);
  assert.equal(restored.screen.getControl(19, 29), 2);
  assert.equal(restored.screen.getVisual(9, 20), 77);

  paint16.bitsRestore(handle);
  assert.equal(countColor(screen._visualScreen, 33), 100);
  // a handle is gone once restored or freed; stale and null handles are ignored
  paint16.fillRect(new Rect(0, 0, 50, 50), GFX_SCREEN_MASK_ALL, 77, 9, 9);
  paint16.bitsRestore(handle);
  paint16.bitsRestore(0);
  paint16.bitsFree(0);
  paint16.bitsFree(handle2);
  paint16.bitsRestore(handle2);
  assert.equal(countColor(screen._visualScreen, 33), 0);
  // handles are not handed out again right away
  const handle3 = paint16.bitsSave(new Rect(0, 0, 5, 5), GFX_SCREEN_MASK_VISUAL);
  assert.ok(handle3 !== handle && handle3 !== handle2);
});

test('paint16: cels are clipped to the port, shown unless the picture is not valid; pictures go through gfx.GfxPicture', () => {
  const gfx = makeGfx('sci0');
  const { paint16, screen, ports } = gfx;
  const calls = [];
  const view = {
    getWidth: () => 10,
    getHeight: () => 8,
    draw(rect, clipRect, clipRectTranslated, loopNo, celNo, priority, paletteNo, hires, scaleSignal) {
      calls.push({ rect: rect.clone(), clipRect: clipRect.clone(), translated: clipRectTranslated.clone(), loopNo, celNo, priority, paletteNo });
      for (let y = clipRectTranslated.top; y < clipRectTranslated.bottom; y++) {
        for (let x = clipRectTranslated.left; x < clipRectTranslated.right; x++) screen.putPixel(x, y, GFX_SCREEN_MASK_VISUAL, 4, 0, 0);
      }
    },
    drawScaled(...args) { calls.push({ scaled: args }); },
  };
  gfx.cache.views.set(5, view);

  paint16.kernelDrawCel(5, 1, 2, 315, 0xfffc, -1, 0, 128, 128);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].rect.equals(new Rect(315, -4, 325, 4)));
  assert.ok(calls[0].clipRect.equals(new Rect(315, 0, 320, 4)));
  assert.ok(calls[0].translated.equals(new Rect(315, 10, 320, 14)));
  assert.deepEqual([calls[0].loopNo, calls[0].celNo, calls[0].priority], [1, 2, 255]);
  assert.equal(countColor(screen.displayScreen, 4), 20, 'drawCelAndShow shows the cel');

  screen._picNotValid = 1;
  paint16.drawCelAndShow(5, 0, 0, 100, 100, 3, 0);
  assert.equal(countColor(screen.displayScreen, 4), 20);
  assert.equal(countColor(screen._visualScreen, 4), 100);
  paint16.drawCel(5, 0, 0, new Rect(0, 0, 10, 8), 3, 0, 64, 128);
  assert.ok(calls.at(-1).scaled, 'a scale other than 128 uses drawScaled');
  const n = calls.length;
  paint16.drawCel(5, 0, 0, new Rect(400, 0, 410, 8), 3, 0);
  assert.equal(calls.length, n, 'nothing to draw outside the port');

  // pictures
  const pictures = [];
  gfx.GfxPicture = class {
    constructor(g, id) {
      assert.equal(g, gfx);
      this.id = id;
    }

    draw(mirrored, addTo, palette) {
      pictures.push([this.id, mirrored, addTo, palette, ports.getPort().id, screen.getVisual(100, 100)]);
    }
  };
  screen._picNotValid = 0;
  ports.setPort(ports._menuPort);
  paint16.kernelDrawPicture(7, 3, true, false, false, 1);
  assert.deepEqual(pictures, [[7, false, false, 1, 2, 15]], 'drawn in the picture window, after clearing it to white');
  assert.equal(screen._picNotValid, 1);
  assert.deepEqual(gfx.transitions.setups, [[3, true]]);
  assert.equal(ports.getPort(), ports._menuPort);
  assert.equal(screen.getVisual(100, 5), 0, 'the menu bar is not part of the picture window');
  paint16.kernelDrawPicture(8, -1, false, true, true, 0);
  assert.deepEqual(pictures[1].slice(0, 4), [8, true, true, 0]);
});

// ---- fonts and text -----------------------------------------------------------------------------------

for (const which of ['sci0', 'sci11']) {
  test(`${which}: font metrics match the font resources`, () => {
    const gfx = makeGfx(which);
    const version = which === 'sci0' ? sciVersion0 : sciVersion1_1;
    for (const fontId of [0, 4, 999]) {
      const data = games[which].get(ResourceType.Font, fontId).data;
      const model = readFont(data, version);
      const font = new GfxFont(gfx, fontId);
      assert.equal(font.getResourceId(), fontId);
      assert.equal(font.getHeight(), model.lineHeight ?? model.height ?? font.getHeight());
      assert.equal(font.isDoubleByte(0x81), false);
      for (let chr = 0; chr < model.chars.length; chr++) {
        assert.equal(font.getCharWidth(chr), model.chars[chr].width, `font ${fontId} char ${chr} width`);
        assert.equal(font.getCharHeight(chr), model.chars[chr].height, `font ${fontId} char ${chr} height`);
      }
      assert.equal(font.getCharWidth(model.chars.length), 0);
      assert.equal(font.getCharHeight(5000), 0);

      // drawing a glyph sets exactly the pixels of the font model
      const chr = 'A'.charCodeAt(0);
      const glyph = model.chars[chr];
      gfx.screen._visualScreen.fill(0);
      font.draw(chr, 50, 60, 9, false);
      for (let y = 0; y < glyph.height; y++) {
        for (let x = 0; x < glyph.width; x++) {
          assert.equal(gfx.screen.getVisual(60 + x, 50 + y), glyph.pixels[y * glyph.width + x] ? 9 : 0, `font ${fontId} 'A' ${x},${y}`);
        }
      }
      const ink = countColor(gfx.screen._visualScreen, 9);
      assert.ok(ink > 0);
      // greyed output drops every other pixel in a checkerboard
      gfx.screen._visualScreen.fill(0);
      font.draw(chr, 50, 60, 9, true);
      const greyInk = countColor(gfx.screen._visualScreen, 9);
      assert.ok(greyInk > 0 && greyInk < ink);
      for (let y = 0; y < glyph.height; y++) {
        for (let x = 0; x < glyph.width; x++) {
          if (gfx.screen.getVisual(60 + x, 50 + y)) assert.equal((x + y + 50) & 1, 1, 'only the 0x55 / 0xAA pattern survives');
        }
      }
      // glyphs at the edge of the screen are clipped
      font.draw(chr, 198, 318, 9, false);
      font.draw(chr, -3, -2, 9, false);
      // characters the font does not have are ignored
      font.draw(60000, 0, 0, 9, false);
    }
    // a font the game does not have falls back to font 0, keeping its number
    const missing = new GfxFont(gfx, 77);
    assert.equal(missing.getResourceId(), 77);
    assert.equal(missing.getHeight(), new GfxFont(gfx, 0).getHeight());
    assert.ok(gfx.s.warnings.some((w) => /Font 77/.test(w)));
    // lsl1 style font numbers with extra bits
    assert.equal(new GfxFont(gfx, 0x800 | 4).getCharWidth(65), new GfxFont(gfx, 4).getCharWidth(65));
  });

  test(`${which}: GetLongest wraps at word boundaries within the width`, () => {
    const gfx = makeGfx(which);
    const { text16 } = gfx;
    const font = gfx.cache.getFont(0);
    const widthOf = (str) => [...str].reduce((sum, ch) => sum + font.getCharWidth(ch.charCodeAt(0)), 0);

    const text = 'The quick brown fox jumps over the lazy dog and keeps running until the line is full';
    // (every word of the sentence fits in the narrowest width, so lines only break at spaces)
    for (const maxWidth of [60, 100, 150, 192, 300]) {
      const ref = { text, pos: 0 };
      const lines = [];
      let start = 0;
      while (ref.pos < text.length) {
        const count = text16.GetLongest(ref, maxWidth, 0);
        assert.ok(count > 0);
        const line = text.substr(start, count);
        lines.push(line);
        assert.ok(widthOf(line) <= maxWidth, `"${line}" fits in ${maxWidth}`);
        assert.ok(!line.endsWith(' '), 'the breaking space is not part of the line');
        // the next word would not have fitted
        if (ref.pos < text.length) {
          const nextWord = text.substring(ref.pos).split(' ')[0];
          assert.ok(widthOf(`${line} ${nextWord}`) > maxWidth, `"${line}" + "${nextWord}" must not fit in ${maxWidth}`);
          assert.equal(text[ref.pos - 1], ' ');
          assert.notEqual(text[ref.pos], ' ');
        }
        start = ref.pos;
      }
      assert.equal(lines.join(' '), text);
    }

    // line breaks end a line and are counted with it: CR, LF and CR LF
    for (const [str, expectedCount, expectedPos] of [['ab\rcd', 3, 3], ['ab\ncd', 3, 3], ['ab\r\ncd', 4, 4], ['ab', 2, 2], ['', 0, 0]]) {
      const ref = { text: str, pos: 0 };
      assert.equal(text16.GetLongest(ref, 192, 0), expectedCount, JSON.stringify(str));
      assert.equal(ref.pos, expectedPos);
    }

    // spaces after the breaking space are skipped
    const spaced = 'aaaa     bbbb';
    const ref = { text: spaced, pos: 0 };
    assert.equal(text16.GetLongest(ref, widthOf('aaaa') + 1, 0), 4);
    assert.equal(ref.pos, 9);

    // a word that is too long is split; the early interpreters keep one character more
    const long = 'MMMMMMMMMMMMMMMMMMMMMMMM';
    const fit = Math.floor(50 / font.getCharWidth(77));
    const ref2 = { text: long, pos: 0 };
    const count = text16.GetLongest(ref2, 50, 0);
    assert.equal(count, which === 'sci0' ? fit + 1 : fit);
    assert.equal(ref2.pos, count);
    // ... and they break a word that fills the width exactly (">=" before the first space)
    const exact = 'MMMMM';
    const ref3 = { text: exact, pos: 0 };
    assert.equal(text16.GetLongest(ref3, widthOf(exact), 0), 5);
    const ref4 = { text: `${exact}M`, pos: 0 };
    assert.equal(text16.GetLongest(ref4, widthOf(exact), 0), which === 'sci0' ? 5 : 5);

    // the font and pen colour of the port are untouched
    assert.equal(text16.GetFontId(), 0);
  });

  test(`${which}: text Size, Width and Box put ink where expected`, () => {
    const gfx = makeGfx(which);
    const { text16, ports, screen, paint16 } = gfx;
    const font = gfx.cache.getFont(0);
    const height = font.getHeight();
    const widthOf = (str) => [...str].reduce((sum, ch) => sum + font.getCharWidth(ch.charCodeAt(0)), 0);

    assert.deepEqual(text16.StringWidth('Hello', 0), { textWidth: widthOf('Hello'), textHeight: height });
    assert.deepEqual(text16.Width('xxHelloxx', 2, 5, 0, true), { textWidth: widthOf('Hello'), textHeight: height });
    assert.deepEqual(text16.StringWidth('', 0), { textWidth: 0, textHeight: 0 });

    // single line
    let rect = new Rect(5, 5, 6, 6);
    assert.equal(text16.Size(rect, 'Hello world', 0, -1, -1), widthOf('Hello world'));
    assert.ok(rect.equals(new Rect(0, 0, widthOf('Hello world'), height)));
    // default width 192, shrunk to the widest line
    const long = 'This is a rather long sentence that will need several lines in a text box of the default width.';
    rect = new Rect();
    text16.Size(rect, long, 0, -1, 0);
    assert.ok(rect.right <= 192 && rect.right > 100);
    assert.ok(rect.bottom >= 2 * height && rect.bottom % height === 0);
    const lines192 = rect.bottom / height;
    // a given width is kept as is
    rect = new Rect();
    assert.equal(text16.Size(rect, long, 0, -1, 100), 100);
    assert.equal(rect.right, 100);
    assert.ok(rect.bottom / height > lines192);
    // explicit line breaks
    rect = new Rect();
    text16.Size(rect, 'a\nb\nc', 0, -1, 0);
    assert.equal(rect.bottom, 3 * height);
    assert.equal(rect.right, Math.max(widthOf('a'), widthOf('b'), widthOf('c')));
    assert.deepEqual(text16.kernelTextSize('Hello', 0, -1, -1), { textWidth: widthOf('Hello'), textHeight: height });
    // another font, and the port's font is restored
    const size4 = text16.kernelTextSize('Hello', 0, 4, -1);
    assert.equal(size4.textHeight, gfx.cache.getFont(4).getHeight());
    assert.equal(text16.GetFontId(), 0);
    assert.equal(ports.getPort().fontHeight, height);

    // Box: ink only inside the box, at pen colour; the pen ends after the last line
    const white = screen.getColorWhite();
    paint16.fillRect(ports.getPort().rect, GFX_SCREEN_MASK_VISUAL, white);
    ports.penColor(1);
    const box = new Rect(20, 30, 120, 30 + 4 * height);
    text16.Box('Hello world, this is a box', 0, false, box, SCI_TEXT16_ALIGNMENT_LEFT, -1);
    const boxOnScreen = box.clone();
    ports.offsetRect(boxOnScreen);
    const ink = countColor(screen._visualScreen, 1);
    assert.ok(ink > 50);
    assert.equal(countColor(screen._visualScreen, 1, boxOnScreen), ink, 'all ink is inside the box');
    assert.ok(countColor(screen._visualScreen, 1, new Rect(boxOnScreen.left, boxOnScreen.top, boxOnScreen.left + 12, boxOnScreen.top + height)) > 0,
      'left aligned text starts at the left edge');
    assert.ok(countColor(screen._visualScreen, 1, new Rect(boxOnScreen.left, boxOnScreen.top + height, boxOnScreen.right, boxOnScreen.top + 2 * height)) > 0,
      'the text wrapped onto a second line');
    assert.equal(countColor(screen.displayScreen, 1), 0, 'Box without show draws but does not show');
    assert.equal(ports.getPort().penClr, 1);

    // right aligned: the last pixel columns of the box get ink, the first do not
    paint16.fillRect(ports.getPort().rect, GFX_SCREEN_MASK_VISUAL, white);
    text16.Box('Hi', 0, false, box, SCI_TEXT16_ALIGNMENT_RIGHT, -1);
    const hiWidth = widthOf('Hi');
    assert.equal(countColor(screen._visualScreen, 1, new Rect(boxOnScreen.left, boxOnScreen.top, boxOnScreen.right - hiWidth, boxOnScreen.bottom)), 0);
    assert.ok(countColor(screen._visualScreen, 1, new Rect(boxOnScreen.right - hiWidth, boxOnScreen.top, boxOnScreen.right, boxOnScreen.bottom)) > 0);
    assert.equal(ports.getPort().curLeft, box.right);
    assert.equal(ports.getPort().curTop, box.top);

    // centred, shown line by line
    paint16.fillRect(ports.getPort().rect, GFX_SCREEN_MASK_VISUAL, white);
    text16.Box('Hi', 0, true, box, SCI_TEXT16_ALIGNMENT_CENTER, -1);
    const offset = Math.trunc((box.width() - hiWidth) / 2);
    assert.equal(countColor(screen._visualScreen, 1, new Rect(boxOnScreen.left, boxOnScreen.top, boxOnScreen.left + offset, boxOnScreen.bottom)), 0);
    assert.ok(countColor(screen._visualScreen, 1, new Rect(boxOnScreen.left + offset, boxOnScreen.top, boxOnScreen.left + offset + hiWidth, boxOnScreen.bottom)) > 0);
    assert.equal(countColor(screen.displayScreen, 1), countColor(screen._visualScreen, 1), 'Box with show puts the lines on screen');

    // pen mode 1 erases the character cell first
    paint16.fillRect(ports.getPort().rect, GFX_SCREEN_MASK_VISUAL, 5);
    ports.penMode(1);
    ports.backColor(white);
    ports.moveTo(10, 10);
    text16.DrawString('Hi');
    assert.equal(countColor(screen._visualScreen, 5, new Rect(10, 20, 10 + hiWidth, 20 + height)), 0);
    assert.equal(ports.getPort().curLeft, 10 + hiWidth);
    ports.penMode(0);

    // the status line prints character 10 instead of breaking the line
    ports.moveTo(0, 0);
    text16.DrawStatus('a\nb');
    assert.equal(ports.getPort().curLeft, widthOf('a\nb'));
  });
}

test('sci11: text codes change font and colour and are not measured or drawn', () => {
  const gfx = makeGfx('sci11');
  const { text16, ports, screen, paint16 } = gfx;
  const font0 = gfx.cache.getFont(0);
  const font4 = gfx.cache.getFont(4);
  const widthOf = (font, str) => [...str].reduce((sum, ch) => sum + font.getCharWidth(ch.charCodeAt(0)), 0);

  text16.kernelTextFonts([0, 4]);
  text16.kernelTextColors([7, 9, 12]);

  assert.equal(text16.StringWidth('ab|c1|cd', 0).textWidth, widthOf(font0, 'abcd'));
  assert.equal(text16.StringWidth('ab|f1|cd', 0).textWidth, widthOf(font0, 'ab') + widthOf(font4, 'cd'));
  assert.equal(text16.GetFontId(), 0, 'StringWidth restores the font');
  assert.equal(text16.StringWidth('ab|f1|cd|f|ef', 0).textWidth, widthOf(font0, 'abef') + widthOf(font4, 'cd'));
  // a code never breaks a line and counts as characters of it
  const ref = { text: 'ab|c1|cd ef', pos: 0 };
  assert.equal(text16.GetLongest(ref, widthOf(font0, 'abcd') + 1, 0), 8);
  assert.equal(ref.pos, 9);
  const rect = new Rect();
  text16.Size(rect, 'ab|f1|cd', 0, -1, 0);
  assert.equal(rect.right, widthOf(font0, 'ab') + widthOf(font4, 'cd'));
  assert.equal(rect.bottom, Math.max(font0.getHeight(), font4.getHeight()));

  // drawing: 'ab' in the pen colour, 'cd' in code colour 1, 'ef' back in the pen colour
  paint16.fillRect(ports.getPort().rect, GFX_SCREEN_MASK_VISUAL, 255);
  ports.penColor(3);
  text16.Box('ab|c1|cd|c|ef', 0, false, new Rect(10, 10, 200, 40), SCI_TEXT16_ALIGNMENT_LEFT, -1);
  const abWidth = widthOf(font0, 'ab');
  const cdWidth = widthOf(font0, 'cd');
  assert.ok(countColor(screen._visualScreen, 3, new Rect(10, 20, 10 + abWidth, 50)) > 0);
  assert.ok(countColor(screen._visualScreen, 9) > 0);
  assert.equal(countColor(screen._visualScreen, 9), countColor(screen._visualScreen, 9, new Rect(10 + abWidth, 20, 10 + abWidth + cdWidth, 50)));
  assert.ok(countColor(screen._visualScreen, 3, new Rect(10 + abWidth + cdWidth, 20, 200, 50)) > 0);
  assert.equal(ports.getPort().penClr, 3);
  assert.equal(ports.getPort().curLeft, 10 + widthOf(font0, 'abcdef'));
  // unknown codes and out-of-range numbers are skipped
  assert.equal(text16.StringWidth('a|x9|b|c7|c', 0).textWidth, widthOf(font0, 'abc'));

  // |r| reference rectangles are handed back as a heap array ended by 0x7777
  assert.equal(text16.allocAndFillReferenceRectArray(), 0);
  text16.Box('go |r|here|r| now', 0, false, new Rect(10, 10, 200, 40), SCI_TEXT16_ALIGNMENT_LEFT, -1);
  const array = text16.allocAndFillReferenceRectArray();
  assert.notEqual(array, 0);
  const heap = gfx.s.heap;
  const left = 10 + widthOf(font0, 'go ');
  assert.deepEqual([heap.r16(array), heap.r16(array + 2), heap.r16(array + 4), heap.r16(array + 6)],
    [left, 10 + 10, left + widthOf(font0, 'here'), 10 + 10 + font0.getHeight()]);
  assert.deepEqual([heap.r16(array + 8), heap.r16(array + 14)], [0x7777, 0x7777]);

  const state = structuredClone(text16.saveState());
  text16.kernelTextFonts([]);
  text16.loadState(state);
  assert.equal(text16.StringWidth('ab|f1|cd', 0).textWidth, widthOf(font0, 'ab') + widthOf(font4, 'cd'));
});

test('sci0: the pipe character is an ordinary character before SCI1.1', () => {
  const gfx = makeGfx('sci0');
  const font = gfx.cache.getFont(0);
  assert.equal(gfx.text16.StringWidth('a|b', 0).textWidth, font.getCharWidth(97) + font.getCharWidth(0x7c) + font.getCharWidth(98));
});

test('multilingual strings are split by the language the game prints in', () => {
  assert.deepEqual(getSciLanguageString('Hello#GHallo', K_LANG_ENGLISH), { text: 'Hello', secondaryLanguage: K_LANG_GERMAN, languageSplitter: 0x4723 });
  assert.equal(getSciLanguageString('Hello#GHallo', K_LANG_GERMAN).text, 'Hallo');
  assert.equal(getSciLanguageString('50% off #1', K_LANG_ENGLISH).text, '50% off #1');
  const s = makeState('sci0');
  assert.deepEqual(strSplitLanguage(s, 'Hello%GHallo', null), { text: 'Hello', languageSplitter: 0x4725 });
  // a game with printLang and subtitleLang
  s.sel.printLang = 90;
  s.sel.subtitleLang = 91;
  s.gameObject = s.newObject({});
  s.objects.get(s.gameObject).set(90, K_LANG_GERMAN);
  s.objects.get(s.gameObject).set(91, K_LANG_ENGLISH);
  assert.equal(strSplitLanguage(s, 'Hello#GHallo', null).text, 'Hallo');
  assert.equal(strSplitLanguage(s, 'Hello#GHallo', '\r----------\r').text, 'Hallo\r----------\rHello');
  assert.equal(strSplitLanguage(s, 'Hello', '\r').text, 'Hello');
});

// ---- windows ------------------------------------------------------------------------------------------

/** Fills the whole screen (all maps) with a recognisable pattern and shows it. */
function paintBackground(gfx) {
  const { screen } = gfx;
  for (let y = 0; y < 200; y++) {
    for (let x = 0; x < 320; x++) screen.putPixel(x, y, GFX_SCREEN_MASK_ALL, 2 + ((x >> 3) + (y >> 3)) % 3, 5, 1);
  }
  screen.copyToScreen();
}

const windowStyles = [
  ['plain', 0],
  ['transparent', SCI_WINDOWMGR_STYLE_TRANSPARENT],
  ['no frame', SCI_WINDOWMGR_STYLE_NOFRAME],
  ['title', SCI_WINDOWMGR_STYLE_TITLE],
  ['transparent + no frame', SCI_WINDOWMGR_STYLE_TRANSPARENT | SCI_WINDOWMGR_STYLE_NOFRAME],
  ['user', SCI_WINDOWMGR_STYLE_USER],
];

for (const which of ['sci0', 'sci11']) {
  for (const [name, style] of windowStyles) {
    test(`${which}: a ${name} window draws its frame and restores the background when disposed`, () => {
      const gfx = makeGfx(which);
      const { ports, screen, paint16 } = gfx;
      const s = gfx.s;
      paintBackground(gfx);
      const visualBefore = screen._visualScreen.slice();
      const priorityBefore = screen._priorityScreen.slice();
      const shownBefore = screen.displayScreen.slice();
      const white = screen.getColorWhite();
      const back = which === 'sci0' ? 7 : 200;

      const dims = new Rect(40, 30, 140, 80);
      const id = ports.kernelNewWindow(dims, new Rect(), style, 15, 0, back, 'Title');
      assert.equal(id, 3);
      const wnd = ports.getPortById(id);
      assert.equal(ports.getPort(), wnd, 'the new window is the current port');
      assert.equal(ports.kernelGetActive(), 3);
      assert.ok(wnd.rect.equals(new Rect(0, 0, 100, 50)), 'the port rect is the client area');
      assert.deepEqual([wnd.left, wnd.top], [40, 40], 'origin: client area on screen (below the menu bar)');
      assert.deepEqual([wnd.penClr, wnd.backClr], [0, back]);

      const userStyle = which === 'sci0' ? SCI_WINDOWMGR_STYLE_USER | SCI_WINDOWMGR_STYLE_TRANSPARENT : SCI_WINDOWMGR_STYLE_USER;
      const isUser = which === 'sci0' ? style === userStyle : (style & userStyle) !== 0;
      const framed = !(style & SCI_WINDOWMGR_STYLE_NOFRAME) && style !== userStyle;
      const titled = framed && (style & SCI_WINDOWMGR_STYLE_TITLE);
      const transparent = (style & SCI_WINDOWMGR_STYLE_TRANSPARENT) !== 0;

      // The client area on screen is (40, 40) - (140, 90). The frame is one pixel outside it at the left and
      // the top, but takes the last column and the last row of it at the right and the bottom; the shadow
      // is the line beyond that.
      const client = new Rect(40, 40, 140, 90);
      let interior = client.clone();
      if (titled) interior = new Rect(40, 39, 139, 90);
      else if (framed) interior = new Rect(40, 40, 139, 89);
      if (isUser && which === 'sci11') {
        // a user window draws nothing itself
        assert.deepEqual(screen._visualScreen, visualBefore);
      } else if (!transparent) {
        assert.equal(countColor(screen._visualScreen, back, interior), interior.width() * interior.height(), 'the inside is filled with the back colour');
      } else {
        // transparent: the picture stays visible inside (a framed one also keeps the top and left line of
        // its shadow frame, which a filled window paints over)
        const inset = framed ? 1 : 0;
        for (let y = interior.top + inset; y < interior.bottom; y++) {
          for (let x = interior.left + inset; x < interior.right; x++) assert.equal(screen.getVisual(x, y), visualBefore[y * 320 + x]);
        }
      }

      if (framed) {
        const top = titled ? 29 : 39;
        const bottom = titled ? 90 : 89;
        // frame, in black
        for (let x = 39; x <= 139; x++) {
          assert.equal(screen.getVisual(x, top), 0, `top frame at ${x}`);
          assert.equal(screen.getVisual(x, bottom), 0, `bottom frame at ${x}`);
        }
        for (let y = top; y <= bottom; y++) {
          assert.equal(screen.getVisual(39, y), 0, `left frame at ${y}`);
          assert.equal(screen.getVisual(139, y), 0, `right frame at ${y}`);
        }
        // shadow: one more line to the right and below, offset by one pixel
        for (let y = top + 1; y <= bottom + 1; y++) assert.equal(screen.getVisual(140, y), 0, `shadow right at ${y}`);
        for (let x = 40; x <= 140; x++) assert.equal(screen.getVisual(x, bottom + 1), 0, `shadow bottom at ${x}`);
        // the corners next to the shadow keep the background, and so does everything around the window
        assert.equal(screen.getVisual(140, top), visualBefore[top * 320 + 140]);
        assert.equal(screen.getVisual(39, bottom + 1), visualBefore[(bottom + 1) * 320 + 39]);
        assert.equal(screen.getVisual(38, top), visualBefore[top * 320 + 38]);
        assert.equal(screen.getVisual(141, bottom), visualBefore[bottom * 320 + 141]);
        assert.equal(screen.getVisual(100, top - 1), visualBefore[(top - 1) * 320 + 100]);
        assert.equal(screen.getVisual(100, bottom + 2), visualBefore[(bottom + 2) * 320 + 100]);
        if (titled) {
          // title bar: grey in SCI0, black from SCI01 on, with the title in white, and a black line below it
          const bar = new Rect(40, 30, 139, 38);
          const barColor = which === 'sci0' ? 8 : 0;
          const titleInk = countColor(screen._visualScreen, white, bar);
          assert.ok(titleInk > 10, 'the title is drawn in white');
          assert.equal(countColor(screen._visualScreen, barColor, bar) + titleInk, bar.width() * bar.height());
          assert.equal(countColor(screen._visualScreen, 0, new Rect(39, 38, 140, 39)), 101, 'the line under the title bar');
          // the title is centred
          const half = bar.width() >> 1;
          assert.equal(countColor(screen._visualScreen, white, new Rect(bar.left, bar.top, bar.left + half - 20, bar.bottom)), 0);
          assert.ok(countColor(screen._visualScreen, white, new Rect(bar.left + half - 20, bar.top, bar.left + half + 20, bar.bottom)) > 0);
        }
        // the window is on screen
        assert.equal(screen.displayScreen[top * 320 + 40], 0);
      }
      if (!isUser || which === 'sci0') {
        // shown: the frame buffer equals the display screen inside the window
        const shown = wnd.dims.clone();
        shown.translate(0, 10);
        for (let y = shown.top; y < shown.bottom; y++) {
          for (let x = shown.left; x < shown.right; x++) assert.equal(screen.displayScreen[y * 320 + x], screen._displayScreen[y * 320 + x]);
        }
      }

      if (!transparent) {
        assert.notEqual(wnd.hSaved1, 0);
        assert.notEqual(wnd.hSaved2, 0, 'a window with a priority saves the priority map too');
        if (!(style & SCI_WINDOWMGR_STYLE_USER)) {
          const restore = wnd.restoreRect.clone();
          restore.translate(0, 10);
          assert.equal(countColor(screen._priorityScreen, 15, restore), restore.width() * restore.height(), 'the window has priority 15');
        }
      } else {
        assert.equal(wnd.hSaved1, 0);
      }

      // drawing into the window is relative to its client area and clipped to it
      // (a transparent window does not save what is under it, so leave that one alone)
      if (!transparent) {
        paint16.fillRect(new Rect(-5, -5, 3, 3), GFX_SCREEN_MASK_VISUAL, 1);
        assert.equal(countColor(screen._visualScreen, 1), 9);
        assert.equal(screen.getVisual(40, 40), 1);
      }

      // the state survives a save game
      const snapshot = structuredClone({ ports: ports.saveState(), paint16: paint16.saveState(), screen: screen.saveState() });
      const other = makeGfx(which);
      other.screen.loadState(snapshot.screen);
      other.paint16.loadState(snapshot.paint16);
      other.ports.loadState(snapshot.ports);
      assert.equal(other.ports.getPort().id, 3);
      assert.ok(other.ports.getPortById(3).dims.equals(wnd.dims));
      assert.equal(other.ports.getPortById(3).title, wnd.title);
      assert.equal(other.ports._picWind.id, 2);

      for (const g of [gfx, other]) {
        g.ports.kernelDisposeWindow(3, false);
        if (transparent && framed) {
          // a transparent window saves nothing: its frame stays until the game redraws the picture
          assert.equal(g.screen.getVisual(39, 39), 0);
        } else {
          assert.deepEqual(g.screen._visualScreen, visualBefore, 'the visual map is restored');
          assert.deepEqual(g.screen.displayScreen, shownBefore, 'and shown');
        }
        assert.deepEqual(g.screen._priorityScreen, priorityBefore, 'the priority map is restored');
        assert.equal(g.ports.getPort(), g.ports._picWind, 'the picture window is current again');
      }
      assert.equal(s.warnings.length, 0);

      // the port still exists for 15 SetPort calls (scripts use it after disposing it), then its id is free
      assert.equal(ports.getPortById(3), wnd);
      ports.kernelDisposeWindow(3, false);
      assert.match(s.warnings.at(-1), /already disposed/);
      for (let i = 0; i < 15; i++) ports.kernelSetActive(2);
      assert.equal(ports.getPortById(3), null);
      ports.kernelDisposeWindow(3, false);
      assert.match(s.warnings.at(-1), /unknown window/);
      assert.equal(paint16._bitsTable.size, 0, 'no saved bits are left behind');
    });
  }
}

test('windows: ids, stacking, restore rects, oversized and off-screen windows', () => {
  const gfx = makeGfx('sci11');
  const { ports, screen, paint16 } = gfx;
  paintBackground(gfx);
  const visualBefore = screen._visualScreen.slice();

  // Sierra clears the last bit of the left edge and leaves the right edge alone
  const a = ports.kernelNewWindow(new Rect(21, 20, 120, 80), new Rect(), 0, -1, 0, 255, '');
  assert.ok(ports.getPortById(a).rect.equals(new Rect(0, 0, 100, 60)));
  assert.equal(ports.getPortById(a).left, 20);
  const b = ports.kernelNewWindow(new Rect(60, 40, 200, 120), new Rect(), 0, -1, 0, 254, '');
  assert.deepEqual([a, b], [3, 4]);
  assert.equal(ports.getPortById(a).hSaved2, 0, 'no priority given: only the visual map is saved');
  assert.ok(ports.isFrontWindow(ports.getPortById(b)));
  assert.ok(!ports.isFrontWindow(ports._picWind));

  // drawing a picture below the windows: the windows are taken off, the picture drawn, the windows put back
  gfx.GfxPicture = class {
    draw() { screen._visualScreen.fill(77); }
  };
  paint16.kernelDrawPicture(1, -1, false, false, true, 0);
  assert.equal(screen.getVisual(30, 40), 255, 'window a is still there');
  assert.equal(screen.getVisual(150, 100), 254, 'window b is still there');
  assert.equal(screen.getVisual(5, 150), 77);
  assert.deepEqual(gfx.transitions.setups, [], 'no transition when a window is open');

  // disposing in any order restores what is below, which is now the new picture
  ports.kernelDisposeWindow(b, false);
  ports.kernelDisposeWindow(a, false);
  assert.equal(countColor(screen._visualScreen, 77), 320 * 200);
  assert.equal(ports.getPort(), ports._picWind);

  // ids of disposed windows are reused by the next window
  const c = ports.kernelNewWindow(new Rect(20, 20, 120, 80), new Rect(), 0, -1, 0, 255, '');
  assert.equal(c, 3);
  assert.equal(ports.getPortById(4).counterTillFree, 15);
  ports.kernelDisposeWindow(c, true); // reanimate: goes through kernelGraphRedrawBox
  assert.equal(countColor(screen._visualScreen, 77), 320 * 200);

  // an explicit restore rect (PQ3, SCI1.1) is saved instead of the window's own area
  screen._visualScreen.set(visualBefore);
  screen._displayScreen.set(visualBefore);
  const d = ports.kernelNewWindow(new Rect(100, 50, 200, 100), new Rect(90, 40, 210, 110), 0, -1, 0, 255, '');
  const wnd = ports.getPortById(d);
  assert.ok(wnd.restoreRect.equals(new Rect(90, 40, 210, 110)));
  paint16.bitsGetRect(wnd.hSaved1);
  assert.ok(paint16.bitsGetRect(wnd.hSaved1).equals(new Rect(90, 50, 210, 120)));
  ports.kernelDisposeWindow(d, false);
  assert.deepEqual(screen._visualScreen, visualBefore);

  // a window that is too wide is cut to the screen (sq3, lsl5 script bugs)
  const e = ports.kernelNewWindow(new Rect(-50, 20, 400, 60), new Rect(), 0, -1, 0, 255, '');
  const wide = ports.getPortById(e);
  assert.ok(wide.rect.width() <= 320);
  assert.ok(gfx.s.warnings.some((w) => /too large window/.test(w)));
  ports.kernelDisposeWindow(e, false);

  // a window below the bottom of the screen is moved up into the window manager port
  const f = ports.kernelNewWindow(new Rect(20, 170, 120, 230), new Rect(), 0, -1, 0, 255, '');
  const low = ports.getPortById(f);
  assert.equal(low.dims.bottom, 190);
  assert.equal(low.top + low.rect.height() + 1, 200, 'frame and shadow end at the bottom of the screen');
  ports.kernelDisposeWindow(f, false);
  assert.deepEqual(screen._visualScreen, visualBefore);

  // reset() (restore / restart) drops every script window
  ports.kernelNewWindow(new Rect(20, 20, 120, 80), new Rect(), 0, 15, 0, 255, '');
  ports.reset();
  assert.equal(ports.getPort(), ports._picWind);
  assert.equal(ports.getPortById(3), null);
  assert.deepEqual(ports._windowList.map((p) => p.id), [1, 2]);
  assert.equal(paint16._bitsTable.size, 0);
});

// ---- controls -----------------------------------------------------------------------------------------

for (const which of ['sci0', 'sci11']) {
  test(`${which}: controls draw into the current port and the edit control edits its text`, () => {
    const gfx = makeGfx(which);
    const { ports, screen, controls16, paint16 } = gfx;
    const s = gfx.s;
    const white = screen.getColorWhite();
    paint16.fillRect(ports.getPort().rect, GFX_SCREEN_MASK_VISUAL, white);
    screen.copyToScreen();
    const onScreen = (r) => { const c = r.clone(); ports.offsetRect(c); return c; };

    // button: frame one pixel outside the rect, text inside, shown
    const button = new Rect(20, 20, 80, 32);
    controls16.kernelDrawButton(button, 0, 'OK', 0, 0, SCI_CONTROLS_STYLE_ENABLED, false);
    const outer = onScreen(button);
    outer.grow(1);
    for (let x = outer.left; x < outer.right; x++) {
      assert.equal(screen.getVisual(x, outer.top), 0);
      assert.equal(screen.getVisual(x, outer.bottom - 1), 0);
    }
    const inner = onScreen(button);
    inner.grow(-1);
    const textInk = countColor(screen._visualScreen, 0, inner);
    assert.ok(textInk > 5, 'the label is drawn');
    assert.equal(countColor(screen.displayScreen, 0, outer), countColor(screen._visualScreen, 0, outer), 'the button is shown');
    // a selected button gets a second frame; a disabled one is greyed
    controls16.kernelDrawButton(button, 0, 'OK', 0, 0, SCI_CONTROLS_STYLE_ENABLED | SCI_CONTROLS_STYLE_SELECTED, false);
    assert.ok(countColor(screen._visualScreen, 0, onScreen(button)) > textInk + 100);
    controls16.kernelDrawButton(button, 0, 'OK', 0, 0, 0, false);
    const greyInk = countColor(screen._visualScreen, 0, inner);
    assert.ok(greyInk > 0 && greyInk < textInk);
    assert.equal(ports.getPort().greyedOutput, false);
    // hilite inverts the rect
    const blackBefore = countColor(screen._visualScreen, 0, onScreen(button));
    controls16.kernelDrawButton(button, 0, 'OK', 0, 0, SCI_CONTROLS_STYLE_ENABLED, true);
    assert.equal(countColor(screen._visualScreen, 0, onScreen(button)), button.width() * button.height() - blackBefore);
    controls16.kernelDrawButton(button, 0, 'OK', 0, 0, SCI_CONTROLS_STYLE_ENABLED, true);
    assert.equal(countColor(screen._visualScreen, 0, onScreen(button)), blackBefore);

    // text
    const textRect = new Rect(100, 20, 200, 60);
    controls16.kernelDrawText(textRect, 0, 'Some text', 0, 0, SCI_TEXT16_ALIGNMENT_LEFT, 0, false);
    assert.ok(countColor(screen.displayScreen, 0, onScreen(textRect)) > 20);

    // list: frame, arrows, entries, selection bar
    const list = new Rect(20, 60, 120, 60 + 9 + 4 * ports.getPort().fontHeight + 11);
    controls16.kernelDrawList(list, 0, 10, 3, ['First', 'Second', 'Third'], 0, 0, 0, 1, false, false);
    const fontHeight = ports.getPort().fontHeight;
    const secondRow = onScreen(new Rect(list.left, list.top + 10 + fontHeight, list.right, list.top + 10 + 2 * fontHeight));
    const firstRow = onScreen(new Rect(list.left, list.top + 10, list.right, list.top + 10 + fontHeight));
    assert.ok(countColor(screen._visualScreen, 0, secondRow) > secondRow.width() * fontHeight / 2, 'the selected entry is inverted');
    assert.ok(countColor(screen._visualScreen, 0, firstRow) < firstRow.width() * fontHeight / 2);
    assert.ok(countColor(screen._visualScreen, 0, firstRow) > 0);

    // icon
    const iconCalls = [];
    gfx.cache.views.set(9, {
      getWidth: () => 16, getHeight: () => 16, draw: (...args) => iconCalls.push(args), drawScaled() {},
    });
    controls16.kernelDrawIcon(new Rect(200, 100, 216, 116), 0, 9, 1, 2, -1, 0, false);
    assert.equal(iconCalls.length, 1);
    assert.deepEqual(iconCalls[0].slice(3, 6), [1, 2, 255]);

    // edit control
    const textAddr = s.newString('ab');
    const edit = s.newObject({
      type: 3, state: SCI_CONTROLS_STYLE_ENABLED | SCI_CONTROLS_STYLE_SELECTED, nsLeft: 20, nsTop: 150, nsRight: 120, nsBottom: 150 + fontHeight,
      font: 0, text: textAddr, max: 6, cursor: 2,
    });
    const editRect = new Rect(20, 150, 120, 150 + fontHeight);
    controls16.kernelDrawTextEdit(editRect, edit, 'ab', 0, 0, 0, SCI_CONTROLS_STYLE_SELECTED, 2, 6, false);
    assert.equal(controls16._texteditCursorVisible, true);
    assert.equal(ports._portIdWithEditText, ports.getPort().id);
    const font = gfx.cache.getFont(0);
    const abWidth = font.getCharWidth(97) + font.getCharWidth(98);
    assert.ok(controls16._texteditCursorRect.equals(new Rect(20 + abWidth, 150, 20 + abWidth + 1, 150 + fontHeight)), 'a one pixel cursor after the text');
    assert.equal(countColor(screen._visualScreen, 0, onScreen(controls16._texteditCursorRect)), fontHeight);

    const key = (message, modifiers = 0) => s.newObject({ type: kSciEvent.KeyDown, message, modifiers });
    const editText = () => s.heap.getString(textAddr);
    const cursorPos = () => s.readSelector(edit, s.sel.cursor);
    controls16.kernelTexteditChange(edit, key(99)); // 'c'
    assert.equal(editText(), 'abc');
    assert.equal(cursorPos(), 3);
    controls16.kernelTexteditChange(edit, key(kSciKey.Left));
    controls16.kernelTexteditChange(edit, key(kSciKey.Left));
    assert.equal(cursorPos(), 1);
    controls16.kernelTexteditChange(edit, key(88)); // 'X' in the middle
    assert.equal(editText(), 'aXbc');
    assert.equal(cursorPos(), 2);
    // the cursor now covers the 'b'
    const aXWidth = font.getCharWidth(97) + font.getCharWidth(88);
    assert.ok(controls16._texteditCursorRect.equals(new Rect(20 + aXWidth, 150, 20 + aXWidth + font.getCharWidth(98), 150 + fontHeight)));
    controls16.kernelTexteditChange(edit, key(kSciKey.Backspace));
    assert.equal(editText(), 'abc');
    assert.equal(cursorPos(), 1);
    controls16.kernelTexteditChange(edit, key(kSciKey.Delete));
    assert.equal(editText(), 'ac');
    controls16.kernelTexteditChange(edit, key(kSciKey.End));
    assert.equal(cursorPos(), 2);
    controls16.kernelTexteditChange(edit, key(kSciKey.Right));
    assert.equal(cursorPos(), 2, 'the cursor stops at the end');
    controls16.kernelTexteditChange(edit, key(kSciKey.Home));
    assert.equal(cursorPos(), 0);
    controls16.kernelTexteditChange(edit, key(kSciKey.Left));
    assert.equal(cursorPos(), 0);
    // at most `max` characters, and control characters are not inserted
    for (const ch of 'defghij') controls16.kernelTexteditChange(edit, key(ch.charCodeAt(0)));
    assert.equal(editText().length, 6);
    controls16.kernelTexteditChange(edit, key(7));
    assert.equal(editText().length, 6);
    // Ctrl-C clears the line (both encodings)
    controls16.kernelTexteditChange(edit, key(kSciKey.Etx, kSciKeyMod.Ctrl));
    assert.equal(editText(), '');
    assert.equal(cursorPos(), 0);
    controls16.kernelTexteditChange(edit, key(65));
    controls16.kernelTexteditChange(edit, key(99, kSciKeyMod.Ctrl));
    assert.equal(editText(), '');
    // text that would not fit the rect is refused
    s.writeSelector(edit, s.sel.max, 200);
    for (let i = 0; i < 100; i++) controls16.kernelTexteditChange(edit, key(87)); // 'W'
    const typed = editText();
    assert.ok(typed.length > 3 && typed.length < 100);
    assert.ok(typed.length * font.getCharWidth(87) < 100);

    // without an event the cursor blinks every half second
    const visible = controls16._texteditCursorVisible;
    controls16.kernelTexteditChange(edit, 0);
    assert.equal(controls16._texteditCursorVisible, visible);
    s.millis += 500;
    controls16.kernelTexteditChange(edit, 0);
    assert.equal(controls16._texteditCursorVisible, !visible);
    s.millis += 499;
    controls16.kernelTexteditChange(edit, 0);
    assert.equal(controls16._texteditCursorVisible, !visible);
    s.millis += 1;
    controls16.kernelTexteditChange(edit, 0);
    assert.equal(controls16._texteditCursorVisible, visible);

    const state = structuredClone(controls16.saveState());
    controls16.loadState(state);
    assert.equal(controls16._texteditCursorVisible, visible);
  });
}

// ---- menus --------------------------------------------------------------------------------------------

function addTestMenus(gfx) {
  const s = gfx.s;
  const fileItems = 'Save Game`#5 :Restore Game`#7 :--! :Restart Game`#9 :Quit`^q ';
  const actionItems = 'Pause Game`^p :Inventory`^I :Retype`#3 :--! :Faster`+ :Normal`= :Slower`- :Help`#0 :Tagged=7';
  const fileAddr = s.newString(fileItems);
  const actionAddr = s.newString(actionItems);
  gfx.menu.kernelAddEntry(' File ', fileItems, fileAddr);
  gfx.menu.kernelAddEntry(' Action ', actionItems, actionAddr);
  return { fileAddr, actionAddr };
}

test('menu: item strings are parsed into text, key text, shortcut, separator and tag', () => {
  const gfx = makeGfx('sci0');
  const { menu } = gfx;
  const { fileAddr, actionAddr } = addTestMenus(gfx);

  assert.deepEqual(menu._list.map((m) => [m.id, m.text]), [[1, ' File '], [2, ' Action ']]);
  const items = (menuId) => menu._itemList.filter((i) => i.menuId === menuId);
  assert.deepEqual(items(1).map((i) => i.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(items(2).map((i) => i.id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);

  const save = menu.findItem(1, 1);
  assert.equal(save.text, 'Save Game');
  assert.equal(save.textRightAligned, 'F5');
  assert.equal(save.keyPress, kSciKey.F5);
  assert.equal(save.keyModifier, 0);
  assert.equal(save.separatorLine, false);
  assert.equal(save.enabled, true);
  assert.equal(save.textVmPtr, fileAddr);
  assert.equal(menu.findItem(1, 2).textVmPtr, fileAddr + 'Save Game`#5 :'.length);
  assert.equal(menu.findItem(1, 2).keyPress, kSciKey.F7);

  const separator = menu.findItem(1, 3);
  assert.equal(separator.separatorLine, true);
  assert.equal(separator.text, '');

  const quit = menu.findItem(1, 5);
  assert.equal(quit.text, 'Quit');
  assert.equal(quit.textRightAligned, '\x03Q', 'the ^ becomes the Ctrl glyph, the letter upper case, the trailing space goes');
  assert.equal(quit.keyPress, 'q'.charCodeAt(0));
  assert.equal(quit.keyModifier, kSciKeyMod.Ctrl);

  const inventory = menu.findItem(2, 2);
  assert.equal(inventory.keyPress, 'i'.charCodeAt(0));
  assert.equal(inventory.textRightAligned, '\x03I');
  assert.equal(menu.findItem(2, 4).separatorLine, true);
  assert.deepEqual([5, 6, 7].map((id) => String.fromCharCode(menu.findItem(2, id).keyPress)), ['+', '=', '-']);
  assert.equal(menu.findItem(2, 6).textRightAligned, '=', 'a right aligned = is not a tag marker');
  assert.equal(menu.findItem(2, 6).tag, 0);
  const help = menu.findItem(2, 8);
  assert.equal(help.keyPress, kSciKey.F10);
  assert.equal(help.textRightAligned, 'F10');
  const tagged = menu.findItem(2, 9);
  assert.equal(tagged.text, 'Tagged');
  assert.equal(tagged.textRightAligned, '');
  assert.equal(tagged.textVmPtr, actionAddr + 'Pause Game`^p :Inventory`^I :Retype`#3 :--! :Faster`+ :Normal`= :Slower`- :Help`#0 :'.length);

  // Alt shortcuts, "Ctrl-" spelled out (LSL6), and # before the ` as a language marker
  menu.kernelAddEntry(' More ', 'Sound`@s :Boss Ctrl-B:Deutsch#GEnglish`#2', 0x5000);
  const sound = menu.findItem(3, 1);
  assert.equal(sound.keyModifier, kSciKeyMod.Alt);
  assert.equal(sound.keyPress, 's'.charCodeAt(0));
  assert.equal(sound.textRightAligned, '\x02S');
  const boss = menu.findItem(3, 2);
  assert.equal(boss.keyModifier, kSciKeyMod.Ctrl);
  assert.equal(boss.keyPress, 'b'.charCodeAt(0));
  const lang = menu.findItem(3, 3);
  assert.equal(lang.text, 'Deutsch#GEnglish');
  assert.equal(lang.keyPress, kSciKey.F2);
  assert.throws(() => menu.kernelAddEntry('x', 'a`^', 0), /control marker/);
  assert.throws(() => menu.kernelAddEntry('x', 'a`#x', 0), /function key/);
  assert.throws(() => menu.kernelAddEntry('x', 'a^b^c', 0), /more than one control marker/);

  // attributes
  assert.equal(menu.kernelGetAttribute(1, 1, SCI_MENU_ATTRIBUTE_ENABLED), 1);
  menu.kernelSetAttribute(1, 1, SCI_MENU_ATTRIBUTE_ENABLED, 0);
  assert.equal(menu.kernelGetAttribute(1, 1, SCI_MENU_ATTRIBUTE_ENABLED), 0);
  assert.equal(menu.kernelGetAttribute(1, 1, SCI_MENU_ATTRIBUTE_TEXT), fileAddr);
  const newText = gfx.s.newString('Store Game');
  menu.kernelSetAttribute(1, 1, SCI_MENU_ATTRIBUTE_TEXT, newText);
  assert.equal(save.text, 'Store Game');
  assert.equal(menu.kernelGetAttribute(1, 1, SCI_MENU_ATTRIBUTE_TEXT), newText);
  menu.kernelSetAttribute(1, 1, SCI_MENU_ATTRIBUTE_TAG, 42);
  assert.equal(menu.kernelGetAttribute(1, 1, SCI_MENU_ATTRIBUTE_TAG), 42);
  menu.kernelSetAttribute(1, 1, SCI_MENU_ATTRIBUTE_KEYPRESS, 'S'.charCodeAt(0));
  assert.equal(menu.kernelGetAttribute(1, 1, SCI_MENU_ATTRIBUTE_KEYPRESS), 's'.charCodeAt(0));
  menu.kernelSetAttribute(1, 1, SCI_MENU_ATTRIBUTE_SAID, 0x1234);
  assert.equal(menu.kernelGetAttribute(1, 1, SCI_MENU_ATTRIBUTE_SAID), 0x1234);
  menu.kernelSetAttribute(9, 9, SCI_MENU_ATTRIBUTE_ENABLED, 1); // ignored, like the original
  assert.equal(menu.kernelGetAttribute(9, 9, SCI_MENU_ATTRIBUTE_ENABLED), 0);

  const state = structuredClone(menu.saveState());
  menu.reset();
  assert.equal(menu._itemList.length, 0);
  menu.loadState(state);
  assert.equal(menu.findItem(1, 1).text, 'Store Game');
  assert.equal(menu.findItem(3, 1).keyModifier, kSciKeyMod.Alt);
});

for (const which of ['sci0', 'sci11']) {
  test(`${which}: menu bar, status line and menu selection by key, sentence, keyboard and mouse`, () => {
    const gfx = makeGfx(which);
    const { menu, screen, ports, paint16 } = gfx;
    const s = gfx.s;
    const white = screen.getColorWhite();
    addTestMenus(gfx);
    paintBackground(gfx);
    ports.setPort(ports._picWind);

    // status line: text on the given back colour, shown, with the black line below it
    uiKernels.DrawStatus(s, [s.newString(' Score: 0 of 100 '), 0, white]);
    assert.ok(countColor(screen.displayScreen, 0, new Rect(0, 0, 320, 9)) > 30);
    assert.equal(countColor(screen.displayScreen, white, new Rect(0, 0, 320, 9)) + countColor(screen.displayScreen, 0, new Rect(0, 0, 320, 9)), 320 * 9);
    assert.equal(countColor(screen.displayScreen, 0, new Rect(0, 9, 320, 10)), 320);
    assert.equal(ports.getPort(), ports._picWind);
    uiKernels.DrawStatus(s, [0]);

    // menu bar
    uiKernels.DrawMenuBar(s, [1]);
    const barInk = countColor(screen.displayScreen, 0, new Rect(0, 0, 320, 9));
    assert.ok(barInk > 30);
    assert.equal(countColor(screen.displayScreen, 0, new Rect(0, 0, 8, 9)), 0, 'the titles start at x = 8');
    assert.ok(menu._list[0].textWidth > 0);
    uiKernels.DrawMenuBar(s, [0]);
    assert.equal(countColor(screen.displayScreen, 0, new Rect(0, 0, 320, 9)), 320 * 9, 'cleared to black');
    uiKernels.DrawMenuBar(s, [1]);
    const screenBefore = screen.displayScreen.slice();
    const visualBefore = screen._visualScreen.slice();

    const keyEvent = (message, modifiers = 0) => s.newObject({ type: kSciEvent.KeyDown, message, modifiers, claimed: 0 });
    const claimed = (event) => s.readSelector(event, s.sel.claimed);

    // a function key selects its item without opening the menu
    let event = keyEvent(kSciKey.F5);
    assert.equal(run(s, uiKernels.MenuSelect(s, [event])), (1 << 8) | 1);
    assert.equal(claimed(event), 1);
    // Ctrl-Q arrives as character 17 with the Ctrl modifier
    event = keyEvent(17, kSciKeyMod.Ctrl);
    assert.equal(run(s, uiKernels.MenuSelect(s, [event])), (1 << 8) | 5);
    // Tab is Ctrl-I
    event = keyEvent(kSciKey.Tab);
    assert.equal(run(s, uiKernels.MenuSelect(s, [event])), (2 << 8) | 2);
    // plain keys bound through the right aligned text
    event = keyEvent('+'.charCodeAt(0));
    assert.equal(run(s, uiKernels.MenuSelect(s, [event])), (2 << 8) | 5);
    // no match: nothing claimed
    event = keyEvent('z'.charCodeAt(0));
    assert.equal(run(s, uiKernels.MenuSelect(s, [event])), 0);
    assert.equal(claimed(event), 0);
    // a disabled item does not react
    menu.kernelSetAttribute(1, 1, SCI_MENU_ATTRIBUTE_ENABLED, 0);
    event = keyEvent(kSciKey.F5);
    assert.equal(run(s, uiKernels.MenuSelect(s, [event])), 0);
    menu.kernelSetAttribute(1, 1, SCI_MENU_ATTRIBUTE_ENABLED, 1);

    // a typed sentence is matched against the said specs of the items
    const saidCalls = [];
    menu.said = (addr) => { saidCalls.push(addr); return addr === 0x3333; };
    menu.kernelSetAttribute(1, 2, SCI_MENU_ATTRIBUTE_SAID, 0x2222);
    menu.kernelSetAttribute(1, 4, SCI_MENU_ATTRIBUTE_SAID, 0x3333);
    event = s.newObject({ type: kSciEvent.Said, claimed: 0 });
    assert.equal(run(s, uiKernels.MenuSelect(s, [event])), (1 << 8) | 4);
    assert.deepEqual(saidCalls, [0x2222, 0x3333]);
    assert.equal(claimed(event), 1);

    // Esc opens the menu: Down, Down skips the separator... Right goes to the next menu, Enter selects
    const post = (type, character, x = 0, y = 0) => s.events.queue.push({ type, modifiers: 0, character, mousePos: { x, y } });
    let delays = 0;
    let opened = null;
    s.sound = { paused: [], pauseAll(flag) { this.paused.push(flag); } };
    gfx.cursor.kernelHide();
    const script = [
      () => {
        // the menu is open: bar redrawn, first menu dropped down with its first item inverted
        opened = screen.displayScreen.slice();
        assert.ok(menu._menuSaveHandle !== 0 && menu._barSaveHandle !== 0);
        assert.equal(ports.getPort(), ports._menuPort);
        assert.ok(gfx.cursor.isVisible(), 'the cursor is shown while the menu is open');
        post(kSciEvent.KeyDown, kSciKey.Down);
        post(kSciEvent.KeyDown, kSciKey.Down); // lands on the separator, moves on to "Restart Game"
      },
      () => {
        assert.notDeepEqual(screen.displayScreen, opened);
        post(kSciEvent.KeyDown, kSciKey.Right);
      },
      () => {
        post(kSciEvent.KeyDown, kSciKey.Left);
        post(kSciEvent.KeyDown, kSciKey.Up); // wraps to the last item of the File menu
        post(kSciEvent.KeyDown, kSciKey.Enter);
      },
    ];
    event = keyEvent(kSciKey.Esc);
    let result = run(s, uiKernels.MenuSelect(s, [event]), (ms) => {
      assert.equal(ms, 2);
      const step = script[delays++];
      if (step) step();
    });
    assert.equal(result, (1 << 8) | 5, 'Quit');
    assert.equal(claimed(event), 1);
    assert.equal(delays, 3);
    assert.deepEqual(s.sound.paused, [true, false]);
    assert.ok(!gfx.cursor.isVisible(), 'the cursor is hidden again');
    // everything is restored and shown, and the port is back
    assert.deepEqual(screen._visualScreen, visualBefore);
    assert.deepEqual(screen.displayScreen, screenBefore);
    assert.equal(ports.getPort(), ports._picWind);
    assert.equal(paint16._bitsTable.size, 0);
    assert.deepEqual([menu._menuSaveHandle, menu._barSaveHandle], [0, 0]);

    // the open menu looks as expected: a white box with a black frame below the first title
    const menuBox = new Rect(8, 10, 8 + 60, 10 + 5 * ports._menuPort.fontHeight);
    assert.ok(countColor(opened, white, menuBox) > menuBox.width() * menuBox.height() / 3);
    assert.ok(countColor(opened, 0, new Rect(0, 10, 320, 11)) < 320, 'the line under the bar is only black outside the menu... or the menu frame');

    // Esc again, Esc: nothing selected but the event is claimed; the menu reopens where it was left
    assert.deepEqual([menu._curMenuId, menu._curItemId], [1, 5]);
    event = keyEvent(kSciKey.Esc);
    delays = 0;
    result = run(s, uiKernels.MenuSelect(s, [event, 0]), () => { if (delays++ === 0) post(kSciEvent.KeyDown, kSciKey.Esc); });
    assert.equal(result, 0);
    assert.equal(claimed(event), 1);
    assert.deepEqual(s.sound.paused, [true, false], 'pauseSound 0: the sound keeps playing');
    assert.deepEqual(screen.displayScreen, screenBefore);

    // Enter on a disabled item does nothing; a click on another item selects it
    menu.kernelSetAttribute(1, 5, SCI_MENU_ATTRIBUTE_ENABLED, 0);
    event = keyEvent(kSciKey.Esc);
    delays = 0;
    const fontHeight = ports._menuPort.fontHeight;
    result = run(s, uiKernels.MenuSelect(s, [event]), () => {
      if (delays === 0) post(kSciEvent.KeyDown, kSciKey.Enter);
      if (delays === 1) post(kSciEvent.MousePress, 0, 20, 10 + fontHeight + 2); // second item of the open menu
      delays++;
    });
    assert.equal(result, (1 << 8) | 2);
    menu.kernelSetAttribute(1, 5, SCI_MENU_ATTRIBUTE_ENABLED, 1);
    assert.deepEqual(screen.displayScreen, screenBefore);

    // mouse: press on the bar, drag to the second menu, release on its third item
    const secondTitleX = 8 + menu._list[0].textWidth + 3;
    event = s.newObject({ type: kSciEvent.MousePress, x: 12, y: 3, claimed: 0 });
    delays = 0;
    result = run(s, uiKernels.MenuSelect(s, [event]), () => {
      if (delays === 0) s.events.mousePos = { x: 12, y: 3 };
      if (delays === 1) s.events.mousePos = { x: secondTitleX, y: 4 };
      if (delays === 2) s.events.mousePos = { x: secondTitleX + 4, y: 10 + 2 * fontHeight + 3 };
      if (delays === 3) post(kSciEvent.MouseRelease, 0, secondTitleX + 4, 10 + 2 * fontHeight + 3);
      delays++;
    });
    assert.equal(result, (2 << 8) | 3);
    assert.equal(claimed(event), 1);
    assert.deepEqual(screen.displayScreen, screenBefore);
    assert.equal(ports.getPort(), ports._picWind);

    // releasing outside any item cancels; a click below the bar is not for the menu at all
    event = s.newObject({ type: kSciEvent.MousePress, x: 12, y: 3, claimed: 0 });
    delays = 0;
    s.events.mousePos = { x: 12, y: 3 };
    result = run(s, uiKernels.MenuSelect(s, [event]), () => {
      if (delays === 1) post(kSciEvent.MouseRelease, 0, 300, 150);
      delays++;
    });
    assert.equal(result, 0);
    assert.equal(claimed(event), 1);
    event = s.newObject({ type: kSciEvent.MousePress, x: 12, y: 50, claimed: 0 });
    assert.equal(run(s, uiKernels.MenuSelect(s, [event])), 0);
    assert.equal(claimed(event), 0);
    assert.deepEqual(screen.displayScreen, screenBefore);
    assert.equal(paint16._bitsTable.size, 0);

    // kernel access to the attributes
    assert.equal(uiKernels.GetMenu(s, [(1 << 8) | 1, SCI_MENU_ATTRIBUTE_ENABLED]), 1);
    uiKernels.SetMenu(s, [(1 << 8) | 1, SCI_MENU_ATTRIBUTE_ENABLED, 0, SCI_MENU_ATTRIBUTE_TAG, 9]);
    assert.equal(uiKernels.GetMenu(s, [(1 << 8) | 1, SCI_MENU_ATTRIBUTE_ENABLED]), 0);
    assert.equal(uiKernels.GetMenu(s, [(1 << 8) | 1, SCI_MENU_ATTRIBUTE_TAG]), 9);
    uiKernels.AddMenu(s, [s.newString(' New '), s.newString('One:Two')]);
    assert.equal(menu.findItem(3, 2).text, 'Two');
  });
}

// ---- cursor -------------------------------------------------------------------------------------------

test('cursor: SCI0 cursor resources become an image of palette indices', () => {
  const gfx = makeGfx('sci0');
  const { cursor } = gfx;
  const s = gfx.s;
  assert.equal(cursor.getCursorImage(), null);
  assert.ok(cursor.isVisible());
  const data = games.sci0.get(ResourceType.Cursor, 999).data;

  let version = cursor.version;
  cursor.kernelSetShape(999);
  assert.ok(cursor.version > version);
  const image = cursor.getCursorImage();
  assert.equal(image.width, 16);
  assert.equal(image.height, 16);
  assert.equal(image.pixels.length, 256);
  assert.equal(image.transparent, 1);
  assert.equal(image.hotspotX, data[3] ? 8 : 0);
  assert.equal(image.hotspotY, image.hotspotX);
  // every pixel follows the two masks: transparency mask first, then the colour mask
  for (let y = 0; y < 16; y++) {
    const maskA = data[4 + y * 2] | (data[5 + y * 2] << 8);
    const maskB = data[36 + y * 2] | (data[37 + y * 2] << 8);
    for (let x = 0; x < 16; x++) {
      const a = (maskA >> (15 - x)) & 1;
      const b = (maskB >> (15 - x)) & 1;
      const expected = a ? (b ? 15 : 1) : (b ? 15 : 0);
      assert.equal(image.pixels[y * 16 + x], expected, `${x},${y}`);
    }
  }
  assert.ok(image.pixels.includes(0) && image.pixels.includes(15) && image.pixels.includes(1));

  // SCI1 cursors have a real hot spot and grey where both masks are set
  const sci1 = makeGfx('sci0', { sciVersion: SciVersion.V1_EARLY });
  sci1.s.resMan.find = (type, number) => {
    if (type !== ResourceType.Cursor) return games.sci0.get(type, number)?.data ?? null;
    const copy = data.slice();
    copy[0] = 3; copy[1] = 0; copy[2] = 5; copy[3] = 0;
    return copy;
  };
  sci1.cursor.kernelSetShape(999);
  const image1 = sci1.cursor.getCursorImage();
  assert.deepEqual([image1.hotspotX, image1.hotspotY], [3, 5]);
  assert.ok(image1.pixels.includes(7) || !image.pixels.some((p, i) => p === 15 && ((data[4 + (i >> 4) * 2] | (data[5 + (i >> 4) * 2] << 8)) >> (15 - (i & 15))) & 1));

  // -1 hides, a shape shows again
  version = cursor.version;
  cursor.kernelSetShape(-1);
  assert.ok(!cursor.isVisible());
  assert.ok(cursor.version > version);
  cursor.kernelSetShape(997);
  assert.ok(cursor.isVisible());
  assert.throws(() => cursor.kernelSetShape(5), /cursor resource 5 not found/);

  // kernel: SetCursor(shape, visible [, x, y]); the position is in port coordinates and lands in events.mousePos
  uiKernels.SetCursor(s, [999, 1, 50, 60]);
  assert.deepEqual(s.events.mousePos, { x: 50, y: 70 });
  assert.ok(cursor.isVisible());
  uiKernels.SetCursor(s, [999, 0]);
  assert.ok(!cursor.isVisible());
  // a hidden cursor is not moved (EcoQuest)
  uiKernels.SetCursor(s, [999, 0, 10, 10]);
  assert.deepEqual(s.events.mousePos, { x: 50, y: 70 });
  uiKernels.SetCursor(s, [999, 1]);
  uiKernels.MoveCursor(s, [300, 500]);
  assert.deepEqual(s.events.mousePos, { x: 300, y: 189 }, 'clamped into the picture window');
  const p = cursor.getPosition();
  assert.deepEqual([p.x, p.y], [300, 189]);

  const state = structuredClone(cursor.saveState());
  const other = makeGfx('sci0').cursor;
  other.loadState(state);
  assert.deepEqual(other.getCursorImage(), cursor.getCursorImage());
  assert.equal(other.isVisible(), true);
});

test('cursor: SCI1.1 view cursors, move zone and zoom zone', () => {
  const gfx = makeGfx('sci11');
  const { cursor } = gfx;
  const s = gfx.s;
  const bitmap = new Uint8Array(12 * 10).fill(255);
  bitmap[0] = 3;
  bitmap[13] = 250; // the magnifier colour
  gfx.cache.views.set(998, {
    getCelInfo: () => ({ width: 12, height: 10, displaceX: 2, displaceY: 1, clearKey: 255 }),
    getBitmap: () => bitmap,
  });
  gfx.cache.views.set(997, {
    getCelInfo: () => ({ width: 1, height: 1, displaceX: 0, displaceY: 0, clearKey: 0 }),
    getBitmap: () => new Uint8Array(1),
  });

  uiKernels.SetCursor(s, [998, 0, 0]);
  let image = cursor.getCursorImage();
  assert.deepEqual([image.width, image.height, image.transparent], [12, 10, 255]);
  assert.deepEqual([image.hotspotX, image.hotspotY], [(12 >> 1) - 2, 10 - 1 - 1], 'hot spot from the cel displacement');
  assert.equal(image.pixels[0], 3);
  assert.notEqual(image.pixels, bitmap, 'the image is a copy');
  uiKernels.SetCursor(s, [998, 0, 0, 4, 5]);
  image = cursor.getCursorImage();
  assert.deepEqual([image.hotspotX, image.hotspotY], [4, 5]);
  // a 1x1 cursor hides the cursor (EcoQuest 1)
  uiKernels.SetCursor(s, [997, 0, 0]);
  assert.ok(!cursor.isVisible());
  uiKernels.SetCursor(s, [1]);
  assert.ok(cursor.isVisible());
  uiKernels.SetCursor(s, [0]);
  assert.ok(!cursor.isVisible());
  uiKernels.SetCursor(s, [1]);

  // position: SetCursor(x, y), in port coordinates
  uiKernels.SetCursor(s, [100, 50]);
  assert.deepEqual(s.events.mousePos, { x: 100, y: 60 });

  // move zone: top, left, bottom, right, inclusive
  uiKernels.SetCursor(s, [20, 30, 40, 60]);
  s.events.mousePos.x = 200;
  s.events.mousePos.y = 5;
  cursor.refreshPosition();
  assert.deepEqual(s.events.mousePos, { x: 60, y: 20 });
  s.events.mousePos.x = 45;
  s.events.mousePos.y = 35;
  cursor.refreshPosition();
  assert.deepEqual(s.events.mousePos, { x: 45, y: 35 });
  uiKernels.SetCursor(s, [0xfffe]); // -2: remove the zone
  s.events.mousePos.x = 200;
  cursor.refreshPosition();
  assert.equal(s.events.mousePos.x, 200);

  // zoom zone: the magnifier colour of the cursor shows the picture view, magnified
  const pic = new Uint8Array(40 * 40);
  for (let i = 0; i < pic.length; i++) pic[i] = 100 + (i % 40);
  gfx.cache.views.set(500, {
    getCelInfo: () => ({ width: 40, height: 40, displaceX: 0, displaceY: 0, clearKey: 0 }),
    getBitmap: () => pic,
  });
  uiKernels.SetCursor(s, [2, 10, 10, 30, 30, 998, 0, 0, 500, 250]);
  s.events.mousePos.x = 15;
  s.events.mousePos.y = 12;
  cursor.refreshPosition();
  image = cursor.getCursorImage();
  // target = (mouse - zone origin) * 2 - hot spot, plus the pixel's place in the cursor (1, 1)
  const targetX = (15 - 10) * 2 - 4 + 1;
  const targetY = (12 - 10) * 2 - 8 + 1;
  const expected = targetY >= 0 && targetX >= 0 ? pic[targetY * 40 + targetX] : pic[0];
  assert.equal(image.pixels[13], expected);
  assert.equal(image.pixels[0], 3);
  uiKernels.SetCursor(s, [0xffff]); // -1: clear the zoom zone
  assert.equal(cursor._zoomZoneActive, false);
  assert.throws(() => uiKernels.SetCursor(s, [1, 2, 3, 4, 5, 6]), /6 arguments/);
});

// ---- kernel functions ---------------------------------------------------------------------------------

for (const which of ['sci0', 'sci11']) {
  test(`${which}: kernel functions for ports, windows, kGraph, text and controls`, () => {
    const gfx = makeGfx(which);
    const { ports, screen, paint16 } = gfx;
    const s = gfx.s;
    const white = screen.getColorWhite();
    paintBackground(gfx);
    const visualBefore = screen._visualScreen.slice();
    const shownBefore = screen.displayScreen.slice();

    assert.equal(uiKernels.GetPort(s, []), 2);
    assert.equal(uiKernels.PicNotValid(s, []), 0);
    assert.equal(uiKernels.PicNotValid(s, [1]), 0);
    assert.equal(uiKernels.PicNotValid(s, []), 1);
    uiKernels.PicNotValid(s, [0]);

    // NewWindow(top, left, bottom, right, title, style, priority, pen, back)
    const title = s.newString('Hello');
    const back = which === 'sci0' ? 0x17 : 100;
    const id = uiKernels.NewWindow(s, [30, 40, 80, 140, title, 4, 0xffff, 0, back]);
    assert.equal(id, 3);
    assert.equal(uiKernels.GetPort(s, []), 3);
    const wnd = ports.getPortById(3);
    assert.equal(wnd.title, 'Hello');
    assert.equal(wnd.backClr, which === 'sci0' ? 7 : 100, 'EGA colours keep their low nibble');
    assert.equal(wnd.hSaved2, 0);

    // GlobalToLocal / LocalToGlobal on an event object
    const event = s.newObject({ x: 100, y: 100 });
    uiKernels.GlobalToLocal(s, [event]);
    assert.deepEqual([s.readSelector(event, s.sel.x), s.readSelector(event, s.sel.y)], [60, 60]);
    uiKernels.LocalToGlobal(s, [event]);
    assert.deepEqual([s.readSelector(event, s.sel.x), s.readSelector(event, s.sel.y)], [100, 100]);
    const corner = s.newObject({ x: 10, y: 10 });
    uiKernels.GlobalToLocal(s, [corner]);
    assert.deepEqual([s.readSelectorSigned(corner, s.sel.x), s.readSelectorSigned(corner, s.sel.y)], [-30, -30]);
    uiKernels.GlobalToLocal(s, [0]);

    // kGraph inside the window
    assert.equal(uiKernels.Graph(s, [2]), which === 'sci0' ? 16 : 256);
    const handle = uiKernels.Graph(s, [7, 5, 5, 25, 45, GFX_SCREEN_MASK_VISUAL]); // SaveBox top, left, bottom, right
    assert.ok(handle > 0);
    uiKernels.Graph(s, [11, 5, 5, 25, 45, GFX_SCREEN_MASK_VISUAL, 0x1c, 0, 0]); // FillBoxAny
    const fill = which === 'sci0' ? 0x0c : 0x1c;
    assert.equal(countColor(screen._visualScreen, fill, new Rect(45, 45, 85, 65)), 40 * 20);
    assert.equal(countColor(screen.displayScreen, fill), 0);
    uiKernels.Graph(s, [12, 5, 5, 25, 45]); // UpdateBox
    assert.equal(countColor(screen.displayScreen, fill), 40 * 20);
    uiKernels.Graph(s, [12, 25, 45, 5, 5, 1, 0]); // corners in any order; a 0 sixth argument still updates
    uiKernels.Graph(s, [4, 30, 0, 30, 99, 1, 0xffff, 0xffff]); // DrawLine y, x, y, x, colour
    assert.equal(countColor(screen._visualScreen, 1, new Rect(40, 70, 140, 71)), 100);
    uiKernels.Graph(s, [10, 40, 0, 45, 10]); // FillBoxForeground: pen colour 0
    assert.equal(countColor(screen._visualScreen, 0, new Rect(40, 80, 50, 85)), 50);
    uiKernels.Graph(s, [9, 40, 0, 45, 10]); // FillBoxBackground
    assert.equal(countColor(screen._visualScreen, wnd.backClr, new Rect(40, 80, 50, 85)), 50);
    uiKernels.Graph(s, [8, handle]); // RestoreBox
    assert.equal(countColor(screen._visualScreen, fill, new Rect(45, 45, 85, 65)), 0);
    uiKernels.Graph(s, [8, handle]); // again: ignored
    uiKernels.Graph(s, [8, 0]);
    uiKernels.Graph(s, [13, 5, 5, 25, 45]); // RedrawBox
    assert.equal(countColor(screen.displayScreen, fill), 0);
    assert.equal(uiKernels.Graph(s, [15, 0, 0, 10, 10]), 0);
    assert.equal(uiKernels.Graph(s, [99]), undefined);
    assert.match(s.warnings.at(-1), /kGraph/);

    // TextSize(@rect, text, font, maxWidth)
    const rectAddr = s.heap.alloc(8);
    const font = gfx.cache.getFont(0);
    const widthOf = (str) => [...str].reduce((sum, ch) => sum + font.getCharWidth(ch.charCodeAt(0)), 0);
    s.heap.w16(rectAddr, 99);
    uiKernels.TextSize(s, [rectAddr, s.newString('Hello world'), 0xffff, 0xffff]);
    assert.deepEqual([s.heap.r16(rectAddr), s.heap.r16(rectAddr + 2), s.heap.r16(rectAddr + 4), s.heap.r16(rectAddr + 6)],
      [0, 0, font.getHeight(), widthOf('Hello world')]);
    uiKernels.TextSize(s, [rectAddr, s.newString('Hello world'), 0, 40]);
    assert.equal(s.heap.r16(rectAddr + 6), 40);
    assert.equal(s.heap.r16(rectAddr + 4), 2 * font.getHeight());
    uiKernels.TextSize(s, [rectAddr, s.newString(''), 0]);
    assert.deepEqual([s.heap.r16(rectAddr + 4), s.heap.r16(rectAddr + 6)], [0, 0]);
    uiKernels.TextSize(s, [0, s.newString('x'), 0]);

    // Display(text, at, colours, saveUnder) returns a handle; restoreUnder puts the pixels back
    const shownBeforeDisplay = screen.displayScreen.slice();
    const visualBeforeDisplay = screen._visualScreen.slice();
    const penBefore = wnd.penClr;
    const acc = uiKernels.Display(s, [s.newString('Hi there'), SCI_DISPLAY_MOVEPEN, 10, 20, SCI_DISPLAY_SETPENCOLOR, 9,
      SCI_DISPLAY_SETBACKGROUNDCOLOR, 11, SCI_DISPLAY_SETFONT, 0, SCI_DISPLAY_WIDTH, 0xffff, SCI_DISPLAY_SAVEUNDER]);
    assert.ok(acc > 0);
    const textArea = new Rect(50, 60, 50 + widthOf('Hi there'), 60 + font.getHeight());
    assert.ok(countColor(screen.displayScreen, 9, textArea) > 20, 'the text is drawn in the pen colour and shown');
    assert.equal(countColor(screen.displayScreen, 9, textArea) + countColor(screen.displayScreen, 11, textArea), textArea.width() * textArea.height());
    assert.equal(countColor(screen.displayScreen, 9), countColor(screen.displayScreen, 9, textArea));
    assert.equal(wnd.penClr, penBefore, 'the port settings are restored');
    assert.deepEqual([wnd.curLeft, wnd.curTop], [10 + widthOf('Hi there'), 20], 'but the pen has moved');
    assert.equal(uiKernels.Display(s, [s.newString(''), SCI_DISPLAY_RESTOREUNDER, acc]), 0);
    assert.deepEqual(screen._visualScreen, visualBeforeDisplay);
    assert.deepEqual(screen.displayScreen, shownBeforeDisplay);
    // not shown on request, or while the picture is not valid; unknown options are skipped
    uiKernels.Display(s, [s.newString('Hi'), SCI_DISPLAY_MOVEPEN, 10, 20, SCI_DISPLAY_SETPENCOLOR, 9, SCI_DISPLAY_DONTSHOWBITS, 0x75]);
    assert.ok(countColor(screen._visualScreen, 9) > 0);
    assert.equal(countColor(screen.displayScreen, 9), 0);
    // a text resource number instead of a pointer takes one more argument (the index)
    const looked = [];
    s.lookupText = (resource, index) => { looked.push([resource, index]); return 'Far'; };
    uiKernels.Display(s, [300, 2, SCI_DISPLAY_MOVEPEN, 0, 30, SCI_DISPLAY_DONTSHOWBITS]);
    assert.deepEqual(looked, [[300, 2]]);
    assert.deepEqual([wnd.curLeft, wnd.curTop], [widthOf('Far'), 30]);

    // controls through DrawControl / HiliteControl / EditControl
    const button = s.newObject({
      type: 1, state: 1, nsLeft: 5, nsTop: 5, nsRight: 45, nsBottom: 17, font: 0, text: s.newString('OK'),
    });
    paint16.fillRect(wnd.rect, GFX_SCREEN_MASK_VISUAL, white);
    assert.equal(uiKernels.DrawControl(s, [button]), 0);
    assert.equal(screen.getVisual(40 + 4, 40 + 4), 0, 'button frame');
    assert.ok(countColor(screen.displayScreen, 0, new Rect(46, 46, 84, 56)) > 5, 'button text is shown');
    const before = countColor(screen._visualScreen, 0, new Rect(45, 45, 85, 57));
    uiKernels.HiliteControl(s, [button]);
    assert.equal(countColor(screen._visualScreen, 0, new Rect(45, 45, 85, 57)), 40 * 12 - before);
    const textControl = s.newObject({
      type: 2, state: 0, nsLeft: 5, nsTop: 25, nsRight: 95, nsBottom: 45, font: 0, text: s.newString('Text'), mode: 1,
    });
    assert.equal(uiKernels.DrawControl(s, [textControl]), 0);
    const editText = s.newString('abcdef');
    const edit = s.newObject({
      type: 3, state: 9, nsLeft: 5, nsTop: 35, nsRight: 95, nsBottom: 35 + font.getHeight(), font: 0, text: editText, max: 10, cursor: 50,
    });
    uiKernels.DrawControl(s, [edit]);
    assert.equal(s.readSelector(edit, s.sel.cursor), 6, 'a cursor beyond the text is pulled back');
    uiKernels.EditControl(s, [edit, s.newObject({ type: kSciEvent.KeyDown, message: 'g'.charCodeAt(0), modifiers: 0 })]);
    assert.equal(s.heap.getString(editText), 'abcdefg');
    uiKernels.EditControl(s, [button, 0]); // not an edit control: ignored
    uiKernels.EditControl(s, [0, 0]);
    // list: entries are fixed-size strings, cursor and lsTop point at entries
    const entrySize = 8;
    const listText = s.heap.alloc(entrySize * 4);
    ['One', 'Two', 'Three'].forEach((entry, i) => s.heap.setString(listText + i * entrySize, entry));
    const list = s.newObject({
      type: 6, state: 1, nsLeft: 5, nsTop: 0, nsRight: 85, nsBottom: 48, font: 0, text: listText, x: entrySize, cursor: listText + entrySize, lsTop: listText,
    });
    const drawn = [];
    const realDrawList = gfx.controls16.kernelDrawList.bind(gfx.controls16);
    gfx.controls16.kernelDrawList = (...args) => { drawn.push(args); return realDrawList(...args); };
    uiKernels.DrawControl(s, [list]);
    assert.deepEqual(drawn[0].slice(2, 5), [entrySize, 3, ['One', 'Two', 'Three']]);
    assert.deepEqual(drawn[0].slice(7, 10), [0, 1, false], 'upper position, cursor position, alias');
    uiKernels.DrawControl(s, [s.newObject({ type: 10 })]);
    assert.throws(() => uiKernels.DrawControl(s, [s.newObject({ type: 5 })]), /unsupported control type 5/);

    // SetPort: other ports and the picture window form
    uiKernels.SetPort(s, [0]);
    assert.equal(uiKernels.GetPort(s, []), 1);
    uiKernels.SetPort(s, [0xffff]);
    assert.equal(uiKernels.GetPort(s, []), 0xffff);
    uiKernels.SetPort(s, [3]);
    uiKernels.DisposeWindow(s, [3]);
    assert.equal(uiKernels.GetPort(s, []), 2);
    assert.deepEqual(screen._visualScreen, visualBefore);
    assert.deepEqual(screen.displayScreen, shownBefore);

    uiKernels.SetPort(s, [10, 0, 150, 300, 20, 4]);
    assert.ok(ports._picWind.rect.equals(new Rect(0, 10, 300, 150)));
    assert.deepEqual([ports._picWind.top, ports._picWind.left], [20, 4]);
    ports.kernelGraphAdjustPriority(60, 100);
    uiKernels.SetPort(s, [0, 0, 190, 320, 10, 0, 1]);
    assert.equal(ports.kernelCoordinateToPriority(which === 'sci0' ? 42 : 0), 1, 'the seventh argument resets the priority bands');
    assert.throws(() => uiKernels.SetPort(s, [1, 2]), /2 parameters/);

    // NewWindow with a restore rect (13 arguments) and Graph(AdjustPriority)
    const id2 = uiKernels.NewWindow(s, [30, 40, 80, 140, 25, 35, 90, 150, 0, 0, 15, 0, 255]);
    assert.ok(ports.getPortById(id2).restoreRect.equals(new Rect(35, 25, 150, 90)));
    uiKernels.DisposeWindow(s, [id2, 1]);
    uiKernels.Graph(s, [14, 100, 180]);
    assert.equal(ports.kernelCoordinateToPriority(100), 1);

    if (which === 'sci11') {
      uiKernels.TextFonts(s, [0, 4]);
      uiKernels.TextColors(s, [1, 2, 3]);
      assert.deepEqual(gfx.text16._codeFonts, [0, 4]);
      assert.deepEqual(gfx.text16._codeColors, [1, 2, 3]);
    }
  });
}
