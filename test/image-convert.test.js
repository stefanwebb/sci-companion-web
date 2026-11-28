import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { EGA_COLORS, EGA_RGBA32 } from '../src/lib/core/ega.js';
import { readView, createCel, createLoop, mirrorCel } from '../src/lib/resources/view.js';
import { readCursor, cursorRGBA32, cursorBuffer } from '../src/lib/resources/cursor.js';
import {
  createPalette, setPaletteColor, paletteToRGBA32, loadGlobalPalette, getMergedPalette, EGA_PALETTE, countUsedColors,
} from '../src/lib/resources/palette.js';
import { findUsedColors } from '../src/lib/resources/raster-ops.js';
import {
  celToRGBA, renderViewSheet, cropRGBA, scaleRGBA, splitImageGrid, splitImageByRects, toLinear, cutoutAlpha,
  rgbaToIndexed, quantizeColors, quantizeImage, importImage, importImageEGA, packImages, importImageSequence,
  importIndexedImage, convertCelToPalette, remapViewPalette, encodeGif, DitherAlgorithm, ColorMatching,
} from '../src/lib/resources/image-convert.js';

/** Builds an RGBA image from a function (x, y) -> [r, g, b, a?]. */
function image(width, height, fn) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = fn(x, y);
      data.set([r, g, b, a], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}
const pixel = (img, x, y) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

// ---- cel -> RGBA -----------------------------------------------------------------------------------

test('celToRGBA', () => {
  const cel = { width: 2, height: 2, transparentColor: 3, pixels: Uint8Array.of(0, 4, 3, 15), placement: { x: 0, y: 0 } };
  const img = celToRGBA(cel, EGA_RGBA32);
  assert.ok(img.data instanceof Uint8ClampedArray);
  assert.deepEqual([img.width, img.height, img.data.length], [2, 2, 16]);
  assert.deepEqual(pixel(img, 0, 0), [0, 0, 0, 255]);
  assert.deepEqual(pixel(img, 1, 0), [0xaa, 0, 0, 255]);
  assert.deepEqual(pixel(img, 0, 1), [0, 0, 0, 0], 'transparent colour -> alpha 0');
  assert.deepEqual(pixel(img, 1, 1), [255, 255, 255, 255]);
  assert.deepEqual(pixel(celToRGBA(cel, EGA_RGBA32, { transparent: false }), 0, 1), [0, 0xaa, 0xaa, 255]);
  assert.deepEqual(pixel(celToRGBA(cel, EGA_RGBA32, { transparentColor: 4 }), 1, 0), [0, 0, 0, 0]);
  // Works with a Uint32Array palette and with plain buffers such as cursors.
  const pal = paletteToRGBA32(setPaletteColor(createPalette(), 200, 1, 2, 3));
  assert.deepEqual(pixel(celToRGBA({ width: 1, height: 1, pixels: Uint8Array.of(200) }, pal), 0, 0), [1, 2, 3, 255]);
  const game = loadTemplateGame('sci0');
  const cursor = readCursor(game.getData(ResourceType.Cursor, 999), game.version);
  const cimg = celToRGBA(cursorBuffer(cursor), cursorRGBA32(game.version), { transparent: false });
  assert.deepEqual(pixel(cimg, 0, 0), [0, 0, 0, 255]);
  assert.deepEqual(pixel(cimg, 1, 1), [255, 255, 255, 255]);
  assert.deepEqual(pixel(cimg, 15, 0), [0, 0, 0, 0], 'cursorRGBA32 carries the transparency itself');
});

