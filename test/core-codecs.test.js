import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import {
  decompressResource, compressionAlgorithm, compressionMethodName, DecompressionAlgorithm,
  UnsupportedCompressionError, DecompressionError,
} from '../src/lib/core/codecs.js';
import { unpackLZW, unpackLZW1 } from '../src/lib/core/codecs/lzw.js';
import { unpackHuffman } from '../src/lib/core/codecs/huffman.js';
import { reorderView, reorderPic } from '../src/lib/core/codecs/reorder.js';
import { CompressionFormat } from '../src/lib/core/version.js';

const sci0 = { CompressionFormat: CompressionFormat.SCI0 };
const sci1 = { CompressionFormat: CompressionFormat.SCI1 };

// ---- tiny test-side encoders -------------------------------------------------------------------

class BitWriter {
  constructor(msbFirst) {
    this.msbFirst = msbFirst;
    this.bits = [];
  }

  put(value, count) {
    for (let i = 0; i < count; i++) this.bits.push((value >> (this.msbFirst ? count - 1 - i : i)) & 1);
  }

  bytes() {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((bit, i) => { if (bit) out[i >> 3] |= this.msbFirst ? 0x80 >> (i & 7) : 1 << (i & 7); });
    return out;
  }
}

/**
 * Encodes `codes` (literals, dictionary codes, 0x100 resets) for the SCI0 LZW decoder, mirroring how the
 * decoder widens its codes: after the code that makes the dictionary reach 2^n entries, codes are n+1 bits.
 */
function encodeLZW(codes) {
  const w = new BitWriter(false);
  let bits = 9;
  let count = 0x102;
  let max = 0x200;
  for (const code of codes) {
    w.put(code, bits);
    if (code === 0x100) {
      bits = 9;
      count = 0x102;
      max = 0x200;
      continue;
    }
    if (count === max) {
      if (bits < 12) {
        bits++;
        max <<= 1;
      } else continue;
    }
    count++;
  }
  w.put(0x101, bits);
  return w.bytes();
}

/** The same for LZW1 (MSB first; the first code after a reset doesn't add a dictionary entry). */
function encodeLZW1(codes) {
  const w = new BitWriter(true);
  let bits = 9;
  let cur = 0x102;
  let end = 0x1ff;
  let first = true;
  for (const code of codes) {
    w.put(code, bits);
    if (first) {
      first = false;
      continue;
    }
    if (code === 0x100) {
      bits = 9;
      cur = 0x102;
      end = 0x1ff;
      first = true;
      continue;
    }
    if (cur <= end) {
      cur++;
      if (cur === end && bits !== 12) {
        bits++;
        end = (end << 1) + 1;
      }
    }
  }
  w.put(0x101, bits);
  return w.bytes();
}

const literalsLZW1 = (bytes) => encodeLZW1([...bytes]);

function pseudoRandomBytes(n, seed = 1) {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x >> 16;
  }
  return out;
}

// ---- method numbering --------------------------------------------------------------------------

test('compression method numbering depends on the compression format', () => {
  const A = DecompressionAlgorithm;
  assert.deepEqual([0, 1, 2, 3, 4, 8, 18, 19, 20, 32, 5].map((m) => compressionAlgorithm(m, sci0)),
    [A.None, A.LZW, A.Huffman, A.LZW_View, A.LZW_Pic, A.DCL, A.DCL, A.DCL, A.DCL, A.STACpack, A.Unknown]);
  assert.deepEqual([0, 1, 2, 3, 4].map((m) => compressionAlgorithm(m, sci1)),
    [A.None, A.Huffman, A.LZW1, A.LZW_View, A.LZW_Pic]);
  assert.equal(compressionMethodName(1, sci0), 'LZW');
  assert.equal(compressionMethodName(1, sci1), 'Huffman');
  assert.equal(compressionMethodName(2, sci1), 'LZW1');
  assert.equal(compressionMethodName(19, sci1), 'DCL');
  assert.equal(compressionMethodName(0, sci1), 'None');
  assert.equal(compressionMethodName(99, sci1), 'Unknown');
});

