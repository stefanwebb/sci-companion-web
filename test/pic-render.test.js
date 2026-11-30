import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { loadTemplateGame, vendorDir, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import * as versions from '../src/lib/core/version.js';
import { getMergedPalette, loadGlobalPalette } from '../src/lib/resources/palette.js';
import { readPic, writePic, createPic, sniffPicFormat, DEFAULT_EGA_PALETTE, DEFAULT_PRIORITY_BARS } from '../src/lib/resources/pic.js';
import {
  drawPic, drawCommand, drawCommands, drawCommandOverride, createPicState, clonePicState, createPicScreens, clonePicScreens,
  PicRenderer, PicScreen, PicScreenFlags, commandIndexAtPoint, commandsEqual,
  priorityFromY, yFromPriority, priorityBandRange,
  getVisualColors, screenToRGBA, picScreenToRGBA, EGA_COLORS_RGBA32, EGA_MIXED_COLORS,
  drawViewWithPriority, drawBoxWithPriority, drawImageWithPriority,
} from '../src/lib/resources/pic-render.js';
import { EGA_COLORS } from '../src/lib/core/ega.js';

const { sciVersion0, sciVersion1_Early, sciVersion1_1, PicFormat } = versions;

function patchPayload(bytes) {
  let offset = bytes[1];
  if (offset & 0x80) offset = { 0: 24, 1: 2, 4: 8 }[offset & 0x7f] ?? offset;
  return bytes.subarray(2 + offset);
}

function loadSamplePics() {
  const out = [];
  for (const [dir, version] of [['SCI0', sciVersion0], ['SCI1.1', sciVersion1_1]]) {
    const folder = join(vendorDir, 'Samples', dir, 'pics');
    for (const file of readdirSync(folder).sort()) {
      if (!file.endsWith('.bin')) continue;
      out.push({ name: `${dir}/${file}`, version, pic: readPic(patchPayload(new Uint8Array(readFileSync(join(folder, file)))), version), globalPalette: null });
    }
  }
  return out;
}

function loadTemplatePics() {
  const out = [];
  for (const which of ['sci0', 'sci11']) {
    const game = loadTemplateGame(which);
    const globalPalette = loadGlobalPalette(game);
    for (const r of game.list(ResourceType.Pic)) out.push({ name: `${which} pic ${r.number}`, version: game.version, pic: readPic(r.data, game.version), globalPalette });
  }
  return out;
}

function fnv(buffer) {
  let h = 0x811c9dc5;
  for (let i = 0; i < buffer.length; i++) h = Math.imul(h ^ buffer[i], 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}
const hashRender = (r) => `${fnv(r.visual)} ${fnv(r.priority)} ${fnv(r.control)}`;

const ega = (commands) => ({ ...createPic(sciVersion0), commands });
const vga = (commands) => ({ ...createPic(sciVersion1_Early), commands });
const at = (r, buffer, x, y) => buffer[y * r.width + x];
const count = (buffer, value) => buffer.reduce((n, v) => n + (v === value ? 1 : 0), 0);

/** Rows of a region of a screen as strings, one hex digit per pixel ('.' for `blank`). */
function art(r, buffer, x0, y0, w, h, blank = 15) {
  const rows = [];
  for (let y = y0; y < y0 + h; y++) {
    let s = '';
    for (let x = x0; x < x0 + w; x++) {
      const v = buffer[y * r.width + x];
      s += v === blank ? '.' : (v & 0xf).toString(16);
    }
    rows.push(s);
  }
  return rows;
}

// ---- whole pictures ------------------------------------------------------------------------------

// FNV-1a hashes of the visual, priority and control screens. They pin down the output of a renderer that
// was verified pixel for pixel against the bitmaps of SCICompanion's own unit tests (see the
// PIC_REFERENCE_DIR test below).
const EXPECTED = {
  'sci0 pic 1': '96163d45 18ee5bc5 18ee5bc5',
  'sci0 pic 800': '18ee5bc5 18ee5bc5 18ee5bc5',
  'sci11 pic 0': '18ee5bc5 18ee5bc5 18ee5bc5',
  'sci11 pic 100': 'c75e4e76 38c165c5 38c165c5',
  'sci11 pic 110': 'd08d5bc5 18ee5bc5 18ee5bc5',
  'sci11 pic 200': 'ac6ce1f0 18ee5bc5 18ee5bc5',
  'SCI0/Black Screen.bin': '18ee5bc5 18ee5bc5 18ee5bc5',
  'SCI0/Bliss.bin': '1a7268e2 18ee5bc5 18ee5bc5', // (changed when the spray texture offsets and default palette entry 33 were corrected)
  'SCI0/Cave.bin': 'b80de97f e4151c03 6a278e3e',
  'SCI0/Criss Cross.bin': 'aa134745 18ee5bc5 18ee5bc5',
  'SCI0/Room 1.bin': 'e51a5ead 4d665dab 9ecf5ca1',
  'SCI0/Room 2.bin': '8426b832 18ee5bc5 103c476d',
  'SCI0/Simple.bin': '982519a9 18ee5bc5 74b4c305',
  'SCI1.1/Black 200.bin': '282565c5 38c165c5 38c165c5',
  'SCI1.1/Room 1.bin': 'd13e0d6e 6b619195 ae743b1c',
};

test('template and sample pics render (regression hashes)', () => {
  const actual = {};
  for (const { name, pic, version } of [...loadTemplatePics(), ...loadSamplePics()]) {
    const r = drawPic(pic);
    assert.equal(r.width, pic.width, name);
    assert.equal(r.height, pic.height, name);
    for (const b of [r.visual, r.priority, r.control, r.aux]) assert.equal(b.length, pic.width * pic.height, name);
    assert.ok(r.priority.every((v) => v < 16), `${name}: priority values`);
    assert.ok(r.control.every((v) => v < 16), `${name}: control values`);
    if (!pic.isVGA) assert.ok(r.visual.every((v) => v < 16), `${name}: EGA visual values`);
    // Deterministic, and unaffected by a save / load cycle.
    assert.equal(hashRender(drawPic(pic)), hashRender(r), name);
    assert.equal(hashRender(drawPic(readPic(writePic(pic, version), version))), hashRender(r), name);
    actual[name] = hashRender(r);
  }
  if (process.env.PIC_PRINT_HASHES) console.log(JSON.stringify(actual, null, 2).replaceAll('"', "'"));
  assert.deepEqual(actual, EXPECTED);
});

test('pictures are not blank', () => {
  // Several of the vendored pics really are single-colour screens (a black title backdrop, an empty white room...).
  const plain = new Set(['sci0 pic 1', 'sci0 pic 800', 'sci11 pic 0', 'sci11 pic 110', 'SCI0/Black Screen.bin', 'SCI1.1/Black 200.bin']);
  for (const { name, pic } of [...loadTemplatePics(), ...loadSamplePics()]) {
    const r = drawPic(pic);
    const colors = new Set(r.visual).size;
    if (plain.has(name)) assert.equal(colors, 1, `${name}: ${colors} colours`);
    else assert.ok(colors >= 3, `${name}: only ${colors} colours`);
  }
  // The title screen of the SCI1.1 template: a logo on a dark blue background.
  const title = loadTemplatePics().find((p) => p.name === 'sci11 pic 100');
  const t = drawPic(title.pic);
  assert.equal(t.height, 200);
  const histogram = new Map();
  for (const v of t.visual) histogram.set(v, (histogram.get(v) ?? 0) + 1);
  const [background, backgroundCount] = [...histogram].sort((a, b) => b[1] - a[1])[0];
  assert.ok(backgroundCount > 320 * 200 * 0.6 && backgroundCount < 320 * 200 * 0.95, 'mostly background');
  assert.equal(at(t, t.visual, 0, 0), background);
  assert.notEqual(at(t, t.visual, 160, 85), background, 'the logo is in the middle');
  const c = title.pic.palette.colors[background];
  assert.ok(c.b > c.r && c.b > c.g, 'the background is blue');
  // The sample rooms draw on all three screens: furniture on the priority screen, walls on the control screen.
  for (const name of ['SCI0/Cave.bin', 'SCI0/Room 1.bin', 'SCI1.1/Room 1.bin']) {
    const r = drawPic(loadSamplePics().find((p) => p.name === name).pic);
    assert.ok(new Set(r.visual).size >= 6, name);
    assert.ok(new Set(r.priority).size >= 3, name);
    assert.ok(new Set(r.control).size >= 2, name);
  }
});

function writePPM(path, width, height, rgba) {
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, 'latin1');
  const body = Buffer.alloc(width * height * 3);
  for (let i = 0, o = 0; i < rgba.length; i += 4) {
    body[o++] = rgba[i];
    body[o++] = rgba[i + 1];
    body[o++] = rgba[i + 2];
  }
  writeFileSync(path, Buffer.concat([header, body]));
}

function dumpPic(dir, name, pic, globalPalette) {
  const r = drawPic(pic);
  const palette = pic.isVGA ? getMergedPalette(pic.palette, globalPalette) : undefined;
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, '_');
  writePPM(join(dir, `${safe}-visual.ppm`), r.width, r.height, picScreenToRGBA(r, PicScreen.Visual, pic, { palette }));
  writePPM(join(dir, `${safe}-priority.ppm`), r.width, r.height, picScreenToRGBA(r, PicScreen.Priority, pic));
  writePPM(join(dir, `${safe}-control.ppm`), r.width, r.height, picScreenToRGBA(r, PicScreen.Control, pic));
}

