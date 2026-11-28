// Graphics converters (src/lib/convert/graphics.js): JSON codecs, image exports, and lossless re-imports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame, listExtraGameFolders, readFolder } from './helpers.js';
import { Game } from '../src/lib/core/game.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { exportResource, getImporter, listExporters, getModelCodec, defaultExportFormat } from '../src/lib/convert/index.js';
import { paletteToGpl, gplToPalette, decodeImageFile } from '../src/lib/convert/graphics.js';
import { readView, writeView } from '../src/lib/resources/view.js';
import { readPic } from '../src/lib/resources/pic.js';
import { drawPic } from '../src/lib/resources/pic-render.js';
import { readFont } from '../src/lib/resources/font.js';
import { readCursor } from '../src/lib/resources/cursor.js';
import { readPalette, createPalette, EGA_PALETTE } from '../src/lib/resources/palette.js';
import { decodePNG, encodeRGBAPNG, encodeIndexedPNG, isPNG } from '../src/lib/image/png.js';
import { decodeTIFF, isTIFF } from '../src/lib/image/tiff.js';
import { decodeGIF, isGIF } from '../src/lib/image/gif.js';

const GRAPHICS = [ResourceType.View, ResourceType.Pic, ResourceType.Font, ResourceType.Cursor, ResourceType.Palette];
const templates = [['sci0', loadTemplateGame('sci0')], ['sci11', loadTemplateGame('sci11')]];
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const utf8 = (s) => (typeof s === 'string' ? new TextEncoder().encode(s) : s);
const filesOf = (items) => items.map((i) => ({ name: i.name, bytes: utf8(i.bytes) }));

/** null when both views have the same loops, mirrors and cels (sizes, placements, transparent colours, pixels). */
function celDifference(a, b) {
  if (a.loops.length !== b.loops.length) return `${a.loops.length} vs ${b.loops.length} loops`;
  for (let l = 0; l < a.loops.length; l++) {
    const A = a.loops[l], B = b.loops[l];
    if (A.cels.length !== B.cels.length) return `loop ${l}: ${A.cels.length} vs ${B.cels.length} cels`;
    if (A.isMirror !== B.isMirror || A.mirrorOf !== B.mirrorOf) return `loop ${l}: mirror state`;
    for (let c = 0; c < A.cels.length; c++) {
      const x = A.cels[c], y = B.cels[c];
      if (x.width !== y.width || x.height !== y.height) return `l${l}c${c}: size`;
      if (x.transparentColor !== y.transparentColor) return `l${l}c${c}: transparent colour`;
      if (x.placement.x !== y.placement.x || x.placement.y !== y.placement.y) return `l${l}c${c}: placement`;
      if (!same(x.pixels, y.pixels)) return `l${l}c${c}: pixels`;
    }
  }
  return null;
}

async function decodeOutput(name, bytes) {
  if (name.endsWith('.png')) { assert.ok(isPNG(bytes), name); return decodePNG(bytes); }
  if (name.endsWith('.tiff')) { assert.ok(isTIFF(bytes), name); return decodeTIFF(bytes); }
  if (name.endsWith('.gif')) { assert.ok(isGIF(bytes), name); return decodeGIF(bytes); }
  if (name.endsWith('.json')) return JSON.parse(bytes);
  assert.ok(bytes.length > 0, name);
  return null;
}

/** Exports a view in a format and imports the files back, into the view itself and into a new number. */
async function viewRoundTrip(game, blob, format, options = {}) {
  const items = await exportResource(game, blob, format, options);
  const files = filesOf(items);
  const importer = getImporter(ResourceType.View, format);
  const into = await importer.run(game, { type: ResourceType.View, number: blob.number, files, existing: blob }, {});
  const fresh = await importer.run(game, { type: ResourceType.View, number: 9999, files }, {});
  return { files, into: into[0], fresh: fresh[0] };
}

// ---- codecs and exports -------------------------------------------------------------------------------

