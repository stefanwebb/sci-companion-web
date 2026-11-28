import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTemplateGame, listExtraGameFolders, readFolder, vendorDir } from './helpers.js';
import { Game, parsePatchFile } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { ByteReader, ByteWriter } from '../src/lib/core/stream.js';
import { sciVersion1_1, sciVersion1_Late } from '../src/lib/core/version.js';
import { EGA_COLORS, EGA_RGBA32 } from '../src/lib/core/ega.js';
import {
  readPalette, writePalette, readPaletteAt, writePaletteAt, writePaletteTo, paletteToBytes, PaletteForm,
  createPalette, clonePalette, palettesEqual, paletteColorsMatch, paletteToRGBA32, findNearestColor,
  countUsedColors, EGA_PALETTE, mergePalette, getMergedPalette, loadGlobalPalette, getDisplayPalette,
  setPaletteColor, setPaletteUsed, applyPaletteGradient, cyclePalette, importPalFile, exportPalFile,
  colorDistanceRGB, colorDistanceCCIR, PaletteCompression, PaletteEntryType,
} from '../src/lib/resources/palette.js';

function samplePalettes() {
  const dir = join(vendorDir, 'Samples', 'SCI1.1', 'palettes');
  return readdirSync(dir).filter((n) => n.endsWith('.bin'))
    .map((n) => [n, parsePatchFile(new Uint8Array(readFileSync(join(dir, n))), ResourceType.Palette).payload]);
}

test('palette resources round-trip byte for byte (template game + samples)', () => {
  const game = loadTemplateGame('sci11');
  const all = [...game.list(ResourceType.Palette).map((r) => [`palette ${r.number}`, r.data]), ...samplePalettes()];
  assert.ok(all.length >= 5);
  for (const [name, bytes] of all) {
    const palette = readPalette(bytes);
    assert.equal(palette.colors.length, 256, name);
    assert.equal(palette.compression, PaletteCompression.Header, name);
    assert.deepEqual(writePalette(palette, sciVersion1_1), bytes, name);
  }
});

test('the template global palette decodes sensibly', () => {
  const game = loadTemplateGame('sci11');
  const palette = loadGlobalPalette(game);
  assert.ok(palette);
  assert.equal(palette.entryType, PaletteEntryType.FourByte);
  assert.equal(palette.rangeStart, 0);
  assert.equal(palette.rangeCount, 256);
  assert.ok(countUsedColors(palette) > 16);
  assert.deepEqual(palette.colors[0], { r: 0, g: 0, b: 0, used: palette.colors[0].used });
  assert.equal(palette.colors[255].r, 255); // white lives at 255 in SCI1.1 palettes
  assert.equal(loadGlobalPalette(loadTemplateGame('sci0')), null);
});

test('new palettes: short (SCI1.1) form is what SCICompanion writes', () => {
  const p = createPalette();
  p.colors[5] = { r: 10, g: 20, b: 30, used: 1 };
  p.colors[200] = { r: 1, g: 2, b: 3, used: 3 };
  const bytes = writePalette(p, sciVersion1_1);
  assert.equal(bytes.length, 37 + 1024);
  assert.equal(bytes[0], 0x0e);
  assert.equal(bytes[10], 1);
  assert.equal(bytes[13] | (bytes[14] << 8), 4 * 256 + 22);
  assert.deepEqual([...bytes.subarray(15, 19)], [0x39, 0x39, 0x39, 0]);
  assert.equal(bytes[25], 0);
  assert.equal(bytes[29] | (bytes[30] << 8), 256);
  assert.equal(bytes[31], 3);
  assert.equal(bytes[32], 0);
  assert.deepEqual([...bytes.subarray(37 + 5 * 4, 37 + 6 * 4)], [1, 10, 20, 30]);
  const back = readPalette(bytes);
  assert.ok(palettesEqual(back, p));
  assert.equal(back.compression, PaletteCompression.Header);
  assert.deepEqual(writePalette(back, sciVersion1_1), bytes);
});