test('dump rendered screens as PPM files', { skip: !process.env.PIC_DUMP_DIR && 'set PIC_DUMP_DIR to a folder to write the images' }, () => {
  const dir = process.env.PIC_DUMP_DIR;
  mkdirSync(dir, { recursive: true });
  let n = 0;
  for (const { name, pic, globalPalette } of [...loadTemplatePics(), ...loadSamplePics()]) {
    dumpPic(dir, name, pic, globalPalette);
    n++;
  }
  // A few pics of each extra game, if any were given.
  for (const folder of listExtraGameFolders()) {
    let game;
    try { game = new Game(readFolder(folder)); } catch { continue; }
    const globalPalette = loadGlobalPalette(game);
    const version = effectiveVersion(game);
    for (const res of game.list(ResourceType.Pic).slice(0, Number(process.env.PIC_DUMP_PER_GAME ?? 3))) {
      try {
        dumpPic(dir, `${basename(folder)}-${res.number}`, readPic(res.data, version), globalPalette);
        n++;
      } catch { /* undecodable resource */ }
    }
  }
  console.log(`wrote ${n * 3} PPM files to ${dir}`);
});

// ---- primitives ----------------------------------------------------------------------------------

test('a new pic is white with priority and control 0', () => {
  const r = drawPic(ega([]));
  assert.equal(r.width, 320);
  assert.equal(r.height, 190);
  assert.ok(r.visual.every((v) => v === 15));
  assert.ok(r.priority.every((v) => v === 0));
  assert.ok(r.control.every((v) => v === 0));
  assert.ok(drawPic(vga([])).visual.every((v) => v === 255));
  assert.equal(r.state.drawEnable, PicScreenFlags.Visual);
  assert.deepEqual([...r.state.priorityLines], [...DEFAULT_PRIORITY_BARS]);
  assert.deepEqual([...r.state.palettes.subarray(40, 80)], [...DEFAULT_EGA_PALETTE]);
});

test('lines: endpoints included, every direction, clipped to the screen', () => {
  const line = (xFrom, yFrom, xTo, yTo) => ({ type: 'line', xFrom, yFrom, xTo, yTo });
  const r = drawPic(ega([{ type: 'setVisual', palette: 0, index: 0 }, line(2, 1, 8, 1), line(3, 3, 3, 7), line(10, 0, 14, 4), line(20, 5, 15, 3)]));
  assert.deepEqual(art(r, r.visual, 0, 0, 22, 8), [
    '..........0...........',
    '..0000000..0..........',
    '............0.........',
    '...0.........0.00.....',
    '...0..........0..00...',
    '...0...............00.',
    '...0..................',
    '...0..................',
  ]);
  assert.equal(count(r.visual, 0), 7 + 5 + 5 + 6);
  // The same line drawn from either end doesn't necessarily cover the same pixels (as in the interpreter).
  const a = drawPic(ega([{ type: 'setVisual', palette: 0, index: 0 }, line(0, 0, 9, 3)]));
  assert.deepEqual(art(a, a.visual, 0, 0, 10, 4), ['00........', '..000.....', '.....000..', '........00']);
  // Off-screen parts are dropped, never wrapped.
  const c = drawPic(ega([{ type: 'setVisual', palette: 0, index: 0 }, line(-5, 10, 5, 10), line(315, 20, 330, 20), line(100, 185, 100, 300)]));
  assert.equal(count(c.visual, 0), 6 + 5 + 5);
  assert.equal(at(c, c.visual, 319, 10), 15);
});

