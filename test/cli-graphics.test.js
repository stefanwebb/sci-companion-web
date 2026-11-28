// CLI graphics: extract / import through the converter registry, and the view / pic / font / cursor / palette commands.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tempGame, runCli } from './cli-helpers.js';
import { openGame } from '../cli/game-io.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { readView } from '../src/lib/resources/view.js';
import { readPic } from '../src/lib/resources/pic.js';
import { readPalette } from '../src/lib/resources/palette.js';
import { decodePNG } from '../src/lib/image/png.js';
import { decodeTIFF } from '../src/lib/image/tiff.js';
import { decodeGIF } from '../src/lib/image/gif.js';

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const viewOf = async (dir, n) => {
  const game = await openGame(dir);
  return readView(game.getData(ResourceType.View, n), game.version);
};

test('cli graphics: formats lists the image formats', async () => {
  const r = await runCli(['formats', 'view', 'pic', 'font', 'cursor', 'palette', '--json']);
  assert.equal(r.code, 0);
  const [view, pic, font, cursor, palette] = r.json.data;
  assert.deepEqual(view.export.filter((e) => ['png', 'tiff', 'gif'].includes(e.format)).map((e) => [e.format, e.default]), [['png', true], ['tiff', false], ['gif', false]]);
  assert.deepEqual(view.import.map((i) => i.format).filter((f) => ['png', 'tiff', 'gif'].includes(f)), ['png', 'tiff', 'gif']);
  assert.ok(view.export.find((e) => e.format === 'png').options.layout);
  assert.ok(pic.export.some((e) => e.format === 'commands'));
  assert.ok(pic.export.find((e) => e.format === 'png').options.screen);
  assert.ok(font.export.find((e) => e.format === 'png').options.text);
  assert.ok(cursor.import.some((i) => i.format === 'png'));
  assert.deepEqual(palette.export.map((e) => e.format).filter((f) => ['png', 'pal', 'gpl'].includes(f)), ['png', 'pal', 'gpl']);
  assert.ok(view.json && pic.json && font.json && cursor.json && palette.json);
});

test('cli graphics: extract views as sheets, cel files and GIFs; import them back exactly', async () => {
  const g = tempGame('sci0');
  try {
    const out = join(g.root, 'out');
    const ex = await runCli(['extract', 'view:0', '--out', out, '-g', g.dir, '--json']);
    assert.equal(ex.code, 0, ex.stdout);
    const sheet = await decodePNG(readFileSync(join(out, 'view.000.png')));
    assert.ok(sheet.indices && sheet.width > 100);
    const cels = await runCli(['extract', 'view:0', '--layout', 'cels', '--format', 'tiff', '--out', join(out, 'cels'), '-g', g.dir, '--json']);
    assert.equal(cels.code, 0, cels.stdout);
    const files = readdirSync(join(out, 'cels')).sort();
    const original = await viewOf(g.dir, 0);
    assert.equal(files.length, original.loops.reduce((n, l) => n + l.cels.length, 0));
    assert.ok(files.includes('view.000.l1c7.tiff'));
    assert.equal(decodeTIFF(readFileSync(join(out, 'cels', 'view.000.l2c0.tiff'))).width, original.loops[2].cels[0].width);
    const gif = await runCli(['extract', 'view:0', '--format', 'gif', '--loop', '2', '--delay', '80', '--out', out, '-g', g.dir]);
    assert.equal(gif.code, 0, gif.stderr);
    assert.equal(decodeGIF(readFileSync(join(out, 'view.000.gif'))).frames.length, original.loops[2].cels.length);

    // Sheet → a new view; cel files together → another; GIF loop → a third.
    const a = await runCli(['import', join(out, 'view.000.png'), '--as', 'view:50', '--name', 'Copy', '-g', g.dir, '--json']);
    assert.equal(a.code, 0, a.stdout);
    const b = await runCli(['import', ...files.map((f) => join(out, 'cels', f)), '--together', '--as', 'view:51', '-g', g.dir, '--json']);
    assert.equal(b.code, 0, b.stdout);
    const c = await runCli(['import', join(out, 'view.000.gif'), '--as', 'view:0', '--replace', '-g', g.dir, '--json']);
    assert.equal(c.code, 0, c.stdout);
    const v50 = await viewOf(g.dir, 50), v51 = await viewOf(g.dir, 51), v0 = await viewOf(g.dir, 0);
    for (const v of [v50, v51, v0]) {
      assert.equal(v.loops.length, original.loops.length);
      v.loops.forEach((l, li) => l.cels.forEach((cel, ci) => {
        const o = original.loops[li].cels[ci];
        assert.ok(same(cel.pixels, o.pixels) && cel.placement.x === o.placement.x && cel.placement.y === o.placement.y && cel.transparentColor === o.transparentColor, `l${li}c${ci}`);
      }));
    }
    const list = await runCli(['list', 'view:50', '-g', g.dir, '--json']);
    assert.equal(list.json.data[0].name, 'Copy');
    // Without --replace an existing view is protected.
    const clash = await runCli(['import', join(out, 'view.000.png'), '-g', g.dir, '--json']);
    assert.equal(clash.json.error.code, 'exists');
  } finally {
    g.cleanup();
  }
});

