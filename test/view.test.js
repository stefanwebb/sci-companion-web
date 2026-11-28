import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTemplateGame, listExtraGameFolders, readFolder, vendorDir } from './helpers.js';
import { Game, parsePatchFile } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { ByteReader, ByteWriter } from '../src/lib/core/stream.js';
import { sciVersion0, sciVersion1_Late, sciVersion1_1, ViewFormat, NativeResolution } from '../src/lib/core/version.js';
import {
  readView, writeView, createView, createCel, createLoop, cloneView, cloneCel, mirrorCel, flipPixelsHorizontal,
  decodeCelPixels, encodeCelPixelsVGA, countCels, isViewScalable, ViewEncoding,
} from '../src/lib/resources/view.js';
import { createPalette } from '../src/lib/resources/palette.js';

const FORMAT_NAMES = ['EGA', 'VGA1', 'VGA1_1'];

function sampleViews(folder) {
  const dir = join(vendorDir, 'Samples', folder, 'views');
  return readdirSync(dir).filter((n) => n.endsWith('.bin'))
    .map((n) => [`${folder}/${n}`, parsePatchFile(new Uint8Array(readFileSync(join(dir, n))), ResourceType.View).payload]);
}

function checkInvariants(view, name) {
  assert.ok(view.loops.length >= 1, name);
  view.loops.forEach((loop, li) => {
    assert.ok(loop.cels.length >= 1, `${name} loop ${li} has cels`);
    for (const cel of loop.cels) {
      assert.ok(cel.width >= 1 && cel.height >= 1, `${name} cel size`);
      assert.equal(cel.pixels.length, cel.width * cel.height, `${name} pixel buffer size`);
      assert.ok(Number.isInteger(cel.placement.x) && Number.isInteger(cel.placement.y));
    }
    if (loop.isMirror) {
      const source = view.loops[loop.mirrorOf];
      assert.ok(source && !source.isMirror, `${name} loop ${li} mirrors a real loop`);
      assert.equal(loop.cels.length, source.cels.length);
      loop.cels.forEach((cel, ci) => assert.deepEqual(cel, mirrorCel(source.cels[ci]), `${name} mirror ${li}.${ci} is the flipped source`));
    } else {
      assert.equal(loop.mirrorOf, -1);
    }
  });
}

// ---- real data -------------------------------------------------------------------------------------

for (const [which, folder, version] of [['sci0', 'SCI0', sciVersion0], ['sci11', 'SCI1.1', sciVersion1_1]]) {
  test(`${which}: every template and sample view round-trips byte for byte`, () => {
    const game = loadTemplateGame(which);
    assert.equal(game.version.ViewFormat, version.ViewFormat);
    const all = [...game.list(ResourceType.View).map((r) => [`view ${r.number}`, r.data, game.version]),
      ...sampleViews(folder).map(([n, d]) => [n, d, version])];
    assert.ok(all.length >= 10);
    for (const [name, bytes, v] of all) {
      const view = readView(bytes, v);
      checkInvariants(view, name);
      assert.deepEqual(writeView(view, v), bytes, name);
    }
  });
}

test('sci0 template: decoded content', () => {
  const game = loadTemplateGame('sci0');
  const ego = readView(game.getData(ResourceType.View, 0), game.version);
  assert.deepEqual(ego.loops.map((l) => l.cels.length), [8, 8, 5, 5]);
  assert.deepEqual(ego.loops.map((l) => [l.isMirror, l.mirrorOf]), [[false, -1], [true, 0], [false, -1], [false, -1]]);
  const cel = ego.loops[0].cels[0];
  assert.deepEqual([cel.width, cel.height, cel.transparentColor], [20, 44, 3]);
  assert.deepEqual(cel.placement, { x: 0, y: 0 });
  assert.ok(cel.pixels.every((p) => p < 16), 'EGA pixels are 0..15');
  assert.ok(cel.pixels.some((p) => p !== cel.transparentColor));
  // A mirrored loop presents flipped pixels.
  const mirrored = ego.loops[1].cels[0];
  for (let y = 0; y < cel.height; y++) {
    for (let x = 0; x < cel.width; x++) assert.equal(mirrored.pixels[y * cel.width + x], cel.pixels[y * cel.width + cel.width - 1 - x]);
  }
  assert.equal(ego.palette, null);
  assert.equal(countCels(ego), 26);
  assert.equal(isViewScalable(ego, game.version), false);
  const icon = readView(game.getData(ResourceType.View, 800), game.version);
  assert.deepEqual([icon.loops.length, icon.loops[0].cels[0].width, icon.loops[0].cels[0].height], [1, 40, 40]);
});

