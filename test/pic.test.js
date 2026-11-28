import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { loadTemplateGame, vendorDir, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { PicFormat, sciVersion0, sciVersion1_Early, sciVersion1_1, sciVersion1_EarlyEGA } from '../src/lib/core/version.js';
import { createPalette } from '../src/lib/resources/palette.js';
import {
  readPic, writePic, createPic, createDefaultPic, clonePic, validatePic, sniffPicFormat, circleToLines, getPicTraits,
  DEFAULT_PRIORITY_BARS, DEFAULT_EGA_PALETTE,
} from '../src/lib/resources/pic.js';
import { drawPic } from '../src/lib/resources/pic-render.js';

/** Payload of a sample ".bin" file: a patch file, whose second byte says how much header precedes the data. */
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
      out.push({ name: `${dir}/${file}`, version, bytes: patchPayload(new Uint8Array(readFileSync(join(folder, file)))) });
    }
  }
  return out;
}

function loadTemplatePics() {
  const out = [];
  for (const which of ['sci0', 'sci11']) {
    const game = loadTemplateGame(which);
    for (const r of game.list(ResourceType.Pic)) out.push({ name: `${which} pic ${r.number}`, version: game.version, bytes: r.data });
  }
  return out;
}

const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

function assertSameRender(a, b, name) {
  assert.deepEqual(b.visual, a.visual, `${name}: visual`);
  assert.deepEqual(b.priority, a.priority, `${name}: priority`);
  assert.deepEqual(b.control, a.control, `${name}: control`);
}

/** read -> write -> read gives the same model and the same picture; writing is stable. */
function roundTrip(name, bytes, version) {
  const pic = readPic(bytes, version);
  const out = writePic(pic, version);
  const pic2 = readPic(out, version);
  assert.deepEqual(pic2, pic, `${name}: model changed by a round trip`);
  assert.ok(sameBytes(writePic(pic2, version), out), `${name}: second write differs from the first`);
  assertSameRender(drawPic(pic), drawPic(pic2), name);
  return { pic, out, exact: sameBytes(out, bytes) };
}

// Files SCICompanion's own serialiser produced come back byte for byte. The others were written by other
// tools (or other versions) that grouped commands differently - e.g. one opcode per fill, medium-size
// line coordinates where short ones would do, or a pen-style opcode that no pen command follows.
const BYTE_EXACT = new Set([
  'sci0 pic 800', 'sci11 pic 100', 'sci11 pic 110', 'sci11 pic 200',
  'SCI0/Black Screen.bin', 'SCI0/Cave.bin', 'SCI1.1/Black 200.bin', 'SCI1.1/Room 1.bin',
]);

test('template and sample pics round-trip', () => {
  const all = [...loadTemplatePics(), ...loadSamplePics()];
  assert.ok(all.length >= 15);
  const exact = [];
  for (const { name, version, bytes } of all) {
    const r = roundTrip(name, bytes, version);
    assert.ok(r.pic.commands.length > 0, name);
    if (r.exact) exact.push(name);
    if (BYTE_EXACT.has(name)) assert.ok(r.exact, `${name}: expected a byte-exact round trip`);
  }
  assert.deepEqual(exact.sort(), [...BYTE_EXACT].sort());
});

test('pic shapes: EGA template pic', () => {
  const game = loadTemplateGame('sci0');
  const pic = readPic(game.getData(ResourceType.Pic, 800), game.version);
  assert.equal(pic.isVGA, false);
  assert.equal(pic.width, 320);
  assert.equal(pic.height, 190);
  assert.equal(pic.palette, null);
  assert.equal(pic.commands.filter((c) => c.type === 'setPaletteEntry').length, 40);
  assert.deepEqual(pic.commands[0], { type: 'setPaletteEntry', palette: 0, index: 0, color: 0x00 });
  const fill = pic.commands.at(-1);
  assert.equal(fill.type, 'fill');
});