test('EGA colours are dithered pairs taken from the palette', () => {
  const colors = Uint8Array.from(DEFAULT_EGA_PALETTE);
  colors[5] = 0x1e; // blue on odd pixels, yellow on even ones
  const r = drawPic(ega([
    { type: 'setPalette', palette: 0, colors },
    { type: 'setVisual', palette: 0, index: 5 },
    { type: 'line', xFrom: 0, yFrom: 0, xTo: 5, yTo: 0 },
    { type: 'line', xFrom: 0, yFrom: 1, xTo: 5, yTo: 1 },
  ]));
  assert.deepEqual(art(r, r.visual, 0, 0, 6, 2), ['e1e1e1', '1e1e1e']);
  assert.equal(r.state.egaColor, 0x1e);
  assert.equal(r.state.paletteOffset, 5);
  // Undithered rendering keeps the pair in every pixel.
  const u = drawPic(ega([{ type: 'setPalette', palette: 0, colors }, { type: 'setVisual', palette: 0, index: 5 }, { type: 'line', xFrom: 0, yFrom: 0, xTo: 5, yTo: 0 }]), { undithered: true });
  assert.deepEqual([...u.visual.subarray(0, 7)], [0x1e, 0x1e, 0x1e, 0x1e, 0x1e, 0x1e, 0xff]);
});

test('EGA palettes: palette number 0 means "the palette being drawn with"; set entries lock palette 0', () => {
  const p0 = Uint8Array.from(DEFAULT_EGA_PALETTE), p2 = Uint8Array.from(DEFAULT_EGA_PALETTE);
  p0[3] = 0x44;
  p2[3] = 0x22;
  const commands = [
    { type: 'setPalette', palette: 0, colors: p0 },
    { type: 'setPalette', palette: 2, colors: p2 },
    { type: 'setVisual', palette: 0, index: 3 },
    { type: 'line', xFrom: 0, yFrom: 0, xTo: 3, yTo: 0 },
    { type: 'setVisual', palette: 2, index: 3 },
    { type: 'line', xFrom: 0, yFrom: 1, xTo: 3, yTo: 1 },
  ];
  let r = drawPic(ega(commands));
  assert.deepEqual(art(r, r.visual, 0, 0, 4, 2), ['4444', '2222']);
  r = drawPic(ega(commands), { paletteNumber: 2 });
  assert.deepEqual(art(r, r.visual, 0, 0, 4, 2), ['2222', '2222']);
  // An entry of palette 0 that was set on its own is used whatever palette is being drawn.
  const locked = [...commands.slice(0, 2), { type: 'setPaletteEntry', palette: 0, index: 3, color: 0x55 }, ...commands.slice(2)];
  r = drawPic(ega(locked), { paletteNumber: 2 });
  assert.deepEqual(art(r, r.visual, 0, 0, 4, 2), ['5555', '5555']);
  // Redefining the palette in use changes the current colour; setting a single entry does not.
  r = drawPic(ega([
    { type: 'setVisual', palette: 0, index: 1 },
    { type: 'setPaletteEntry', palette: 0, index: 1, color: 0x66 },
    { type: 'line', xFrom: 0, yFrom: 0, xTo: 3, yTo: 0 },
    { type: 'setPalette', palette: 0, colors: p0.map((v, i) => (i === 1 ? 0x77 : v)) },
    { type: 'line', xFrom: 0, yFrom: 1, xTo: 3, yTo: 1 },
  ]));
  assert.deepEqual(art(r, r.visual, 0, 0, 4, 2), ['1111', '7777']);
});

test('priority and control screens follow the set / disable commands', () => {
  const r = drawPic(ega([
    { type: 'setVisual', palette: 0, index: 2 },
    { type: 'setPriority', value: 9 },
    { type: 'line', xFrom: 0, yFrom: 0, xTo: 4, yTo: 0 },
    { type: 'disableVisual' },
    { type: 'setControl', value: 5 },
    { type: 'line', xFrom: 0, yFrom: 1, xTo: 4, yTo: 1 },
    { type: 'disablePriority' },
    { type: 'line', xFrom: 0, yFrom: 2, xTo: 4, yTo: 2 },
    { type: 'disableControl' },
    { type: 'line', xFrom: 0, yFrom: 3, xTo: 4, yTo: 3 },
  ]));
  assert.deepEqual(art(r, r.visual, 0, 0, 5, 4), ['22222', '.....', '.....', '.....']);
  assert.deepEqual(art(r, r.priority, 0, 0, 5, 4, 0), ['99999', '99999', '.....', '.....']);
  assert.deepEqual(art(r, r.control, 0, 0, 5, 4, 0), ['.....', '55555', '55555', '.....']);
  assert.equal(r.state.drawEnable, 0);
  assert.equal(r.state.priorityValue, 9);
  assert.equal(r.state.controlValue, 5);
});

test('pens: shapes, sizes and textures', () => {
  const pen = (x, y, size, patternNR, usePattern, rectangle) => ({ type: 'pattern', x, y, size, patternNR, usePattern, rectangle });
  const black = { type: 'setVisual', palette: 0, index: 0 };
  let r = drawPic(ega([black, pen(10, 10, 0, 0, false, false)]));
  assert.equal(count(r.visual, 0), 1, 'the smallest round pen is one pixel');
  assert.equal(at(r, r.visual, 10, 10), 0);
  r = drawPic(ega([black, pen(10, 10, 0, 0, false, true)]));
  assert.deepEqual(art(r, r.visual, 9, 9, 4, 3), ['....', '.00.', '....'], 'the smallest square pen is two pixels');
  r = drawPic(ega([black, pen(10, 10, 2, 0, false, false), pen(30, 10, 2, 0, false, true)]));
  assert.deepEqual(art(r, r.visual, 7, 7, 8, 7), [
    '........',
    '..000...',
    '.00000..',
    '.00000..',
    '.00000..',
    '..000...',
    '........',
  ]);
  assert.deepEqual(art(r, r.visual, 27, 7, 8, 7), [
    '........',
    '.000000.',
    '.000000.',
    '.000000.',
    '.000000.',
    '.000000.',
    '........',
  ]);
  // The biggest pens: 16 x 15.
  r = drawPic(ega([black, pen(100, 100, 7, 0, false, true)]));
  assert.equal(count(r.visual, 0), 16 * 15);
  r = drawPic(ega([black, pen(100, 100, 7, 0, false, false)]));
  const solidCircle = count(r.visual, 0);
  assert.ok(solidCircle > 150 && solidCircle < 16 * 15);
  // Textured pens draw a subset of the solid shape that depends on the pattern number.
  const textured = (nr) => drawPic(ega([black, pen(100, 100, 7, nr, true, false)]));
  const t0 = textured(0), t1 = textured(1);
  assert.ok(count(t0.visual, 0) > 20 && count(t0.visual, 0) < solidCircle);
  assert.notDeepEqual(t0.visual, t1.visual);
  for (let i = 0; i < t0.visual.length; i++) if (t0.visual[i] === 0) assert.equal(r.visual[i], 0);
  // Pens are moved so that they fit on the screen (the extra column on the right may still fall off).
  r = drawPic(ega([black, pen(0, 0, 3, 0, false, true), pen(319, 189, 3, 0, false, true)]));
  assert.equal(count(r.visual, 0), 8 * 7 + 7 * 7);
  assert.equal(at(r, r.visual, 0, 0), 0);
  assert.equal(at(r, r.visual, 319, 189), 0);
});

