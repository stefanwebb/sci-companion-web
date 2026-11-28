import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion0, sciVersion1_Late, sciVersion1_1 } from '../src/lib/core/version.js';
import { readView, writeView, createView, createCel, createLoop, mirrorCel, cloneView } from '../src/lib/resources/view.js';
import { createFont } from '../src/lib/resources/font.js';
import { createCursor, cursorBuffer, CursorPixel } from '../src/lib/resources/cursor.js';
import * as ops from '../src/lib/resources/raster-ops.js';

// ---- helpers: tiny ASCII pictures ------------------------------------------------------------------

const DIGITS = '.123456789abcdef';
/** '.' = 0, digits/letters = colour. */
function buf(...rows) {
  return { width: rows[0].length, height: rows.length, pixels: Uint8Array.from(rows.join(''), (c) => DIGITS.indexOf(c)) };
}
function cel(rows, extra = {}) {
  return { ...buf(...rows), placement: { x: 0, y: 0 }, transparentColor: 0, ...extra };
}
function art(b) {
  const rows = [];
  for (let y = 0; y < b.height; y++) rows.push([...b.pixels.subarray(y * b.width, (y + 1) * b.width)].map((p) => DIGITS[p] ?? '?').join(''));
  return rows;
}
function blank(w, h) {
  return { width: w, height: h, pixels: new Uint8Array(w * h) };
}
function frozenCopy(view) {
  // Deep-freezes the plain parts of a view so accidental mutation throws (typed arrays can't be frozen;
  // their contents are compared against a snapshot instead).
  const snapshot = cloneView(view);
  const freeze = (o) => {
    if (o && typeof o === 'object' && !ArrayBuffer.isView(o)) {
      Object.values(o).forEach(freeze);
      Object.freeze(o);
    }
    return o;
  };
  return { view: freeze(view), snapshot };
}

function threeLoopView() {
  const a = cel(['12', '34'], { placement: { x: 3, y: 1 }, transparentColor: 9 });
  const b = cel(['56', '78'], { placement: { x: -2, y: 0 }, transparentColor: 9 });
  const c = cel(['abc'], { transparentColor: 1 });
  return {
    loops: [
      createLoop([a, b]),
      { ...createLoop([mirrorCel(a), mirrorCel(b)]), isMirror: true, mirrorOf: 0 },
      createLoop([c]),
    ],
    palette: null,
    scaleFlags: 0,
    resolution: 0,
  };
}

// ---- drawing primitives ----------------------------------------------------------------------------

test('setPixel / getPixel clip to the buffer', () => {
  const b = blank(3, 2);
  assert.equal(ops.setPixel(b, 1, 1, 5), b);
  ops.setPixel(b, -1, 0, 5);
  ops.setPixel(b, 3, 0, 5);
  ops.setPixel(b, 0, 2, 5);
  assert.deepEqual(art(b), ['...', '.5.']);
  assert.equal(ops.getPixel(b, 1, 1), 5);
  assert.equal(ops.getPixel(b, 3, 1), undefined);
});

test('drawLine', () => {
  assert.deepEqual(art(ops.drawLine(blank(5, 3), 0, 1, 4, 1, 1)), ['.....', '11111', '.....']);
  assert.deepEqual(art(ops.drawLine(blank(4, 4), 0, 0, 3, 3, 2)), ['2...', '.2..', '..2.', '...2']);
  assert.deepEqual(art(ops.drawLine(blank(4, 4), 3, 0, 0, 3, 2)), ['...2', '..2.', '.2..', '2...']);
  assert.deepEqual(art(ops.drawLine(blank(6, 3), 0, 0, 5, 2, 1)), ['11....', '..11..', '....11']);
  // Same pixels in either direction, a single point, and clipping.
  const forward = ops.drawLine(blank(9, 7), 1, 1, 7, 4, 1);
  assert.equal(forward.pixels.reduce((n, p) => n + p, 0), 7);
  assert.deepEqual(art(ops.drawLine(blank(3, 3), 1, 1, 1, 1, 4)), ['...', '.4.', '...']);
  assert.deepEqual(art(ops.drawLine(blank(3, 3), -5, 1, 10, 1, 4)), ['...', '444', '...']);
  // A wide pen.
  assert.deepEqual(art(ops.drawLine(blank(5, 4), 1, 1, 3, 1, 1, { penSize: 2 })), ['1111.', '1111.', '.....', '.....']);
  assert.deepEqual(art(ops.drawPen(blank(5, 4), 2, 2, 1, 3)), ['.....', '.111.', '.111.', '.111.']);
  // Dithered ink: a checkerboard aligned to the buffer.
  assert.deepEqual(art(ops.drawLine(blank(5, 2), 0, 0, 4, 0, { color: 1, alt: 2 })), ['12121', '.....']);
  assert.deepEqual(art(ops.drawLine(blank(5, 2), 0, 1, 4, 1, { color: 1, alt: 2 })), ['.....', '21212']);
});

