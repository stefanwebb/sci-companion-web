import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vendorDir, loadTemplateGame } from './helpers.js';
import { ResourceType } from '../src/lib/core/resource-types.js';
import { sciVersion0, sciVersion1_Early, sciVersion1_1 } from '../src/lib/core/version.js';
import { EGA_COLORS } from '../src/lib/core/ega.js';
import { createPalette } from '../src/lib/resources/palette.js';
import { readPic, writePic, createPic, createDefaultPic, DEFAULT_PRIORITY_BARS, DEFAULT_EGA_PALETTE } from '../src/lib/resources/pic.js';
import { drawPic, PicRenderer, PicScreenFlags, getVisualColors } from '../src/lib/resources/pic-render.js';
import * as ops from '../src/lib/resources/pic-ops.js';

const sampleCave = () => readPic(new Uint8Array(readFileSync(join(vendorDir, 'Samples', 'SCI0', 'pics', 'Cave.bin'))).subarray(2), sciVersion0);
const count = (buffer, value) => buffer.reduce((n, v) => n + (v === value ? 1 : 0), 0);

test('constructors build the documented command shapes', () => {
  assert.deepEqual(ops.createLine(1, 2, 3, 4), { type: 'line', xFrom: 1, yFrom: 2, xTo: 3, yTo: 4 });
  assert.deepEqual(ops.createPattern(5, 6, 3, 17, true, false), { type: 'pattern', x: 5, y: 6, size: 3, patternNR: 17, usePattern: true, rectangle: false });
  assert.deepEqual(ops.createPattern(5, 6), { type: 'pattern', x: 5, y: 6, size: 0, patternNR: 0, usePattern: false, rectangle: false });
  assert.deepEqual(ops.createFill(7, 8), { type: 'fill', x: 7, y: 8 });
  assert.deepEqual(ops.createSetVisual(0, 12), { type: 'setVisual', palette: 0, index: 12 });
  assert.deepEqual(ops.createSetVisualVGA(200), { type: 'setVisual', color: 200 });
  assert.deepEqual(ops.createSetPriority(14), { type: 'setPriority', value: 14 });
  assert.deepEqual(ops.createSetControl(3), { type: 'setControl', value: 3 });
  assert.deepEqual(ops.createDisableVisual(), { type: 'disableVisual' });
  assert.deepEqual(ops.createDisablePriority(), { type: 'disablePriority' });
  assert.deepEqual(ops.createDisableControl(), { type: 'disableControl' });
  assert.deepEqual(ops.createSetPalette(2), { type: 'setPalette', palette: 2, colors: Uint8Array.from(DEFAULT_EGA_PALETTE) });
  assert.deepEqual(ops.createSetPaletteEntry(1, 39, 0x4c), { type: 'setPaletteEntry', palette: 1, index: 39, color: 0x4c });
  assert.deepEqual(ops.createSetPriorityBars(), { type: 'setPriorityBars', bars: [...DEFAULT_PRIORITY_BARS] });
  assert.deepEqual(ops.createCircle(1, 2, 30, 40), { type: 'circle', xFrom: 1, yFrom: 2, xTo: 30, yTo: 40 });
  const pixels = new Uint8Array(6);
  assert.deepEqual(ops.createDrawBitmap({ width: 3, height: 2, pixels, transparentColor: 7 }, 10, 20), { type: 'drawBitmap', x: 10, y: 20, width: 3, height: 2, transparentColor: 7, pixels });
  assert.equal(ops.makeEgaColor(1, 14), 0x1e);
  assert.equal(ops.makeEgaColor(9), 0x99);
  assert.equal(ops.egaColor1(0x1e), 1);
  assert.equal(ops.egaColor2(0x1e), 14);

  // Every constructor's output can be saved and loaded.
  const pic = createPic(sciVersion0);
  pic.commands = [ops.createSetPalette(0), ops.createSetPaletteEntry(0, 1, 0x12), ops.createSetVisual(0, 1), ops.createSetPriority(3), ops.createSetControl(4),
    ops.createLine(1, 2, 3, 4), ops.createPattern(50, 60, 3, 17, true, false), ops.createFill(100, 100),
    ops.createDisableVisual(), ops.createDisablePriority(), ops.createDisableControl()];
  assert.deepEqual(readPic(writePic(pic, sciVersion0), sciVersion0).commands, pic.commands);
});

