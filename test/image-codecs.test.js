import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { readPic } from '../src/lib/resources/pic.js';
import { drawPic, getVisualColors, EGA_COLORS_RGBA32 } from '../src/lib/resources/pic-render.js';
import { encodeIndexedPNG, encodeRGBAPNG, decodePNG, isPNG, normalizePalette } from '../src/lib/image/png.js';
import { encodeIndexedTIFF, encodeRGBTIFF, decodeTIFF, isTIFF } from '../src/lib/image/tiff.js';

/** Every rendered screen of every template pic, with the palette the editor would export it with. */
function templateScreens() {
  const out = [];
  for (const which of ['sci0', 'sci11']) {
    const game = loadTemplateGame(which);
    for (const blob of game.list(ResourceType.Pic)) {
      const pic = readPic(blob.data, game.version);
      const r = drawPic(pic);
      const visual = getVisualColors(pic);
      out.push({ name: `${which} pic ${blob.number} visual`, width: r.width, height: r.height, pixels: r.visual, palette: [...visual] });
      out.push({ name: `${which} pic ${blob.number} priority`, width: r.width, height: r.height, pixels: r.priority, palette: [...EGA_COLORS_RGBA32] });
    }
  }
  return out;
}

function randomImage(width, height, colors, seed = 1) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pixels = new Uint8Array(width * height);
  // Mix of runs and noise, to exercise both PackBits packet kinds.
  for (let i = 0; i < pixels.length;) {
    const len = 1 + Math.floor(rnd() * (rnd() < 0.5 ? 3 : 300));
    const v = Math.floor(rnd() * colors);
    for (let k = 0; k < len && i < pixels.length; k++) pixels[i++] = rnd() < 0.2 ? Math.floor(rnd() * colors) : v;
  }
  const palette = Array.from({ length: colors }, (_, i) => [(i * 37) & 255, (i * 91) & 255, (i * 173) & 255]);
  return { width, height, pixels, palette };
}

function expectedRGBA(image) {
  const colors = normalizePalette(image.palette);
  const data = new Uint8Array(image.width * image.height * 4);
  for (let i = 0; i < image.width * image.height; i++) {
    const c = colors[image.pixels[i]] ?? [0, 0, 0];
    data.set([c[0], c[1], c[2], 255], i * 4);
  }
  return data;
}

test('indexed PNG round-trips palette indices and colours of rendered pics', async () => {
  for (const image of templateScreens()) {
    const bytes = await encodeIndexedPNG(image);
    assert.ok(isPNG(bytes));
    const decoded = await decodePNG(bytes);
    assert.equal(decoded.width, image.width);
    assert.equal(decoded.height, image.height);
    assert.deepEqual(decoded.indices, image.pixels.subarray(0, image.width * image.height), image.name);
    assert.deepEqual(decoded.data, expectedRGBA(image), image.name);
  }
});

test('indexed TIFF round-trips palette indices and colours of rendered pics, compressed or not', () => {
  for (const image of templateScreens()) {
    for (const compression of ['packbits', 'none']) {
      const bytes = encodeIndexedTIFF({ ...image, compression });
      assert.ok(isTIFF(bytes));
      const decoded = decodeTIFF(bytes);
      assert.equal(decoded.width, image.width);
      assert.equal(decoded.height, image.height);
      assert.deepEqual(decoded.indices, image.pixels.subarray(0, image.width * image.height), `${image.name} ${compression}`);
      assert.deepEqual(decoded.data, expectedRGBA(image), `${image.name} ${compression}`);
    }
  }
});

test('PackBits handles long runs, long literals and odd sizes', () => {
  for (const [w, h, colors, seed] of [[1, 1, 2, 1], [129, 3, 2, 2], [320, 200, 256, 3], [257, 7, 16, 4], [1000, 1, 3, 5]]) {
    const image = randomImage(w, h, colors, seed);
    const decoded = decodeTIFF(encodeIndexedTIFF(image));
    assert.deepEqual(decoded.indices, image.pixels, `${w}x${h}`);
  }
  // A row of 300 identical bytes, then 300 distinct-ish bytes.
  const pixels = new Uint8Array(600);
  for (let i = 300; i < 600; i++) pixels[i] = i & 255;
  const image = { width: 600, height: 1, pixels, palette: Array.from({ length: 256 }, (_, i) => [i, i, i]) };
  const packed = encodeIndexedTIFF(image);
  assert.ok(packed.length < encodeIndexedTIFF({ ...image, compression: 'none' }).length);
  assert.deepEqual(decodeTIFF(packed).indices, pixels);
});

test('RGBA PNG and RGB(A) TIFF round-trip truecolour data', async () => {
  const width = 37;
  const height = 23;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7 + (i >> 5)) & 255;
  const png = await decodePNG(await encodeRGBAPNG({ width, height, data }));
  assert.deepEqual(png.data, data);
  const tiff = decodeTIFF(encodeRGBTIFF({ width, height, data }));
  assert.deepEqual(tiff.data, data);
  const opaque = decodeTIFF(encodeRGBTIFF({ width, height, data, alpha: false, compression: 'none' }));
  for (let i = 0; i < width * height; i++) {
    assert.deepEqual([...opaque.data.subarray(i * 4, i * 4 + 3)], [...data.subarray(i * 4, i * 4 + 3)]);
    assert.equal(opaque.data[i * 4 + 3], 255);
  }
});

test('PNG transparency and Sierra pixel aspect are recorded', async () => {
  const image = { ...randomImage(16, 8, 4), transparentIndex: 2, pixelAspect: 1.2 };
  const bytes = await encodeIndexedPNG(image);
  const text = String.fromCharCode(...bytes);
  assert.ok(text.includes('tRNS') && text.includes('pHYs'));
  const decoded = await decodePNG(bytes);
  for (let i = 0; i < 16 * 8; i++) assert.equal(decoded.data[i * 4 + 3], image.pixels[i] === 2 ? 0 : 255);
  // TIFF: X 72 dpi, Y 60 dpi.
  const tiff = encodeIndexedTIFF({ ...image, pixelAspect: 1.2 });
  assert.ok(isTIFF(tiff));
});

test('decoders reject other formats with a clear message', async () => {
  await assert.rejects(decodePNG(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /Not a PNG/);
  assert.throws(() => decodeTIFF(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /Not a TIFF/);
});