test('drawRect', () => {
  assert.deepEqual(art(ops.drawRect(blank(5, 4), 0, 0, 4, 3, 1)), ['11111', '1...1', '1...1', '11111']);
  assert.deepEqual(art(ops.drawRect(blank(5, 4), 3, 2, 1, 1, 1)), ['.....', '.111.', '.111.', '.....'], 'corners in any order');
  assert.deepEqual(art(ops.drawRect(blank(5, 4), 0, 0, 4, 3, 1, { filled: true })), ['11111', '11111', '11111', '11111']);
  assert.deepEqual(art(ops.drawRect(blank(5, 4), 0, 0, 4, 3, 1, { filled: true, fillInk: 2 })), ['11111', '12221', '12221', '11111']);
  assert.deepEqual(art(ops.drawRect(blank(6, 5), 0, 0, 5, 4, 1, { penSize: 2 })), ['111111', '111111', '11..11', '111111', '111111']);
  assert.deepEqual(art(ops.drawRect(blank(3, 3), -2, -2, 1, 1, 1)), ['.1.', '11.', '...'], 'clipped');
  assert.deepEqual(art(ops.drawRect(blank(4, 2), 0, 0, 3, 1, 1, { filled: true, fillInk: { color: 3, alt: 4 } })), ['1111', '1111']);
  assert.deepEqual(art(ops.drawRect(blank(4, 4), 0, 0, 3, 3, 1, { filled: true, fillInk: { color: 3, alt: 4 } })), ['1111', '1341', '1431', '1111']);
});

test('drawEllipse', () => {
  assert.deepEqual(art(ops.drawEllipse(blank(7, 7), 0, 0, 6, 6, 1)), [
    '..111..',
    '.1...1.',
    '1.....1',
    '1.....1',
    '1.....1',
    '.1...1.',
    '..111..',
  ]);
  assert.deepEqual(art(ops.drawEllipse(blank(7, 7), 0, 0, 6, 6, 1, { filled: true, fillInk: 2 })), [
    '..111..',
    '.12221.',
    '1222221',
    '1222221',
    '1222221',
    '.12221.',
    '..111..',
  ]);
  assert.deepEqual(art(ops.drawEllipse(blank(8, 4), 0, 0, 7, 3, 1)), ['.111111.', '1......1', '1......1', '.111111.']);
  // Degenerate boxes are lines / points.
  assert.deepEqual(art(ops.drawEllipse(blank(5, 3), 0, 1, 4, 1, 1)), ['.....', '11111', '.....']);
  assert.deepEqual(art(ops.drawEllipse(blank(3, 3), 1, 1, 1, 1, 1)), ['...', '.1.', '...']);
  // Symmetric and closed for many sizes: flood-filling outside never leaks inside.
  for (let w = 3; w <= 24; w += 3) {
    for (let h = 3; h <= 17; h += 2) {
      const b = ops.drawEllipse(blank(w + 2, h + 2), 1, 1, w, h, 1);
      const rows = art(b);
      assert.deepEqual(rows, [...rows].reverse(), `${w}x${h} top-bottom symmetric`);
      assert.deepEqual(rows, rows.map((r) => [...r].reverse().join('')), `${w}x${h} left-right symmetric`);
      ops.floodFill(b, 0, 0, 2);
      assert.equal(ops.getPixel(b, 1 + (w >> 1), 1 + (h >> 1)), 0, `${w}x${h} outline is closed`);
    }
  }
});

test('drawRoundRect', () => {
  assert.deepEqual(art(ops.drawRoundRect(blank(10, 8), 0, 0, 9, 7, 1)), [
    '..111111..',
    '.1......1.',
    '1........1',
    '1........1',
    '1........1',
    '1........1',
    '.1......1.',
    '..111111..',
  ]);
  const filled = ops.drawRoundRect(blank(10, 8), 0, 0, 9, 7, 1, { filled: true, fillInk: 2 });
  assert.deepEqual(art(filled)[1], '.12222221.');
  assert.deepEqual(art(filled)[3], '1222222221');
  // Radius 0 is a plain rectangle; a huge radius is limited by the size.
  assert.deepEqual(art(ops.drawRoundRect(blank(4, 3), 0, 0, 3, 2, 1, { radius: 0 })), art(ops.drawRect(blank(4, 3), 0, 0, 3, 2, 1)));
  const b = ops.drawRoundRect(blank(12, 12), 1, 1, 10, 10, 1, { radius: 99 });
  ops.floodFill(b, 0, 0, 2);
  assert.equal(ops.getPixel(b, 5, 5), 0);
});

test('floodFill', () => {
  const b = buf(
    '11111',
    '1...1',
    '1.2.1',
    '1...1',
    '11111',
  );
  ops.floodFill(b, 1, 1, 3);
  assert.deepEqual(art(b), ['11111', '13331', '13231', '13331', '11111']);
  // 4-connected: diagonal gaps don't leak.
  const d = buf('.1', '1.');
  ops.floodFill(d, 0, 0, 5);
  assert.deepEqual(art(d), ['51', '1.']);
  // Filling with the colour already there, or outside the buffer, does nothing.
  assert.deepEqual(art(ops.floodFill(buf('22', '22'), 0, 0, 2)), ['22', '22']);
  assert.deepEqual(art(ops.floodFill(buf('22'), 5, 5, 3)), ['22']);
  // Dithered fill, including the case where one of the dither colours is the colour being replaced.
  assert.deepEqual(art(ops.floodFill(blank(4, 3), 2, 1, { color: 1, alt: 2 })), ['1212', '2121', '1212']);
  assert.deepEqual(art(ops.floodFill(blank(4, 2), 0, 0, { color: 0, alt: 7 })), ['.7.7', '7.7.']);
  // A large area doesn't blow the stack.
  const big = blank(320, 200);
  ops.floodFill(big, 10, 10, 9);
  assert.ok(big.pixels.every((p) => p === 9));
});