test('descriptions match the original command list', () => {
  const d = ops.describeCommand;
  assert.equal(d(ops.createLine(10, 20, 30, 40)), 'Line: 10x20 - 30x40');
  assert.equal(d(ops.createPattern(5, 6, 3, 10, true, false)), 'Pen: 5x6 Pat-C(3-0a)');
  assert.equal(d(ops.createPattern(5, 6, 7, 10, false, true)), 'Pen: 5x6 Sld-R(7)');
  assert.equal(d(ops.createFill(100, 50)), 'Fill: 100x50');
  assert.equal(d(ops.createSetVisual(0, 12)), 'Set Visual: 0,12');
  assert.equal(d(ops.createSetVisualVGA(200)), 'Set Visual: 200');
  assert.equal(d(ops.createSetPriority(14)), 'Set Priority: 14');
  assert.equal(d(ops.createSetControl(3)), 'Set Control: 3');
  assert.equal(d(ops.createDisableVisual()), 'Disable Visual');
  assert.equal(d(ops.createDisablePriority()), 'Disable Priority');
  assert.equal(d(ops.createDisableControl()), 'Disable Control');
  assert.equal(d(ops.createSetPalette(2)), 'Set palette: 2');
  assert.equal(d(ops.createSetPaletteEntry(1, 39, 0)), 'Set palette entry: 1,39');
  assert.equal(d(ops.createSetPriorityBars()), 'Set priority bars');
  assert.equal(d(ops.createDrawBitmap({ width: 320, height: 190, pixels: new Uint8Array(1), transparentColor: 255 })), 'Image (320x190),T:255');
  assert.equal(d(ops.createCircle(1, 2, 3, 4)), 'Circle: 1x2 - 3x4');
  assert.deepEqual(ops.getCommandColor(ops.createLine(0, 0, 1, 1)), [0, 180, 0]);
  assert.deepEqual(ops.getCommandColor(ops.createFill(0, 0)), [180, 0, 180]);
  assert.deepEqual(ops.getCommandColor(ops.createSetVisual(0, 0)), [0, 0, 180]);
  assert.deepEqual(ops.getCommandColor(ops.createDisableControl()), [128, 128, 128]);
  assert.deepEqual(ops.getCommandColor(ops.createSetPalette(0)), [180, 0, 0]);
  assert.deepEqual(ops.getCommandColor(ops.createPattern(0, 0)), [0, 0, 0]);
  assert.equal(ops.CONTROL_COLOR_NAMES[15], 'ctlWHITE');
  // Every command of a real pic has a description.
  for (const c of sampleCave().commands) assert.match(ops.describeCommand(c), /^[A-Z][a-z]+/);
});

test('draw commands versus state changes', () => {
  assert.ok(ops.isDrawCommand(ops.createLine(0, 0, 1, 1)));
  assert.ok(ops.isDrawCommand(ops.createPattern(0, 0)));
  assert.ok(ops.isDrawCommand(ops.createFill(0, 0)));
  assert.ok(ops.isDrawCommand(ops.createCircle(0, 0, 1, 1)));
  for (const c of [ops.createSetVisual(0, 0), ops.createSetPriority(1), ops.createDisableControl(), ops.createSetPalette(0), ops.createSetPriorityBars()]) {
    assert.ok(!ops.isDrawCommand(c));
    assert.ok(ops.isStateCommand(c));
  }
  const bitmap = ops.createDrawBitmap({ width: 1, height: 1, pixels: new Uint8Array(1) });
  assert.ok(!ops.isDrawCommand(bitmap) && !ops.isStateCommand(bitmap));
  assert.ok(ops.containsDrawCommands([ops.createSetVisual(0, 0), ops.createFill(1, 1)]));
  assert.ok(!ops.containsDrawCommands([ops.createSetVisual(0, 0), bitmap]));
});

test('commands allowed per version', () => {
  const pen = ops.createPattern(1, 1);
  assert.ok(ops.isCommandAllowed(pen, sciVersion0));
  assert.ok(ops.isCommandAllowed(pen, sciVersion1_Early));
  assert.ok(!ops.isCommandAllowed(pen, sciVersion1_1));
  assert.ok(ops.isCommandAllowed(ops.createSetPalette(0), sciVersion0));
  assert.ok(!ops.isCommandAllowed(ops.createSetPalette(0), sciVersion1_1));
  assert.ok(!ops.isCommandAllowed(ops.createSetPaletteEntry(0, 0, 0), sciVersion1_Early));
  assert.ok(!ops.isCommandAllowed(ops.createSetVisualVGA(3), sciVersion0));
  assert.ok(!ops.isCommandAllowed(ops.createSetVisual(0, 3), sciVersion1_1));
  assert.ok(ops.isCommandAllowed(ops.createSetPriorityBars(), sciVersion1_1));
  assert.ok(!ops.isCommandAllowed(ops.createSetPriorityBars(), sciVersion0));
  const mixed = [pen, ops.createLine(0, 0, 1, 1), ops.createSetPalette(1), ops.createSetVisualVGA(5)];
  assert.deepEqual(ops.filterCommandsForVersion(mixed, sciVersion1_1).map((c) => c.type), ['line', 'setVisual']);
});

test('insertCommands: plain inserts and the toggle rule', () => {
  const a = ops.createLine(0, 0, 1, 1), b = ops.createFill(5, 5), c = ops.createLine(9, 9, 8, 8);
  let r = ops.insertCommands([a, b], 1, [c]);
  assert.deepEqual(r.commands, [a, c, b]);
  assert.equal(r.delta, 1);
  assert.equal(r.commands[0], a, 'untouched commands are the same objects');
  r = ops.insertCommands([a, b], -1, [c, c]);
  assert.deepEqual(r.commands, [a, b, c, c]);
  assert.equal(r.delta, 2);
  r = ops.insertCommands([a], 0, c);
  assert.deepEqual(r.commands, [c, a]);

  // Disabling right after the matching set removes the set instead.
  const set = ops.createSetPriority(4);
  r = ops.insertCommands([a, set, b], 2, [ops.createDisablePriority()]);
  assert.deepEqual(r.commands, [a, b]);
  assert.equal(r.delta, -1);
  // Setting right after the matching disable replaces the disable.
  r = ops.insertCommands([a, ops.createDisableVisual(), b], 2, [ops.createSetVisual(0, 3)]);
  assert.deepEqual(r.commands, [a, ops.createSetVisual(0, 3), b]);
  assert.equal(r.delta, 0);
  // No special case for unrelated toggles, or when several commands are inserted.
  r = ops.insertCommands([a, set], 2, [ops.createDisableControl()]);
  assert.equal(r.commands.length, 3);
  r = ops.insertCommands([a, set], 2, [ops.createDisablePriority(), b]);
  assert.equal(r.commands.length, 4);
  // A set after a set is just inserted.
  r = ops.insertCommands([a, set], 2, [ops.createSetPriority(5)]);
  assert.deepEqual(r.commands.map((x) => x.type), ['line', 'setPriority', 'setPriority']);
});