test('sci11 template: decoded content', () => {
  const game = loadTemplateGame('sci11');
  const ego = readView(game.getData(ResourceType.View, 0), game.version);
  assert.deepEqual(ego.loops.map((l) => l.cels.length), [8, 8, 6, 6, 6, 6, 6, 6, 8]);
  assert.deepEqual(ego.loops.map((l) => l.mirrorOf), [-1, 0, -1, -1, -1, 4, -1, 6, -1]);
  const cel = ego.loops[0].cels[0];
  assert.deepEqual([cel.width, cel.height, cel.transparentColor], [20, 50, 34]);
  assert.equal(ego.palette, null);
  assert.equal(ego.scaleFlags, 0);
  assert.equal(ego.resolution, NativeResolution.Res320x200);
  assert.equal(isViewScalable(ego, game.version), true);
  // Negative placement and mirrored placement.
  const v990 = readView(game.getData(ResourceType.View, 990), game.version);
  assert.deepEqual(v990.loops[0].cels[0].placement, { x: -17, y: 0 });
  assert.equal(mirrorCel(v990.loops[0].cels[0]).placement.x, 17);
  // View 996 carries its own (empty, header-only) palette and was written by Sierra's tools.
  const v996 = readView(game.getData(ResourceType.View, 996), game.version);
  assert.ok(v996.palette);
  assert.equal(v996.palette.rangeCount, 0);
  assert.equal(v996.encoding, ViewEncoding.Sierra);
  assert.equal(ego.encoding, ViewEncoding.Companion);
});

// ---- synthetic views -------------------------------------------------------------------------------

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** A cel full of awkward run structure: long runs, pairs, lone transparent pixels, noise. */
function trickyCel(width, height, colors, transparentColor, seed) {
  const rand = rng(seed);
  const cel = createCel(width, height, transparentColor, { x: Math.floor(rand() * 20) - 10, y: Math.floor(rand() * 20) });
  let i = 0;
  while (i < cel.pixels.length) {
    const kind = rand();
    const color = rand() < 0.3 ? transparentColor : Math.floor(rand() * colors);
    const run = kind < 0.3 ? 1 : kind < 0.55 ? 2 : kind < 0.8 ? 3 + Math.floor(rand() * 6) : Math.floor(rand() * 200);
    for (let k = 0; k < run && i < cel.pixels.length; k++) cel.pixels[i++] = color;
  }
  return cel;
}

function syntheticView(version, seed) {
  const vga = version.ViewFormat !== ViewFormat.EGA;
  const colors = vga ? 256 : 16;
  const t = vga ? 255 : 3;
  const view = createView(version);
  view.loops = [
    createLoop([trickyCel(1, 1, colors, t, seed), trickyCel(37, 21, colors, t, seed + 1), trickyCel(200, 9, colors, t, seed + 2)]),
    createLoop([trickyCel(64, 64, colors, t, seed + 3)]),
    createLoop([trickyCel(5, 130, colors, t, seed + 4), trickyCel(320, 3, colors, t, seed + 5)]),
  ];
  // Loop 3 mirrors loop 0, loop 4 mirrors loop 2.
  view.loops.push({ ...createLoop(view.loops[0].cels.map(mirrorCel)), isMirror: true, mirrorOf: 0 });
  view.loops.push({ ...createLoop(view.loops[2].cels.map(mirrorCel)), isMirror: true, mirrorOf: 2 });
  if (vga) {
    view.palette = createPalette();
    for (let i = 0; i < 64; i++) view.palette.colors[i] = { r: i * 4, g: 255 - i, b: i, used: 3 };
  }
  return view;
}

/** Compares what a codec is expected to preserve (palette layout bookkeeping aside). */
function assertSameView(actual, expected, message) {
  assert.equal(actual.loops.length, expected.loops.length, message);
  expected.loops.forEach((loop, i) => {
    assert.equal(actual.loops[i].isMirror, loop.isMirror, message);
    assert.equal(actual.loops[i].mirrorOf, loop.mirrorOf, message);
    assert.deepEqual(actual.loops[i].cels, loop.cels, `${message} loop ${i}`);
  });
  assert.equal(!!actual.palette, !!expected.palette, message);
  if (expected.palette) assert.deepEqual(actual.palette.colors, expected.palette.colors, message);
}