test('replace colour, copy, paste, clear', () => {
  const b = buf('1212', '2121');
  ops.replaceColorInBuffer(b, 1, 5);
  assert.deepEqual(art(b), ['5252', '2525']);
  ops.replaceColorInBuffer(b, 2, 7, { x: 2, y: 0, width: 10, height: 1 });
  assert.deepEqual(art(b), ['5257', '2525']);
  ops.replaceColorWithPen(b, 0, 1, 2, 9, 1);
  assert.deepEqual(art(b), ['5257', '9525']);
  ops.replaceColorWithPen(b, 3, 1, 5, 1, 2);
  assert.deepEqual(art(b), ['5217', '9521']);

  const src = buf('123', '456', '789');
  const region = ops.copyRegion(src, { x: 1, y: 1, width: 5, height: 5 });
  assert.deepEqual(art(region), ['56', '89']);
  assert.deepEqual(art(src), ['123', '456', '789'], 'copy does not change the source');
  assert.deepEqual(ops.copyRegion(src, { x: 9, y: 9, width: 2, height: 2 }).pixels.length, 0);

  ops.clearRegion(src, { x: 1, y: 1, width: 2, height: 2 }, 0);
  assert.deepEqual(art(src), ['123', '4..', '7..']);

  assert.deepEqual(art(ops.pasteRegion(blank(4, 3), region, 1, 0)), ['.56.', '.89.', '....']);
  assert.deepEqual(art(ops.pasteRegion(blank(4, 3), region, 3, 2)), ['....', '....', '...5'], 'clipped');
  assert.deepEqual(art(ops.pasteRegion(blank(4, 3), region, -1, -1)), ['9...', '....', '....']);
  const target = buf('1111', '1111');
  ops.pasteRegion(target, buf('5.', '.5'), 1, 0, { transparentColor: 0 });
  assert.deepEqual(art(target), ['1511', '1151'], 'transparent paste skips the transparent colour');
  ops.pasteRegion(target, buf('5.', '.5'), 1, 0);
  assert.deepEqual(art(target), ['15.1', '1.51']);
});

test('drawOnCel leaves the original alone', () => {
  const original = cel(['...', '...'], { placement: { x: 4, y: 5 }, transparentColor: 3 });
  const drawn = ops.drawOnCel(original, (b) => ops.drawLine(b, 0, 0, 2, 0, 1));
  assert.deepEqual(art(drawn), ['111', '...']);
  assert.deepEqual(art(original), ['...', '...']);
  assert.deepEqual(drawn.placement, { x: 4, y: 5 });
  assert.notEqual(drawn.placement, original.placement);
  assert.equal(drawn.transparentColor, 3);
});

test('primitives work on font characters and cursors', () => {
  const font = createFont(sciVersion0);
  ops.drawRect(font.chars[65], 0, 0, 7, 7, 1);
  assert.equal(font.chars[65].pixels.reduce((n, p) => n + p, 0), 28);
  const cursor = createCursor();
  ops.drawLine(cursorBuffer(cursor), 0, 0, 15, 15, CursorPixel.White);
  assert.equal(cursor.pixels.filter((p) => p === CursorPixel.White).length, 16);
});

// ---- cel operations --------------------------------------------------------------------------------

test('limits per resource kind', () => {
  const ega = ops.getRasterLimits('view', sciVersion0);
  assert.deepEqual([ega.maxWidth, ega.maxHeight, ega.colors, ega.placement, ega.canMirror], [320, 200, 16, 'int8', true]);
  assert.equal(ops.getRasterLimits('view', sciVersion1_Late).colors, 256);
  assert.equal(ops.getRasterLimits('view', sciVersion1_Late).placement, 'int8');
  assert.equal(ops.getRasterLimits('view', sciVersion1_1).placement, 'int16');
  assert.equal(ops.getRasterLimits('view', sciVersion1_1).canScale, true);
  const font = ops.getRasterLimits('font', sciVersion0);
  assert.deepEqual([font.maxWidth, font.maxHeight, font.colors, font.maxCels, font.canResize], [127, 127, 2, 128, true]);
  assert.equal(ops.getRasterLimits('font', sciVersion1_1).maxCels, 256);
  const cursor = ops.getRasterLimits('cursor', sciVersion0);
  assert.deepEqual([cursor.maxWidth, cursor.canResize, cursor.placement], [16, false, 'cursor0']);
  assert.equal(ops.getRasterLimits('cursor', { GrayScaleCursors: true }).placement, 'cursor');

  assert.deepEqual(ops.clampCelSize(0, 999, ega), { width: 1, height: 200 });
  assert.deepEqual(ops.clampCelSize(500, 50.7, font), { width: 127, height: 50 });
  assert.deepEqual(ops.clampPlacement(-500, -3, ega), { x: -128, y: 0 });
  assert.deepEqual(ops.clampPlacement(500, 500, ega), { x: 127, y: 127 });
  assert.deepEqual(ops.clampPlacement(-500, -3, ops.getRasterLimits('view', sciVersion1_1)), { x: -500, y: -3 });
  assert.deepEqual(ops.clampPlacement(3, 3, cursor), { x: 0, y: 0 });
  assert.deepEqual(ops.clampPlacement(4, 0, cursor), { x: 8, y: 8 });
  assert.deepEqual(ops.clampPlacement(40, -1, ops.getRasterLimits('cursor', { GrayScaleCursors: true })), { x: 15, y: 0 });
});