test('remove / replace commands', () => {
  const cmds = [0, 1, 2, 3, 4].map((i) => ops.createFill(i, i));
  assert.deepEqual(ops.removeCommands(cmds, 1, 2).map((c) => c.x), [0, 3, 4]);
  assert.deepEqual(ops.removeCommands(cmds, 4).map((c) => c.x), [0, 1, 2, 3]);
  assert.deepEqual(ops.removeCommands(cmds, 9).map((c) => c.x), [0, 1, 2, 3, 4]);
  assert.deepEqual(ops.removeCommandRange(cmds, 1, 3).map((c) => c.x), [0, 4]);
  assert.deepEqual(ops.removeCommandRange(cmds, 2, -1).map((c) => c.x), [0, 1]);
  assert.deepEqual(ops.removeCommandRange(cmds, -1, -1).map((c) => c.x), [0, 1, 2, 3]);
  assert.deepEqual(ops.replaceCommands(cmds, 1, 3, [ops.createFill(9, 9)]).map((c) => c.x), [0, 9, 4]);
  assert.equal(cmds.length, 5, 'the input is not modified');
  assert.equal(ops.positionAfterRemove(10, 2, 4), 7);
  assert.equal(ops.positionAfterRemove(3, 2, 4), 2);
  assert.equal(ops.positionAfterRemove(1, 2, 4), 1);
  const pic = createPic(sciVersion0);
  const edited = ops.withCommands(pic, cmds);
  assert.equal(edited.commands, cmds);
  assert.equal(pic.commands.length, 0);
});

test('edits made with the helpers keep PicRenderer in sync', () => {
  let pic = sampleCave();
  const renderer = new PicRenderer(pic);
  let position = pic.commands.length;
  renderer.seek(position);
  const apply = (result) => {
    pic = ops.withCommands(pic, result.commands ?? result);
    renderer.setPic(pic);
    const expected = drawPic(pic, { upTo: Math.min(position, pic.commands.length) });
    const actual = renderer.seek(Math.min(position, pic.commands.length));
    assert.deepEqual(actual.visual, expected.visual);
    assert.deepEqual(actual.priority, expected.priority);
    assert.deepEqual(actual.control, expected.control);
  };
  position = 200;
  let r = ops.insertCommands(pic.commands, position, [ops.createSetVisual(0, 9), ops.createLine(0, 0, 319, 189)]);
  position += r.delta;
  apply(r);
  apply(ops.removeCommandRange(pic.commands, 100, 120));
  position = ops.positionAfterRemove(position, 100, 120);
  apply(ops.replaceCommands(pic.commands, 50, 1, [ops.createFill(3, 3)]));
  position = pic.commands.length;
  apply(ops.removeCommands(pic.commands, pic.commands.length - 1));
});

test('bounds and adjusting pasted commands', () => {
  const cmds = [ops.createSetVisual(0, 1), ops.createLine(10, 20, 30, 40), ops.createFill(50, 25), ops.createPattern(5, 60), ops.createCircle(12, 22, 28, 38)];
  const bounds = ops.getCommandsBounds(cmds);
  assert.deepEqual(bounds, { left: 5, top: 20, right: 51, bottom: 61 });
  assert.ok(ops.ptInRect(bounds, 5, 20));
  assert.ok(!ops.ptInRect(bounds, 51, 20));
  // Moving
  const moved = ops.offsetCommands(cmds, 100, 50);
  assert.deepEqual(moved[0], cmds[0]);
  assert.deepEqual(moved[1], ops.createLine(110, 70, 130, 90));
  assert.deepEqual(moved[2], ops.createFill(150, 75));
  assert.deepEqual(ops.getCommandsBounds(moved), { left: 105, top: 70, right: 151, bottom: 111 });
  // Off-screen commands are dropped, state commands kept.
  const off = ops.offsetCommands(cmds, 280, 0);
  assert.deepEqual(off.map((c) => c.type), ['setVisual', 'line', 'pattern', 'circle']);
  assert.deepEqual(ops.offsetCommands(cmds, 300, 0).map((c) => c.type), ['setVisual', 'pattern']);
  // Flipping within the bounds
  const flipped = ops.adjustCommands(cmds, { bounds, newBounds: bounds, hFlip: true });
  assert.deepEqual(flipped[1], ops.createLine(46, 20, 26, 40));
  assert.deepEqual(flipped[2], ops.createFill(6, 25));
  const vflipped = ops.adjustCommands(cmds, { bounds, newBounds: bounds, vFlip: true });
  assert.deepEqual(vflipped[2], ops.createFill(50, 56));
  // Stretching to twice the size
  const stretched = ops.adjustCommands(cmds, { bounds, newBounds: { left: 5, top: 20, right: 5 + 92, bottom: 20 + 82 } });
  assert.deepEqual(stretched[1], ops.createLine(15, 20, 55, 60));
  // Rotating a horizontal line by 90 degrees makes it (nearly) vertical.
  const h = [ops.createLine(100, 100, 140, 100)];
  const hb = ops.getCommandsBounds(h);
  const rotated = ops.adjustCommands(h, { bounds: hb, newBounds: hb, angle: 90 })[0];
  assert.ok(Math.abs(rotated.xFrom - rotated.xTo) <= 1);
  assert.ok(Math.abs(Math.abs(rotated.yFrom - rotated.yTo) - 40) <= 1);
  assert.equal(ops.adjustCommand(ops.createFill(0, 0), { bounds: hb, newBounds: { left: -500, top: 0, right: -460, bottom: 1 } }), null);
});