test('renderViewSheet lays out loops as rows and can be split again', () => {
  const a = createCel(3, 2, 0); a.pixels.fill(4);
  const b = createCel(2, 4, 0); b.pixels.fill(2);
  const c = createCel(5, 1, 0); c.pixels.fill(1);
  const view = { loops: [createLoop([a, b]), createLoop([c])] };
  const sheet = renderViewSheet(view, EGA_RGBA32);
  assert.deepEqual([sheet.width, sheet.height], [6, 6]);
  assert.deepEqual(sheet.rects, [
    { loop: 0, cel: 0, x: 0, y: 0, width: 3, height: 2 },
    { loop: 0, cel: 1, x: 4, y: 0, width: 2, height: 4 },
    { loop: 1, cel: 0, x: 0, y: 5, width: 5, height: 1 },
  ]);
  assert.deepEqual(pixel(sheet, 0, 0), [0xaa, 0, 0, 255]);
  assert.deepEqual(pixel(sheet, 3, 0), [0, 0, 0, 255], 'opaque black between cels');
  assert.deepEqual(pixel(sheet, 4, 3), [0, 0xaa, 0, 255]);
  assert.deepEqual(pixel(sheet, 4, 5), [0, 0, 0xaa, 255]);
  assert.deepEqual(pixel(renderViewSheet(view, EGA_RGBA32, { transparent: true }), 3, 0), [0, 0, 0, 0]);
  const parts = splitImageByRects(sheet, sheet.rects);
  assert.deepEqual(parts.map((p) => [p.width, p.height]), [[3, 2], [2, 4], [5, 1]]);
  assert.deepEqual(parts[1].data, celToRGBA(b, EGA_RGBA32).data);
  // One loop, one cel.
  assert.deepEqual(renderViewSheet(view, EGA_RGBA32, { loop: 0 }).rects.length, 2);
  const one = renderViewSheet(view, EGA_RGBA32, { loop: 0, cel: 1 });
  assert.deepEqual([one.width, one.height, one.rects.length], [2, 4, 1]);
});

test('cropRGBA, scaleRGBA, splitImageGrid', () => {
  const img = image(4, 2, (x, y) => [x * 10, y * 10, 0]);
  assert.deepEqual(pixel(cropRGBA(img, 1, 1, 2, 1), 1, 0), [20, 10, 0, 255]);
  const outside = cropRGBA(img, 3, 1, 2, 2);
  assert.deepEqual(pixel(outside, 0, 0), [30, 10, 0, 255]);
  assert.deepEqual(pixel(outside, 1, 0), [0, 0, 0, 0]);
  assert.deepEqual(pixel(outside, 0, 1), [0, 0, 0, 0]);
  const doubled = scaleRGBA(img, 8, 4);
  assert.deepEqual(pixel(doubled, 7, 3), [30, 10, 0, 255]);
  assert.deepEqual(pixel(doubled, 2, 1), [10, 0, 0, 255]);
  assert.deepEqual(scaleRGBA(doubled, 4, 2).data, img.data);

  const sheet = image(6, 4, (x, y) => [Math.floor(x / 2) + 3 * Math.floor(y / 2), 0, 0]);
  const cells = splitImageGrid(sheet, { columns: 3, rows: 2 });
  assert.equal(cells.length, 6);
  cells.forEach((cell, i) => {
    assert.deepEqual([cell.width, cell.height], [2, 2]);
    assert.deepEqual(pixel(cell, 1, 1), [i, 0, 0, 255], 'row-major order');
  });
  assert.equal(splitImageGrid(sheet, { cellWidth: 2, cellHeight: 2 }).length, 6);
  assert.equal(splitImageGrid(sheet, { cellWidth: 2, cellHeight: 2, count: 4 }).length, 4);
  assert.deepEqual(splitImageGrid(sheet, { columns: 3 }).map((c) => c.height), [4, 4, 4]);
  const spaced = splitImageGrid(image(7, 3, (x) => [x, 0, 0]), { cellWidth: 2, cellHeight: 1, spacing: 1, margin: 1 });
  assert.deepEqual(spaced.map((c) => pixel(c, 0, 0)[0]), [1, 4]);
  assert.throws(() => splitImageGrid(sheet, {}), /columns/);
  assert.throws(() => splitImageGrid(sheet, { columns: 10, rows: 10 }), /too small/);
});

// ---- alpha -----------------------------------------------------------------------------------------