test('graphics: JSON round-trips every view, pic, font, cursor and palette of the templates', async () => {
  for (const [label, game] of templates) {
    for (const type of GRAPHICS) {
      const codec = getModelCodec(type);
      assert.ok(codec, `type ${type} has a codec`);
      for (const blob of game.list(type)) {
        const [item] = await exportResource(game, blob, 'json');
        const [back] = await getImporter(type, 'json').run(game, { type, number: blob.number, files: [{ name: item.name, bytes: utf8(item.bytes) }] }, {});
        const direct = codec.write(codec.read(blob.data, game.version), game.version);
        assert.ok(same(back.bytes, direct), `${label} ${item.name}`);
        if (same(direct, blob.data)) assert.ok(same(back.bytes, blob.data), `${label} ${item.name} byte-identical`);
      }
    }
  }
});

test('graphics: every export format of every graphics resource produces decodable files', async () => {
  for (const [label, game] of templates) {
    for (const type of GRAPHICS) {
      for (const blob of game.list(type)) {
        for (const ex of listExporters(type, game, blob)) {
          if (ex.format === 'patch' || ex.format === 'raw') continue;
          const items = await exportResource(game, blob, ex.format);
          assert.ok(items.length > 0, `${label} ${type}:${blob.number} ${ex.format}`);
          for (const item of items) await decodeOutput(item.name, item.bytes);
        }
      }
    }
  }
  const sci11 = templates[1][1];
  assert.equal(defaultExportFormat(ResourceType.View), 'png');
  assert.equal(defaultExportFormat(ResourceType.Pic), 'png');
  assert.equal(defaultExportFormat(ResourceType.Font), 'png');
  assert.equal(defaultExportFormat(ResourceType.Cursor), 'png');
  assert.equal(defaultExportFormat(ResourceType.Palette, sci11, sci11.get(ResourceType.Palette, 999)), 'png');
});

test('graphics: view exports are indexed with the view\'s palette and carry placements', async () => {
  for (const [label, game] of templates) {
    const blob = game.get(ResourceType.View, 0);
    const view = readView(blob.data, game.version);
    const [sheet] = await exportResource(game, blob, 'png');
    assert.equal(sheet.name, 'view.000.png');
    const decoded = await decodeImageFile({ name: sheet.name, bytes: sheet.bytes }, 'view');
    assert.ok(decoded.images[0].indices, `${label}: indexed`);
    assert.equal(decoded.meta.layout, 'sheet');
    assert.equal(decoded.meta.cels.length, view.loops.reduce((n, l) => n + l.cels.length, 0));
    assert.equal(decoded.images[0].transparentIndex, view.loops[0].cels[0].transparentColor, 'transparent colour is transparent');
    const cels = await exportResource(game, blob, 'png', { layout: 'cels', loop: 1 });
    assert.deepEqual(cels.map((c) => c.name), view.loops[1].cels.map((_, i) => `view.000.l1c${i}.png`));
    const one = await exportResource(game, blob, 'tiff', { loop: 0, cel: 2, scale: 3 });
    const tiff = decodeTIFF(one[0].bytes);
    assert.equal(tiff.width, view.loops[0].cels[2].width * 3);
    assert.equal(JSON.parse(tiff.description).cels[0].placement.x, view.loops[0].cels[2].placement.x);
    const gifs = await exportResource(game, blob, 'gif', { delay: 250 });
    assert.equal(gifs.length, view.loops.length);
    const gif = decodeGIF(gifs[0].bytes);
    assert.equal(gif.frames.length, view.loops[0].cels.length);
    assert.equal(gif.frames[0].delayMs, 250);
    await assert.rejects(exportResource(game, blob, 'png', { loop: 99 }), /no loop 99/);
    await assert.rejects(exportResource(game, blob, 'png', { cel: 1 }), /--cel needs --loop/);
  }
});

// ---- lossless view round trips --------------------------------------------------------------------------

test('graphics: views go back exactly through PNG/TIFF sheets, PNG cel files and GIFs', async () => {
  for (const [label, game] of templates) {
    for (const blob of game.list(ResourceType.View)) {
      const view = readView(blob.data, game.version);
      const rewritten = writeView(view, game.version);
      for (const [format, options] of [['png', {}], ['tiff', {}], ['png', { layout: 'cels' }], ['tiff', { layout: 'cels', scale: 2 }], ['gif', {}], ['png', { scale: 3, transparent: false }]]) {
        const what = `${label} view ${blob.number} ${format} ${JSON.stringify(options)}`;
        const { into, fresh } = await viewRoundTrip(game, blob, format, options);
        assert.ok(same(into.bytes, rewritten), `${what}: re-import into the view is byte-identical`);
        assert.equal(celDifference(view, readView(fresh.bytes, game.version)), null, `${what}: new view has the same cels`);
      }
    }
  }
});