test('command points: enumeration, hit testing, moving, deleting', () => {
  const cmds = [
    ops.createSetVisual(0, 1),
    ops.createLine(10, 10, 50, 10), // 1
    ops.createLine(50, 10, 50, 50), // 2 (joined to 1)
    ops.createLine(100, 100, 120, 120), // 3 (separate)
    ops.createFill(30, 30), // 4
    ops.createDisableVisual(), ops.createSetControl(2),
    ops.createLine(0, 150, 319, 150), // 7: control only
    ops.createCircle(200, 20, 240, 60), // 8
    ops.createPattern(70, 70, 2, 0, false, false), // 9
  ];
  const linePoints = ops.getCommandPoints(cmds, 'line');
  assert.deepEqual(linePoints.slice(0, 4), [
    { index: 1, x: 10, y: 10, first: false }, { index: 2, x: 50, y: 10, first: true },
    { index: 2, x: 50, y: 10, first: false }, { index: 3, x: 50, y: 50, first: true },
  ]);
  assert.equal(linePoints.length, 8);
  // Only the commands drawn on the screen being edited are offered.
  assert.equal(ops.getCommandPoints(cmds, 'line', { screens: PicScreenFlags.Visual }).length, 6);
  assert.deepEqual(ops.getCommandPoints(cmds, 'line', { screens: PicScreenFlags.Control }).map((p) => p.index), [7, 8]);
  assert.equal(ops.getCommandPoints(cmds, 'line', { upTo: 3 }).length, 4);
  assert.deepEqual(ops.getCommandPoints(cmds, 'fill'), [{ index: 4, x: 30, y: 30, first: false }]);
  assert.deepEqual(ops.getCommandPoints(cmds, 'circle'), [{ index: 8, x: 200, y: 20, first: true }, { index: 8, x: 240, y: 60, first: false }]);
  assert.deepEqual(ops.getCommandPoints(cmds, 'pattern'), [{ index: 9, x: 70, y: 70, first: false }]);

  // Hit testing: within 4 pixels.
  assert.equal(ops.hitTestCommandPoints(cmds, 'line', 60, 60), null);
  const hit = ops.hitTestCommandPoints(cmds, 'line', 51, 12);
  assert.equal(hit.x, 50);
  assert.equal(hit.y, 10);
  assert.equal(hit.distanceSq, 5);
  assert.equal(ops.hitTestCommandPoints(cmds, 'line', 60, 60, { maxDistanceSq: ops.LIGHT_UP_DISTANCE_SQ }).y, 50);

  // Moving the shared corner moves both lines.
  let m = ops.beginModify(cmds, 'line', hit.index, hit.first);
  assert.deepEqual(ops.getModifiedPoint(cmds, m), { x: 50, y: 10 });
  let moved = ops.moveModifiedPoint(cmds, m, 5, -3);
  assert.deepEqual(moved[1], ops.createLine(10, 10, 55, 7));
  assert.deepEqual(moved[2], ops.createLine(55, 7, 50, 50));
  assert.equal(moved[3], cmds[3]);
  assert.deepEqual(cmds[1], ops.createLine(10, 10, 50, 10), 'input untouched');
  // The difference is always relative to where the drag started, and coordinates don't go negative.
  moved = ops.moveModifiedPoint(moved, m, -100, -100);
  assert.deepEqual(moved[1], ops.createLine(10, 10, 0, 0));
  // The same corner found through its other identity.
  m = ops.beginModify(cmds, 'line', 2, false);
  moved = ops.moveModifiedPoint(cmds, m, 1, 1);
  assert.deepEqual([moved[1].xTo, moved[1].yTo, moved[2].xFrom, moved[2].yFrom], [51, 11, 51, 11]);
  // A free end moves alone.
  m = ops.beginModify(cmds, 'line', 1, false);
  moved = ops.moveModifiedPoint(cmds, m, 2, 2);
  assert.deepEqual(moved[1], ops.createLine(12, 12, 50, 10));
  m = ops.beginModify(cmds, 'line', 4, true); // end of line 3
  assert.deepEqual(ops.getModifiedPoint(cmds, m), { x: 120, y: 120 });
  moved = ops.moveModifiedPoint(cmds, m, 1, 0);
  assert.deepEqual(moved[3], ops.createLine(100, 100, 121, 120));
  assert.equal(moved[4], cmds[4]);

  // Deleting the shared corner joins the two lines; cutting removes both.
  m = ops.beginModify(cmds, 'line', 2, true);
  let after = ops.deleteModifiedPoint(cmds, m);
  assert.equal(after.length, cmds.length - 1);
  assert.deepEqual(after[1], ops.createLine(10, 10, 50, 50));
  after = ops.cutModifiedLine(cmds, m);
  assert.equal(after.length, cmds.length - 2);
  assert.deepEqual(after[1], cmds[3]);
  // Deleting a free end removes that line.
  m = ops.beginModify(cmds, 'line', 4, true);
  after = ops.deleteModifiedPoint(cmds, m);
  assert.deepEqual(after.map((c) => c.type), ['setVisual', 'line', 'line', 'fill', 'disableVisual', 'setControl', 'line', 'circle', 'pattern']);

  // Fills, pens and circles.
  m = ops.beginModify(cmds, 'fill', 4, false);
  assert.deepEqual(ops.moveModifiedPoint(cmds, m, 3, 4)[4], ops.createFill(33, 34));
  assert.equal(ops.deleteModifiedPoint(cmds, m).length, cmds.length - 1);
  m = ops.beginModify(cmds, 'pattern', 9, false);
  assert.deepEqual(ops.moveModifiedPoint(cmds, m, -1, 1)[9], ops.createPattern(69, 71, 2, 0, false, false));
  m = ops.beginModify(cmds, 'circle', 8, false);
  assert.deepEqual(ops.getModifiedPoint(cmds, m), { x: 240, y: 60 });
  assert.deepEqual(ops.moveModifiedPoint(cmds, m, 10, 10)[8], ops.createCircle(200, 20, 250, 70));
  m = ops.beginModify(cmds, 'circle', 8, true);
  assert.deepEqual(ops.moveModifiedPoint(cmds, m, 10, 10)[8], ops.createCircle(210, 30, 240, 60));
});