test('fills stay inside their outline and stop at the screen edges', () => {
  const line = (xFrom, yFrom, xTo, yTo) => ({ type: 'line', xFrom, yFrom, xTo, yTo });
  const box = [line(10, 10, 30, 10), line(30, 10, 30, 25), line(30, 25, 10, 25), line(10, 25, 10, 10)];
  const r = drawPic(ega([{ type: 'setVisual', palette: 0, index: 0 }, ...box, { type: 'setVisual', palette: 0, index: 4 }, { type: 'fill', x: 20, y: 20 }]));
  assert.equal(count(r.visual, 4), 19 * 14);
  assert.equal(count(r.visual, 0), 2 * 21 + 2 * 14);
  assert.equal(at(r, r.visual, 9, 9), 15);
  // A fill outside fills everything else.
  const o = drawPic(ega([{ type: 'setVisual', palette: 0, index: 0 }, ...box, { type: 'setVisual', palette: 0, index: 4 }, { type: 'fill', x: 0, y: 0 }]));
  assert.equal(count(o.visual, 4), 320 * 190 - 21 * 16);
  assert.equal(count(o.visual, 15), 19 * 14);
  // A one pixel gap in the outline lets the fill out; a diagonal step does not (fills are 4-connected).
  const gap = [line(10, 10, 30, 10), line(30, 10, 30, 25), line(30, 25, 10, 25), line(10, 25, 10, 12)];
  const g = drawPic(ega([{ type: 'setVisual', palette: 0, index: 0 }, ...gap, { type: 'setVisual', palette: 0, index: 4 }, { type: 'fill', x: 20, y: 20 }]));
  assert.equal(count(g.visual, 15), 0);
  const diamond = [line(20, 10, 30, 20), line(30, 20, 20, 30), line(20, 30, 10, 20), line(10, 20, 20, 10)];
  const d = drawPic(ega([{ type: 'setVisual', palette: 0, index: 0 }, ...diamond, { type: 'setVisual', palette: 0, index: 4 }, { type: 'fill', x: 20, y: 20 }]));
  assert.equal(at(d, d.visual, 0, 0), 15);
  assert.equal(at(d, d.visual, 20, 11), 4);
});

test('fills: only white is fillable, white fills nothing, dithered fills terminate', () => {
  const line = (xFrom, yFrom, xTo, yTo) => ({ type: 'line', xFrom, yFrom, xTo, yTo });
  // Filling an already coloured area does nothing.
  let r = drawPic(ega([{ type: 'setVisual', palette: 0, index: 4 }, { type: 'fill', x: 5, y: 5 }, { type: 'setVisual', palette: 0, index: 2 }, { type: 'fill', x: 5, y: 5 }]));
  assert.ok(r.visual.every((v) => v === 4));
  // Filling with white (palette entry 31 is white/white) is a no-op, also on an empty priority screen.
  r = drawPic(ega([{ type: 'setVisual', palette: 0, index: 31 }, { type: 'fill', x: 5, y: 5 }]));
  assert.ok(r.visual.every((v) => v === 15));
  assert.ok(r.aux.every((v) => v === 0));
  // A colour that is half white (entry 25 = white/blue) fills the whole screen as a checkerboard, once.
  r = drawPic(ega([{ type: 'setVisual', palette: 0, index: 25 }, { type: 'fill', x: 160, y: 95 }]));
  assert.equal(count(r.visual, 9), 320 * 190 / 2);
  assert.equal(count(r.visual, 15), 320 * 190 / 2);
  assert.deepEqual(art(r, r.visual, 0, 0, 4, 2), ['9.9.', '.9.9']);
  // White lines don't stop a fill, coloured ones do.
  r = drawPic(ega([
    { type: 'setVisual', palette: 0, index: 31 }, line(0, 50, 319, 50),
    { type: 'setVisual', palette: 0, index: 1 }, line(0, 100, 319, 100),
    { type: 'setVisual', palette: 0, index: 2 }, { type: 'fill', x: 0, y: 0 },
  ]));
  assert.equal(count(r.visual, 2), 320 * 100);
  assert.equal(count(r.visual, 15), 320 * 89);
  // Fills that start off screen or on a boundary do nothing.
  r = drawPic(ega([{ type: 'setVisual', palette: 0, index: 1 }, line(0, 100, 319, 100), { type: 'setVisual', palette: 0, index: 2 },
    { type: 'fill', x: 5, y: 100 }, { type: 'fill', x: 400, y: 5 }, { type: 'fill', x: 5, y: 190 }, { type: 'fill', x: -1, y: 5 }]));
  assert.equal(count(r.visual, 2), 0);
});

test('fills on the priority and control screens', () => {
  const line = (xFrom, yFrom, xTo, yTo) => ({ type: 'line', xFrom, yFrom, xTo, yTo });
  // With the visual screen off, lines on the priority screen bound a priority fill...
  let r = drawPic(ega([
    { type: 'disableVisual' }, { type: 'setPriority', value: 3 }, line(0, 60, 319, 60),
    { type: 'setPriority', value: 7 }, { type: 'fill', x: 10, y: 100 },
  ]));
  assert.equal(count(r.priority, 7), 320 * 129);
  assert.equal(count(r.priority, 3), 320);
  assert.equal(count(r.priority, 0), 320 * 60);
  assert.ok(r.visual.every((v) => v === 15));
  // ... but when the visual screen is being filled too, only the picture's colours matter.
  r = drawPic(ega([
    { type: 'disableVisual' }, { type: 'setPriority', value: 3 }, line(0, 60, 319, 60),
    { type: 'setVisual', palette: 0, index: 2 }, { type: 'setPriority', value: 7 }, { type: 'fill', x: 10, y: 100 },
  ]));
  assert.ok(r.visual.every((v) => v === 2));
  assert.ok(r.priority.every((v) => v === 7));
  // Priority 0 / control 0 are "nothing": such a fill leaves those screens alone.
  r = drawPic(ega([
    { type: 'disableVisual' }, { type: 'setControl', value: 4 }, line(0, 60, 319, 60),
    { type: 'setControl', value: 0 }, { type: 'fill', x: 10, y: 100 },
  ]));
  assert.equal(count(r.control, 4), 320);
  assert.equal(count(r.control, 0), 320 * 189);
});