test('graphics: one cel file goes back into its own cel; --loop/--cel/--placement retarget it', async () => {
  const game = loadTemplateGame('sci0');
  const blob = game.get(ResourceType.View, 0);
  const view = readView(blob.data, game.version);
  const importer = getImporter(ResourceType.View, 'png');
  const [cel] = await exportResource(game, blob, 'png', { layout: 'cels', loop: 2, cel: 3 });
  const files = filesOf([cel]);
  const [back] = await importer.run(game, { type: 0, number: 0, files, existing: blob }, {});
  assert.ok(same(back.bytes, writeView(view, game.version)));
  // The same cel as cel 0 of loop 3, with another placement.
  const [moved] = await importer.run(game, { type: 0, number: 0, files, existing: blob }, { loop: '3', cel: 0, placement: '2,1' });
  const m = readView(moved.bytes, game.version);
  assert.ok(same(m.loops[3].cels[0].pixels, view.loops[2].cels[3].pixels));
  assert.deepEqual(m.loops[3].cels[0].placement, { x: 2, y: 1 });
  assert.equal(m.loops[3].cels.length, view.loops[3].cels.length);
  // As a new loop.
  const [appended] = await importer.run(game, { type: 0, number: 0, files, existing: blob }, { loop: 'append' });
  const a = readView(appended.bytes, game.version);
  assert.equal(a.loops.length, view.loops.length + 1);
  assert.equal(a.loops.at(-1).cels.length, 1);
});

// ---- foreign images -----------------------------------------------------------------------------------------

/** A truecolour test image: red, green, blue and white quarters with a transparent top-left pixel. */
function quarters(width = 8, height = 6) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = y < height / 2 ? (x < width / 2 ? [255, 0, 0] : [0, 170, 0]) : (x < width / 2 ? [0, 0, 170] : [255, 255, 255]);
      data.set([...c, 255], (y * width + x) * 4);
    }
  }
  data[3] = 0;
  return { width, height, data };
}

test('graphics: truecolour images are colour matched (EGA) or quantised (VGA) into new views', async () => {
  const ega = loadTemplateGame('sci0');
  const png = await encodeRGBAPNG(quarters());
  const [r] = await getImporter(0, 'png').run(ega, { type: 0, number: 50, files: [{ name: 'hero.png', bytes: png }] }, {});
  const v = readView(r.bytes, ega.version);
  const cel = v.loops[0].cels[0];
  assert.equal(cel.width, 8);
  assert.equal(cel.transparentColor, 3);
  assert.equal(cel.pixels[0], 3, 'transparent pixel');
  // EGA colours: light red (12) is nearest to pure red? It must be one of the 16 colours and opaque.
  const rgb = (i) => [EGA_PALETTE.colors[i].r, EGA_PALETTE.colors[i].g, EGA_PALETTE.colors[i].b];
  assert.deepEqual(rgb(cel.pixels[8 * 5 + 7]), [255, 255, 255]);
  assert.deepEqual(rgb(cel.pixels[8 * 4 + 1]), [0, 0, 170]);

  const vga = loadTemplateGame('sci11');
  const [q] = await getImporter(0, 'png').run(vga, { type: 0, number: 50, files: [{ name: 'hero.png', bytes: png }] }, { palette: 'quantize' });
  const qv = readView(q.bytes, vga.version);
  assert.ok(qv.palette, 'quantising adds colours to the view\'s palette');
  const qc = qv.loops[0].cels[0];
  const c = qv.palette.colors[qc.pixels[8 * 5 + 7]];
  assert.deepEqual([c.r, c.g, c.b], [255, 255, 255]);
  assert.ok(qc.pixels[1] >= 64 && qc.pixels[1] <= 254, 'new colours go into the free range');
  const [mt] = await getImporter(0, 'png').run(vga, { type: 0, number: 50, files: [{ name: 'hero.png', bytes: png }] }, { palette: 'match', transparentColor: 254 });
  const mv = readView(mt.bytes, vga.version);
  assert.equal(mv.palette, null);
  assert.equal(mv.loops[0].cels[0].transparentColor, 254);
});