test('pen styles', () => {
  for (let i = 0; i < 32; i++) assert.equal(ops.indexFromPenStyle(ops.penStyleFromIndex(i)), i);
  assert.deepEqual(ops.penStyleFromIndex(0), { size: 0, usePattern: false, rectangle: false, patternNR: 0 });
  assert.deepEqual(ops.penStyleFromIndex(13), { size: 5, usePattern: true, rectangle: false, patternNR: 0 });
  assert.deepEqual(ops.penStyleFromIndex(31), { size: 7, usePattern: true, rectangle: true, patternNR: 0 });
  const square = ops.getPenBitmap(2, 0, false, true);
  assert.equal(square.width, 6);
  assert.equal(square.height, 5);
  assert.ok(square.pixels.every((v) => v === 1));
  const round = ops.getPenBitmap(2, 0, false, false);
  const rows = [];
  for (let y = 0; y < 5; y++) rows.push([...round.pixels.subarray(y * 6, y * 6 + 6)].join(''));
  assert.deepEqual(rows, ['011100', '111110', '111110', '111110', '011100']);
  const spray = ops.getPenBitmap(7, 5, true, false);
  const on = count(spray.pixels, 1);
  assert.ok(on > 10 && on < count(ops.getPenBitmap(7, 0, false, false).pixels, 1));
  assert.deepEqual([...ops.getPenBitmap(0, 0, false, false).pixels], [1, 0]);
});

