import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTemplateGame, listExtraGameFolders, readFolder, vendorDir } from './helpers.js';
import { Game, parsePatchFile } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion0, sciVersion1_Late } from '../src/lib/core/version.js';
import { EGA_RGBA32 } from '../src/lib/core/ega.js';
import {
  readCursor, writeCursor, createCursor, cloneCursor, constrainCursorHotspot, cursorRGBA32, cursorBuffer,
  CursorPixel, CURSOR_SIZE, CURSOR_RESOURCE_SIZE,
} from '../src/lib/resources/cursor.js';

const sci1 = { ...sciVersion1_Late, GrayScaleCursors: true };

function sampleCursors() {
  const dir = join(vendorDir, 'Samples', 'SCI0', 'cursors');
  return readdirSync(dir).filter((n) => n.endsWith('.bin'))
    .map((n) => [n, parsePatchFile(new Uint8Array(readFileSync(join(dir, n))), ResourceType.Cursor).payload]);
}

const art = (cursor) => {
  const rows = [];
  for (let y = 0; y < 16; y++) rows.push([...cursor.pixels.subarray(y * 16, y * 16 + 16)].map((p) => '#o.+'[p]).join(''));
  return rows;
};

test('every template and sample cursor round-trips byte for byte', () => {
  const game = loadTemplateGame('sci0');
  const all = [...game.list(ResourceType.Cursor).map((r) => [`cursor ${r.number}`, r.data]), ...sampleCursors()];
  assert.ok(all.length >= 22);
  for (const [name, bytes] of all) {
    assert.equal(bytes.length, CURSOR_RESOURCE_SIZE, name);
    const cursor = readCursor(bytes, game.version);
    assert.equal(cursor.pixels.length, 256, name);
    assert.ok(cursor.pixels.every((p) => p <= 3), name);
    assert.ok([0, 8].includes(cursor.hotspot.x) && cursor.hotspot.x === cursor.hotspot.y, name);
    assert.deepEqual(writeCursor(cursor, game.version), bytes, name);
  }
});

test('decoded content of the template arrow cursor', () => {
  const game = loadTemplateGame('sci0');
  const cursor = readCursor(game.getData(ResourceType.Cursor, 999), game.version);
  assert.deepEqual(cursor.hotspot, { x: 0, y: 0 });
  // '#' black, 'o' white, '.' transparent
  assert.deepEqual(art(cursor), [
    '##..............',
    '#o#.............',
    '#oo#............',
    '#ooo#...........',
    '#oooo#..........',
    '#ooooo#.........',
    '#oooooo#........',
    '#ooooooo#.......',
    '#oooooooo#......',
    '#ooooooooo#.....',
    '#ooooo#.........',
    '#o#.#oo#........',
    '##..#oo#........',
    '.....#oo#.......',
    '.....#oo#.......',
    '......#oo#......',
  ]);
});

test('bit planes: mask then colour, bit 15 leftmost', () => {
  const cursor = createCursor();
  assert.ok(cursor.pixels.every((p) => p === CursorPixel.Transparent));
  cursor.pixels[0] = CursorPixel.Black;
  cursor.pixels[1] = CursorPixel.White;
  cursor.pixels[15] = CursorPixel.Grey;
  cursor.pixels[16 * 15] = CursorPixel.White;
  const bytes = writeCursor(cursor, sciVersion0);
  assert.equal(bytes.length, 68);
  assert.deepEqual([...bytes.subarray(0, 4)], [0, 0, 0, 0]);
  const word = (i) => bytes[i] | (bytes[i + 1] << 8);
  assert.equal(word(4), 0x3fff, 'mask row 0: pixels 0 and 1 are opaque');
  assert.equal(word(4 + 30), 0x7fff, 'mask row 15');
  assert.equal(word(36), 0x4001, 'colour row 0: pixel 1 white, pixel 15 grey');
  assert.equal(word(36 + 30), 0x8000);
  assert.deepEqual(readCursor(bytes, sciVersion0).pixels, cursor.pixels);
});