test('cutoutAlpha', () => {
  const ramp = image(256, 1, (x) => [0, 0, 0, x]);
  const hard = cutoutAlpha(ramp);
  assert.equal(hard[127], 0);
  assert.equal(hard[128], 1);
  assert.equal(cutoutAlpha(ramp, { threshold: 10 })[10], 1);
  assert.equal(cutoutAlpha(ramp, { threshold: 10 })[9], 0);
  // Dithering a half-transparent area keeps about half the pixels, a fully transparent one none,
  // and a fully opaque one all.
  const half = image(40, 40, () => [0, 0, 0, 128]);
  for (const dither of [DitherAlgorithm.FloydSteinberg, DitherAlgorithm.JarvisJudiceNinke, DitherAlgorithm.OrderedBayer]) {
    const kept = cutoutAlpha(half, { dither }).reduce((n, v) => n + v, 0);
    assert.ok(kept > 1600 * 0.4 && kept < 1600 * 0.62, `${dither}: ${kept} of 1600`);
    assert.equal(cutoutAlpha(image(8, 8, () => [0, 0, 0, 0]), { dither }).reduce((n, v) => n + v, 0), 0, dither);
    assert.equal(cutoutAlpha(image(8, 8, () => [0, 0, 0, 255]), { dither }).reduce((n, v) => n + v, 0), 64, dither);
  }
  const quarter = cutoutAlpha(image(40, 40, () => [0, 0, 0, 64]), { dither: DitherAlgorithm.FloydSteinberg }).reduce((n, v) => n + v, 0);
  assert.ok(quarter > 1600 * 0.18 && quarter < 1600 * 0.32, `${quarter}`);
  assert.equal(cutoutAlpha(image(40, 40, () => [0, 0, 0, 64])).reduce((n, v) => n + v, 0), 0);
});

test('toLinear', () => {
  assert.equal(toLinear(0), 0);
  assert.equal(toLinear(255), 255);
  assert.equal(toLinear(128), 55);
  for (let i = 1; i < 256; i++) assert.ok(toLinear(i) >= toLinear(i - 1));
});

// ---- matching --------------------------------------------------------------------------------------