test('unsupported and stored methods', () => {
  const data = new Uint8Array([1, 2, 3]);
  assert.equal(decompressResource(data, 0, 3, sci0), data);
  assert.throws(() => decompressResource(data, 0, 5, sci0), DecompressionError);
  assert.throws(() => decompressResource(data, 32, 10, sci1), UnsupportedCompressionError);
  assert.throws(() => decompressResource(data, 77, 10, sci1), (e) => e instanceof UnsupportedCompressionError && e.method === 77);
});

// ---- LZW (SCI0) --------------------------------------------------------------------------------

test('LZW: literals across every code width, and resets', () => {
  // 5000 literals push the dictionary through the 9 -> 12 bit growth and beyond the point where it is full.
  const data = pseudoRandomBytes(5000);
  assert.deepEqual(decompressResource(encodeLZW([...data]), 1, data.length, sci0), data);
  // With a reset in the middle.
  const codes = [...data.subarray(0, 700), 0x100, ...data.subarray(700, 1500)];
  assert.deepEqual(decompressResource(encodeLZW(codes), 1, 1500, sci0), data.subarray(0, 1500));
});

test('LZW: dictionary tokens', () => {
  // Each code adds a token: "the string just output, plus the byte that follows it in the output".
  // A B -> 0x102 = "AB" (A + next), 0x103 = "B?"; emitting 0x102 after "AB" yields "AB" again, and so on.
  const A = 65;
  const B = 66;
  const out = unpackLZW(encodeLZW([A, B, 0x102, 0x104, 0x102]), 11);
  // tokens: 0x102 = out[0..2) "AB", 0x103 = out[1..3) "BA", 0x104 = out[2..5) "ABA" (0x102's 2 bytes + 1)
  assert.equal(out.wrote, 9);
  assert.equal(String.fromCharCode(...out.data.subarray(0, 9)), 'ABABABAAB');
});

test('LZW: corrupt input is reported', () => {
  assert.throws(() => decompressResource(encodeLZW([65, 0x150]), 1, 10, sci0), /bad token/);
  // Stream ends (terminator) before the declared size is reached.
  assert.throws(() => decompressResource(encodeLZW([65, 66]), 1, 10, sci0), /ended after 2 of 10 bytes/);
  assert.throws(() => decompressResource(new Uint8Array(0), 1, 10, sci0), DecompressionError);
});

// ---- LZW1 --------------------------------------------------------------------------------------

test('LZW1: literals across every code width, and resets', () => {
  const data = pseudoRandomBytes(6000, 7);
  assert.deepEqual(decompressResource(literalsLZW1(data), 2, data.length, sci1), data);
  const codes = [...data.subarray(0, 600), 0x100, ...data.subarray(600, 1300)];
  assert.deepEqual(decompressResource(encodeLZW1(codes), 2, 1300, sci1), data.subarray(0, 1300));
});

test('LZW1: dictionary codes, including a code used before it is defined', () => {
  const A = 65;
  const B = 66;
  // A, B (defines 0x102 = "AB"), 0x102 (defines 0x103 = "BA"), 0x104 - not defined yet: previous string
  // "AB" + its first character = "ABA" (defines 0x104 = "ABA").
  const out = unpackLZW1(encodeLZW1([A, B, 0x102, 0x104]), 16);
  assert.equal(String.fromCharCode(...out.data.subarray(0, out.wrote)), 'ABABABA');
});

test('LZW1: corrupt input is reported', () => {
  assert.throws(() => decompressResource(literalsLZW1([1, 2, 3]), 2, 50, sci1), /ended after 3 of 50 bytes/);
});

// ---- Huffman -----------------------------------------------------------------------------------