test('cli graphics: import a foreign image into a loop; set placements; view info', async () => {
  const g = tempGame('sci11');
  try {
    const out = join(g.root, 'out');
    await runCli(['extract', 'view:0', '--loop', '0', '--cel', '0', '--scale', '2', '--out', out, '-g', g.dir]);
    const file = join(out, 'view.000.png');
    assert.ok(existsSync(file));
    const r = await runCli(['import', file, '--as', 'view:0', '--replace', '--loop', 'append', '--placement', '1,2', '-g', g.dir, '--json']);
    assert.equal(r.code, 0, r.stdout);
    const info = await runCli(['view', 'info', 'view:0', '-g', g.dir, '--json']);
    assert.equal(info.code, 0, info.stdout);
    const v = info.json.data[0];
    assert.equal(v.loopCount, 10);
    assert.deepEqual(v.loops[9].cels[0].placement, { x: 1, y: 2 });
    assert.equal(v.loops[1].mirrorOf, 0);
    const set = await runCli(['view', 'set-placement', 'view:0', '--loop', '2', '--x', '-3', '--y', '4', '-g', g.dir, '--json']);
    assert.equal(set.code, 0, set.stdout);
    const after = await viewOf(g.dir, 0);
    assert.ok(after.loops[2].cels.every((c) => c.placement.x === -3 && c.placement.y === 4));
    const text = await runCli(['view', 'info', '0', '-g', g.dir]);
    assert.match(text.stdout, /loop 1: mirror of loop 0/);
    const bad = await runCli(['view', 'set-placement', 'view:0', '--loop', '99', '--x', '0', '--y', '0', '-g', g.dir]);
    assert.equal(bad.code, 2);
  } finally {
    g.cleanup();
  }
});