test('resizeCel: canvas resize keeps content, anchored top-left or bottom-right', () => {
  const c = cel(['12', '34'], { transparentColor: 9, placement: { x: 1, y: 2 } });
  const bigger = ops.resizeCel(c, 4, 3);
  assert.deepEqual(art(bigger), ['1299', '3499', '9999']);
  assert.deepEqual([bigger.transparentColor, bigger.placement], [9, { x: 1, y: 2 }]);
  assert.deepEqual(art(c), ['12', '34'], 'input untouched');
  assert.deepEqual(art(ops.resizeCel(c, 1, 1)), ['1']);
  assert.deepEqual(art(ops.resizeCel(c, 4, 3, { mode: ops.ResizeMode.AnchorBottomRight })), ['9999', '9912', '9934']);
  assert.deepEqual(art(ops.resizeCel(c, 1, 1, { mode: ops.ResizeMode.AnchorBottomRight })), ['4']);
  assert.deepEqual(art(ops.resizeCel(c, 3, 2, { fill: 5 })), ['125', '345']);
  assert.equal(ops.resizeCel(c, 2, 2), c, 'same size: same object');
  // Size limits: 1..320 x 1..200 for views, 127 for fonts.
  const huge = ops.resizeCel(c, 1000, 1000);
  assert.deepEqual([huge.width, huge.height], [320, 200]);
  assert.deepEqual([ops.resizeCel(c, 0, -5).width, ops.resizeCel(c, 0, -5).height], [1, 1]);
  const fontLimits = ops.getRasterLimits('font', sciVersion0);
  assert.equal(ops.resizeCel({ width: 2, height: 2, pixels: new Uint8Array(4) }, 300, 5, { limits: fontLimits }).width, 127);
  // Buffers without a transparent colour (font characters) fill with 0.
  assert.deepEqual(art(ops.resizeCel(buf('11', '11'), 3, 3)), ['11.', '11.', '...']);
});

test('scaleCel / stretch', () => {
  const c = cel(['12', '34']);
  assert.deepEqual(art(ops.scaleCel(c, 4, 4)), ['1122', '1122', '3344', '3344']);
  assert.deepEqual(art(ops.scaleCel(ops.scaleCel(c, 6, 4), 2, 2)), ['12', '34']);
  assert.deepEqual(art(ops.resizeCel(c, 4, 2, { mode: ops.ResizeMode.Stretch })), ['1122', '3344']);
  assert.deepEqual(art(ops.scaleCel(cel(['123456']), 3, 1)), ['135']);
});

test('clearCel, flips, shift with wrap', () => {
  const c = cel(['123', '456'], { transparentColor: 7 });
  assert.deepEqual(art(ops.clearCel(c)), ['777', '777']);
  assert.deepEqual(art(ops.flipCelHorizontal(c)), ['321', '654']);
  assert.deepEqual(art(ops.flipCelVertical(c)), ['456', '123']);
  assert.deepEqual(art(ops.flipCelHorizontal(ops.flipCelHorizontal(c))), art(c));
  assert.deepEqual(art(ops.flipCelVertical(cel(['1', '2', '3']))), ['3', '2', '1']);
  // Restricted to a selection rectangle.
  const wide = cel(['1234', '5678']);
  assert.deepEqual(art(ops.flipCelHorizontal(wide, { x: 1, y: 0, width: 3, height: 1 })), ['1432', '5678']);
  assert.deepEqual(art(ops.flipCelVertical(wide, { x: 0, y: 0, width: 2, height: 2 })), ['5634', '1278']);

  assert.deepEqual(art(ops.shiftCel(c, 1, 0)), ['312', '645']);
  assert.deepEqual(art(ops.shiftCel(c, -1, 0)), ['231', '564']);
  assert.deepEqual(art(ops.shiftCel(c, 0, 1)), ['456', '123']);
  assert.deepEqual(art(ops.shiftCel(c, 0, -1)), ['456', '123']);
  assert.deepEqual(art(ops.shiftCel(c, 3, 2)), art(c), 'a full turn is the identity');
  assert.deepEqual(art(ops.shiftCel(c, -4, 0)), art(ops.shiftCel(c, -1, 0)));
  assert.deepEqual(art(ops.shiftCel(wide, 1, 0, { x: 1, y: 0, width: 3, height: 1 })), ['1423', '5678']);
  assert.deepEqual(art(c), ['123', '456']);
});