test('EGA import: exact colours map to themselves, others to the nearest', () => {
  const all16 = image(16, 1, (x) => EGA_COLORS[x]);
  for (const gammaCorrected of [true, false]) {
    const { cel, palette, mappedToTransparent } = importImageEGA(all16, { transparentColor: 3, gammaCorrected });
    assert.deepEqual([...cel.pixels], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    assert.deepEqual([cel.width, cel.height, cel.transparentColor, cel.placement], [16, 1, 3, { x: 0, y: 0 }]);
    assert.equal(palette, EGA_PALETTE);
    assert.equal(mappedToTransparent, true, 'cyan pixels landed on the transparent index');
  }
  // With the transparent colour excluded, cyan goes to its nearest neighbour instead.
  const excluded = importImageEGA(all16, { transparentColor: 3, excludeTransparentColor: true });
  assert.notEqual(excluded.cel.pixels[3], 3);
  assert.equal(excluded.mappedToTransparent, false);
  // Near misses.
  const near = importImageEGA(image(4, 1, (x) => [[250, 250, 250], [10, 5, 0], [240, 80, 70], [70, 80, 240]][x]), { gammaCorrected: false });
  assert.deepEqual([...near.cel.pixels], [15, 0, 12, 9]);
  // Alpha below the threshold becomes the transparent colour.
  const holes = importImageEGA(image(3, 1, (x) => [255, 0, 0, [255, 100, 0][x]]), { transparentColor: 5 });
  assert.deepEqual([...holes.cel.pixels], [12, 5, 5]);
  assert.throws(() => importImageEGA({ width: 0, height: 0, data: new Uint8ClampedArray(0) }), /empty/);
});

test('EGA import with dithering approximates colours no single EGA colour matches', () => {
  // Mid grey between EGA dark grey (0x55) and light grey (0xaa).
  const grey = image(32, 32, () => [0x80, 0x80, 0x80]);
  const flat = importImageEGA(grey, { gammaCorrected: false });
  assert.equal(findUsedColors([flat.cel]).count, 1);
  const dithered = importImageEGA(grey, { dither: true, gammaCorrected: false });
  const counts = new Array(16).fill(0);
  for (const p of dithered.cel.pixels) counts[p]++;
  assert.ok(counts[7] > 300 && counts[8] > 300, `mix of light and dark grey (${counts[7]} / ${counts[8]})`);
  assert.equal(counts[7] + counts[8], 1024);
  // The average colour is close to the source.
  const mean = dithered.cel.pixels.reduce((n, p) => n + EGA_COLORS[p][0], 0) / 1024;
  assert.ok(Math.abs(mean - 0x80) < 4, `mean ${mean}`);
  // No two long runs: the pattern is fine grained.
  let longest = 0, run = 0;
  for (let i = 1; i < 32; i++) { run = dithered.cel.pixels[i] === dithered.cel.pixels[i - 1] ? run + 1 : 0; longest = Math.max(longest, run); }
  assert.ok(longest < 4);
  // Gamma-corrected matching also yields a two-colour mix whose average, in linear light, matches.
  const g = importImageEGA(grey, { dither: true, gammaCorrected: true });
  const meanLinear = g.cel.pixels.reduce((n, p) => n + toLinear(EGA_COLORS[p][0]), 0) / 1024;
  assert.ok(Math.abs(meanLinear - toLinear(0x80)) < 4, `linear mean ${meanLinear}`);
});

test('rgbaToIndexed options', () => {
  const colors = [{ r: 0, g: 0, b: 0, used: 1 }, { r: 255, g: 255, b: 255, used: 1 }, { r: 250, g: 0, b: 0, used: 0 }, { r: 0, g: 0, b: 250, used: 1 }];
  const red = image(1, 1, () => [255, 0, 0]);
  assert.equal(rgbaToIndexed(red, colors, { gammaCorrected: false }).pixels[0], 0, 'entries flagged unused are not candidates');
  assert.equal(rgbaToIndexed(red, colors, { usable: [1, 1, 1, 1] }).pixels[0], 2, 'an explicit usable list overrides the flags');
  assert.equal(rgbaToIndexed(image(1, 1, () => [0, 0, 255]), colors, { colorCount: 2, gammaCorrected: false }).pixels[0], 0, 'colorCount limits the candidates');
  assert.equal(rgbaToIndexed(image(1, 1, () => [0, 0, 255]), colors).pixels[0], 3);
  // CCIR weighs green more than blue: a dark green is "brighter" than RGB distance suggests.
  const two = [{ r: 0, g: 0, b: 0, used: 1 }, { r: 45, g: 45, b: 45, used: 1 }];
  const greenish = image(1, 1, () => [0, 60, 0]);
  assert.equal(rgbaToIndexed(greenish, two, { gammaCorrected: false, colorMatching: ColorMatching.RGB }).pixels[0], 0);
  assert.equal(rgbaToIndexed(greenish, two, { gammaCorrected: false, colorMatching: ColorMatching.CCIR }).pixels[0], 1);
  // A precomputed mask replaces the alpha cut-out.
  const masked = rgbaToIndexed(image(2, 1, () => [255, 255, 255]), colors, { mask: Uint8Array.of(1, 0), transparentColor: 3 });
  assert.deepEqual([...masked.pixels], [1, 3]);
  assert.equal(masked.mappedToTransparent, false);
});

test('VGA: a cel survives RGBA export and re-import against its palette', () => {
  const game = loadTemplateGame('sci11');
  const global = loadGlobalPalette(game);
  for (const number of [0, 990, 2000]) {
    const view = readView(game.getData(ResourceType.View, number), game.version);
    const palette = getMergedPalette(view.palette, global);
    const rgba = paletteToRGBA32(palette);
    for (const loop of view.loops.slice(0, 3)) {
      const cel = loop.cels[0];
      const img = celToRGBA(cel, rgba);
      for (const gammaCorrected of [true, false]) {
        const back = importImage(img, { palette, transparentColor: cel.transparentColor, excludeTransparentColor: true, gammaCorrected }).cel;
        // Indices may differ where the palette holds duplicate colours, the colours may not.
        for (let i = 0; i < cel.pixels.length; i++) {
          if (cel.pixels[i] === cel.transparentColor) assert.equal(back.pixels[i], cel.transparentColor);
          else if (!gammaCorrected) assert.equal(rgba[back.pixels[i]], rgba[cel.pixels[i]], `view ${number} pixel ${i}`);
          else assert.notEqual(back.pixels[i], cel.transparentColor);
        }
      }
    }
  }
});

// ---- quantisation ----------------------------------------------------------------------------------

test('quantizeColors', () => {
  // Few colours: reproduced exactly.
  const palette = [[10, 20, 30], [200, 100, 50], [0, 255, 0], [255, 255, 255], [1, 1, 1]];
  const few = image(20, 10, (x, y) => palette[(x * 3 + y) % 5]);
  const q = quantizeColors(few, 16);
  assert.equal(q.colors.length, 5);
  for (let i = 0; i < 200; i++) {
    const c = q.colors[q.pixels[i]];
    assert.deepEqual([c.r, c.g, c.b], [...few.data.subarray(i * 4, i * 4 + 3)]);
  }
  // Many colours: reduced to the limit, each pixel reasonably close to its entry.
  const rand = rng(7);
  const noisy = image(64, 64, (x, y) => [x * 4, y * 4, Math.floor(rand() * 256)]);
  for (const limit of [2, 16, 64, 256]) {
    const r = quantizeColors(noisy, limit);
    assert.ok(r.colors.length <= limit && r.colors.length >= Math.min(limit, 2), `${r.colors.length} <= ${limit}`);
    assert.ok(r.pixels.every((p) => p < r.colors.length));
  }
  const q64 = quantizeColors(noisy, 64);
  let error = 0;
  for (let i = 0; i < 4096; i++) {
    const c = q64.colors[q64.pixels[i]];
    error += Math.abs(c.r - noisy.data[i * 4]) + Math.abs(c.g - noisy.data[i * 4 + 1]) + Math.abs(c.b - noisy.data[i * 4 + 2]);
  }
  assert.ok(error / 4096 < 110, `mean absolute error ${error / 4096}`);
  const q256 = quantizeColors(noisy, 256);
  let error256 = 0;
  for (let i = 0; i < 4096; i++) {
    const c = q256.colors[q256.pixels[i]];
    error256 += Math.abs(c.r - noisy.data[i * 4]) + Math.abs(c.g - noisy.data[i * 4 + 1]) + Math.abs(c.b - noisy.data[i * 4 + 2]);
  }
  assert.ok(error256 < error, 'more colours, less error');
  // A single colour, a mask, and degenerate limits.
  assert.deepEqual(quantizeColors(image(3, 3, () => [9, 8, 7]), 4).colors, [{ r: 9, g: 8, b: 7 }]);
  const maskedOut = quantizeColors(few, 16, new Uint8Array(200));
  assert.equal(maskedOut.colors.length, 0);
  assert.equal(quantizeColors(few, 0).colors.length, 0);
  const one = quantizeColors(few, 1);
  assert.equal(one.colors.length, 1);
  assert.ok(one.pixels.every((p) => p === 0));
  // Deterministic.
  assert.deepEqual(quantizeColors(noisy, 16), quantizeColors(noisy, 16));
});

test('quantizeImage fills only the free palette slots', () => {
  let base = createPalette();
  for (let i = 0; i < 64; i++) base = setPaletteColor(base, i, i, i, i, 1); // 0..63 belong to the game
  const rand = rng(3);
  const img = image(48, 48, (x, y) => (x < 4 ? [0, 0, 0, 0] : [x * 5, y * 5, Math.floor(rand() * 64) * 4]));
  const { pixels, palette, colorsUsed } = quantizeImage(img, { palette: base, transparentColor: 255 });
  assert.ok(colorsUsed > 100 && colorsUsed <= 191, `${colorsUsed} colours`);
  for (let i = 0; i < 64; i++) assert.deepEqual(palette.colors[i], { r: i, g: i, b: i, used: 1 }, 'game colours untouched');
  assert.equal(countUsedColors(base), 64, 'the input palette is not modified');
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < 48; x++) {
      const p = pixels[y * 48 + x];
      if (x < 4) assert.equal(p, 255, 'transparent pixels get the transparent index');
      else assert.ok(p >= 64 && p < 255 && palette.colors[p].used === 3, `pixel uses a new slot (${p})`);
    }
  }
  assert.equal(palette.colors[255].used, 1, 'the transparent slot is reserved');
  // Limited number of colours, explicit free list.
  const free = new Array(256).fill(false);
  for (let i = 100; i < 110; i++) free[i] = true;
  const limited = quantizeImage(img, { palette: base, free, transparentColor: 0 });
  assert.ok(limited.colorsUsed <= 10);
  for (let i = 0; i < limited.pixels.length; i++) assert.ok(limited.pixels[i] === 0 || (limited.pixels[i] >= 100 && limited.pixels[i] < 110));
  assert.equal(quantizeImage(img, { maxColors: 8 }).colorsUsed, 8);
  // No free slots at all: everything becomes transparent rather than failing.
  let full = createPalette();
  for (let i = 0; i < 256; i++) full = setPaletteColor(full, i, i, 0, 0, 1);
  const none = quantizeImage(img, { palette: full, transparentColor: 7 });
  assert.equal(none.colorsUsed, 0);
  assert.ok(none.pixels.every((p) => p === 7));
});

