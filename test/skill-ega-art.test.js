// The sci-ega-art skill's kit (.claude/skills/sci-ega-art/scripts) draws pics with src/lib/resources/pic*.js and
// checks itself against the pic renderer. These tests keep it working when that code changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { projectRoot } from './helpers.js';
import { readPic } from '../src/lib/resources/pic.js';
import { drawPic } from '../src/lib/resources/pic-render.js';
import { parsePatchFile, ResourceType } from '../src/lib/core/game.js';
import { sciVersion0 } from '../src/lib/core/version.js';
import { Pic, shapes, unit, unitName, bandOf } from '../.claude/skills/sci-ega-art/scripts/egakit.mjs';
import { traceScreen, linePixels } from '../.claude/skills/sci-ega-art/scripts/trace.mjs';

const skill = join(projectRoot, '.claude', 'skills', 'sci-ega-art');

function scene() {
  const p = new Pic();
  p.rect(0, 0, 319, 70, 'lightBlue');
  p.poly(shapes.scallopBand(0, 319, 60, 100, { seed: 3 }), 'black/green', { outline: 'black' });
  p.rect(0, 100, 319, 189, 'green/lightGreen');
  // Pairs with white let a fill through: sand beside blank canvas and beside other pairs is the hard case.
  p.poly(shapes.wobble([[100, 189], [140, 120], [200, 120], [240, 189]], { seed: 2 }), 'yellow/white');
  p.poly(shapes.blob(160, 150, 30, 12, { seed: 4 }), 'white');
  p.poly(shapes.blob(60, 140, 20, 12, { seed: 8 }), 'lightGrey', { outline: 'black', pri: 'base', ctl: 15 });
  p.strokes([[0, 105], [319, 105], [319, 189], [0, 189]], 'black', { count: 30, seed: 9 });
  p.spray(shapes.blob(250, 150, 30, 14, { seed: 2 }), 'lightRed', { count: 10, seed: 3 });
  p.speckle([[0, 0], [319, 0], [319, 40], [0, 40]], 'white', { count: 20, seed: 1 });
  p.walkable([[0, 110], [319, 110], [319, 189], [0, 189]]);
  return p;
}

function assertDrawsAs(commands, p) {
  const r = drawPic({ isVGA: false, width: 320, height: 190, commands, palette: null });
  assert.deepEqual(r.visual, p.indices());
  assert.deepEqual(r.priority, p.pri);
  assert.deepEqual(r.control, p.ctl);
}

test('units are named and paired in one order', () => {
  assert.equal(unit('green'), 0x22);
  assert.equal(unit('lightGreen/green'), unit('green/lightGreen'));
  assert.equal(unitName(unit('Light Grey / dark_grey')), 'lightGrey/darkGrey');
  assert.throws(() => unit('orange/teal/pink'));
  assert.equal(bandOf(41), 0);
  assert.equal(bandOf(42), 1);
  assert.equal(bandOf(95), 6);
  assert.equal(bandOf(189), 14);
});

test('a painted scene compiles to commands the renderer draws identically', () => {
  const p = scene();
  const { commands, notes } = p.compile();
  assert.deepEqual(notes, []);
  assertDrawsAs(commands, p);
  const { bytes } = p.toResource();
  assertDrawsAs(readPic(bytes, sciVersion0).commands, p);
});

test('changes to an opened pic are appended to its commands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ega-art-'));
  await scene().save(join(dir, 'scene'), { number: 7, quiet: true });
  for (const f of ['scene.png', 'scene-crt.png', 'scene-screens.png', 'pic.007']) assert.ok(existsSync(join(dir, f)), f);
  const patch = parsePatchFile(new Uint8Array(readFileSync(join(dir, 'pic.007'))), ResourceType.Pic);
  const original = readPic(patch.payload, sciVersion0).commands.length;

  const q = Pic.fromFile(join(dir, 'pic.007'));
  assert.equal(q.number, 7);
  q.poly(shapes.blob(200, 160, 14, 8, { seed: 5 }), 'brown/lightGrey', { outline: 'black', pri: 'base', ctl: 15 });
  q.erase(shapes.blob(60, 140, 26, 16, { seed: 8 }));
  const { commands, notes } = q.compile();
  assert.ok(notes.every((n) => !n.includes('mended')), notes.join('; '));
  assert.ok(commands.length > original);
  assertDrawsAs(commands, q);

  // A whole-picture recolour is made in the palette, not by repainting.
  const night = Pic.fromFile(join(dir, 'pic.007'));
  night.recolour({ lightBlue: 'black/blue', 'green/lightGreen': 'black/green' });
  const result = night.compile();
  assert.ok(result.notes.some((n) => n.includes('palette entries changed')), result.notes.join('; '));
  assertDrawsAs(result.commands, night);
  assertDrawsAs(night.compile({ mode: 'retrace' }).commands, night);
});