test('VGA: colour 255 is the fillable background', () => {
  const r = drawPic(vga([
    { type: 'setVisual', color: 17 }, { type: 'line', xFrom: 0, yFrom: 40, xTo: 319, yTo: 40 },
    { type: 'setVisual', color: 200 }, { type: 'fill', x: 0, y: 0 },
    { type: 'setVisual', color: 255 }, { type: 'fill', x: 0, y: 100 },
  ]));
  assert.equal(count(r.visual, 200), 320 * 40);
  assert.equal(count(r.visual, 17), 320);
  assert.equal(count(r.visual, 255), 320 * 149);
});

test('embedded bitmaps: placement, transparency, clipping, and fills stop at them', () => {
  const pixels = Uint8Array.from([1, 2, 3, 9, 9, 6, 7, 8, 5]);
  const bitmap = (x, y) => ({ type: 'drawBitmap', x, y, width: 3, height: 3, transparentColor: 9, pixels });
  let r = drawPic(vga([bitmap(10, 20)]));
  assert.deepEqual([...r.visual.subarray(20 * 320 + 10, 20 * 320 + 13)], [1, 2, 3]);
  assert.deepEqual([...r.visual.subarray(21 * 320 + 10, 21 * 320 + 13)], [255, 255, 6]);
  assert.deepEqual([...r.visual.subarray(22 * 320 + 10, 22 * 320 + 13)], [7, 8, 5]);
  assert.equal(count(r.visual, 255), 320 * 190 - 7);
  r = drawPic(vga([bitmap(318, 188), bitmap(-1, -2)]));
  assert.equal(at(r, r.visual, 318, 188), 1);
  assert.equal(at(r, r.visual, 319, 189), 255, 'transparent pixel');
  assert.equal(at(r, r.visual, 0, 0), 8);
  assert.equal(at(r, r.visual, 1, 0), 5);
  assert.equal(count(r.visual, 255), 320 * 190 - 2 - 2);
  // The rectangle of an image is a boundary for fills, even where the image is transparent or white.
  r = drawPic(vga([{ type: 'drawBitmap', x: 100, y: 50, width: 20, height: 10, transparentColor: 0, pixels: new Uint8Array(200).fill(255) }, { type: 'setVisual', color: 3 }, { type: 'fill', x: 0, y: 0 }]));
  assert.equal(count(r.visual, 3), 320 * 190, 'white image pixels still fill');
  r = drawPic(vga([{ type: 'drawBitmap', x: 100, y: 50, width: 20, height: 10, transparentColor: 0, pixels: new Uint8Array(200).fill(7) }, { type: 'setVisual', color: 3 }, { type: 'fill', x: 0, y: 0 }]));
  assert.equal(count(r.visual, 3), 320 * 190 - 200);
  assert.equal(count(r.visual, 7), 200);
});

test('circles draw closed outlines that hold a fill', () => {
  const r = drawPic(ega([
    { type: 'setVisual', palette: 0, index: 0 }, { type: 'circle', xFrom: 100, yFrom: 50, xTo: 160, yTo: 90 },
    { type: 'setVisual', palette: 0, index: 4 }, { type: 'fill', x: 130, y: 70 },
  ]));
  const filled = count(r.visual, 4);
  assert.ok(filled > 1500 && filled < 60 * 40, `filled ${filled}`);
  assert.equal(at(r, r.visual, 0, 0), 15);
});

test('drawCommandOverride draws previews without touching the pic state', () => {
  const screens = createPicScreens(320, 190);
  drawCommandOverride({ type: 'line', xFrom: 0, yFrom: 0, xTo: 3, yTo: 0 }, screens, { color: 0x1e, priority: 4, drawEnable: PicScreenFlags.Visual | PicScreenFlags.Priority });
  assert.deepEqual([...screens.visual.subarray(0, 5)], [0xe, 1, 0xe, 1, 15]);
  assert.deepEqual([...screens.priority.subarray(0, 5)], [4, 4, 4, 4, 0]);
  drawCommandOverride({ type: 'pattern', x: 50, y: 50, size: 1, patternNR: 0, usePattern: false, rectangle: true }, screens, { color: 0x22 });
  assert.equal(count(screens.visual, 2), 4 * 3);
});

// ---- incremental rendering -----------------------------------------------------------------------

function bigPic() {
  // A real room with ~600 commands.
  return loadSamplePics().find((p) => p.name === 'SCI0/Cave.bin').pic;
}

test('PicRenderer.seek matches drawPic at every position, in any order', () => {
  const pic = bigPic();
  const n = pic.commands.length;
  assert.ok(n > 400);
  const renderer = new PicRenderer(pic);
  assert.equal(renderer.commandCount, n);
  const expected = new Map();
  const check = (pos) => {
    if (!expected.has(pos)) expected.set(pos, hashRender(drawPic(pic, { upTo: pos })));
    const r = renderer.seek(pos);
    assert.equal(r.position, pos);
    assert.equal(hashRender(r), expected.get(pos), `position ${pos}`);
    assert.equal(renderer.position, pos);
  };
  let seed = 7;
  const rnd = (m) => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 8) % m;
  for (const pos of [0, n, 1, n - 1, 37, 36, 35, 300, 301, 299, 0, n]) check(pos);
  for (let i = 0; i < 150; i++) check(rnd(n + 1));
  // Sliding back and forth
  for (let pos = 200; pos >= 150; pos--) check(pos);
  for (let pos = 150; pos <= 200; pos++) check(pos);
  // -1 (and nothing) mean "everything"
  assert.equal(hashRender(renderer.seek(-1)), expected.get(n));
  assert.equal(hashRender(renderer.seek()), expected.get(n));
  // The state comes along.
  const state = renderer.stateAt(250);
  assert.deepEqual(state, drawPic(pic, { upTo: 250 }).state);
});

test('PicRenderer follows edits made anywhere in the command list', () => {
  const pic = bigPic();
  const n = pic.commands.length;
  const renderer = new PicRenderer(pic, { maxSnapshots: 16 });
  renderer.seek(n);
  const edit = (commands, pos) => {
    const edited = { ...pic, commands };
    renderer.setPic(edited);
    for (const p of [pos, commands.length, Math.max(0, pos - 1), Math.min(commands.length, pos + 1), 0]) {
      assert.equal(hashRender(renderer.seek(p)), hashRender(drawPic(edited, { upTo: p })), `position ${p}`);
    }
    return edited;
  };
  // Insert near the end, in the middle, at the start; remove; replace with an equal copy.
  const extra = [{ type: 'setVisual', palette: 0, index: 12 }, { type: 'line', xFrom: 0, yFrom: 0, xTo: 319, yTo: 189 }, { type: 'fill', x: 300, y: 5 }];
  edit([...pic.commands.slice(0, n - 3), ...extra, ...pic.commands.slice(n - 3)], n);
  edit([...pic.commands.slice(0, 200), ...extra, ...pic.commands.slice(200)], 203);
  edit([...extra, ...pic.commands], 3);
  edit(pic.commands.filter((_, i) => i < 100 || i >= 140), 100);
  edit(pic.commands.map((c, i) => (i === 50 ? { ...c } : c)), 51);
  // A deep copy of the whole pic (undo / redo) keeps the cache: nothing has to be redrawn.
  renderer.setPic(pic);
  renderer.seek(n);
  renderer.setPic(structuredClone(pic));
  assert.equal(renderer.position, n);
  assert.equal(hashRender(renderer.seek(n)), hashRender(drawPic(pic)));
  edit([], 0);
  edit(pic.commands, n);
});