test('pic shapes: SCI1.1 template pics', () => {
  const game = loadTemplateGame('sci11');
  const pic = readPic(game.getData(ResourceType.Pic, 100), game.version);
  assert.equal(pic.isVGA, true);
  assert.equal(pic.height, 200, 'a 200 line background makes the pic 200 high');
  assert.deepEqual(pic.commands.map((c) => c.type), ['setPriorityBars', 'drawBitmap']);
  assert.equal(pic.commands[0].bars.length, 14);
  const bitmap = pic.commands[1];
  assert.equal(bitmap.width, 320);
  assert.equal(bitmap.height, 200);
  assert.equal(bitmap.pixels.length, 320 * 200);
  assert.equal(pic.palette.colors.length, 256);
  // Pic 0 only has a stub where its palette should be; it still gets a (blank) palette that round-trips.
  const pic0 = readPic(game.getData(ResourceType.Pic, 0), game.version);
  assert.ok(pic0.palette);
  assert.deepEqual(pic0.commands.map((c) => c.type), ['setPriorityBars', 'setVisual', 'disablePriority', 'disableControl', 'fill']);
});

test('line encoding picks short / medium / long forms like the original', () => {
  const line = (xFrom, yFrom, xTo, yTo) => ({ type: 'line', xFrom, yFrom, xTo, yTo });
  const pic = createPic(sciVersion0);
  pic.commands = [
    line(0, 0, 5, 5), line(5, 5, 10, 2), // short, continued
    line(10, 2, 100, 100), // too far for the short form: new opcode, medium
    line(100, 100, 101, 101), // continues the medium run
    line(101, 101, 319, 189), // long
    line(319, 189, 318, 188), // continues the long run
    line(7, 7, 8, 8), // doesn't start where the last one ended: new opcode
  ];
  const bytes = writePic(pic, sciVersion0);
  assert.deepEqual([...bytes], [
    0xf7, 0x00, 0, 0, 0x55, 0x5b,
    0xf5, 0x00, 10, 2, 98, 90, 1, 1,
    0xf6, 0x00, 101, 101, 0x10, 0x3f, 189, 0x10, 0x3e, 188,
    0xf7, 0x00, 7, 7, 0x11,
    0xff,
  ]);
  assert.deepEqual(readPic(bytes, sciVersion0).commands, pic.commands);
});

test('relative coordinates going up and left', () => {
  const pic = createPic(sciVersion0);
  pic.commands = [
    { type: 'line', xFrom: 300, yFrom: 100, xTo: 294, yTo: 93 }, // short: -6, -7
    { type: 'line', xFrom: 200, yFrom: 150, xTo: 73, yTo: 39 }, // medium: -127, -111
  ];
  const bytes = writePic(pic, sciVersion0);
  assert.deepEqual([...bytes], [0xf7, 0x10, 300 & 0xff, 100, 0xef, 0xf5, 0x00, 200, 150, 0x80 | 111, 0x81, 0xff]);
  assert.deepEqual(readPic(bytes, sciVersion0).commands, pic.commands);
});

test('fills, colours and palette entries are grouped under one opcode', () => {
  const pic = createPic(sciVersion0);
  pic.commands = [
    { type: 'setPaletteEntry', palette: 0, index: 1, color: 0x12 },
    { type: 'setPaletteEntry', palette: 1, index: 39, color: 0xfe },
    { type: 'setVisual', palette: 1, index: 39 },
    { type: 'setPriority', value: 14 },
    { type: 'setControl', value: 3 },
    { type: 'fill', x: 10, y: 20 },
    { type: 'fill', x: 300, y: 189 },
    { type: 'disableVisual' }, { type: 'disablePriority' }, { type: 'disableControl' },
  ];
  const bytes = writePic(pic, sciVersion0);
  assert.deepEqual([...bytes], [
    0xfe, 0x00, 1, 0x12, 79, 0xfe,
    0xf0, 79, 0xf2, 14, 0xfb, 3,
    0xf8, 0x00, 10, 20, 0x10, 44, 189,
    0xf1, 0xf3, 0xfc, 0xff,
  ]);
  assert.deepEqual(readPic(bytes, sciVersion0).commands, pic.commands);
});

test('pen commands: set-pattern opcode only when the style changes, relative forms', () => {
  const pen = (x, y, size, patternNR, usePattern, rectangle) => ({ type: 'pattern', x, y, size, patternNR, usePattern, rectangle });
  const pic = createPic(sciVersion0);
  pic.commands = [
    pen(10, 10, 2, 0, false, false), pen(12, 13, 2, 0, false, false), // short relative
    pen(100, 100, 2, 0, false, false), // too far: new opcode, same style (no f9)
    { type: 'setVisual', palette: 0, index: 3 },
    pen(50, 50, 5, 7, true, true), pen(60, 40, 5, 9, true, true), // textured: number byte before each
    pen(61, 41, 5, 119, true, true),
  ];
  const bytes = writePic(pic, sciVersion0);
  assert.deepEqual([...bytes], [
    0xf9, 0x02, 0xf4, 0x00, 10, 10, 0x23,
    0xfa, 0x00, 100, 100,
    0xf0, 3,
    0xf9, 0x35, 0xfd, 14, 0x00, 50, 50, 18, 0x80 | 10, 10, 238, 1, 1,
    0xff,
  ]);
  assert.deepEqual(readPic(bytes, sciVersion0).commands, pic.commands);
});