test('helpers paint, white paint is not blank, and walkable keeps earlier patches', async () => {
  const p = new Pic();
  p.section('sky');
  p.bands(0, 0, 319, 80, ['blue', 'blue/magenta', 'lightRed'], { seed: 2 });
  p.ellipse(250, 30, 9, 7.5, 'white', { outline: 'lightGrey' });
  p.section('ground');
  p.rect(0, 80, 319, 189, 'black/blue');
  p.glitter(250, 82, 120, ['white', 'yellow'], { seed: 3 });
  const pool = shapes.blob(90, 150, 50, 16, { seed: 4 });
  p.poly(pool, 'lightRed/yellow');
  p.rim(pool, 'red', { width: 3 });
  p.side(pool, 'yellow', { from: 'left', share: 0.3 });
  p.poly(shapes.cone(200, 160, 120, 8, { seed: 3 }), 'brown', { pri: 'base' });
  p.poly(shapes.shear(shapes.arch(260, 280, 170, 150, 140, { pointed: true }), 170, 0.2), 'lightGrey', { outline: 'black' });
  p.withinUnits('black/blue', () => p.mist(160, 130, 100, 8, 'white', { seed: 5 }));
  p.block([[190, 156], [210, 156], [210, 161], [190, 161]]);
  p.control([[0, 180], [40, 180], [40, 189], [0, 189]], 'green');
  p.walkable([[0, 100], [319, 100], [319, 189], [0, 189]]);
  assert.equal(p.ctl[158 * 320 + 200], 15);   // the block survived walkable
  assert.equal(p.ctl[185 * 320 + 20], 2);     // so did the trigger colour
  assert.equal(p.ctl[120 * 320 + 100], 0);    // walkable ground is free
  assert.equal(p.ctl[40 * 320 + 100], 15);    // the sky is blocked
  const dir = mkdtempSync(join(tmpdir(), 'ega-art-'));
  const report = await p.save(join(dir, 'helpers'), { quiet: true });
  assert.ok(!report.text.includes('never been painted'), report.text);
  assert.ok(!report.text.includes('mended'), report.text);
  assert.equal(report.sections.length, 2);
  assert.ok(report.sections.every(([, bytes]) => bytes > 0));
});

test('the tracer keeps a fill from leaking through white', () => {
  const W = 320, H = 190;
  const target = new Uint8Array(W * H).fill(0xff);
  for (let y = 20; y < 60; y++) for (let x = 20; x < 90; x++) target[y * W + x] = unit('yellow/white');
  for (let y = 30; y < 50; y++) for (let x = 90; x < 140; x++) target[y * W + x] = unit('lightGrey/white');
  const steps = traceScreen(target, W, H, { blank: 0xff, open: (u, x, y) => ((x ^ y) & 1 ? u >> 4 : u & 15) === 15 });
  assert.ok(steps.length >= 2);
  const p = new Pic();
  p.vis.set(target);
  p._initial = { vis: p.vis.slice(), pri: p.pri.slice(), ctl: p.ctl.slice() };
  const { commands, notes } = p.compile();
  assert.deepEqual(notes, []);
  assertDrawsAs(commands, p);
  assert.equal(linePixels(0, 0, 5, 2).length, 12);
});

test('the example scenes run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ega-art-examples-'));
  for (const name of ['forest-glade', 'cottage-interior', 'castle-gate-night']) {
    const out = execFileSync('node', [join(skill, 'examples', `${name}.mjs`), join(dir, name)], { encoding: 'utf8' });
    assert.match(out, /^pic \d+: \d+ commands/);
    assert.ok(!out.includes('mended'), out);
    assert.ok(existsSync(join(dir, `${name}-crt.png`)));
  }
});