test('PicRenderer: palette number, undithered, overlays, size changes', () => {
  const samples = loadSamplePics();
  const room = samples.find((p) => p.name === 'SCI0/Room 1.bin').pic;
  const renderer = new PicRenderer(room);
  const base = hashRender(renderer.seek());
  renderer.setPaletteNumber(1);
  assert.equal(hashRender(renderer.seek()), hashRender(drawPic(room, { paletteNumber: 1 })));
  renderer.setPaletteNumber(0).setUndithered(true);
  const u = renderer.seek();
  assert.equal(u.undithered, true);
  assert.equal(hashRender(u), hashRender(drawPic(room, { undithered: true })));
  renderer.setUndithered(false);
  assert.equal(hashRender(renderer.seek()), base);

  // An overlay draws on a copy: the cached render is untouched.
  const pos = 20;
  const before = clonePicScreens(renderer.seek(pos));
  const preview = { type: 'line', xFrom: 0, yFrom: 0, xTo: 319, yTo: 189 };
  const o = renderer.overlay(pos, (screens, state) => drawCommand(preview, screens, state));
  const direct = drawPic({ ...room, commands: [...room.commands.slice(0, pos), preview] });
  assert.equal(hashRender(o), hashRender(direct));
  assert.equal(hashRender(renderer.seek(pos)), hashRender(before));
  // ... and can show the finished picture with the preview in place.
  const full = renderer.overlay(pos, (screens, state) => drawCommand(preview, screens, state), { drawRest: true });
  assert.equal(hashRender(full), hashRender(drawPic({ ...room, commands: [...room.commands.slice(0, pos), preview, ...room.commands.slice(pos)] })));

  // Switching to a pic of another size / kind starts over.
  const big = samples.find((p) => p.name === 'SCI1.1/Black 200.bin').pic;
  renderer.setPic(big);
  const r = renderer.seek();
  assert.equal(r.height, 200);
  assert.equal(r.isVGA, true);
  assert.equal(hashRender(r), hashRender(drawPic(big)));
});

test('PicRenderer makes seeking cheap', () => {
  // 3000 commands, each a full-screen fill's worth of work would be slow to replay from scratch 300 times.
  const commands = [];
  for (let i = 0; i < 1000; i++) {
    commands.push({ type: 'setVisual', palette: 0, index: 1 + (i % 14) });
    commands.push({ type: 'line', xFrom: (i * 37) % 320, yFrom: 0, xTo: (i * 91) % 320, yTo: 189 });
    commands.push({ type: 'fill', x: (i * 53) % 320, y: (i * 29) % 190 });
  }
  const pic = ega(commands);
  const t0 = performance.now();
  const full = drawPic(pic);
  const fullMs = performance.now() - t0;
  const renderer = new PicRenderer(pic);
  assert.equal(hashRender(renderer.seek()), hashRender(full));
  const t1 = performance.now();
  let seeks = 0;
  for (let round = 0; round < 3; round++) {
    for (let pos = 3000; pos >= 2900; pos--, seeks++) renderer.seek(pos);
    for (let pos = 1500; pos <= 1600; pos++, seeks++) renderer.seek(pos);
  }
  const perSeek = (performance.now() - t1) / seeks;
  console.log(`full render of 3000 commands: ${fullMs.toFixed(1)}ms; average seek: ${perSeek.toFixed(2)}ms`);
  assert.equal(hashRender(renderer.seek(1234)), hashRender(drawPic(pic, { upTo: 1234 })));
  assert.ok(perSeek < Math.max(5, fullMs / 4), `seeking takes ${perSeek.toFixed(2)}ms against ${fullMs.toFixed(1)}ms for a full render`);
});

test('commandIndexAtPoint finds the command that last changed a pixel', () => {
  const pic = ega([
    { type: 'setVisual', palette: 0, index: 0 },
    { type: 'line', xFrom: 0, yFrom: 10, xTo: 319, yTo: 10 },
    { type: 'setVisual', palette: 0, index: 4 },
    { type: 'fill', x: 5, y: 5 },
    { type: 'setVisual', palette: 0, index: 2 },
    { type: 'line', xFrom: 50, yFrom: 0, xTo: 50, yTo: 189 },
    { type: 'disableVisual' }, { type: 'setPriority', value: 6 },
    { type: 'line', xFrom: 0, yFrom: 100, xTo: 319, yTo: 100 },
  ]);
  assert.equal(commandIndexAtPoint(pic, 100, 10), 1);
  assert.equal(commandIndexAtPoint(pic, 100, 5), 3);
  assert.equal(commandIndexAtPoint(pic, 50, 5), 5);
  assert.equal(commandIndexAtPoint(pic, 50, 5, { upTo: 5 }), 3);
  assert.equal(commandIndexAtPoint(pic, 100, 150), -1);
  assert.equal(commandIndexAtPoint(pic, 100, 100), -1);
  assert.equal(commandIndexAtPoint(pic, 100, 100, { screen: PicScreen.Priority }), 8);
  assert.equal(commandIndexAtPoint(pic, 1000, 5), -1);
  assert.equal(new PicRenderer(pic).commandIndexAtPoint(100, 5), 3);
});

// ---- helpers -------------------------------------------------------------------------------------