test('quantizeImage: transparent pixels do not cost a colour unless asked to mimic the original', () => {
  const img = image(8, 8, (x) => (x < 4 ? [255, 0, 255, 0] : [200, 10, 10]));
  assert.equal(quantizeImage(img).colorsUsed, 1);
  const faithful = quantizeImage(img, { includeTransparentPixels: true });
  assert.equal(faithful.colorsUsed, 2);
  assert.ok(faithful.palette.colors.some((c) => c.used === 3 && c.r === 0 && c.g === 0 && c.b === 0), 'black joined the palette');
  assert.deepEqual([...faithful.pixels].filter((_, i) => i % 8 < 4).every((p) => p === 255), true);
});

test('quantizeImage with dithering only uses the generated colours', () => {
  const gradient = image(64, 16, (x) => [x * 4, x * 4, x * 4]);
  const plain = quantizeImage(gradient, { maxColors: 4 });
  const dithered = quantizeImage(gradient, { maxColors: 4, dither: true, gammaCorrected: false });
  assert.equal(dithered.colorsUsed, 4);
  assert.deepEqual(dithered.palette.colors, plain.palette.colors);
  const allowed = new Set(plain.pixels);
  assert.ok(dithered.pixels.every((p) => allowed.has(p)));
  let changes = 0;
  for (let i = 1; i < 64; i++) if (dithered.pixels[i] !== dithered.pixels[i - 1]) changes++;
  let plainChanges = 0;
  for (let i = 1; i < 64; i++) if (plain.pixels[i] !== plain.pixels[i - 1]) plainChanges++;
  assert.equal(plainChanges, 3);
  assert.ok(changes > 8, `dithering mixes neighbouring colours (${changes} transitions)`);
});