test('pen pattern numbers of 120 and up survive a round trip', () => {
  const pic = createPic(sciVersion0);
  pic.commands = [
    { type: 'pattern', x: 10, y: 10, size: 1, patternNR: 3, usePattern: true, rectangle: false },
    { type: 'pattern', x: 11, y: 11, size: 1, patternNR: 127, usePattern: true, rectangle: false },
    { type: 'pattern', x: 12, y: 12, size: 1, patternNR: 4, usePattern: true, rectangle: false },
  ];
  assert.deepEqual(readPic(writePic(pic, sciVersion0), sciVersion0).commands, pic.commands);
});

test('circles are saved as lines', () => {
  const pic = createPic(sciVersion0);
  const circle = { type: 'circle', xFrom: 100, yFrom: 50, xTo: 140, yTo: 80 };
  pic.commands = [circle];
  const lines = circleToLines(circle);
  assert.ok(lines.length > 20);
  for (let i = 1; i < lines.length; i++) {
    assert.equal(lines[i].xFrom, lines[i - 1].xTo);
    assert.equal(lines[i].yFrom, lines[i - 1].yTo);
  }
  assert.equal(lines.at(-1).xTo, lines[0].xFrom);
  assert.equal(lines.at(-1).yTo, lines[0].yFrom);
  for (const l of lines) assert.ok(l.xTo >= 99 && l.xTo <= 141 && l.yTo >= 49 && l.yTo <= 81, JSON.stringify(l));
  assert.deepEqual(readPic(writePic(pic, sciVersion0), sciVersion0).commands, lines);
  // A degenerate circle doesn't hang.
  assert.ok(circleToLines({ type: 'circle', xFrom: 5, yFrom: 5, xTo: 5, yTo: 5 }).length >= 1);
});

function testBitmap(width, height, transparentColor, colors) {
  const pixels = new Uint8Array(width * height);
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // A mix of long runs, transparent areas, pairs and noise - everything the encoder distinguishes.
      let v;
      if (y % 7 === 0) v = transparentColor;
      else if (y % 7 === 1) v = (x >> 4) % colors;
      else if (y % 7 === 2) v = (x >> 1) % colors;
      else if (y % 7 === 3) v = rnd() % 3 === 0 ? transparentColor : rnd() % colors;
      else v = rnd() % colors;
      pixels[y * width + x] = v;
    }
  }
  return pixels;
}

test('SCI1 VGA pic: palette, embedded bitmaps and priority bars round-trip', () => {
  const pic = createPic(sciVersion1_Early);
  assert.equal(pic.isVGA, true);
  pic.palette = createPalette();
  for (let i = 0; i < 256; i++) pic.palette.colors[i] = { r: i, g: 255 - i, b: (i * 7) & 0xff, used: i % 3 ? 1 : 0 };
  pic.commands = [
    { type: 'setPriorityBars', bars: [...DEFAULT_PRIORITY_BARS] },
    { type: 'drawBitmap', x: 0, y: 0, width: 320, height: 190, transparentColor: 255, pixels: testBitmap(320, 190, 255, 200) },
    { type: 'setVisual', color: 200 },
    { type: 'setPriority', value: 5 },
    { type: 'line', xFrom: 0, yFrom: 0, xTo: 319, yTo: 189 },
    { type: 'drawBitmap', x: 301, y: 17, width: 13, height: 9, transparentColor: 3, pixels: testBitmap(13, 9, 3, 8), unknown: Uint8Array.of(1, 2, 3) },
    { type: 'pattern', x: 9, y: 9, size: 3, patternNR: 0, usePattern: false, rectangle: true },
    { type: 'fill', x: 1, y: 100 },
  ];
  const bytes = writePic(pic, sciVersion1_Early);
  assert.equal(bytes[0], 0xfe);
  assert.equal(bytes[1], 0x02);
  assert.equal(sniffPicFormat(bytes), PicFormat.VGA1);
  const back = readPic(bytes, sciVersion1_Early);
  assert.deepEqual(back.commands, pic.commands);
  assert.deepEqual(back.palette.colors, pic.palette.colors);
  roundTrip('synthetic VGA1', bytes, sciVersion1_Early);
});