/** A stream for a 3-node tree: 0 -> 'a', 10 -> 'b', 11 -> literal byte follows. The terminator is literal 0xFF. */
function encodeHuffman(text) {
  const w = new BitWriter(true);
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    if (ch === 'a') w.put(0, 1);
    else if (ch === 'b') w.put(0b10, 2);
    else {
      w.put(0b11, 2);
      w.put(c, 8);
    }
  }
  w.put(0b11, 2);
  w.put(0xff, 8);
  const nodes = [
    0x00, 0x12, // root: 0 -> +1, 1 -> +2
    0x61, 0x00, // leaf 'a'
    0x00, 0x10, // 0 -> +1, 1 -> literal
    0x62, 0x00, // leaf 'b'
  ];
  return new Uint8Array([nodes.length / 2, 0xff, ...nodes, ...w.bytes()]);
}

test('Huffman: leaves, literals and the terminator', () => {
  const text = 'abba cab: a baobab!';
  const packed = encodeHuffman(text);
  const expected = Uint8Array.from(text, (ch) => ch.charCodeAt(0));
  assert.deepEqual(decompressResource(packed, 2, text.length, sci0), expected);
  assert.deepEqual(decompressResource(packed, 1, text.length, sci1), expected);
  assert.equal(unpackHuffman(packed, text.length).wrote, text.length);
});

test('Huffman: corrupt input is reported', () => {
  const packed = encodeHuffman('abab');
  assert.throws(() => decompressResource(packed, 2, 9, sci0), /ended after 4 of 9 bytes/);
  assert.throws(() => decompressResource(packed, 2, 2, sci0), /overflows/);
  assert.throws(() => decompressResource(new Uint8Array([200, 0, 1, 2]), 2, 4, sci0), DecompressionError);
  assert.throws(() => decompressResource(new Uint8Array([1]), 2, 4, sci0), DecompressionError);
});

// ---- view / pic reordering ---------------------------------------------------------------------

const le16 = (v) => [v & 0xff, v >> 8];

function splitView() {
  // One loop with one 4x2 cel: literal run of 4, then a fill of 4 (control 0x84, colour 9).
  const header = [
    1, // loop headers
    1, // loops present
    ...le16(0), // mirror mask
    ...le16(0x1234), // unknown
    ...le16(0), // palette offset (none)
    ...le16(1), // total cels
  ];
  const celCounts = [1];
  const celHeader = [...le16(4), ...le16(2), 0xfe, 0x05, /* transparent colour, one byte here */ 0x07];
  const celLengths = [...le16(7)]; // 1 control + 4 literals + 1 control + 1 colour
  const rle = [0x04, 0x84];
  const pixels = [1, 2, 3, 4, 9];
  const beforeLengths = [...header, ...celCounts, ...celHeader];
  return {
    src: new Uint8Array([...le16(beforeLengths.length), ...beforeLengths, ...celLengths, ...rle, ...pixels]),
    expected: new Uint8Array([
      1, 0x80, ...le16(0), ...le16(0x1234), ...le16(0),
      ...le16(10), // loop offset table
      ...le16(1), ...le16(0), ...le16(16), // loop: cel count, unknown, cel offset table
      ...le16(4), ...le16(2), 0xfe, 0x05, ...le16(0x07), // cel header (transparent colour widened to a word)
      0x04, 1, 2, 3, 4, 0x84, 9, // RLE woven back together
    ]),
  };
}

test('LZW1 + view reorder (method 3)', () => {
  const { src, expected } = splitView();
  assert.deepEqual(reorderView(src, expected.length), expected);
  assert.deepEqual(decompressResource(literalsLZW1(src), 3, expected.length, sci1), expected);
  // The same method number means the same thing whatever the numbering of methods 1 and 2.
  assert.deepEqual(decompressResource(literalsLZW1(src), 3, expected.length, sci0), expected);
  assert.throws(() => decompressResource(literalsLZW1(src.subarray(0, 20)), 3, expected.length, sci1), DecompressionError);
  assert.throws(() => decompressResource(literalsLZW1(src), 3, expected.length - 3, sci1), DecompressionError);
});