test('quantizeImage refine gives every pixel its nearest generated colour', () => {
  const gradient = image(64, 40, (x, y) => [255 - x * 3, x * 4, 128 + y * 3]);
  const plain = quantizeImage(gradient, { maxColors: 48 });
  const refined = quantizeImage(gradient, { maxColors: 48, refine: true });
  assert.deepEqual(refined.palette.colors, plain.palette.colors);
  const error = (r) => {
    let sum = 0;
    for (let i = 0; i < r.pixels.length; i++) {
      const c = r.palette.colors[r.pixels[i]];
      sum += (c.r - gradient.data[i * 4]) ** 2 + (c.g - gradient.data[i * 4 + 1]) ** 2 + (c.b - gradient.data[i * 4 + 2]) ** 2;
    }
    return sum;
  };
  assert.ok(error(refined) <= error(plain));
  const allowed = new Set(plain.palette.colors.map((c, i) => (c.used === 3 ? i : -1)));
  assert.ok(refined.pixels.every((p) => allowed.has(p)));
});

test('importImage in quantize mode returns a palette to embed', () => {
  const game = loadTemplateGame('sci11');
  const global = loadGlobalPalette(game);
  const free = new Array(256).fill(false);
  for (let i = 128; i < 160; i++) free[i] = true;
  const img = image(20, 20, (x, y) => [x * 12, y * 12, 99, x === 0 ? 0 : 255]);
  const { cel, palette } = importImage(img, { mode: 'quantize', palette: global, free, transparentColor: 255 });
  assert.notEqual(palette, global);
  assert.equal(cel.transparentColor, 255);
  for (let i = 0; i < 400; i++) assert.ok(cel.pixels[i] === 255 ? i % 20 === 0 : cel.pixels[i] >= 128 && cel.pixels[i] < 160);
  assert.deepEqual(palette.colors[5], { ...global.colors[5], used: 1 });
});

// ---- sequences -------------------------------------------------------------------------------------

test('packImages / importImageSequence', () => {
  const frames = [image(4, 6, () => [255, 0, 0]), image(4, 6, () => [0, 255, 0]), image(3, 2, () => [0, 0, 255]), image(5, 5, () => [255, 255, 255, 0])];
  const { image: sheet, rects } = packImages(frames);
  assert.equal(rects.length, 4);
  rects.forEach((r, i) => {
    assert.deepEqual([r.width, r.height], [frames[i].width, frames[i].height]);
    assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.width <= sheet.width && r.y + r.height <= sheet.height);
    assert.deepEqual(cropRGBA(sheet, r.x, r.y, r.width, r.height).data, frames[i].data);
    for (let k = 0; k < i; k++) {
      const o = rects[k];
      assert.ok(r.x >= o.x + o.width || o.x >= r.x + r.width || r.y >= o.y + o.height || o.y >= r.y + r.height, 'no overlap');
    }
  });
  const { cels, palette } = importImageSequence(frames, { transparentColor: 3, gammaCorrected: false });
  assert.equal(palette, EGA_PALETTE);
  assert.deepEqual(cels.map((c) => [c.width, c.height, c.transparentColor]), [[4, 6, 3], [4, 6, 3], [3, 2, 3], [5, 5, 3]]);
  assert.ok(cels[0].pixels.every((p) => p === 4));
  assert.ok(cels[1].pixels.every((p) => p === 2));
  assert.ok(cels[2].pixels.every((p) => p === 1));
  assert.ok(cels[3].pixels.every((p) => p === 3));
  // Quantised together: all frames share one palette.
  const q = importImageSequence(frames, { mode: 'quantize', transparentColor: 255 });
  assert.equal(countUsedColors(q.palette), 3 + 1);
  assert.notEqual(q.cels[0].pixels[0], q.cels[1].pixels[0]);
  assert.throws(() => packImages([]), /No images/);
});