test('graphics: an indexed image with its own palette keeps its indices in a new VGA view', async () => {
  const game = loadTemplateGame('sci11');
  const palette = Array.from({ length: 256 }, (_, i) => [i, (i * 3) & 255, 255 - i]);
  const pixels = Uint8Array.from({ length: 64 }, (_, i) => 100 + (i % 7));
  pixels[0] = 200;
  const png = await encodeIndexedPNG({ width: 8, height: 8, pixels, palette, transparentIndex: 200 });
  const [r] = await getImporter(0, 'png').run(game, { type: 0, number: 60, files: [{ name: 'own.png', bytes: png }] }, {});
  const v = readView(r.bytes, game.version);
  assert.ok(same(v.loops[0].cels[0].pixels, pixels));
  assert.equal(v.loops[0].cels[0].transparentColor, 200);
  assert.deepEqual([v.palette.colors[103].r, v.palette.colors[103].g, v.palette.colors[103].b], palette[103]);
  assert.equal(v.palette.colors[103].used, 3);
  assert.equal(v.palette.colors[50].used, 0, 'entries the image does not use stay with the global palette');
});

test('graphics: sheets split into grids; rows can become loops; key colours become transparent', async () => {
  const game = loadTemplateGame('sci0');
  const png = await encodeRGBAPNG(quarters(8, 6));
  const importer = getImporter(0, 'png');
  const [grid] = await importer.run(game, { type: 0, number: 70, files: [{ name: 's.png', bytes: png }] }, { columns: 2, rows: 2 });
  const g = readView(grid.bytes, game.version);
  assert.equal(g.loops.length, 1);
  assert.equal(g.loops[0].cels.length, 4);
  assert.equal(g.loops[0].cels[0].width, 4);
  const [rows] = await importer.run(game, { type: 0, number: 70, files: [{ name: 's.png', bytes: png }] }, { cellWidth: 4, cellHeight: 3, rowsAsLoops: true });
  const rv = readView(rows.bytes, game.version);
  assert.deepEqual(rv.loops.map((l) => l.cels.length), [2, 2]);
  const [keyed] = await importer.run(game, { type: 0, number: 70, files: [{ name: 's.png', bytes: png }] }, { keyColor: 'ffffff' });
  const kc = readView(keyed.bytes, game.version).loops[0].cels[0];
  assert.equal(kc.pixels[8 * 5 + 7], kc.transparentColor);
  // Several files with --together semantics: one cel each, in one loop.
  const [seq] = await importer.run(game, { type: 0, number: 70, files: [{ name: 'a.png', bytes: png }, { name: 'b.png', bytes: png }, { name: 'c.png', bytes: png }] }, {});
  assert.equal(readView(seq.bytes, game.version).loops[0].cels.length, 3);
  await assert.rejects(importer.run(game, { type: 0, number: 70, files: [{ name: 'big.png', bytes: await encodeRGBAPNG({ width: 400, height: 10, data: new Uint8Array(16000) }) }] }, {}), /at most 320x200/);
});

test('graphics: foreign GIF frames become a loop', async () => {
  const game = loadTemplateGame('sci0');
  const { encodeGif } = await import('../src/lib/resources/image-convert.js');
  const frames = [0, 1, 2].map((k) => Uint8Array.from({ length: 30 }, (_, i) => (i + k) % 4));
  const gif = encodeGif({ width: 6, height: 5, colors: [[0, 0, 0], [255, 255, 255], [170, 0, 0], [0, 0, 170]], frames, transparentIndex: 0 });
  const [r] = await getImporter(0, 'gif').run(game, { type: 0, number: 80, files: [{ name: 'walk.gif', bytes: gif }] }, {});
  const v = readView(r.bytes, game.version);
  assert.equal(v.loops[0].cels.length, 3);
  assert.equal(v.loops[0].cels[1].pixels[0], 15, 'white');
});

// ---- pics -------------------------------------------------------------------------------------------------