test('invert, grey scale, replace colour, colour shift', () => {
  assert.deepEqual(art(ops.invertCel(cel(['.1f', 'e87']))), ['fe.', '178']);
  assert.deepEqual(art(ops.invertCel(buf('.11', '1..'), 1)), ['1..', '.11'], 'font characters invert with maxColor 1');
  assert.deepEqual(art(ops.invertCel(cel(['.1', 'f2']), 15, { x: 0, y: 0, width: 1, height: 2 })), ['f1', '.2']);
  const everything = cel(['.123', '4567', '89ab', 'cdef']);
  assert.deepEqual(art(ops.greyscaleCelEGA(everything)), ['.888', '8887', '8887', '777f']);
  assert.deepEqual(art(ops.replaceCelColor(cel(['121', '212']), 1, 5)), ['525', '252']);
  const selected = new Array(16).fill(false);
  selected[1] = selected[2] = true;
  assert.deepEqual(art(ops.shiftCelColors(cel(['123', 'f21']), selected, 3, 16)), ['453', 'f54']);
  assert.deepEqual(art(ops.shiftCelColors(cel(['123', 'f21']), selected, -2, 16)), ['f.3', 'f.f'], 'wraps around');
  const all = new Array(256).fill(true);
  assert.deepEqual([...ops.shiftCelColors({ width: 2, height: 1, pixels: Uint8Array.of(255, 3) }, all, 1).pixels], [0, 4]);
});

test('rotateCel', () => {
  const c = cel(['123', '456'], { transparentColor: 9 });
  assert.deepEqual(art(ops.rotateCel(c, 90)), ['41', '52', '63'], 'clockwise');
  assert.deepEqual(art(ops.rotateCel(c, -90)), ['36', '25', '14'], 'counter-clockwise');
  assert.deepEqual(art(ops.rotateCel(c, 180)), ['654', '321']);
  assert.deepEqual(art(ops.rotateCel(c, 270)), art(ops.rotateCel(c, -90)));
  assert.equal(ops.rotateCel(c, 360), c);
  let r = c;
  for (let i = 0; i < 4; i++) r = ops.rotateCel(r, 90);
  assert.deepEqual(art(r), art(c));
  // Arbitrary angles: the cel grows to the bounding box and the corners become transparent.
  const square = cel(new Array(10).fill('1111111111'), { transparentColor: 9 });
  const tilted = ops.rotateCel(square, 45);
  assert.ok(tilted.width >= 14 && tilted.width <= 15 && tilted.height >= 14 && tilted.height <= 15, `${tilted.width}x${tilted.height}`);
  assert.equal(tilted.pixels[0], 9);
  assert.equal(tilted.pixels[7 * tilted.width + 7], 1);
  const inked = tilted.pixels.filter((p) => p === 1).length;
  assert.ok(inked >= 90 && inked <= 115, `area is roughly preserved (${inked})`);
  // Small angles barely change anything.
  const nudged = ops.rotateCel(square, 1);
  assert.ok(nudged.pixels.filter((p) => p === 1).length >= 95);
  // Results respect the size limit.
  const long = ops.rotateCel({ ...createCel(300, 4, 0) }, 90);
  assert.deepEqual([long.width, long.height], [4, 200]);
});

test('transparent colour, placement, used colours, content bounds', () => {
  const c = cel(['1.2', '..1'], { transparentColor: 0 });
  const plain = ops.setCelTransparentColor(c, 1);
  assert.equal(plain.transparentColor, 1);
  assert.deepEqual(art(plain), ['1.2', '..1'], 'default: pixels untouched (like the original)');
  assert.equal(plain.pixels, c.pixels);
  assert.deepEqual(art(ops.setCelTransparentColor(c, 1, { remap: 'replace' })), ['112', '111']);
  assert.deepEqual(art(ops.setCelTransparentColor(c, 1, { remap: 'swap' })), ['.12', '11.']);
  assert.equal(ops.setCelTransparentColor(c, 0), c);
  assert.equal(c.transparentColor, 0);

  assert.deepEqual(ops.setCelPlacement(c, 5.9, -7).placement, { x: 5, y: -7 });
  assert.deepEqual(ops.setCelPlacement(c, 500, -7, ops.getRasterLimits('view', sciVersion0)).placement, { x: 127, y: 0 });

  const { used, count } = ops.findUsedColors([cel(['12', '21']), cel(['f'])]);
  assert.equal(count, 3);
  assert.deepEqual([used[1], used[2], used[15], used[0]], [1, 1, 1, 0]);

  assert.deepEqual(ops.contentBounds(cel(['....', '.12.', '..3.', '....'])), { x: 1, y: 1, width: 2, height: 2 });
  assert.equal(ops.contentBounds(cel(['..', '..'])), null);
  assert.deepEqual(ops.contentBounds(cel(['11', '11']), 1), null);
});

// ---- view operations -------------------------------------------------------------------------------