test('importIndexedImage moves an image palette into the free slots', () => {
  let global = createPalette();
  for (let i = 0; i < 256; i++) if (i < 10 || i > 13) global = setPaletteColor(global, i, i, i, i, 1); // 10..13 free
  const indexed = { width: 3, height: 1, pixels: Uint8Array.of(0, 2, 1) };
  const imageColors = [{ r: 255, g: 0, b: 0 }, { r: 0, g: 255, b: 0 }, { r: 0, g: 0, b: 255 }];
  const { cel, palette, overflow } = importIndexedImage(indexed, imageColors, global, 255);
  assert.deepEqual([...cel.pixels], [10, 12, 11]);
  assert.equal(overflow, 0);
  assert.deepEqual(palette.colors[10], { r: 255, g: 0, b: 0, used: 3 });
  assert.deepEqual(palette.colors[12], { r: 0, g: 0, b: 255, used: 3 });
  assert.equal(palette.colors[13].used, 0);
  assert.equal(palette.colors[20].used, 0, 'global colours are marked as "take from the global palette"');
  const many = Array.from({ length: 6 }, (_, i) => ({ r: i, g: 0, b: 0 }));
  assert.equal(importIndexedImage(indexed, many, global).overflow, 2);
});

// ---- palette to palette ----------------------------------------------------------------------------

test('convertCelToPalette / remapViewPalette', () => {
  const from = createPalette();
  from.colors[1] = { r: 255, g: 0, b: 0, used: 1 };
  from.colors[2] = { r: 0, g: 0, b: 255, used: 1 };
  from.colors[9] = { r: 255, g: 0, b: 0, used: 1 }; // transparent colour happens to be red too
  const to = createPalette();
  to.colors[40] = { r: 250, g: 5, b: 5, used: 1 };
  to.colors[41] = { r: 5, g: 5, b: 250, used: 1 };
  to.colors[42] = { r: 255, g: 0, b: 0, used: 0 }; // perfect match, but not in use
  const cel = { width: 4, height: 1, placement: { x: 1, y: 1 }, transparentColor: 9, pixels: Uint8Array.of(1, 2, 9, 1) };
  const out = convertCelToPalette(cel, from, to);
  assert.deepEqual([...out.pixels], [40, 41, 9, 40]);
  assert.equal(out.transparentColor, 9);
  assert.deepEqual([...cel.pixels], [1, 2, 9, 1]);
  const moved = convertCelToPalette(cel, from, to, { transparentColor: 40 });
  assert.deepEqual([...moved.pixels], [41, 41, 40, 41], 'opaque pixels never land on the transparent index');
  assert.equal(moved.transparentColor, 40);

  const view = { loops: [createLoop([cel]), { ...createLoop([mirrorCel(cel)]), isMirror: true, mirrorOf: 0 }] };
  const remapped = remapViewPalette(view, from, to);
  assert.deepEqual([...remapped.loops[0].cels[0].pixels], [40, 41, 9, 40]);
  assert.deepEqual([...remapped.loops[1].cels[0].pixels], [40, 9, 41, 40]);
  assert.deepEqual([...view.loops[0].cels[0].pixels], [1, 2, 9, 1]);
});

// ---- GIF -------------------------------------------------------------------------------------------