test('graphics: pic screens export indexed; the visual screen re-imports to the same picture', async () => {
  for (const [label, game] of templates) {
    for (const blob of game.list(ResourceType.Pic)) {
      const pic = readPic(blob.data, game.version);
      const all = await exportResource(game, blob, 'png', { screen: 'all', aspect: true });
      assert.deepEqual(all.map((i) => i.name.split('.').slice(-2, -1)[0]), ['visual', 'priority', 'control']);
      const before = drawPic(pic);
      for (const format of ['png', 'tiff']) {
        const [item] = await exportResource(game, blob, format);
        const decoded = await decodeImageFile({ name: item.name, bytes: item.bytes }, 'pic');
        assert.ok(same(decoded.images[0].indices, before.visual), `${label} pic ${blob.number} ${format}: exact indices`);
        const [back] = await getImporter(ResourceType.Pic, format).run(game, { type: 1, number: blob.number, files: filesOf([item]), existing: blob }, {});
        const after = drawPic(readPic(back.bytes, game.version));
        assert.ok(same(after.visual, before.visual), `${label} pic ${blob.number} ${format}: same visual after re-import`);
        if (pic.isVGA) assert.ok(same(after.priority, before.priority) && same(after.control, before.control), 'VGA: vector screens untouched');
      }
      const partial = await exportResource(game, blob, 'png', { position: 1 });
      assert.ok(same((await decodePNG(partial[0].bytes)).indices, drawPic(pic, { upTo: 1 }).visual));
      const [commands] = await exportResource(game, blob, 'commands');
      assert.equal(commands.bytes.trim().split('\n').length, pic.commands.length);
    }
    const [priority] = await exportResource(game, game.list(ResourceType.Pic)[0], 'png', { screen: 'priority' });
    await assert.rejects(getImporter(1, 'png').run(game, { type: 1, number: 500, files: filesOf([priority]) }, {}), /only visual screens/);
  }
});

test('graphics: truecolour images become EGA drawing commands or a quantised VGA background', async () => {
  const ega = loadTemplateGame('sci0');
  const png = await encodeRGBAPNG(quarters(32, 20));
  const [e] = await getImporter(1, 'png').run(ega, { type: 1, number: 500, files: [{ name: 'room.png', bytes: png }] }, {});
  const ep = readPic(e.bytes, ega.version);
  assert.ok(ep.commands.some((c) => c.type === 'line'));
  const visual = drawPic(ep).visual;
  assert.equal(visual[319], 15, 'outside the image stays white');
  assert.equal(visual[320 * 19 + 31], 15, 'white quarter');
  assert.equal(visual[320 * 15 + 2], 1, 'blue quarter');

  const vga = loadTemplateGame('sci11');
  const [v] = await getImporter(1, 'png').run(vga, { type: 1, number: 500, files: [{ name: 'room.png', bytes: png }] }, {});
  const vp = readPic(v.bytes, vga.version);
  const bg = vp.commands.find((c) => c.type === 'drawBitmap');
  assert.equal(bg.width, 32);
  const c = vp.palette.colors[bg.pixels[32 * 19 + 31]];
  assert.deepEqual([c.r, c.g, c.b], [255, 255, 255]);
  // Replacing the background of an existing pic keeps its other commands.
  const old = vga.get(ResourceType.Pic, 110);
  const [rep] = await getImporter(1, 'png').run(vga, { type: 1, number: 110, files: [{ name: 'room.png', bytes: png }], existing: old }, { palette: 'match' });
  assert.equal(readPic(rep.bytes, vga.version).commands.length, readPic(old.data, vga.version).commands.length);
});

// ---- fonts, cursors, palettes ------------------------------------------------------------------------------------

test('graphics: font glyph sheets and cursors round-trip through PNG', async () => {
  for (const [label, game] of templates) {
    for (const blob of game.list(ResourceType.Font)) {
      const [sheet] = await exportResource(game, blob, 'png', { scale: 2 });
      const [back] = await getImporter(7, 'png').run(game, { type: 7, number: blob.number, files: filesOf([sheet]) }, {});
      assert.deepEqual(readFont(back.bytes, game.version), readFont(blob.data, game.version), `${label} font ${blob.number}`);
    }
    const font = game.list(ResourceType.Font)[0];
    const [text] = await exportResource(game, font, 'png', { text: 'Hello\\nWorld' });
    assert.equal(text.name, `font.${String(font.number).padStart(3, '0')}.text.png`);
    assert.ok((await decodePNG(text.bytes)).height >= 2 * readFont(font.data, game.version).lineHeight * 2);
    for (const blob of game.list(ResourceType.Cursor)) {
      const [png] = await exportResource(game, blob, 'png', { scale: 4 });
      const [back] = await getImporter(8, 'png').run(game, { type: 8, number: blob.number, files: filesOf([png]), existing: blob }, {});
      assert.ok(same(back.bytes, blob.data), `${label} cursor ${blob.number}`);
    }
  }
  const game = loadTemplateGame('sci0');
  const data = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 256; i++) data.set(i < 16 ? [0, 0, 0, 255] : i < 32 ? [250, 250, 250, 255] : [0, 0, 0, 0], i * 4);
  const [c] = await getImporter(8, 'png').run(game, { type: 8, number: 5, files: [{ name: 'c.png', bytes: await encodeRGBAPNG({ width: 16, height: 16, data }) }] }, { hotspot: '8,8' });
  const cursor = readCursor(c.bytes, game.version);
  assert.deepEqual([cursor.pixels[0], cursor.pixels[16], cursor.pixels[40]], [0, 1, 2]);
  assert.deepEqual(cursor.hotspot, { x: 8, y: 8 });
});