test('SCI1 EGA pic: embedded EGA bitmap and priority bars use the EGA opcodes', () => {
  const pic = createPic(sciVersion1_EarlyEGA);
  assert.equal(pic.isVGA, false);
  pic.commands = [
    { type: 'setPriorityBars', bars: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140] },
    { type: 'drawBitmap', x: 5, y: 6, width: 33, height: 12, transparentColor: 4, pixels: testBitmap(33, 12, 4, 16) },
    { type: 'setVisual', palette: 0, index: 5 },
  ];
  const bytes = writePic(pic, sciVersion1_EarlyEGA);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xfe, 0x08]);
  assert.deepEqual([...bytes.subarray(16, 18)], [0xfe, 0x07]);
  assert.deepEqual(readPic(bytes, sciVersion1_EarlyEGA).commands, pic.commands);
});

test('SCI1.1 pic: header, cel, palette and vector data', () => {
  const pic = createPic(sciVersion1_1);
  pic.palette = createPalette();
  for (let i = 0; i < 256; i++) pic.palette.colors[i] = { r: i, g: i, b: 255 - i, used: 1 };
  pic.commands = [
    { type: 'setPriorityBars', bars: [300, 53, 64, 74, 85, 96, 106, 117, 127, 138, 149, 159, 170, 1000] },
    { type: 'drawBitmap', x: 0, y: 0, width: 320, height: 200, transparentColor: 255, pixels: testBitmap(320, 200, 255, 250) },
    { type: 'disableVisual' },
    { type: 'setPriority', value: 3 },
    { type: 'line', xFrom: 0, yFrom: 100, xTo: 319, yTo: 100 },
    { type: 'setControl', value: 2 },
    { type: 'fill', x: 3, y: 150 },
  ];
  const bytes = writePic(pic, sciVersion1_1);
  assert.equal(sniffPicFormat(bytes), PicFormat.VGA1_1);
  const dv = new DataView(bytes.buffer);
  assert.equal(dv.getUint16(0, true), 0x26);
  assert.equal(bytes[2], 16);
  assert.equal(bytes[3], 14);
  assert.equal(bytes[4], 1, 'cel count');
  assert.equal(dv.getUint32(32, true), 72, 'cel header right after the priority bands');
  assert.equal(dv.getUint32(16, true) + dv.getUint32(12, true), bytes.length, 'vector data runs to the end');
  const back = readPic(bytes, sciVersion1_1);
  assert.equal(back.height, 200);
  assert.deepEqual(back.commands, pic.commands);
  assert.deepEqual(back.palette.colors, pic.palette.colors);
  roundTrip('synthetic VGA1.1', bytes, sciVersion1_1);

  // Without a background the pic keeps the default size, and a missing bars command is filled in.
  const plain = createPic(sciVersion1_1);
  plain.commands = [{ type: 'setVisual', color: 1 }];
  const plainBack = readPic(writePic(plain, sciVersion1_1), sciVersion1_1);
  assert.equal(plainBack.height, 190);
  assert.equal(plainBack.palette, null);
  assert.deepEqual(plainBack.commands, [{ type: 'setPriorityBars', bars: [...DEFAULT_PRIORITY_BARS] }, { type: 'setVisual', color: 1 }]);
});

test('commands a format cannot hold are rejected with a clear message', () => {
  const vga11 = createPic(sciVersion1_1);
  vga11.commands = [{ type: 'pattern', x: 1, y: 1, size: 0, patternNR: 0, usePattern: false, rectangle: false }];
  assert.throws(() => writePic(vga11, sciVersion1_1), /pen commands/);
  const vga = createPic(sciVersion1_Early);
  vga.commands = [{ type: 'setPalette', palette: 0, colors: Uint8Array.from(DEFAULT_EGA_PALETTE) }];
  assert.throws(() => writePic(vga, sciVersion1_Early), /EGA/);
  assert.throws(() => readPic(new Uint8Array(100), { PicFormat: PicFormat.VGA2 }), /not supported/);
});