/** Minimal GIF decoder for the test: returns { width, height, colors, frames: [{pixels, delay, transparent}], loops }. */
function decodeGif(bytes) {
  let p = 0;
  const u8 = () => bytes[p++];
  const u16 = () => { const v = bytes[p] | (bytes[p + 1] << 8); p += 2; return v; };
  assert.equal(String.fromCharCode(...bytes.subarray(0, 6)), 'GIF89a');
  p = 6;
  const width = u16(), height = u16();
  const packed = u8();
  p += 2;
  const colors = [];
  for (let i = 0; i < 1 << ((packed & 7) + 1); i++) colors.push([u8(), u8(), u8()]);
  const frames = [];
  let gce = null, loops = null;
  for (;;) {
    const marker = u8();
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      const label = u8();
      if (label === 0xf9) {
        assert.equal(u8(), 4);
        const flags = u8();
        gce = { delay: u16(), transparent: flags & 1 ? bytes[p] : -1, disposal: (flags >> 2) & 7 };
        p += 1;
        assert.equal(u8(), 0);
      } else {
        const size = u8();
        const id = String.fromCharCode(...bytes.subarray(p, p + size));
        p += size;
        for (let n = u8(); n; n = u8()) {
          if (id === 'NETSCAPE2.0') loops = bytes[p + 1] | (bytes[p + 2] << 8);
          p += n;
        }
      }
      continue;
    }
    assert.equal(marker, 0x2c);
    p += 4;
    const w = u16(), h = u16();
    assert.equal(u8(), 0);
    const min = u8();
    const data = [];
    for (let n = u8(); n; n = u8()) { for (let i = 0; i < n; i++) data.push(bytes[p + i]); p += n; }
    // LZW decode
    const clear = 1 << min, end = clear + 1;
    let size = min + 1, dict = [], prev = null;
    const reset = () => { dict = []; for (let i = 0; i < clear; i++) dict[i] = [i]; dict[clear] = []; dict[end] = null; size = min + 1; prev = null; };
    reset();
    const pixels = [];
    let bitPos = 0;
    for (;;) {
      let code = 0;
      for (let i = 0; i < size; i++, bitPos++) code |= ((data[bitPos >> 3] >> (bitPos & 7)) & 1) << i;
      if (code === clear) { reset(); continue; }
      if (code === end) break;
      let entry;
      if (code < dict.length) entry = dict[code];
      else { assert.equal(code, dict.length, 'valid LZW code'); entry = [...prev, prev[0]]; }
      pixels.push(...entry);
      if (prev && dict.length < 4096) dict.push([...prev, entry[0]]);
      if (dict.length === 1 << size && size < 12) size++;
      prev = entry;
    }
    assert.equal(pixels.length, w * h);
    frames.push({ pixels: Uint8Array.from(pixels), ...gce });
  }
  return { width, height, colors, frames, loops };
}

test('encodeGif writes a decodable, looping GIF89a', () => {
  const rand = rng(11);
  const colors = Array.from({ length: 256 }, (_, i) => [i, 255 - i, (i * 7) & 255]);
  const frames = [
    Uint8Array.from({ length: 60 * 40 }, (_, i) => (i % 60 < 30 ? 5 : 9)), // long runs
    Uint8Array.from({ length: 60 * 40 }, () => Math.floor(rand() * 256)), // noise: forces code-table resets
    Uint8Array.from({ length: 60 * 40 }, (_, i) => (i * 13) & 255),
    new Uint8Array(60 * 40).fill(255),
  ];
  const bytes = encodeGif({ width: 60, height: 40, colors, frames, transparentIndex: 255, delayMs: 200 });
  const gif = decodeGif(bytes);
  assert.deepEqual([gif.width, gif.height, gif.frames.length, gif.loops], [60, 40, 4, 0]);
  assert.deepEqual(gif.colors, colors);
  gif.frames.forEach((f, i) => {
    assert.deepEqual(f.pixels, frames[i], `frame ${i}`);
    assert.deepEqual([f.delay, f.transparent, f.disposal], [20, 255, 2]);
  });
  // A big noisy frame (several table resets), a 1x1 frame, and no transparency.
  const big = Uint8Array.from({ length: 320 * 200 }, () => Math.floor(rand() * 200));
  assert.deepEqual(decodeGif(encodeGif({ width: 320, height: 200, colors, frames: [big] })).frames[0].pixels, big);
  const tiny = decodeGif(encodeGif({ width: 1, height: 1, colors: [[1, 2, 3]], frames: [Uint8Array.of(0)] }));
  assert.deepEqual([...tiny.frames[0].pixels], [0]);
  assert.equal(tiny.frames[0].transparent, -1);
  assert.deepEqual(tiny.colors[0], [1, 2, 3]);
});