function splitPic() {
  const palette = pseudoRandomBytes(1024, 3);
  const before = [0xf0, 0x11, 0x22]; // pic opcodes that precede the bitmap
  const after = [0xf1, 0xff]; // ...and follow it
  const viewData = [...le16(4), ...le16(2), 0, 0, 0xff]; // width, height, x, y, transparent
  const rle = [0x04, 0x84];
  const pixels = [1, 2, 3, 4, 9];
  const viewSize = 7;
  const viewStart = 1286 + before.length;
  const size = viewStart + 15 + viewSize + after.length;
  return {
    src: new Uint8Array([...le16(viewSize), ...le16(viewStart), ...le16(pixels.length), ...viewData, ...palette, ...before, ...after, ...pixels, ...rle]),
    expected: new Uint8Array([
      0xfe, 0x02, ...Array.from({ length: 256 }, (_, i) => i), 0, 0, 0, 0, ...palette,
      ...before,
      0xfe, 0x01, 0, 0, 0, ...le16(viewSize + 8), ...viewData, 0,
      0x04, 1, 2, 3, 4, 0x84, 9,
      ...after,
    ]),
    size,
  };
}

test('LZW1 + pic reorder (method 4)', () => {
  const { src, expected, size } = splitPic();
  assert.equal(expected.length, size);
  assert.deepEqual(reorderPic(src, size), expected);
  assert.deepEqual(decompressResource(literalsLZW1(src), 4, size, sci1), expected);
  assert.throws(() => decompressResource(literalsLZW1(src.subarray(0, 600)), 4, size, sci1), DecompressionError);
});

// ---- DCL ---------------------------------------------------------------------------------------

test('DCL: template resources decompress, damaged ones are reported', () => {
  const game = loadTemplateGame('sci11');
  const dcl = game.resources.filter((r) => r.compression === 'DCL');
  assert.ok(dcl.length >= 10, `only ${dcl.length} DCL resources`);
  for (const r of dcl) assert.equal(r.data.length, r.decompressedSize, r.id);
  const victim = dcl.find((r) => r.raw.length > 64);
  assert.throws(() => decompressResource(victim.raw.subarray(0, 16), victim.method, victim.decompressedSize, game.version), DecompressionError);
  const damaged = victim.raw.slice();
  damaged[0] = 7; // not a valid DCL mode byte
  assert.throws(() => decompressResource(damaged, victim.method, victim.decompressedSize, game.version), DecompressionError);
  // Method 8 is DCL too (as SCICompanion treats it).
  assert.deepEqual(decompressResource(victim.raw, 8, victim.decompressedSize, game.version), victim.data);
});

// ---- robustness --------------------------------------------------------------------------------

test('garbage in: the right amount of data comes out, or a DecompressionError', () => {
  let seed = 99;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  let decoded = 0;
  let rejected = 0;
  for (const [method, version] of [[1, sci0], [2, sci0], [1, sci1], [2, sci1], [3, sci1], [4, sci1], [18, sci1], [19, sci1], [20, sci1]]) {
    for (let i = 0; i < 400; i++) {
      const raw = new Uint8Array(rnd(i % 4 === 0 ? 4000 : 60));
      for (let j = 0; j < raw.length; j++) raw[j] = i % 3 === 0 ? rnd(4) * 0x55 : rnd(256);
      const size = rnd(i % 5 === 0 ? 40000 : 200);
      try {
        const out = decompressResource(raw, method, size, version);
        assert.equal(out.length, size);
        decoded++;
      } catch (e) {
        assert.ok(e instanceof DecompressionError, `method ${method}: ${e.stack}`);
        rejected++;
      }
    }
  }
  assert.ok(rejected > 1000, `${decoded} decoded, ${rejected} rejected`);
});