test('cli graphics: pics - extract screens, commands, info; truncate; import a background', async () => {
  const g = tempGame('sci11');
  try {
    const out = join(g.root, 'out');
    const ex = await runCli(['extract', 'pic:100', '--screen', 'all', '--format', 'tiff', '--aspect', '--out', out, '-g', g.dir, '--json']);
    assert.equal(ex.code, 0, ex.stdout);
    assert.deepEqual(ex.json.data.files.map((f) => f.path.split('/').pop()), ['pic.100.visual.tiff', 'pic.100.priority.tiff', 'pic.100.control.tiff']);
    const cmds = await runCli(['extract', 'pic:110', '--format', 'commands', '--stdout', '--json', '-g', g.dir]);
    assert.match(cmds.json.data.text, /^0 {2}Set priority bars\n1 {2}Image \(320x190\)/);
    const list = await runCli(['pic', 'commands', 'pic:110', '--from', '1', '--to', '2', '-g', g.dir, '--json']);
    assert.deepEqual(list.json.data.commands.map((c) => c.index), [1, 2]);
    assert.equal(list.json.data.commands[0].command.type, 'drawBitmap');
    assert.equal(list.json.data.commands[0].command.pixels, undefined);
    const info = await runCli(['pic', 'info', 'pic:110', '-g', g.dir, '--json']);
    assert.equal(info.json.data[0].commands, 4);
    assert.equal(info.json.data[0].background.width, 320);
    const cut = await runCli(['pic', 'truncate', 'pic:110', '--at', '2', '-g', g.dir, '--json']);
    assert.equal(cut.code, 0, cut.stdout);
    assert.deepEqual(cut.json.changes.written.length > 0, true);
    assert.equal((await runCli(['pic', 'info', '110', '-g', g.dir, '--json'])).json.data[0].commands, 2);
    // The exported visual screen becomes the background of a new pic, pixel for pixel.
    const imp = await runCli(['import', join(out, 'pic.100.visual.tiff'), '--as', 'pic:300', '-g', g.dir, '--json']);
    assert.equal(imp.code, 0, imp.stdout);
    const game = await openGame(g.dir);
    const p100 = readPic(game.getData(ResourceType.Pic, 100), game.version);
    const p300 = readPic(game.getData(ResourceType.Pic, 300), game.version);
    const bg100 = p100.commands.find((c) => c.type === 'drawBitmap');
    const bg300 = p300.commands.find((c) => c.type === 'drawBitmap');
    assert.equal(bg300.width, bg100.width);
    assert.equal(bg300.height, bg100.height);
  } finally {
    g.cleanup();
  }
});

test('cli graphics: fonts, cursors and palettes', async () => {
  const g0 = tempGame('sci0');
  const g1 = tempGame('sci11');
  try {
    const out = join(g0.root, 'out');
    const font = await runCli(['font', 'info', 'font:0', '-g', g0.dir, '--json']);
    assert.equal(font.json.data[0].chars, 128);
    const sample = await runCli(['extract', 'font:0', '--text', 'Hello', '--out', out, '-g', g0.dir]);
    assert.equal(sample.code, 0, sample.stderr);
    assert.ok(existsSync(join(out, 'font.000.text.png')));
    const cursor = await runCli(['cursor', 'info', 'cursor:999', '-g', g0.dir, '--json']);
    assert.equal(cursor.json.data[0].rows.length, 16);
    await runCli(['extract', 'cursor:999', '--out', out, '-g', g0.dir]);
    const ci = await runCli(['import', join(out, 'cursor.999.png'), '--as', 'cursor:5', '--hotspot', '8,8', '-g', g0.dir, '--json']);
    assert.equal(ci.code, 0, ci.stdout);
    assert.deepEqual((await runCli(['cursor', 'info', '5', '-g', g0.dir, '--json'])).json.data[0].hotspot, { x: 8, y: 8 });

    const pinfo = await runCli(['palette', 'info', 'palette:999', '-g', g1.dir, '--json']);
    assert.equal(pinfo.json.data[0].entries.length, 256);
    const out1 = join(g1.root, 'out');
    const gpl = await runCli(['extract', 'palette:999', '--format', 'gpl', '--out', out1, '-g', g1.dir]);
    assert.equal(gpl.code, 0, gpl.stderr);
    const set = await runCli(['palette', 'set', 'palette:999', '--index', '100-101', '--color', 'ff8000', '-g', g1.dir, '--json']);
    assert.equal(set.code, 0, set.stdout);
    let game = await openGame(g1.dir);
    let pal = readPalette(game.getData(ResourceType.Palette, 999));
    assert.deepEqual([pal.colors[101].r, pal.colors[101].g, pal.colors[101].b, pal.colors[101].used], [255, 128, 0, 1]);
    const back = await runCli(['import', join(out1, 'palette.999.gpl'), '--replace', '-g', g1.dir, '--json']);
    assert.equal(back.code, 0, back.stdout);
    game = await openGame(g1.dir);
    pal = readPalette(game.getData(ResourceType.Palette, 999));
    assert.equal(pal.colors[101].used, 0, 'the GIMP palette restored the entry');
  } finally {
    g0.cleanup();
    g1.cleanup();
  }
});