test('view operations never mutate their input and share unchanged parts', () => {
  const { view, snapshot } = frozenCopy(threeLoopView());
  const results = [
    ops.insertCel(view, 0, 0),
    ops.insertCel(view, 0, 1, { before: true, duplicate: true }),
    ops.duplicateCel(view, 2, 0),
    ops.insertCelAt(view, 2, 0, createCel(1, 1, 0)),
    ops.deleteCel(view, 0, 0),
    ops.moveCel(view, 0, 0, 2),
    ops.insertLoop(view, 0),
    ops.duplicateLoop(view, 1),
    ops.deleteLoop(view, 0),
    ops.moveLoop(view, 0, 3),
    ops.makeMirror(view, 2, 0),
    ops.unmakeMirror(view, 1),
    ops.syncMirrors(view, 0),
    ops.syncAllMirrors(view),
    ops.replaceCel(view, 0, 0, createCel(2, 2, 0)),
    ops.setLoopCels(view, 0, [createCel(2, 2, 0)]),
    ops.updateCels(view, ops.celTargets(view, 'view'), (c) => ops.flipCelVertical(c)),
    ops.setPlacement(view, ops.celTargets(view, 'loop', 0), 1, 1),
    ops.setTransparentColor(view, ops.celTargets(view, 'cel', 0, 0), 4, { remap: 'swap' }),
    ops.resizeCels(view, ops.celTargets(view, 'loop', 0), { width: 5, height: 5 }),
    ops.rotateCels(view, ops.celTargets(view, 'cel', 2, 0), 90),
    ops.setScalable(view, false),
  ];
  assert.deepEqual(view, snapshot, 'the input view is exactly as it was');
  for (const r of results) assert.notEqual(r, view);
  // Structural sharing: loop 2 is the same object after an edit confined to loop 0.
  const edited = ops.replaceCel(view, 0, 0, createCel(2, 2, 0));
  assert.equal(edited.loops[2], view.loops[2]);
  assert.equal(edited.loops[0].cels[1], view.loops[0].cels[1]);
  assert.notEqual(edited.loops[0], view.loops[0]);
});

test('insertCel / duplicateCel', () => {
  const view = threeLoopView();
  const after = ops.insertCel(view, 0, 0);
  assert.equal(after.loops[0].cels.length, 3);
  const added = after.loops[0].cels[1];
  assert.deepEqual([added.width, added.height, added.transparentColor, added.placement], [2, 2, 9, { x: 3, y: 1 }]);
  assert.ok(added.pixels.every((p) => p === 9), 'a new cel is blank (transparent)');
  assert.equal(after.loops[0].cels[0], view.loops[0].cels[0]);
  assert.equal(after.loops[0].cels[2], view.loops[0].cels[1]);
  assert.equal(after.loops[1].cels.length, 3, 'the mirror loop follows');
  assert.deepEqual(after.loops[1].cels[1], mirrorCel(added));

  const before = ops.insertCel(view, 0, 1, { before: true, duplicate: true });
  assert.deepEqual(art(before.loops[0].cels[1]), ['56', '78']);
  assert.notEqual(before.loops[0].cels[1].pixels, before.loops[0].cels[2].pixels);
  assert.deepEqual(art(ops.duplicateCel(view, 2, 0).loops[2].cels[1]), ['abc']);

  assert.equal(ops.insertCel(view, 5, 0), view, 'invalid indices are ignored');
  assert.equal(ops.insertCel(view, 0, 7), view);
  assert.equal(ops.insertCel(view, 2, 0, { maxCels: 1 }), view, 'a full loop stays as it is');

  // Editing through the mirror loop edits the source.
  const viaMirror = ops.insertCel(view, 1, 0, { duplicate: true });
  assert.equal(viaMirror.loops[0].cels.length, 3);
  assert.deepEqual(art(viaMirror.loops[0].cels[1]), ['12', '34']);
});

test('deleteCel', () => {
  const view = threeLoopView();
  const d = ops.deleteCel(view, 0, 0);
  assert.equal(d.loops[0].cels.length, 1);
  assert.deepEqual(art(d.loops[0].cels[0]), ['56', '78']);
  assert.deepEqual(d.loops[1].cels, [mirrorCel(d.loops[0].cels[0])]);
  // Deleting the only cel of a loop deletes the loop.
  const gone = ops.deleteCel(view, 2, 0);
  assert.equal(gone.loops.length, 2);
  // ...unless it is the last real loop: then nothing happens.
  const single = createView(sciVersion0);
  assert.equal(ops.deleteCel(single, 0, 0), single);
  const pair = ops.makeMirror({ ...single, loops: [single.loops[0], createLoop([createCel(1, 1, 0)])] }, 1, 0);
  assert.equal(ops.deleteCel(pair, 0, 0), pair, 'all other loops are mirrors of it');
  assert.equal(ops.deleteCel(pair, 1, 0), pair, 'two loops left and this one only mirrors the other');
  assert.equal(ops.deleteCel(view, 0, 9), view);
});

test('moveCel', () => {
  let view = createView(sciVersion0);
  view = ops.setLoopCels(view, 0, [1, 2, 3, 4].map((n) => createCel(1, 1, n)));
  const order = (v) => v.loops[0].cels.map((c) => c.transparentColor).join('');
  assert.equal(order(ops.moveCel(view, 0, 0, 4)), '2341');
  assert.equal(order(ops.moveCel(view, 0, 0, 2)), '2134');
  assert.equal(order(ops.moveCel(view, 0, 3, 0)), '4123');
  assert.equal(order(ops.moveCel(view, 0, 2, 1)), '1324');
  assert.equal(ops.moveCel(view, 0, 1, 1), view, 'no-op');
  assert.equal(ops.moveCel(view, 0, 1, 2), view, 'no-op');
  assert.equal(ops.moveCel(view, 0, 1, 9), view);
  // Mirrors are re-synced.
  const mirrored = ops.makeMirror({ ...view, loops: [view.loops[0], createLoop([createCel(1, 1, 0)])] }, 1, 0);
  const moved = ops.moveCel(mirrored, 0, 0, 4);
  assert.deepEqual(moved.loops[1].cels.map((c) => c.transparentColor), [2, 3, 4, 1]);
});

