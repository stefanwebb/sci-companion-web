// GIF decoder (src/lib/image/gif.js), checked against the encoder in image-convert.js and hand-built files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeGIF, compositeGIF, addGIFComment, isGIF } from '../src/lib/image/gif.js';
import { encodeGif } from '../src/lib/resources/image-convert.js';

function random(seed) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

test('gif: decodes what encodeGif writes, for sizes that exercise every LZW code width and table resets', () => {
  const rnd = random(7);
  for (const [w, h, colors] of [[1, 1, 2], [17, 3, 3], [100, 77, 16], [320, 200, 256], [640, 400, 256]]) {
    const frames = [0, 1, 2].map(() => Uint8Array.from({ length: w * h }, (_, i) => (rnd() < 0.7 ? (i >> 3) % colors : Math.floor(rnd() * colors))));
    const palette = Array.from({ length: 256 }, (_, i) => [i, 255 - i, (i * 7) & 255]);
    const bytes = encodeGif({ width: w, height: h, colors: palette, frames, transparentIndex: 1, delayMs: 120 });
    assert.ok(isGIF(bytes));
    const gif = decodeGIF(bytes);
    assert.equal(gif.width, w);
    assert.equal(gif.height, h);
    assert.equal(gif.loopCount, 0);
    assert.equal(gif.frames.length, 3);
    gif.frames.forEach((f, i) => {
      assert.deepEqual(f.indices, frames[i], `${w}x${h} frame ${i}`);
      assert.equal(f.transparentIndex, 1);
      assert.equal(f.delayMs, 120);
      assert.equal(f.disposal, 2);
    });
    assert.deepEqual(gif.frames[0].palette[5], [5, 250, 35]);
  }
});

test('gif: comments are inserted and read back; long ones span sub-blocks', () => {
  const bytes = encodeGif({ width: 2, height: 2, colors: [[0, 0, 0], [255, 255, 255]], frames: [Uint8Array.of(0, 1, 1, 0)] });
  const text = `{"x":"${'y'.repeat(700)}"}`;
  const gif = decodeGIF(addGIFComment(bytes, text));
  assert.deepEqual(gif.comments, [text]);
  assert.deepEqual(gif.frames[0].indices, Uint8Array.of(0, 1, 1, 0));
});

/** Builds a GIF87a/89a by hand: an interlaced sub-rectangle frame with a local colour table, uncompressed-style LZW. */
function handmadeGif() {
  const out = [];
  const u16 = (v) => out.push(v & 0xff, v >> 8);
  for (const ch of 'GIF89a') out.push(ch.charCodeAt(0));
  u16(4); u16(4);
  out.push(0x80 | 0x01, 0, 0); // 4-entry global table
  out.push(0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255);
  // Frame 1: full 4x4 of colour 1 (red), disposal 1 (keep).
  out.push(0x21, 0xf9, 4, 1 << 2, 10, 0, 0, 0);
  out.push(0x2c); u16(0); u16(0); u16(4); u16(4); out.push(0);
  lzw(out, new Array(16).fill(1), 2);
  // Frame 2: 2x4 at x=1, interlaced, local table, transparent index 0, disposal 3 (restore).
  out.push(0x21, 0xf9, 4, (3 << 2) | 1, 10, 0, 0, 0);
  out.push(0x2c); u16(1); u16(0); u16(2); u16(4); out.push(0x80 | 0x40 | 0x01);
  out.push(9, 9, 9, 0, 0, 255, 255, 255, 0, 255, 0, 255);
  // Rows in interlaced order: 0, 2, 1, 3. Row y gets colour 1 + (y % 3); x=0 of row 3 transparent.
  const rows = { 0: [1, 1], 1: [2, 2], 2: [3, 3], 3: [0, 1] };
  lzw(out, [...rows[0], ...rows[2], ...rows[1], ...rows[3]], 2);
  out.push(0x3b);
  return Uint8Array.from(out);
}

/** Minimal LZW: a clear code before every symbol keeps the code width fixed at minCodeSize + 1. */
function lzw(out, symbols, minCodeSize) {
  const clear = 1 << minCodeSize, size = minCodeSize + 1;
  let bits = 0, n = 0;
  const bytes = [];
  const emit = (code) => {
    bits |= code << n;
    n += size;
    while (n >= 8) { bytes.push(bits & 0xff); bits >>= 8; n -= 8; }
  };
  for (const s of symbols) { emit(clear); emit(s); }
  emit(clear + 1);
  if (n > 0) bytes.push(bits & 0xff);
  out.push(minCodeSize, bytes.length, ...bytes, 0);
}

test('gif: interlacing, local colour tables, transparency and disposal when compositing', () => {
  const gif = decodeGIF(handmadeGif());
  assert.equal(gif.frames.length, 2);
  assert.deepEqual(Array.from(gif.frames[1].indices), [1, 1, 2, 2, 3, 3, 0, 1]);
  assert.ok(gif.frames[1].localPalette);
  const [a, b] = compositeGIF(gif);
  const px = (img, x, y) => Array.from(img.data.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4));
  assert.deepEqual(px(a, 2, 2), [255, 0, 0, 255]);
  assert.deepEqual(px(b, 1, 0), [0, 0, 255, 255], 'local colour 1');
  assert.deepEqual(px(b, 2, 1), [255, 255, 0, 255], 'local colour 2, second row after de-interlacing');
  assert.deepEqual(px(b, 1, 3), [255, 0, 0, 255], 'transparent pixel shows the previous frame');
  assert.deepEqual(px(b, 0, 0), [255, 0, 0, 255], 'outside the frame');
  assert.equal(b.indices, undefined, 'no shared index composition with local tables');
});

test('gif: rejects other data', () => {
  assert.equal(isGIF(Uint8Array.of(1, 2, 3)), false);
  assert.throws(() => decodeGIF(new Uint8Array(20)), /Not a GIF/);
});