for (const version of [sciVersion0, sciVersion1_Late, sciVersion1_1]) {
  const format = FORMAT_NAMES[version.ViewFormat];
  test(`${format}: synthetic views survive write -> read, in both encodings`, () => {
    for (const encoding of version.ViewFormat === ViewFormat.EGA ? [undefined] : [ViewEncoding.Companion, ViewEncoding.Sierra]) {
      const view = syntheticView(version, 1234);
      if (encoding) view.encoding = encoding;
      const bytes = writeView(view, version);
      const back = readView(bytes, version);
      checkInvariants(back, format);
      assertSameView(back, view, `${format} ${encoding}`);
      if (encoding) assert.equal(back.encoding, encoding, 'the encoding flavour is recognised when reading');
      assert.deepEqual(writeView(back, version), bytes, 'second generation is byte-identical');
    }
  });

  test(`${format}: mirror loops are stored as references, their own cels are ignored`, () => {
    const view = syntheticView(version, 99);
    const plain = cloneView(view);
    // Scribble over the mirror's cels: nothing of that may reach the file.
    const scribbled = cloneView(view);
    scribbled.loops[3].cels = [createCel(4, 4, 1)];
    assert.deepEqual(writeView(scribbled, version), writeView(plain, version));
    // And the file is smaller than with the mirrors turned into real loops.
    const unmirrored = cloneView(view);
    for (const loop of unmirrored.loops) { loop.isMirror = false; loop.mirrorOf = -1; }
    assert.ok(writeView(unmirrored, version).length > writeView(plain, version).length);
    assertSameView(readView(writeView(unmirrored, version), version), unmirrored, 'unmirrored');
  });
}

test('placement range per format', () => {
  for (const [version, x, y] of [[sciVersion0, -128, 127], [sciVersion1_Late, 127, 0], [sciVersion1_1, -300, 1000]]) {
    const view = createView(version);
    view.loops[0].cels[0].placement = { x, y };
    assert.deepEqual(readView(writeView(view, version), version).loops[0].cels[0].placement, { x, y });
  }
});

test('SCI1.1 header fields round-trip', () => {
  const view = createView(sciVersion1_1);
  view.scaleFlags = 1;
  view.resolution = NativeResolution.Res640x480;
  const bytes = writeView(view, sciVersion1_1);
  assert.equal(bytes[0] | (bytes[1] << 8), 16);
  assert.equal(bytes[2], 1); // loops
  assert.equal(bytes[3], 1); // scale flags
  assert.equal(bytes[12], 16); // loop header size
  assert.equal(bytes[13], 36); // cel header size
  assert.deepEqual([bytes[14] | (bytes[15] << 8), bytes[16] | (bytes[17] << 8)], [640, 480]);
  const back = readView(bytes, sciVersion1_1);
  assert.equal(back.scaleFlags, 1);
  assert.equal(back.resolution, NativeResolution.Res640x480);
  assert.equal(isViewScalable(back, sciVersion1_1), false);
});

test('createView makes one loop with one blank 16x16 cel', () => {
  for (const version of [sciVersion0, sciVersion1_Late, sciVersion1_1]) {
    const view = createView(version);
    assert.equal(view.loops.length, 1);
    const cel = view.loops[0].cels[0];
    assert.deepEqual([cel.width, cel.height, cel.transparentColor], [16, 16, 3]);
    assert.ok(cel.pixels.every((p) => p === 3));
    assertSameView(readView(writeView(view, version), version), view, 'default view');
  }
  const copy = cloneCel(createCel(2, 2, 5, { x: 1, y: 2 }));
  assert.deepEqual(copy, { width: 2, height: 2, placement: { x: 1, y: 2 }, transparentColor: 5, pixels: new Uint8Array(4).fill(5) });
  assert.deepEqual([...flipPixelsHorizontal(Uint8Array.of(1, 2, 3, 4, 5, 6), 3, 2)], [3, 2, 1, 6, 5, 4]);
});