test('insertLoop / duplicateLoop / deleteLoop / moveLoop keep mirror references right', () => {
  const view = threeLoopView();
  const mirrors = (v) => v.loops.map((l) => (l.isMirror ? l.mirrorOf : '-')).join('');

  const inserted = ops.insertLoop(view, 0, { before: true });
  assert.equal(inserted.loops.length, 4);
  assert.equal(mirrors(inserted), '--1-', 'the mirror now points at the moved source');
  assert.deepEqual(art(inserted.loops[0].cels[0]), ['12', '34'], 'new loop: a copy of the first cel');
  assert.equal(inserted.loops[0].cels.length, 1);
  assert.notEqual(inserted.loops[0].cels[0], view.loops[0].cels[0]);
  assert.equal(mirrors(ops.insertLoop(view, 0)), '--0-');
  assert.equal(mirrors(ops.insertLoop(view, 2)), '-0--');
  assert.equal(ops.insertLoop(view, 0, { maxLoops: 3 }), view);

  const dup = ops.duplicateLoop(view, 1);
  assert.equal(mirrors(dup), '-0--');
  assert.deepEqual(dup.loops[2].cels, view.loops[1].cels, 'copy of a mirror holds the flipped images as its own');
  assert.equal(dup.loops[2].isMirror, false);
  assert.deepEqual(readView(writeView(dup, sciVersion0), sciVersion0).loops[2].cels, view.loops[1].cels);

  const del0 = ops.deleteLoop(view, 0);
  assert.equal(del0.loops.length, 2);
  assert.equal(mirrors(del0), '--', 'a mirror of a deleted loop becomes a normal loop');
  assert.deepEqual(del0.loops[0].cels, view.loops[1].cels, '...and keeps its images');
  assert.equal(mirrors(ops.deleteLoop(ops.moveLoop(view, 2, 0), 0)), '-0');
  assert.equal(ops.deleteLoop(createView(sciVersion0), 0).loops.length, 1, 'the last loop stays');

  assert.equal(mirrors(ops.moveLoop(view, 0, 3)), '2--');
  assert.equal(mirrors(ops.moveLoop(view, 2, 0)), '--1');
  assert.equal(mirrors(ops.moveLoop(view, 1, 3)), '--0');
  assert.equal(ops.moveLoop(view, 1, 1), view);
  assert.equal(ops.moveLoop(view, 1, 2), view);
  const back = ops.moveLoop(ops.moveLoop(view, 0, 3), 2, 0);
  assert.deepEqual(back, view);
  // Whatever the order, the result is writable and reads back the same.
  for (const v of [inserted, dup, del0, ops.moveLoop(view, 0, 3)]) {
    assert.deepEqual(readView(writeView(v, sciVersion0), sciVersion0).loops.map((l) => l.cels), v.loops.map((l) => l.cels));
  }
});

test('makeMirror / unmakeMirror / mirrorCandidates', () => {
  const view = threeLoopView();
  assert.deepEqual(ops.mirrorCandidates(view, 2), [0]);
  assert.deepEqual(ops.mirrorCandidates(view, 0), [2]);
  const m = ops.makeMirror(view, 2, 0);
  assert.equal(m.loops[2].isMirror, true);
  assert.equal(m.loops[2].mirrorOf, 0);
  assert.deepEqual(m.loops[2].cels, view.loops[0].cels.map(mirrorCel));
  assert.deepEqual(art(m.loops[2].cels[0]), ['21', '43']);
  assert.equal(m.loops[2].cels[0].placement.x, -3);
  assert.throws(() => ops.makeMirror(view, 2, 1), /itself a mirror/);
  assert.throws(() => ops.makeMirror(view, 0, 0), /mirror of itself/);
  // Turning a mirrored loop into a mirror releases its own mirrors.
  const chain = ops.makeMirror(view, 0, 2);
  assert.equal(chain.loops[1].isMirror, false);
  assert.equal(chain.loops[0].mirrorOf, 2);
  const u = ops.unmakeMirror(view, 1);
  assert.equal(u.loops[1].isMirror, false);
  assert.equal(u.loops[1].mirrorOf, -1);
  assert.equal(u.loops[1].cels, view.loops[1].cels, 'it keeps its flipped images');
  assert.equal(ops.unmakeMirror(view, 0), view);
});

