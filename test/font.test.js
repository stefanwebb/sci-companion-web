import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTemplateGame, listExtraGameFolders, readFolder, vendorDir } from './helpers.js';
import { Game, parsePatchFile } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion0, sciVersion1_1 } from '../src/lib/core/version.js';
import {
  readFont, writeFont, createFont, createFontChar, cloneFont, validFontCharCount, fontCharLabel,
  measureText, renderText, fontFromGlyphs, SCI0_FONT_CHAR_COUNT, FontPixel,
} from '../src/lib/resources/font.js';

function sampleFonts(folder) {
  const dir = join(vendorDir, 'Samples', folder, 'fonts');
  return readdirSync(dir).filter((n) => n.endsWith('.bin'))
    .map((n) => [`${folder}/${n}`, parsePatchFile(new Uint8Array(readFileSync(join(dir, n))), ResourceType.Font).payload]);
}

function checkInvariants(font, name) {
  assert.ok(font.chars.length >= 1 && font.chars.length <= 256, name);
  for (const ch of font.chars) {
    assert.equal(ch.pixels.length, ch.width * ch.height, name);
    assert.ok(ch.pixels.every((p) => p === 0 || p === 1), name);
  }
}

const art = (ch) => {
  const rows = [];
  for (let y = 0; y < ch.height; y++) rows.push([...ch.pixels.subarray(y * ch.width, (y + 1) * ch.width)].map((p) => (p ? '#' : '.')).join(''));
  return rows;
};
const fromArt = (rows) => ({
  width: rows[0].length,
  height: rows.length,
  pixels: Uint8Array.from(rows.join(''), (c) => (c === '#' ? 1 : 0)),
});

for (const [which, folder, version] of [['sci0', 'SCI0', sciVersion0], ['sci11', 'SCI1.1', sciVersion1_1]]) {
  test(`${which}: every template and sample font round-trips byte for byte`, () => {
    const game = loadTemplateGame(which);
    const all = [...game.list(ResourceType.Font).map((r) => [`font ${r.number}`, r.data, game.version]),
      ...sampleFonts(folder).map(([n, d]) => [n, d, version])];
    assert.ok(all.length >= 5);
    for (const [name, bytes, v] of all) {
      const font = readFont(bytes, v);
      checkInvariants(font, name);
      assert.ok(font.lineHeight >= 1 && font.lineHeight <= 128, name);
      assert.deepEqual(writeFont(font, v), bytes, name);
    }
  });
}

test('decoded content of the template fonts', () => {
  const sci0 = loadTemplateGame('sci0');
  const font = readFont(sci0.getData(ResourceType.Font, 0), sci0.version);
  assert.equal(font.chars.length, 128);
  assert.equal(font.lineHeight, 8);
  assert.deepEqual(art(font.chars[65]), [
    '..####.',
    '.##..##',
    '.##..##',
    '.##..##',
    '.######',
    '.##..##',
    '.##..##',
    '.......',
    '.......',
  ]);
  assert.equal(font.chars[32].width, 5);
  assert.ok(font.chars[32].pixels.every((p) => p === FontPixel.Background), 'the space is blank');
  const sci11 = loadTemplateGame('sci11');
  const big = readFont(sci11.getData(ResourceType.Font, 0), sci11.version);
  assert.equal(big.chars.length, 256, 'SCI1.1 fonts have extended characters');
  assert.deepEqual(art(big.chars[65]), art(font.chars[65]));
});

test('synthetic fonts: odd widths, empty glyphs, extended character sets', () => {
  const font = createFont(sciVersion1_1, 200);
  assert.equal(font.chars.length, 200);
  font.lineHeight = 11;
  const widths = [0, 1, 7, 8, 9, 15, 16, 17, 31, 127];
  widths.forEach((width, i) => {
    const ch = createFontChar(width, i === 0 ? 0 : 3 + i);
    for (let k = 0; k < ch.pixels.length; k++) ch.pixels[k] = (k * 7 + i) % 3 === 0 ? 1 : 0;
    font.chars[40 + i] = ch;
  });
  font.chars[60] = createFontChar(5, 0); // zero rows
  const bytes = writeFont(font, sciVersion1_1);
  assert.equal(bytes[2] | (bytes[3] << 8), 200);
  assert.equal(bytes[4] | (bytes[5] << 8), 11);
  const back = readFont(bytes, sciVersion1_1);
  assert.deepEqual(back, font);
  assert.deepEqual(writeFont(back, sciVersion1_1), bytes);
  // Any non-zero pixel is ink.
  const loud = cloneFont(font);
  for (const ch of loud.chars) for (let k = 0; k < ch.pixels.length; k++) if (ch.pixels[k]) ch.pixels[k] = 15;
  assert.deepEqual(writeFont(loud, sciVersion1_1), bytes);
});