test('priority bars', () => {
  let pic = createDefaultPic(sciVersion1_1);
  assert.deepEqual(ops.getPriorityBars(pic), [...DEFAULT_PRIORITY_BARS]);
  const before = pic;
  pic = ops.setPriorityBar(pic, 3, 80);
  assert.equal(ops.getPriorityBars(pic)[3], 80);
  assert.deepEqual(ops.getPriorityBars(before), [...DEFAULT_PRIORITY_BARS], 'the original pic is untouched');
  // A bar can't cross its neighbours...
  pic = ops.setPriorityBar(pic, 3, 500);
  assert.equal(ops.getPriorityBars(pic)[3], DEFAULT_PRIORITY_BARS[4]);
  pic = ops.setPriorityBar(pic, 3, 0);
  assert.equal(ops.getPriorityBars(pic)[3], DEFAULT_PRIORITY_BARS[2]);
  // ... and the last one stays on the picture.
  pic = ops.setPriorityBar(pic, 13, 500);
  assert.equal(ops.getPriorityBars(pic)[13], 189);
  assert.equal(drawPic(pic).state.priorityLines[13], 189);

  // A pic without the command gets one, at the start.
  let ega = createDefaultPic(sciVersion1_Early);
  assert.ok(!ega.commands.some((c) => c.type === 'setPriorityBars'));
  const ensured = ops.ensurePriorityBars(ega);
  assert.equal(ensured.index, 0);
  assert.equal(ensured.pic.commands[0].type, 'setPriorityBars');
  assert.equal(ops.ensurePriorityBars(ensured.pic).pic, ensured.pic);
  ega = ops.setPriorityBars(ega, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.deepEqual(ops.getPriorityBars(ega), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.deepEqual(readPic(writePic(ega, sciVersion1_Early), sciVersion1_Early).commands[0], ega.commands[0]);

  assert.equal(ops.hitTestPriorityBar(43, DEFAULT_PRIORITY_BARS), 0);
  assert.equal(ops.hitTestPriorityBar(42, DEFAULT_PRIORITY_BARS), 0);
  assert.equal(ops.hitTestPriorityBar(44, DEFAULT_PRIORITY_BARS), -1);
  assert.equal(ops.hitTestPriorityBar(180, DEFAULT_PRIORITY_BARS), 13);
});

test('EGA palette edits become palette commands', () => {
  const state = drawPic(createDefaultPic(sciVersion0)).state;
  const edited = state.palettes.slice();
  edited[5] = 0x1e; // palette 0
  edited[45] = 0x2d; // palette 1
  edited[159] = 0x3c; // palette 3
  assert.deepEqual(ops.createPaletteCommands(state.palettes, edited), [
    ops.createSetPaletteEntry(0, 5, 0x1e), ops.createSetPaletteEntry(1, 5, 0x2d), ops.createSetPaletteEntry(3, 39, 0x3c),
  ]);
  const whole = ops.createPaletteCommands(state.palettes, edited, true);
  assert.deepEqual(whole.map((c) => [c.type, c.palette]), [['setPalette', 0], ['setPalette', 1], ['setPalette', 3]]);
  assert.equal(whole[1].colors[5], 0x2d);
  assert.deepEqual(ops.createPaletteCommands(state.palettes, state.palettes.slice()), []);
  // Applied to the pic, either form produces the edited palettes.
  for (const commands of [whole, ops.createPaletteCommands(state.palettes, edited)]) {
    const pic = createDefaultPic(sciVersion0);
    pic.commands = ops.insertCommands(pic.commands, -1, commands).commands;
    assert.deepEqual(drawPic(pic).state.palettes, edited);
  }
});

test('removeSetVisual keeps only what draws on priority / control', () => {
  const cmds = [
    ops.createSetVisual(0, 3), ops.createLine(0, 0, 10, 10), ops.createFill(5, 2),
    ops.createSetPriority(4), ops.createLine(0, 50, 319, 50),
    ops.createSetVisual(0, 5), ops.createDisablePriority(), ops.createPattern(9, 9),
    ops.createSetControl(1), ops.createCircle(5, 5, 20, 20), ops.createDisableControl(), ops.createFill(100, 100),
  ];
  const out = ops.removeSetVisual(cmds);
  assert.deepEqual(out.map((c) => c.type), ['setPriority', 'line', 'disablePriority', 'setControl', 'circle', 'disableControl']);
  const before = drawPic({ ...createPic(sciVersion0), commands: cmds });
  const after = drawPic({ ...createPic(sciVersion1_Early), commands: out });
  assert.deepEqual(after.priority, before.priority);
  assert.deepEqual(after.control, before.control);
});

function testImage(width, height) {
  // Sky gradient, sun, grass, and a transparent strip at the bottom.
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let c;
      const dx = x - width * 0.25, dy = y - height * 0.3;
      if (dx * dx + dy * dy < (height * 0.15) ** 2) c = [255, 255, 80];
      else if (y < height * 0.6) c = [60, 80 + Math.trunc((y * 100) / height), 255];
      else c = [40, 150 + ((x * 7) % 60), 40];
      data.set([...c, y >= height - 4 ? 0 : 255], o);
    }
  }
  return { width, height, data };
}

function colorError(image, rgbaOut) {
  // Mean absolute channel error over the opaque pixels.
  let sum = 0, n = 0;
  for (let i = 0; i < image.width * image.height; i++) {
    if (image.data[i * 4 + 3] < 128) continue;
    for (let k = 0; k < 3; k++) sum += Math.abs(image.data[i * 4 + k] - rgbaOut[i * 4 + k]);
    n += 3;
  }
  return sum / n;
}