test('truncated and garbage data does not throw', () => {
  for (const { name, version, bytes } of [...loadTemplatePics(), ...loadSamplePics()]) {
    if (version.PicFormat === PicFormat.VGA1_1) continue;
    for (const cut of [1, 2, 3, 7, bytes.length >> 1, bytes.length - 1]) {
      const pic = readPic(bytes.subarray(0, cut), version);
      assert.ok(Array.isArray(pic.commands), name);
      drawPic(pic);
    }
  }
  let seed = 99;
  for (let n = 0; n < 200; n++) {
    const junk = new Uint8Array(64 + (n % 64));
    for (let i = 0; i < junk.length; i++) junk[i] = (seed = (seed * 1664525 + 1013904223) >>> 0) >>> 24;
    for (const version of [sciVersion0, sciVersion1_Early]) {
      let pic;
      try {
        pic = readPic(junk, version);
      } catch (e) {
        assert.ok(e instanceof Error && !(e instanceof RangeError) && !(e instanceof TypeError), String(e));
        continue;
      }
      drawPic(pic);
    }
  }
  assert.throws(() => readPic(new Uint8Array(10), sciVersion1_1), /Corrupt pic/);
});

test('default pics', () => {
  const ega = createDefaultPic(sciVersion0);
  assert.deepEqual(ega.commands.map((c) => c.type), ['setPalette', 'setPalette', 'setPalette', 'setPalette', 'disableVisual', 'disablePriority', 'disableControl']);
  assert.deepEqual(validatePic(ega, sciVersion0), []);
  assert.equal(validatePic(createPic(sciVersion0), sciVersion0).length, 1);
  // The SCI0 template game's "empty" pic has the same shape (with palettes of its own).
  const game = loadTemplateGame('sci0');
  assert.deepEqual(readPic(game.getData(ResourceType.Pic, 1), game.version).commands.map((c) => c.type), ega.commands.map((c) => c.type));

  const vga11 = createDefaultPic(sciVersion1_1);
  assert.deepEqual(vga11.commands.map((c) => c.type), ['setPriorityBars', 'disableVisual', 'disablePriority', 'disableControl']);
  assert.deepEqual(validatePic(vga11, sciVersion1_1), []);
  assert.match(validatePic(createPic(sciVersion1_1), sciVersion1_1)[0], /Set Priority Bars/);
  assert.equal(getPicTraits(sciVersion1_1).supportsPenCommands, false);
  assert.equal(getPicTraits(sciVersion0).isVGA, false);

  const copy = clonePic(ega);
  copy.commands[0].colors[0] = 0x77;
  assert.equal(ega.commands[0].colors[0], 0x00);
});

test('sniffPicFormat', () => {
  for (const { name, version, bytes } of [...loadTemplatePics(), ...loadSamplePics()]) {
    assert.equal(sniffPicFormat(bytes), version.PicFormat, name);
  }
});

// ---- optional: real games ------------------------------------------------------------------------

const extraGames = listExtraGameFolders();

test('extra games: every pic round-trips', { skip: extraGames.length === 0 && 'set SCI_TEST_GAMES to run' }, () => {
  const summary = [];
  for (const folder of extraGames) {
    let game;
    try {
      game = new Game(readFolder(folder));
    } catch (e) {
      summary.push(`${basename(folder)}: could not be loaded (${e.message})`);
      continue;
    }
    const pics = game.list(ResourceType.Pic);
    // Guard against a wrongly detected pic format: the pics themselves say what they are.
    const votes = [0, 0, 0];
    const data = [];
    for (const r of pics) {
      try {
        data.push([r.number, r.data]);
        votes[sniffPicFormat(r.data)]++;
      } catch { /* undecodable resource: not this module's concern */ }
    }
    const format = votes.indexOf(Math.max(...votes));
    const version = { ...game.version, PicFormat: format };
    let exact = 0;
    for (const [number, bytes] of data) {
      const r = roundTrip(`${basename(folder)} pic ${number}`, bytes, version);
      if (r.exact) exact++;
    }
    summary.push(`${basename(folder)} [${game.versionLabel}, PicFormat ${format}${format !== game.version.PicFormat ? ` (game detection said ${game.version.PicFormat})` : ''}]: ${data.length}/${pics.length} pics round-trip, ${exact} byte-exact`);
  }
  console.log(summary.join('\n'));
});