test('graphics: palettes round-trip through PNG, RIFF .pal and GIMP .gpl', async () => {
  const game = loadTemplateGame('sci11');
  const blob = game.get(ResourceType.Palette, 999);
  const palette = readPalette(blob.data);
  for (const format of ['png', 'gpl']) {
    const items = await exportResource(game, blob, format, { scale: 4 });
    const [back] = await getImporter(11, format).run(game, { type: 11, number: 999, files: filesOf(items), existing: blob }, {});
    assert.ok(same(back.bytes, blob.data), format);
  }
  const [pal] = await exportResource(game, blob, 'pal');
  const [fromPal] = await getImporter(11, 'pal').run(game, { type: 11, number: 5, files: filesOf([pal]) }, {});
  const p = readPalette(fromPal.bytes);
  assert.deepEqual(p.colors.map((c) => [c.r, c.g, c.b]), palette.colors.map((c) => [c.r, c.g, c.b]));
  // GIMP text: unused flags survive, and a partial palette fills from --start.
  const text = paletteToGpl(palette);
  assert.match(text, /^GIMP Palette\n/);
  assert.match(text, /Index 100 \(unused\)/);
  const partial = gplToPalette('GIMP Palette\nName: x\n#\n255 0 0 red\n0 255 0\n', createPalette(), 10);
  assert.deepEqual([partial.colors[10].r, partial.colors[11].g, partial.colors[10].used, partial.colors[12].used], [255, 255, 1, 0]);
  assert.throws(() => gplToPalette('nope'), /GIMP Palette/);
});

// ---- real games (opt-in) ---------------------------------------------------------------------------------------

const extra = listExtraGameFolders();
test('graphics: real games - every graphics resource exports in every format; views and pics go back exactly', { skip: extra.length === 0 && 'set SCI_TEST_GAMES to run' }, async () => {
  for (const dir of extra) {
    const game = new Game(readFolder(dir));
    for (const type of GRAPHICS) {
      const codec = getModelCodec(type);
      for (const blob of game.list(type)) {
        let data;
        try {
          data = blob.data;
          codec.read(data, game.version);
        } catch {
          continue; // damaged resource: `validate` reports those
        }
        const what = `${dir} ${type}:${blob.number}`;
        for (const ex of listExporters(type, game, blob)) {
          const items = await exportResource(game, blob, ex.format);
          assert.ok(items.length > 0, `${what} ${ex.format}`);
        }
        if (type === ResourceType.View) {
          const view = readView(data, game.version);
          const rewritten = writeView(view, game.version);
          for (const [format, options] of [['png', {}], ['png', { layout: 'cels' }], ['gif', {}]]) {
            const { into, fresh } = await viewRoundTrip(game, blob, format, options);
            assert.ok(same(into.bytes, rewritten), `${what} ${format} ${options.layout ?? ''}`);
            assert.equal(celDifference(view, readView(fresh.bytes, game.version)), null, `${what} ${format} new`);
          }
        } else if (type === ResourceType.Pic) {
          const [item] = await exportResource(game, blob, 'png');
          const [back] = await getImporter(1, 'png').run(game, { type: 1, number: blob.number, files: filesOf([item]), existing: blob }, {});
          assert.ok(same(drawPic(readPic(back.bytes, game.version)).visual, drawPic(readPic(data, game.version)).visual), `${what} pic visual`);
        }
      }
    }
  }
});