test('long (SCI1.0) form: mapping table, 4 extra bytes, 256 four-byte entries', () => {
  const p = createPalette();
  for (let i = 0; i < 256; i++) p.colors[i] = { r: i, g: 255 - i, b: (i * 7) & 0xff, used: i % 3 };
  const bytes = writePalette(p, sciVersion1_Late);
  assert.equal(bytes.length, 1284);
  for (let i = 0; i < 256; i++) assert.equal(bytes[i], i);
  assert.deepEqual([...bytes.subarray(256, 260)], [0, 0, 0, 0]);
  assert.deepEqual([...bytes.subarray(260 + 4 * 9, 260 + 4 * 10)], [0, 9, 246, 63]);
  const back = readPalette(bytes);
  assert.equal(back.compression, PaletteCompression.None);
  assert.equal(back.entryType, PaletteEntryType.FourByte);
  assert.ok(palettesEqual(back, p));
  assert.deepEqual(writePalette(back, sciVersion1_Late), bytes);
  // The same palette in an explicit form, and through the writer-based API.
  assert.deepEqual(paletteToBytes(back, PaletteForm.Long), bytes);
  const w = new ByteWriter();
  w.u16(0xbeef);
  writePaletteAt(w, back, sciVersion1_Late);
  assert.deepEqual(w.toUint8Array().subarray(2), bytes);
});

test('long form keeps a non-identity mapping table and the timestamp bytes', () => {
  const bytes = new Uint8Array(1284);
  for (let i = 0; i < 256; i++) bytes[i] = i;
  bytes[20] = 21; bytes[21] = 20; // still starts 00 01, so it is recognised as the long form
  bytes.set([0x00, 0xfe, 0x00, 0x23], 256);
  bytes.set([1, 9, 8, 7], 260 + 4 * 100);
  const p = readPalette(bytes);
  assert.equal(p.mapping[20], 21);
  assert.equal(p.timestamp, 0x2300fe00);
  assert.deepEqual(p.colors[100], { r: 9, g: 8, b: 7, used: 1 });
  assert.deepEqual(writePalette(p, sciVersion1_Late), bytes);
});

function threeByteSample() {
  // Short form with 3-byte entries covering indices 10..12 and junk in the header, like Sierra's.
  const bytes = new Uint8Array(37 + 9);
  bytes[0] = 0x0e;
  bytes.set([0x74, 0x65, 0x73, 0x74], 1); // "test"
  bytes[10] = 1;
  bytes[13] = 3 * 3 + 22;
  bytes[25] = 10;
  bytes[29] = 3;
  bytes[32] = 1;
  bytes.set([1, 2, 3, 4, 5, 6, 7, 8, 9], 37);
  return bytes;
}

test('short form with three-byte entries and a partial range', () => {
  const bytes = threeByteSample();
  const p = readPalette(bytes);
  assert.equal(p.entryType, PaletteEntryType.ThreeByte);
  assert.equal(p.rangeStart, 10);
  assert.equal(p.rangeCount, 3);
  assert.deepEqual(p.colors[9], { r: 0, g: 0, b: 0, used: 0 });
  assert.deepEqual(p.colors[10], { r: 1, g: 2, b: 3, used: 1 });
  assert.deepEqual(p.colors[12], { r: 7, g: 8, b: 9, used: 1 });
  assert.deepEqual(p.colors[13], { r: 0, g: 0, b: 0, used: 0 });
  assert.deepEqual(writePalette(p, sciVersion1_1), bytes, 'unmodified palette keeps its compact layout and header junk');

  // An edit inside the range keeps the layout...
  const inside = setPaletteColor(p, 11, 40, 50, 60);
  const insideBytes = writePalette(inside, sciVersion1_1);
  assert.equal(insideBytes.length, bytes.length);
  assert.deepEqual([...insideBytes.subarray(40, 43)], [40, 50, 60]);
  // ...an edit outside it, or a flag the 3-byte form can't express, falls back to the full layout.
  for (const edited of [setPaletteColor(p, 200, 1, 1, 1), setPaletteUsed(p, [11], 3)]) {
    const full = writePalette(edited, sciVersion1_1);
    assert.equal(full.length, 37 + 1024);
    assert.ok(palettesEqual(readPalette(full), edited));
  }
});

test('readPaletteAt reads embedded palettes and advances the reader', () => {
  const pal = threeByteSample();
  const blob = new Uint8Array(5 + pal.length + 4);
  blob.set(pal, 5);
  const r = new ByteReader(blob, 5);
  const p = readPaletteAt(r);
  assert.equal(r.tell(), 5 + pal.length);
  assert.deepEqual(p.colors[10], { r: 1, g: 2, b: 3, used: 1 });
  const w = new ByteWriter();
  writePaletteTo(w, p, PaletteForm.Short);
  assert.deepEqual(w.toUint8Array(), pal);
});