test('priority bands', () => {
  assert.equal(priorityFromY(0), 0);
  assert.equal(priorityFromY(42), 0);
  assert.equal(priorityFromY(43), 1);
  assert.equal(priorityFromY(52), 1);
  assert.equal(priorityFromY(53), 2);
  assert.equal(priorityFromY(179), 13);
  assert.equal(priorityFromY(180), 14);
  assert.equal(priorityFromY(189), 14);
  assert.equal(yFromPriority(0), 0);
  assert.equal(yFromPriority(1), 43);
  assert.equal(yFromPriority(14), 180);
  assert.equal(yFromPriority(15), 180);
  for (let p = 1; p <= 14; p++) {
    assert.equal(priorityFromY(yFromPriority(p)), p);
    assert.equal(priorityFromY(yFromPriority(p) - 1), p - 1);
    const range = priorityBandRange(p);
    assert.equal(priorityFromY(range.top), p);
    assert.equal(priorityFromY(range.bottom - 1), p);
  }
  assert.deepEqual(priorityBandRange(0), { top: 0, bottom: 43 });
  assert.deepEqual(priorityBandRange(14), { top: 180, bottom: 190 });
  assert.deepEqual(priorityBandRange(14, DEFAULT_PRIORITY_BARS, 200), { top: 180, bottom: 200 });
  // Custom bars, as a pic sets them.
  const bars = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140];
  const r = drawPic(ega([{ type: 'setPriorityBars', bars }]));
  assert.deepEqual([...r.state.priorityLines], bars);
  assert.equal(priorityFromY(35, r.state.priorityLines), 3);
  assert.equal(yFromPriority(3, r.state.priorityLines), 30);
});

test('conversion to RGBA', () => {
  const r = drawPic(ega([{ type: 'setVisual', palette: 0, index: 4 }, { type: 'line', xFrom: 0, yFrom: 0, xTo: 0, yTo: 0 }]));
  const rgba = picScreenToRGBA(r, PicScreen.Visual, ega([]));
  assert.ok(rgba instanceof Uint8ClampedArray);
  assert.equal(rgba.length, 320 * 190 * 4);
  assert.deepEqual([...rgba.subarray(0, 8)], [...EGA_COLORS[4], 255, ...EGA_COLORS[15], 255]);
  assert.equal(picScreenToRGBA(r, PicScreen.Visual, ega([]), { out: rgba }), rgba, 'the output buffer is reused');
  assert.deepEqual([...picScreenToRGBA(r, PicScreen.Priority, ega([])).subarray(0, 4)], [0, 0, 0, 255]);
  assert.equal(EGA_COLORS_RGBA32.length, 256);
  assert.equal(EGA_COLORS_RGBA32[17], EGA_COLORS_RGBA32[1]);

  // VGA: the pic's palette, except that 0 is black and 255 white.
  const game = loadTemplateGame('sci11');
  const pic = readPic(game.getData(ResourceType.Pic, 110), game.version);
  const colors = getVisualColors(pic, { palette: getMergedPalette(pic.palette, loadGlobalPalette(game)) });
  assert.equal(colors.length, 256);
  assert.equal(colors[0], 0xff000000);
  assert.equal(colors[255], 0xffffffff);
  const used = pic.palette.colors.findIndex((c, i) => i > 0 && i < 255 && c.used && (c.r || c.g || c.b));
  const c = pic.palette.colors[used];
  assert.equal(colors[used], (0xff000000 | (c.b << 16) | (c.g << 8) | c.r) >>> 0);
  assert.deepEqual([...screenToRGBA(Uint8Array.of(255, 0), colors)], [255, 255, 255, 255, 0, 0, 0, 255]);

  // Undithered EGA uses the mixed colours.
  assert.deepEqual(EGA_MIXED_COLORS[0x00], [0, 0, 0]);
  assert.deepEqual(EGA_MIXED_COLORS[0xff], [255, 255, 255]);
  assert.deepEqual(EGA_MIXED_COLORS[0x1e], EGA_MIXED_COLORS[0xe1]);
  const u = drawPic(ega([{ type: 'setVisual', palette: 0, index: 9 }, { type: 'line', xFrom: 0, yFrom: 0, xTo: 0, yTo: 0 }]), { undithered: true });
  assert.deepEqual([...picScreenToRGBA(u, PicScreen.Visual, ega([])).subarray(0, 3)], EGA_MIXED_COLORS[0x99]);
});

test('fake ego: views and boxes are hidden behind higher priorities', () => {
  const pic = ega([{ type: 'disableVisual' }, { type: 'setPriority', value: 10 }, { type: 'line', xFrom: 0, yFrom: 100, xTo: 319, yTo: 100 }]);
  const cel = { width: 4, height: 6, transparentColor: 3, pixels: new Uint8Array(24).fill(5), placement: { x: 0, y: 0 } };
  cel.pixels[0] = 3;
  const screens = clonePicScreens(drawPic(pic));
  const rect = drawViewWithPriority(screens, 8, 50, 102, cel);
  assert.deepEqual(rect, { left: 48, top: 97, right: 52, bottom: 103 });
  assert.equal(at(screens, screens.visual, 48, 97), 15, 'transparent pixel');
  assert.equal(at(screens, screens.visual, 49, 97), 5);
  assert.equal(at(screens, screens.visual, 49, 100), 15, 'hidden behind the priority 10 line');
  assert.equal(at(screens, screens.visual, 49, 102), 5);
  const front = clonePicScreens(drawPic(pic));
  drawViewWithPriority(front, 10, 50, 102, cel);
  assert.equal(at(front, front.visual, 49, 100), 5);

  const box = clonePicScreens(drawPic(pic));
  drawBoxWithPriority(box, 6, 100, 110, 20, 30);
  assert.equal(at(box, box.visual, 90, 80), 15, 'border');
  assert.equal(at(box, box.visual, 100, 95), 6, 'inside: the priority colour');
  assert.equal(at(box, box.visual, 100, 100), 15, 'hidden behind the line');

  const plain = new Uint8Array(100).fill(15);
  drawImageWithPriority(plain, null, 10, 10, 0, 8, 8, cel);
  assert.equal(plain[8 * 10 + 9], 5);
  assert.equal(count(plain, 5), 3);
});

test('commandsEqual compares by value', () => {
  for (const { pic } of [...loadTemplatePics(), ...loadSamplePics()]) {
    const copy = structuredClone(pic);
    pic.commands.forEach((c, i) => assert.ok(commandsEqual(c, copy.commands[i]), JSON.stringify(c).slice(0, 80)));
  }
  assert.ok(!commandsEqual({ type: 'fill', x: 1, y: 2 }, { type: 'fill', x: 1, y: 3 }));
  assert.ok(!commandsEqual({ type: 'setVisual', color: 1 }, { type: 'setVisual', palette: 0, index: 1 }));
  const a = { type: 'drawBitmap', x: 0, y: 0, width: 2, height: 1, transparentColor: 0, pixels: Uint8Array.of(1, 2) };
  assert.ok(!commandsEqual(a, { ...a, pixels: Uint8Array.of(1, 3) }));
  assert.ok(!commandsEqual({ type: 'setPriorityBars', bars: [1, 2] }, { type: 'setPriorityBars', bars: [1, 3] }));
});