test('VGA: importing an image as the background', () => {
  const image = testImage(320, 190);
  // Quantise into the free entries of a palette whose first 64 colours are reserved.
  const reference = createPalette();
  for (let i = 0; i < 64; i++) reference.colors[i] = { r: i * 4, g: 0, b: 0, used: 1 };
  const { cel, palette } = ops.convertImageToVGA(image, { palette: reference });
  assert.equal(cel.width, 320);
  assert.equal(cel.height, 190);
  assert.equal(cel.transparentColor, 255);
  assert.equal(cel.pixels.length, 320 * 190);
  for (let i = 0; i < 64; i++) assert.deepEqual(palette.colors[i], { r: i * 4, g: 0, b: 0, used: 1 });
  const usedByImage = new Set(cel.pixels);
  assert.ok(usedByImage.has(255), 'transparent pixels');
  for (const v of usedByImage) {
    if (v === 255) continue;
    assert.ok(v >= 64, `image colour ${v} must not land in a reserved entry`);
    assert.equal(palette.colors[v].used, 3);
  }
  assert.ok(usedByImage.size > 20);
  assert.equal(count(cel.pixels.subarray(186 * 320), 255), 4 * 320, 'the transparent strip');

  let pic = createDefaultPic(sciVersion1_1);
  pic = ops.importBackgroundVGA(pic, image, { palette: reference });
  assert.deepEqual(pic.commands.map((c) => c.type), ['setPriorityBars', 'drawBitmap', 'disableVisual', 'disablePriority', 'disableControl']);
  assert.deepEqual(readPic(writePic(pic, sciVersion1_1), sciVersion1_1).commands, pic.commands);
  assert.equal(ops.getBackgroundBitmap(pic).width, 320);
  const back = readPic(writePic(pic, sciVersion1_1), sciVersion1_1);
  assert.deepEqual(back.commands.find((c) => c.type === 'drawBitmap').pixels, cel.pixels);
  assert.deepEqual(back.palette.colors, palette.colors);
  // What comes out looks like what went in.
  const r = drawPic(back);
  const colors = getVisualColors(back);
  const rgba = new Uint8Array(320 * 190 * 4);
  for (let i = 0; i < 320 * 190; i++) {
    const c = colors[r.visual[i]];
    rgba.set([c & 0xff, (c >> 8) & 0xff, (c >> 16) & 0xff, 255], i * 4);
  }
  const error = colorError(image, rgba);
  assert.ok(error < 4, `mean colour error ${error.toFixed(2)}`);

  // Importing again replaces the background rather than adding a second one; a taller image makes the pic taller.
  pic = ops.importBackgroundVGA(pic, testImage(320, 200));
  assert.equal(pic.commands.filter((c) => c.type === 'drawBitmap').length, 1);
  assert.equal(pic.height, 200);
  // Oversized images are cropped.
  pic = ops.importBackgroundVGA(createDefaultPic(sciVersion1_1), testImage(400, 300));
  assert.equal(ops.getBackgroundBitmap(pic).width, 320);
  assert.equal(ops.getBackgroundBitmap(pic).height, 200);

  // Matching to an existing palette leaves it alone.
  const fixed = createPalette();
  EGA_COLORS.forEach(([r2, g, b], i) => { fixed.colors[i] = { r: r2, g, b, used: 1 }; });
  const matched = ops.convertImageToVGA(image, { mode: 'match', palette: fixed });
  assert.deepEqual(matched.palette.colors, fixed.colors);
  assert.ok([...new Set(matched.cel.pixels)].every((v) => v < 16 || v === 255));
  assert.equal(matched.cel.pixels[0], 9, 'sky -> light blue');

  // SCI1: an extra image at the draw position, matched to the pic's palette.
  let vga1 = { ...createPic(sciVersion1_Early), palette: fixed, commands: [ops.createSetVisualVGA(1), ops.createLine(0, 0, 5, 5)] };
  vga1 = ops.importBackgroundVGA(vga1, testImage(40, 30), { insertAt: 1 });
  assert.deepEqual(vga1.commands.map((c) => c.type), ['setVisual', 'drawBitmap', 'line']);
  assert.deepEqual(vga1.palette, fixed);

  // Overlaying keeps the old background where the new image is transparent.
  const base = { width: 4, height: 2, transparentColor: 255, pixels: Uint8Array.from([1, 1, 1, 1, 2, 2, 2, 2]) };
  const top = { width: 2, height: 1, transparentColor: 255, pixels: Uint8Array.from([255, 9]) };
  assert.deepEqual([...ops.overlayBitmap(top, base).pixels], [1, 9, 1, 1, 2, 2, 2, 2]);

  assert.throws(() => ops.importBackgroundVGA(createDefaultPic(sciVersion0), image), /VGA/);
  assert.equal(ops.setPicSize(pic, 320, 500).height, 200);
});