test('SCI0 hot spot is (0,0) or (8,8); later versions store it exactly', () => {
  const cursor = createCursor();
  cursor.hotspot = { x: 8, y: 8 };
  let bytes = writeCursor(cursor, sciVersion0);
  assert.deepEqual([...bytes.subarray(0, 4)], [0, 0, 0xff, 0]);
  assert.deepEqual(readCursor(bytes, sciVersion0).hotspot, { x: 8, y: 8 });
  cursor.hotspot = { x: 5, y: 12 };
  assert.deepEqual(readCursor(writeCursor(cursor, sciVersion0), sciVersion0).hotspot, { x: 8, y: 8 }, 'snaps');
  cursor.hotspot = { x: 2, y: 3 };
  assert.deepEqual(readCursor(writeCursor(cursor, sciVersion0), sciVersion0).hotspot, { x: 0, y: 0 }, 'snaps');

  cursor.hotspot = { x: 5, y: 12 };
  bytes = writeCursor(cursor, sci1);
  assert.deepEqual([...bytes.subarray(0, 4)], [5, 0, 12, 0]);
  assert.deepEqual(readCursor(bytes, sci1).hotspot, { x: 5, y: 12 });

  assert.deepEqual(constrainCursorHotspot(3, 3, sciVersion0), { x: 0, y: 0 });
  assert.deepEqual(constrainCursorHotspot(3, 4, sciVersion0), { x: 8, y: 8 });
  assert.deepEqual(constrainCursorHotspot(20, -3, sci1), { x: 15, y: 0 });
});

test('junk in the SCI0 header words survives until the hot spot is edited', () => {
  const bytes = writeCursor(createCursor(), sciVersion0);
  bytes.set([0xe0, 0x01, 0x40, 0x01]); // 480, 320 - seen in real games; low byte of the 2nd word non-zero => (8,8)
  const cursor = readCursor(bytes, sciVersion0);
  assert.deepEqual(cursor.hotspot, { x: 8, y: 8 });
  assert.deepEqual(cursor.hotspotWords, [480, 320]);
  assert.deepEqual(writeCursor(cursor, sciVersion0), bytes);
  const moved = cloneCursor(cursor);
  moved.hotspot = { x: 0, y: 0 };
  assert.deepEqual([...writeCursor(moved, sciVersion0).subarray(0, 4)], [0, 0, 0, 0]);
  assert.deepEqual(cursor.hotspot, { x: 8, y: 8 }, 'cloneCursor copies');
});

test('short data, display colours, buffer view', () => {
  assert.throws(() => readCursor(new Uint8Array(2), sciVersion0), /Corrupt cursor/);
  const partial = readCursor(new Uint8Array(20).fill(0xff), sciVersion0);
  assert.equal(partial.pixels[0], CursorPixel.Transparent);
  assert.equal(partial.pixels[255], CursorPixel.Black, 'missing rows stay black');
  const ega = cursorRGBA32(sciVersion0);
  assert.deepEqual([...ega], [EGA_RGBA32[0], EGA_RGBA32[15], 0, EGA_RGBA32[15]]);
  assert.equal(cursorRGBA32(sci1)[CursorPixel.Grey], EGA_RGBA32[7]);
  const cursor = createCursor();
  const buf = cursorBuffer(cursor);
  assert.deepEqual([buf.width, buf.height], [CURSOR_SIZE, CURSOR_SIZE]);
  assert.equal(buf.pixels, cursor.pixels);
});

test('cursors in extra games round-trip byte for byte', { skip: listExtraGameFolders().length === 0 }, () => {
  let count = 0, grey = 0;
  for (const dir of listExtraGameFolders()) {
    const game = new Game(readFolder(dir));
    for (const r of game.list(ResourceType.Cursor)) {
      const name = `${dir} cursor ${r.number}`;
      const cursor = readCursor(r.data, game.version);
      assert.ok(cursor.pixels.every((p) => p <= 3), name);
      if (game.version.GrayScaleCursors) {
        grey++;
        assert.ok(cursor.hotspot.x < 16 && cursor.hotspot.y < 16, `${name} hot spot ${cursor.hotspot.x},${cursor.hotspot.y}`);
      }
      assert.deepEqual(writeCursor(cursor, game.version), r.data, name);
      count++;
    }
  }
  console.log(`cursor: ${count} resources in extra games (${grey} with stored hot spots), all byte-exact`);
});