test('state helpers', () => {
  const state = createPicState(2);
  assert.equal(state.paletteToDraw, 2);
  const copy = clonePicState(state);
  copy.palettes[0] = 0x99;
  copy.priorityLines[0] = 1;
  assert.equal(state.palettes[0], 0);
  assert.equal(state.priorityLines[0], 43);
  const screens = createPicScreens(320, 200, { isVGA: true });
  assert.equal(screens.visual.length, 64000);
  drawCommands([{ type: 'setVisual', color: 9 }, { type: 'fill', x: 0, y: 0 }], screens, state);
  assert.ok(screens.visual.every((v) => v === 9));
});

// ---- optional: SCICompanion's own test pictures ---------------------------------------------------

function readBmp8(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dataOffset = dv.getUint32(10, true);
  const width = dv.getInt32(18, true);
  let height = dv.getInt32(22, true);
  const compression = dv.getUint32(30, true);
  assert.equal(dv.getUint16(28, true), 8, '8 bits per pixel');
  const topDown = height < 0;
  height = Math.abs(height);
  const pixels = new Uint8Array(width * height);
  const stride = (width + 3) & ~3;
  const row = (y) => (topDown ? y : height - 1 - y) * width;
  if (compression === 0) {
    for (let y = 0; y < height; y++) pixels.set(bytes.subarray(dataOffset + y * stride, dataOffset + y * stride + width), row(y));
  } else {
    assert.equal(compression, 1, 'RLE8');
    let p = dataOffset, x = 0, y = 0;
    for (;;) {
      const n = bytes[p++], v = bytes[p++];
      if (n > 0) {
        for (let i = 0; i < n; i++) pixels[row(y) + x++] = v;
      } else if (v === 0) {
        x = 0;
        y++;
      } else if (v === 1) {
        break;
      } else if (v === 2) {
        x += bytes[p++];
        y += bytes[p++];
      } else {
        for (let i = 0; i < v; i++) pixels[row(y) + x++] = bytes[p++];
        if (v & 1) p++;
      }
    }
  }
  return { width, height, pixels };
}

// SCICompanion's repository has UnitTests/Files/Pics: pics from real games together with bitmaps of what
// SCICompanion renders for each screen. Point PIC_REFERENCE_DIR at that folder to compare pixel by pixel.
const referenceDir = process.env.PIC_REFERENCE_DIR;

test('renders match SCICompanion\'s reference bitmaps', { skip: !(referenceDir && existsSync(referenceDir)) && 'set PIC_REFERENCE_DIR to SCICompanion/UnitTests/Files/Pics' }, () => {
  const sets = [
    ['SCI0', versions.sciVersion0], ['SCI1.0/EGA', versions.sciVersion1_EarlyEGA], ['SCI1.0/Early', versions.sciVersion1_Early],
    ['SCI1.0/Mid', versions.sciVersion1_Mid], ['SCI1.1', versions.sciVersion1_1],
  ];
  let compared = 0;
  for (const [dir, version] of sets) {
    const folder = join(referenceDir, dir);
    if (!existsSync(folder)) continue;
    for (const file of readdirSync(folder).filter((f) => !f.endsWith('.bmp')).sort()) {
      const pic = readPic(patchPayload(new Uint8Array(readFileSync(join(folder, file)))), version);
      // Both as loaded and after a save / load cycle, like the original's two tests.
      for (const p of [pic, readPic(writePic(pic, version), version)]) {
        const r = drawPic(p);
        for (const [suffix, buffer] of [['vis', r.visual], ['pri', r.priority], ['ctl', r.control]]) {
          const path = join(folder, `${file}-${suffix}.bmp`);
          if (!existsSync(path)) continue;
          const bmp = readBmp8(new Uint8Array(readFileSync(path)));
          assert.equal(bmp.width, r.width, path);
          assert.equal(bmp.height, r.height, path);
          let diffs = 0, first = -1;
          for (let i = 0; i < buffer.length; i++) {
            if (buffer[i] !== bmp.pixels[i]) {
              diffs++;
              if (first < 0) first = i;
            }
          }
          assert.equal(diffs, 0, `${dir}/${file} ${suffix}: ${diffs} pixels differ, first at (${first % r.width}, ${Math.trunc(first / r.width)})`);
          compared++;
        }
      }
    }
  }
  assert.ok(compared > 0, 'no reference pictures found');
  console.log(`${compared} screens identical to SCICompanion's reference bitmaps`);
});

// ---- optional: real games ------------------------------------------------------------------------

function effectiveVersion(game) {
  // Guard against a wrongly detected pic format: the pics themselves say what they are.
  const votes = [0, 0, 0];
  for (const r of game.list(ResourceType.Pic)) {
    try { votes[sniffPicFormat(r.data)]++; } catch { /* undecodable */ }
  }
  return { ...game.version, PicFormat: votes.indexOf(Math.max(...votes)) };
}

const extraGames = listExtraGameFolders();

test('extra games: every pic renders', { skip: extraGames.length === 0 && 'set SCI_TEST_GAMES to run' }, () => {
  const summary = [];
  for (const folder of extraGames) {
    let game;
    try {
      game = new Game(readFolder(folder));
    } catch (e) {
      summary.push(`${basename(folder)}: could not be loaded (${e.message})`);
      continue;
    }
    const version = effectiveVersion(game);
    let rendered = 0, commands = 0, ms = 0, blank = 0;
    const pics = game.list(ResourceType.Pic);
    for (const res of pics) {
      let bytes;
      try { bytes = res.data; } catch { continue; }
      const name = `${basename(folder)} pic ${res.number}`;
      const pic = readPic(bytes, version);
      const t0 = performance.now();
      const r = drawPic(pic);
      ms += performance.now() - t0;
      assert.equal(r.visual.length, pic.width * pic.height, name);
      assert.ok(r.priority.every((v) => v < 16), `${name}: priority values`);
      if (!pic.isVGA) assert.ok(r.visual.every((v) => v < 16), `${name}: EGA visual values`);
      assert.equal(hashRender(drawPic(pic)), hashRender(r), `${name}: deterministic`);
      // Stepping through with the incremental renderer ends in the same picture.
      const renderer = new PicRenderer(pic);
      const n = pic.commands.length;
      for (const pos of [n >> 1, n >> 2, n, (n * 3) >> 2]) renderer.seek(pos);
      assert.equal(hashRender(renderer.seek(n)), hashRender(r), `${name}: incremental`);
      if (new Set(r.visual).size < 2) blank++;
      rendered++;
      commands += n;
    }
    summary.push(`${basename(folder)} [PicFormat ${version.PicFormat}]: ${rendered}/${pics.length} pics rendered (${blank} blank), ${commands} commands, ${(ms / Math.max(1, rendered)).toFixed(2)}ms per pic`);
  }
  console.log(summary.join('\n'));
});