test('corrupt and truncated palettes', () => {
  // Too short to be anything: all black, like the original.
  const empty = readPalette(new Uint8Array(10));
  assert.equal(countUsedColors(empty), 0);
  // Truncated entry data stops quietly.
  const cut = readPalette(writePalette(setPaletteColor(createPalette(), 255, 9, 9, 9), sciVersion1_1).subarray(0, 600));
  assert.deepEqual(cut.colors[255], { r: 0, g: 0, b: 0, used: 0 });
  // A range that runs past 256 entries is ignored.
  const bad = threeByteSample();
  bad[25] = 250; bad[29] = 20;
  assert.equal(countUsedColors(readPalette(bad)), 0);
  // An unknown entry format is an error.
  const worse = threeByteSample();
  worse[32] = 7;
  assert.throws(() => readPalette(worse), /Invalid palette/);
});

test('paletteToRGBA32 matches the EGA table layout', () => {
  const rgba = paletteToRGBA32(EGA_PALETTE);
  assert.ok(rgba instanceof Uint32Array);
  assert.equal(rgba.length, 256);
  for (let i = 0; i < 16; i++) assert.equal(rgba[i], EGA_RGBA32[i]);
  assert.equal(rgba[16 + 4], EGA_RGBA32[4], 'EGA colours repeat through the table');
  const p = setPaletteColor(createPalette(), 3, 0x11, 0x22, 0x33);
  assert.equal(paletteToRGBA32(p)[3], 0xff332211);
  assert.equal(paletteToRGBA32(p)[4], 0xff000000);
});

test('EGA_PALETTE', () => {
  assert.equal(EGA_PALETTE.colors.length, 256);
  assert.equal(countUsedColors(EGA_PALETTE), 16);
  EGA_COLORS.forEach(([r, g, b], i) => assert.deepEqual(EGA_PALETTE.colors[i], { r, g, b, used: 1 }));
  assert.ok(Object.isFrozen(EGA_PALETTE) && Object.isFrozen(EGA_PALETTE.colors[0]));
  const copy = clonePalette(EGA_PALETTE);
  copy.colors[0].r = 5; // clones are editable
  assert.equal(EGA_PALETTE.colors[0].r, 0);
});

test('findNearestColor', () => {
  const colors = EGA_PALETTE.colors;
  assert.equal(findNearestColor(colors, 0, 0, 0), 0);
  assert.equal(findNearestColor(colors, 250, 250, 250, { usedOnly: true }), 15);
  assert.equal(findNearestColor(colors, 0xaa, 0, 0), 4, 'ties go to the lowest index (4, not 20)');
  assert.equal(findNearestColor(colors, 0xaa, 0, 0, { exclude: 4, usedOnly: true }), 6, 'brown is the next closest to red');
  assert.equal(findNearestColor(colors, 0xaa, 0, 0, { exclude: 4 }), 20, 'without usedOnly the repeated entry wins');
  assert.equal(findNearestColor(colors, 255, 255, 255, { count: 8 }), 7);
  assert.equal(findNearestColor(createPalette().colors, 1, 2, 3, { usedOnly: true }), -1);
  assert.equal(findNearestColor(colors, 90, 90, 90, { metric: 'ccir', usedOnly: true }), 8);
  assert.equal(colorDistanceRGB(1, 2, 3, 4, 6, 3), 25);
  assert.equal(colorDistanceCCIR(10, 20, 30, 10, 20, 30), 0);
  assert.ok(colorDistanceCCIR(0, 255, 0, 0, 0, 0) > colorDistanceCCIR(0, 0, 255, 0, 0, 0), 'green weighs more than blue');
});

test('global palette merge', () => {
  const global = createPalette();
  for (let i = 0; i < 256; i++) global.colors[i] = { r: i, g: i, b: i, used: 1 };
  const local = createPalette();
  local.colors[10] = { r: 200, g: 0, b: 0, used: 3 };
  local.colors[11] = { r: 0, g: 200, b: 0, used: 0 }; // unused: the global colour shows through
  const merged = mergePalette(local, global);
  assert.deepEqual(merged.colors[10], { r: 200, g: 0, b: 0, used: 3 });
  assert.deepEqual(merged.colors[11], { r: 11, g: 11, b: 11, used: 1 });
  assert.deepEqual(merged.colors[99], { r: 99, g: 99, b: 99, used: 1 });
  assert.deepEqual(local.colors[11], { r: 0, g: 200, b: 0, used: 0 }, 'inputs are untouched');
  assert.ok(palettesEqual(getMergedPalette(null, global), global));
  assert.ok(palettesEqual(mergePalette(local, null), local));
  assert.notEqual(getMergedPalette(null, global), global);
  assert.ok(paletteColorsMatch(global, setPaletteUsed(global, [1, 2, 3], 0)));
  assert.ok(!palettesEqual(global, setPaletteUsed(global, [1, 2, 3], 0)));
});