test('syncMirrors: edits flow source -> mirrors and mirror -> source', () => {
  const view = threeLoopView();
  // Edit a source cel.
  const viaSource = ops.updateCel(view, 0, 1, (c) => ops.drawOnCel(c, (b) => ops.setPixel(b, 0, 0, 15)));
  assert.deepEqual(art(viaSource.loops[0].cels[1]), ['f6', '78']);
  assert.deepEqual(art(viaSource.loops[1].cels[1]), ['6f', '87']);
  assert.equal(viaSource.loops[1].cels[0], view.loops[1].cels[0], 'only the edited cel is re-mirrored');
  // Edit a mirror cel: the source changes, flipped back.
  const viaMirror = ops.updateCel(view, 1, 1, (c) => ops.drawOnCel(c, (b) => ops.setPixel(b, 0, 0, 15)));
  assert.deepEqual(art(viaMirror.loops[1].cels[1]), ['f5', '87']);
  assert.deepEqual(art(viaMirror.loops[0].cels[1]), ['5f', '78']);
  // Placement is mirrored too.
  const placed = ops.setPlacement(view, [{ loop: 1, cel: 0 }], 10, 4);
  assert.deepEqual(placed.loops[1].cels[0].placement, { x: 10, y: 4 });
  assert.deepEqual(placed.loops[0].cels[0].placement, { x: -10, y: 4 });
  // Several mirrors of one source all follow.
  const two = ops.makeMirror(view, 2, 0);
  const all = ops.updateCel(two, 1, 0, (c) => ops.clearCel(c, 5));
  for (const l of [0, 1, 2]) assert.ok(all.loops[l].cels[0].pixels.every((p) => p === 5));
  // syncAllMirrors repairs a hand-built view.
  const broken = cloneView(view);
  broken.loops[1].cels = [createCel(1, 1, 0)];
  assert.deepEqual(ops.syncAllMirrors(broken).loops[1].cels, view.loops[1].cels);
  const lone = createView(sciVersion0);
  assert.equal(ops.syncMirrors(lone, 0), lone, 'nothing to sync: same view');
  assert.equal(ops.syncMirrors(lone, 9), lone);
});

test('celTargets and the apply-to-all variants', () => {
  const view = threeLoopView();
  assert.deepEqual(ops.celTargets(view, 'cel', 0, 1), [{ loop: 0, cel: 1 }]);
  assert.deepEqual(ops.celTargets(view, 'loop', 0), [{ loop: 0, cel: 0 }, { loop: 0, cel: 1 }]);
  assert.deepEqual(ops.celTargets(view, 'view'), [{ loop: 0, cel: 0 }, { loop: 0, cel: 1 }, { loop: 2, cel: 0 }], 'mirror loops are reached through their source');
  assert.deepEqual(ops.celTargets(view, 'cel', 7, 0), []);

  const flipped = ops.updateCels(view, ops.celTargets(view, 'view'), (c) => ops.flipCelHorizontal(c));
  assert.deepEqual(art(flipped.loops[0].cels[0]), ['21', '43']);
  assert.deepEqual(art(flipped.loops[1].cels[0]), ['12', '34']);
  assert.deepEqual(art(flipped.loops[2].cels[0]), ['cba']);
  assert.equal(ops.updateCels(view, ops.celTargets(view, 'view'), (c) => c), view, 'no change: same view');

  const t = ops.setTransparentColor(view, ops.celTargets(view, 'loop', 0), 4);
  assert.deepEqual(t.loops.map((l) => l.cels.map((c) => c.transparentColor)), [[4, 4], [4, 4], [1]]);
  const sized = ops.resizeCels(view, ops.celTargets(view, 'loop', 0), [{ width: 3, height: 2 }, { width: 1, height: 1 }]);
  assert.deepEqual(sized.loops[0].cels.map((c) => [c.width, c.height]), [[3, 2], [1, 1]]);
  assert.deepEqual(art(sized.loops[1].cels[0]), ['921', '943'], 'the mirror shows the resized cel flipped');
  const rotated = ops.rotateCels(view, ops.celTargets(view, 'cel', 2, 0), 90);
  assert.deepEqual(art(rotated.loops[2].cels[0]), ['a', 'b', 'c']);
  const placed = ops.setPlacement(view, ops.celTargets(view, 'view'), 300, -9, ops.getRasterLimits('view', sciVersion0));
  assert.deepEqual(placed.loops[2].cels[0].placement, { x: 127, y: 0 });
  assert.equal(ops.setScalable(view, false).scaleFlags, 1);
  assert.equal(ops.setScalable(view, true).scaleFlags, 0);
});

test('a real view survives a round of edits and still writes', () => {
  for (const which of ['sci0', 'sci11']) {
    const game = loadTemplateGame(which);
    const original = readView(game.getData(ResourceType.View, 0), game.version);
    const limits = ops.getRasterLimits('view', game.version);
    let view = original;
    view = ops.insertCel(view, 0, 0, { duplicate: true });
    view = ops.updateCels(view, ops.celTargets(view, 'loop', 1), (c) => ops.shiftCel(c, 2, 0));
    view = ops.resizeCels(view, ops.celTargets(view, 'cel', 0, 0), { width: 30, height: 60 }, { limits });
    view = ops.moveLoop(view, 0, view.loops.length);
    view = ops.duplicateLoop(view, 0);
    view = ops.deleteCel(view, 0, 0);
    const back = readView(writeView(view, game.version), game.version);
    assert.deepEqual(back.loops.map((l) => [l.isMirror, l.mirrorOf]), view.loops.map((l) => [l.isMirror, l.mirrorOf]), which);
    assert.deepEqual(back.loops.map((l) => l.cels), view.loops.map((l) => l.cels), which);
    // The original is still intact and still writes the original bytes.
    assert.deepEqual(writeView(original, game.version), game.getData(ResourceType.View, 0));
  }
});