test('all three VGA run-length flavours decode to the same pixels', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const rand = rng(seed);
    const cel = trickyCel(1 + Math.floor(rand() * 150), 1 + Math.floor(rand() * 20), 3 + Math.floor(rand() * 20), 0, seed * 7);
    for (const flavour of ['companion', 'sierra1', 'sierra11']) {
      // Split streams (SCI1.1)...
      const rle = new ByteWriter(), literal = new ByteWriter();
      encodeCelPixelsVGA(rle, literal, cel, flavour);
      const pixels = decodeCelPixels(new ByteReader(rle.toUint8Array()), new ByteReader(literal.toUint8Array()), cel.width, cel.height, 0, true);
      assert.deepEqual(pixels, cel.pixels, `${flavour} split, seed ${seed}`);
      // ...and interleaved (SCI1).
      const both = new ByteWriter();
      encodeCelPixelsVGA(both, both, cel, flavour);
      const r = new ByteReader(both.toUint8Array());
      assert.deepEqual(decodeCelPixels(r, r, cel.width, cel.height, 0, true), cel.pixels, `${flavour} interleaved, seed ${seed}`);
      assert.equal(r.tell(), both.length, 'the decoder consumes exactly what the encoder wrote');
    }
  }
});

test('run-length encoder specifics', () => {
  const encode = (pixels, width, transparentColor, flavour) => {
    const w = new ByteWriter();
    encodeCelPixelsVGA(w, w, { width, height: pixels.length / width, pixels: Uint8Array.from(pixels), transparentColor }, flavour);
    return [...w.toUint8Array()];
  };
  const T = 9;
  // Fills: 10xxxxxx + colour; transparent fills: 11xxxxxx; copies: 00xxxxxx + literals.
  assert.deepEqual(encode([5, 5, 5, 5], 4, T, 'companion'), [0x84, 5]);
  assert.deepEqual(encode([T, T, T], 3, T, 'companion'), [0xc3]);
  assert.deepEqual(encode([1, 2, 3], 3, T, 'companion'), [3, 1, 2, 3]);
  // Runs never span rows.
  assert.deepEqual(encode([5, 5, 5, 5], 2, T, 'companion'), [0x82, 5, 0x82, 5]);
  // Runs longer than 63 are split.
  assert.deepEqual(encode(new Array(100).fill(7), 100, T, 'sierra11'), [0x80 | 63, 7, 0x80 | 37, 7]);
  // A pair before a fill: SCICompanion copies it, Sierra's tools write a fill.
  assert.deepEqual(encode([1, 4, 4, T, T, T], 6, T, 'companion'), [3, 1, 4, 4, 0xc3]);
  assert.deepEqual(encode([1, 4, 4, T, T, T], 6, T, 'sierra11'), [1, 1, 0x82, 4, 0xc3]);
  // A lone transparent pixel: copied when next to a copy (SCI1.1), a one pixel fill next to a fill.
  assert.deepEqual(encode([1, T, 2], 3, T, 'sierra11'), [3, 1, T, 2]);
  assert.deepEqual(encode([6, 6, 6, T], 4, T, 'sierra11'), [0x83, 6, 0xc1]);
  // Sierra's SCI1 flavour always starts a segment with a transparent fill, and breaks a copy at a pair followed by a run.
  assert.deepEqual(encode([T, 1, 2], 3, T, 'sierra1'), [0xc1, 2, 1, 2]);
  assert.deepEqual(encode([1, 4, 4, 5, 5, 2], 6, T, 'sierra1'), [1, 1, 0x82, 4, 0x82, 5, 1, 2]);
  assert.deepEqual(encode([1, 4, 4, 5, 6, 2], 6, T, 'sierra1'), [6, 1, 4, 4, 5, 6, 2]);
});

test('decoder tolerates truncated data and over-long runs', () => {
  // EGA: a run that overshoots the cel is clipped; missing data leaves the transparent colour.
  const ega = decodeCelPixels(new ByteReader(Uint8Array.of(0xf5)), new ByteReader(Uint8Array.of(0xf5)), 4, 2, 3, false);
  assert.deepEqual([...ega], [5, 5, 5, 5, 5, 5, 5, 5]);
  const r = new ByteReader(Uint8Array.of(0x25));
  assert.deepEqual([...decodeCelPixels(r, r, 4, 2, 3, false)], [5, 5, 3, 3, 3, 3, 3, 3]);
  // VGA: a copy that runs out of literals.
  const v = new ByteReader(Uint8Array.of(0x04, 1, 2));
  assert.deepEqual([...decodeCelPixels(v, v, 3, 2, 9, true)], [1, 2, 9, 9, 9, 9]);
});

test('corrupt views fail with a readable Error', () => {
  for (const version of [sciVersion0, sciVersion1_Late, sciVersion1_1]) {
    assert.throws(() => readView(new Uint8Array(3), version), /Corrupt view/);
    const good = writeView(syntheticView(version, 5), version);
    assert.throws(() => readView(good.subarray(0, 40), version), /Corrupt view/);
  }
  assert.throws(() => readView(new Uint8Array(64), sciVersion0), /Corrupt view/); // zero loops
  assert.throws(() => readView(new Uint8Array(64), sciVersion1_1), /Corrupt view/);
  assert.throws(() => readView(new Uint8Array(64), { ViewFormat: ViewFormat.VGA2 }), /not supported/);
});