test('EGA: converting an image to pic commands', () => {
  const image = testImage(120, 80);
  const commands = ops.convertImageToEGACommands(image, { maxColors: 16 });
  assert.equal(commands[0].type, 'setPalette');
  assert.equal(commands[0].palette, 0);
  assert.ok(commands.every((c) => ['setPalette', 'setVisual', 'line', 'pattern'].includes(c.type)));
  assert.ok(commands.filter((c) => c.type === 'setVisual').every((c) => c.palette === 0 && c.index < 16));
  assert.ok(commands.filter((c) => c.type === 'line').every((c) => c.yFrom === c.yTo && c.xFrom < c.xTo));

  // Drawn into a pic, the commands reproduce the (colour-reduced) image.
  const pic = createDefaultPic(sciVersion0);
  pic.commands = ops.insertCommands(pic.commands, 4, commands).commands;
  const bytes = writePic(pic, sciVersion0);
  assert.ok(bytes.length < 0xff00, `pic is ${bytes.length} bytes`);
  const r = drawPic(readPic(bytes, sciVersion0));
  const rgba = new Uint8Array(120 * 80 * 4);
  for (let y = 0; y < 80; y++) {
    for (let x = 0; x < 120; x++) rgba.set([...EGA_COLORS[r.visual[y * 320 + x]], 255], (y * 120 + x) * 4);
  }
  // Dithered output is compared after a little blur: average each 2x2 block.
  const blur = (data, w, h) => {
    const out = new Uint8Array(data.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        for (let k = 0; k < 4; k++) {
          const x1 = Math.min(w - 1, x + 1), y1 = Math.min(h - 1, y + 1);
          out[(y * w + x) * 4 + k] = (data[(y * w + x) * 4 + k] + data[(y * w + x1) * 4 + k] + data[(y1 * w + x) * 4 + k] + data[(y1 * w + x1) * 4 + k]) >> 2;
        }
      }
    }
    return out;
  };
  const blurredIn = { width: 120, height: 80, data: blur(image.data, 120, 80) };
  const error = colorError(blurredIn, blur(rgba, 120, 80));
  assert.ok(error < 40, `mean colour error ${error.toFixed(1)}`);
  // The transparent strip stays white, and nothing is drawn outside the image.
  assert.ok(r.visual.subarray(78 * 320, 78 * 320 + 120).every((v) => v === 15));
  assert.equal(r.visual[5 * 320 + 130], 15);
  // Every pixel got exactly the colour pair chosen for it: redrawing is deterministic.
  assert.deepEqual(ops.convertImageToEGACommands(image, { maxColors: 16 }), commands);

  // Solid colours only: every chosen pair is a pure colour.
  const solid = ops.convertImageToEGACommands(image, { colorSet: 'solid' });
  const used = new Set(solid.filter((c) => c.type === 'setVisual').map((c) => solid[0].colors[c.index]));
  for (const pair of used) assert.equal(pair >> 4, pair & 0xf);

  // With the pic's own palette no palette command is produced, and only its colours are used.
  const own = ops.convertImageToEGACommands(image, { picPalette: Uint8Array.from(DEFAULT_EGA_PALETTE) });
  assert.ok(own.every((c) => c.type !== 'setPalette'));
  assert.ok(own.filter((c) => c.type === 'setVisual').every((c) => c.index < 40));

  // Ignoring white: an all-white image needs no drawing at all.
  const white = { width: 50, height: 20, data: new Uint8ClampedArray(50 * 20 * 4).fill(255) };
  const ignored = ops.convertImageToEGACommands(white, { ignoreWhite: true });
  assert.ok(!ops.containsDrawCommands(ignored));
  assert.ok(ops.containsDrawCommands(ops.convertImageToEGACommands(white)));

  assert.equal(ops.getEgaColorSet('all').length, 136);
  assert.equal(ops.getEgaColorSet('solid').length, 16);
  const smooth = ops.getEgaColorSet('smooth').length;
  assert.ok(smooth > 16 && smooth < 136);
  assert.equal(ops.findClosestEgaColor(255, 255, 255, ops.getEgaColorSet()), 0xff);
  assert.equal(ops.findClosestEgaColor(0, 0, 0, ops.getEgaColorSet()), 0x00);
  assert.equal(ops.findClosestEgaColor(0xaa, 0, 0, ops.getEgaColorSet()), 0x44);
});

test('fake ego helpers', () => {
  assert.ok(ops.hitTestEgoBox(100, 100, 100, 110, 20, 30));
  assert.ok(!ops.hitTestEgoBox(100, 111, 100, 110, 20, 30));
  assert.ok(!ops.hitTestEgoBox(100, 79, 100, 110, 20, 30));
  assert.ok(!ops.hitTestEgoBox(111, 100, 100, 110, 20, 30));
  assert.ok(ops.hitTestEgoBox(0, 0, 5, 5, 20, 30));
  const cel = { width: 20, height: 30, placement: { x: 2, y: -1 }, pixels: new Uint8Array(600), transparentColor: 0 };
  assert.deepEqual(ops.getViewRect(100, 110, cel), { left: 92, top: 79, right: 112, bottom: 109 });
  assert.ok(ops.hitTestView(100, 100, 100, 110, cel));
  assert.ok(!ops.hitTestView(100, 110, 100, 110, cel));
  assert.deepEqual(ops.getViewBoundsRect(100, 110, cel), { left: 88, top: 109, right: 108, bottom: 111 });

  // Control lines: white (15) blocks by default.
  const pic = { ...createPic(sciVersion0), commands: [ops.createDisableVisual(), ops.createSetControl(15), ops.createLine(0, 100, 319, 100), ops.createSetControl(2), ops.createLine(0, 150, 319, 150)] };
  const r = drawPic(pic);
  assert.ok(ops.canBeHere(r.control, r.width, r.height, { left: 50, top: 50, right: 70, bottom: 52 }));
  assert.ok(!ops.canBeHere(r.control, r.width, r.height, { left: 50, top: 99, right: 70, bottom: 101 }));
  assert.ok(ops.canBeHere(r.control, r.width, r.height, { left: 50, top: 149, right: 70, bottom: 151 }));
  assert.ok(!ops.canBeHere(r.control, r.width, r.height, { left: 50, top: 149, right: 70, bottom: 151 }, 1 << 2));
  assert.ok(ops.canBeHere(r.control, r.width, r.height, { left: -50, top: -50, right: -40, bottom: -45 }));
});

test('editing the SCI1.1 template room end to end', () => {
  const game = loadTemplateGame('sci11');
  let pic = readPic(game.getData(ResourceType.Pic, 110), game.version);
  const n = pic.commands.length;
  // Draw a control line across the room, as the editor would.
  for (const command of [ops.createSetControl(15), ops.createLine(0, 120, 319, 120), ops.createDisableControl()]) {
    pic = ops.withCommands(pic, ops.insertCommands(pic.commands, -1, [command]).commands);
  }
  assert.equal(pic.commands.length, n + 3);
  const saved = writePic(pic, game.version);
  const reloaded = readPic(saved, game.version);
  assert.deepEqual(reloaded, pic);
  const r = drawPic(reloaded);
  assert.equal(count(r.control, 15), 320);
  game.put(ResourceType.Pic, 110, saved);
  assert.deepEqual(readPic(game.getData(ResourceType.Pic, 110), game.version), pic);
});