test('getDisplayPalette picks EGA or the merged VGA palette', () => {
  assert.equal(getDisplayPalette(loadTemplateGame('sci0'), null), EGA_PALETTE);
  const game = loadTemplateGame('sci11');
  const global = loadGlobalPalette(game);
  assert.ok(palettesEqual(getDisplayPalette(game, null), global));
  const local = setPaletteColor(createPalette(), 42, 1, 2, 3, 3);
  const shown = getDisplayPalette(game, local);
  assert.deepEqual(shown.colors[42], { r: 1, g: 2, b: 3, used: 3 });
  assert.deepEqual(shown.colors[43], global.colors[43]);
});

test('palette editing helpers return new palettes', () => {
  const base = createPalette();
  const a = setPaletteColor(base, 7, 300, 2, 3);
  assert.deepEqual(a.colors[7], { r: 44, g: 2, b: 3, used: 1 });
  assert.deepEqual(base.colors[7], { r: 0, g: 0, b: 0, used: 0 });
  assert.equal(setPaletteColor(a, 7, 1, 1, 1, false).colors[7].used, 0);
  assert.equal(setPaletteColor(setPaletteUsed(a, [7], 3), 7, 1, 1, 1).colors[7].used, 3, 'the flag is kept by default');

  const linear = applyPaletteGradient(base, 10, 20, { r: 0, g: 0, b: 0 }, { r: 250, g: 100, b: 50 });
  assert.deepEqual(linear.colors[10], { r: 0, g: 0, b: 0, used: 0 });
  assert.deepEqual(linear.colors[20], { r: 250, g: 100, b: 50, used: 0 });
  assert.deepEqual(linear.colors[15], { r: 125, g: 50, b: 25, used: 0 });
  const center = applyPaletteGradient(base, 10, 20, { r: 0, g: 0, b: 0 }, { r: 200, g: 200, b: 200 }, 'center');
  assert.equal(center.colors[15].r, 200);
  assert.equal(center.colors[10].r, 0);
  assert.equal(center.colors[20].r, 0);
  assert.equal(center.colors[12].r, center.colors[18].r);

  let p = createPalette();
  for (let i = 0; i < 4; i++) p = setPaletteColor(p, 30 + i, i + 1, 0, 0);
  const fwd = cyclePalette(p, 30, 33, true);
  assert.deepEqual([30, 31, 32, 33].map((i) => fwd.colors[i].r), [2, 3, 4, 1]);
  const back = cyclePalette(fwd, 30, 33, false);
  assert.ok(palettesEqual(back, p));
});

test('RIFF .pal import / export', () => {
  let p = createPalette();
  for (let i = 0; i < 16; i++) p = setPaletteColor(p, 64 + i, i * 3, i * 5, i * 7, 1);
  const file = exportPalFile(p, 64, 16);
  assert.equal(String.fromCharCode(...file.subarray(0, 4)), 'RIFF');
  assert.equal(file.length, 24 + 64);
  const loaded = importPalFile(file, createPalette(), 100);
  for (let i = 0; i < 16; i++) assert.deepEqual(loaded.colors[100 + i], p.colors[64 + i]);
  assert.throws(() => importPalFile(new Uint8Array(40)), /Not a RIFF palette/);
});

test('palettes in extra games round-trip byte for byte', { skip: listExtraGameFolders().length === 0 }, () => {
  let count = 0;
  for (const dir of listExtraGameFolders()) {
    const game = new Game(readFolder(dir));
    for (const r of game.list(ResourceType.Palette)) {
      const palette = readPalette(r.data);
      assert.deepEqual(writePalette(palette, game.version), r.data, `${dir} palette ${r.number}`);
      count++;
    }
  }
  console.log(`palette: ${count} resources in extra games, all byte-exact`);
});