test('writer rejects views it cannot express', () => {
  const view = syntheticView(sciVersion1_1, 3);
  view.loops[4].mirrorOf = 3; // a mirror of a mirror
  for (const version of [sciVersion0, sciVersion1_1]) assert.throws(() => writeView(view, version), /mirror/);
  // SCI0 / SCI1 keep mirror flags in a 16-bit mask.
  const many = createView(sciVersion0);
  while (many.loops.length < 17) many.loops.push(createLoop([createCel(1, 1, 0)]));
  many.loops[16] = { ...createLoop([createCel(1, 1, 0)]), isMirror: true, mirrorOf: 0 };
  assert.throws(() => writeView(many, sciVersion0), /first 16 loops/);
  assert.ok(writeView(many, sciVersion1_1).length > 0);
  assert.throws(() => writeView({ loops: [] }, sciVersion0), /between 1 and 50 loops/);
  assert.throws(() => writeView({ loops: [] }, sciVersion1_1), /between 1 and 255 loops/);
  assert.throws(() => writeView({ loops: [createLoop([])] }, sciVersion0), /between 1 and 128 cels/);
  assert.throws(() => writeView({ loops: [createLoop([])] }, sciVersion1_1), /between 1 and 255 cels/);
});

test('EGA colour translation table at the end of a view is preserved', () => {
  const view = createView(sciVersion0);
  const plain = writeView(view, sciVersion0);
  view.egaMapping = Uint8Array.from({ length: 16 }, (_, i) => 15 - i);
  const bytes = writeView(view, sciVersion0);
  assert.equal(bytes.length, plain.length + 16);
  assert.equal(bytes[6] | (bytes[7] << 8), plain.length);
  const back = readView(bytes, sciVersion0);
  assert.deepEqual(back.egaMapping, view.egaMapping);
  assert.deepEqual(back.loops, readView(plain, sciVersion0).loops);
});

// ---- extra games (opt-in) ----------------------------------------------------------------------------

// Views of real games mostly come out byte-identical as well. The ones that do not are re-read and
// compared instead; they fall into these (legitimate) categories:
//  * EGA: Sierra's image data is not canonical - e.g. two adjacent runs of the same colour, presumably
//    because colours were remapped after compression. Any encoder working from the pixels writes one run.
//  * EGA: the header's palette-offset word is stale (it points into the cel data); we write 0.
//  * VGA: a transparent pixel that Sierra stored as a literal inside a copy run, or a palette labelled
//    differently from the usual "PAL".
//  * Loops that share image data without being flagged as mirrors (we write each loop out), a non-zero
//    "version" word in the header, or a mirror of a mirror (re-pointed at the loop holding the data).
test('views in extra games round-trip', { skip: listExtraGameFolders().length === 0 }, () => {
  const tally = {};
  for (const dir of listExtraGameFolders()) {
    const game = new Game(readFolder(dir));
    const format = FORMAT_NAMES[game.version.ViewFormat];
    if (!format) continue;
    const t = (tally[format] ??= { exact: 0, equivalent: 0, unreadable: 0 });
    for (const r of game.list(ResourceType.View)) {
      const name = `${dir} view ${r.number}`;
      let view;
      try {
        view = readView(r.data, game.version);
      } catch (e) {
        // Genuinely corrupt resources exist in shipped games; they must fail cleanly.
        assert.match(e.message, /Corrupt view|not supported/, name);
        t.unreadable++;
        continue;
      }
      checkInvariants(view, name);
      const bytes = writeView(view, game.version);
      if (Buffer.compare(bytes, r.data) === 0) {
        t.exact++;
      } else {
        assert.deepEqual(readView(bytes, game.version), view, name);
        t.equivalent++;
      }
    }
  }
  console.log('view round trips in extra games:', JSON.stringify(tally));
  for (const [format, t] of Object.entries(tally)) {
    const total = t.exact + t.equivalent + t.unreadable;
    if (total < 20) continue;
    assert.ok(t.exact / total >= 0.9, `${format}: only ${t.exact} of ${total} views are byte-exact`);
    assert.ok(t.unreadable / total <= 0.02, `${format}: ${t.unreadable} of ${total} views unreadable`);
  }
});