test('bit layout: most significant bit is the leftmost pixel, rows are byte padded', () => {
  const font = createFont(sciVersion0);
  font.chars[0] = fromArt(['#........#', '.#.......#']);
  const bytes = writeFont(font, sciVersion0);
  const offset = bytes[6] | (bytes[7] << 8);
  assert.equal(offset, 6 + 128 * 2);
  assert.deepEqual([...bytes.subarray(offset, offset + 6)], [10, 2, 0x80, 0x40, 0x40, 0x40]);
});

test('character count rules', () => {
  assert.equal(createFont(sciVersion0, 200).chars.length, SCI0_FONT_CHAR_COUNT);
  assert.equal(validFontCharCount(sciVersion0, 40), 128);
  assert.equal(validFontCharCount(sciVersion1_1, 40), 40);
  assert.equal(validFontCharCount(sciVersion1_1, 1000), 256);
  assert.equal(validFontCharCount(sciVersion1_1, 0), 1);
  const font = createFont(sciVersion1_1, 130);
  assert.throws(() => writeFont(font, sciVersion0), /exactly 128 characters/);
  assert.ok(writeFont(font, sciVersion1_1).length > 0);
  assert.ok(writeFont(font).length > 0, 'no version: no check');
  assert.throws(() => writeFont({ lineHeight: 8, chars: [] }, sciVersion1_1), /between 1 and 256/);
});

test('truncated fonts keep their character slots', () => {
  const game = loadTemplateGame('sci0');
  const bytes = game.getData(ResourceType.Font, 0);
  const cut = readFont(bytes.subarray(0, 700), game.version);
  assert.equal(cut.chars.length, 128);
  checkInvariants(cut, 'truncated');
  assert.ok(cut.chars[127].width === 0 && cut.chars[127].height === 0);
  assert.throws(() => readFont(new Uint8Array(3)), /Corrupt font/);
});

test('labels, measuring and rendering text', () => {
  assert.equal(fontCharLabel(65), 'A (65)');
  assert.equal(fontCharLabel(10), '(10)');
  const game = loadTemplateGame('sci0');
  const font = readFont(game.getData(ResourceType.Font, 0), game.version);
  const widthOf = (s) => [...s].reduce((n, c) => n + font.chars[c.charCodeAt(0)].width, 0);
  assert.deepEqual(measureText(font, 'SCI'), { width: widthOf('SCI'), height: 8 });
  const image = renderText(font, 'A\nAA');
  assert.equal(image.width, 14);
  assert.equal(image.height, 8 + 9); // second line starts at lineHeight; the glyph is 9 tall
  assert.equal(image.pixels.length, image.width * image.height);
  // First line: a single A in the top left.
  const a = font.chars[65];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 7; x++) assert.equal(image.pixels[y * 14 + x], a.pixels[y * 7 + x]);
  // Second line: two of them.
  for (let x = 0; x < 7; x++) assert.equal(image.pixels[8 * 14 + 7 + x], a.pixels[x]);
});

test('fontFromGlyphs trims the common blank rows', () => {
  const glyphs = new Array(128).fill(null);
  glyphs[65] = fromArt(['....', '.##.', '#..#', '....', '....']);
  glyphs[66] = fromArt(['...', '...', '##.', '##.', '...']);
  glyphs[67] = fromArt(['...', '...', '...', '...', '...']); // blank: no say in the trimming
  glyphs[68] = { width: 200, height: 5, pixels: new Uint8Array(1000) }; // too wide
  const font = fontFromGlyphs(glyphs);
  assert.equal(font.chars.length, 128);
  assert.equal(font.lineHeight, 3);
  assert.deepEqual(art(font.chars[65]), ['.##.', '#..#', '....']);
  assert.deepEqual(art(font.chars[66]), ['...', '##.', '##.']);
  assert.deepEqual(art(font.chars[67]), ['...', '...', '...']);
  assert.deepEqual(art(font.chars[68]), ['.']);
  assert.deepEqual(art(font.chars[0]), ['.']);
  assert.deepEqual(readFont(writeFont(font, sciVersion0), sciVersion0), font);
});

test('fonts in extra games round-trip byte for byte', { skip: listExtraGameFolders().length === 0 }, () => {
  let count = 0;
  for (const dir of listExtraGameFolders()) {
    const game = new Game(readFolder(dir));
    for (const r of game.list(ResourceType.Font)) {
      const name = `${dir} font ${r.number}`;
      const font = readFont(r.data, game.version);
      checkInvariants(font, name);
      assert.deepEqual(writeFont(font), r.data, name);
      count++;
    }
  }
  console.log(`font: ${count} resources in extra games, all byte-exact`);
});
