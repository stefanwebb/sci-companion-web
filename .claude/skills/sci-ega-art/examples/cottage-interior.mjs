// The inside of a cottage, painterly (Hero's Quest, Conquests of Camelot): a one-point room seen square on,
// cut away and floating on black. An original scene.
//   node cottage-interior.mjs [OUT_PREFIX]          (default: out/cottage-interior)
//
// A worked example of an interior: the room's five surfaces come from the back wall's rectangle and the
// vanishing point, everything on the floor is placed by the row it stands on, and the walkable floor is kept plain.

import { Pic, Stage, shapes, rng } from '../scripts/egakit.mjs';

const p = new Pic();
// Indoors the eye-level row is lower in the picture (60-100) and the hero is larger.
const stage = new Stage({ horizon: 78, hero: 44, feet: 160 });
const r = rng(3);

// ---- plan ------------------------------------------------------------------------------------------
const back = { left: 78, right: 242, top: 30, bottom: 112 };        // the back wall; `bottom` is where it meets the floor
const room = stage.room(back);
const frame = [[14, 8], [305, 8], [305, 180], [14, 180]];             // the cut-away opening; outside it is black

p.rect(0, 0, 319, 189, 'black');
p.within(shapes.wobble(frame, { amp: 2, step: 14, seed: 5 }), () => {
  // ---- the five surfaces --------------------------------------------------------------------------
  p.poly(room.ceiling, 'black/brown');
  p.poly(room.left, 'brown/darkGrey');
  p.poly(room.right, 'brown/darkGrey');
  p.poly(room.floor, 'brown/lightGrey');
  p.poly(room.back, 'brown/lightGrey');

  // Floor boards run towards the vanishing point; their ends are level lines, closer together further back.
  // (A line in one of a pair's own colours half vanishes on that pair, so the joints are a third colour.)
  for (let x = -260; x <= 580; x += 34) p.line([[x, 189], stage.extend([x, 189], { row: back.bottom })], 'darkGrey');
  for (const row of stage.rows(184, back.bottom + 3, 0.55)) {
    for (let x = 20 + r.int(0, 30); x < 300; x += r.int(50, 90)) p.line([[x, row], [x + r.int(8, 16), row]], 'darkGrey');
  }
  // Ceiling beams, also receding.
  for (const x of [back.left + 30, 160, back.right - 30]) {
    const far = [x, back.top], near = stage.extend(far, { row: 0 });
    p.poly([[far[0] - 3, far[1]], [far[0] + 3, far[1]], [near[0] + 9, near[1]], [near[0] - 9, near[1]]], 'black/brown');
  }
  // Side walls: plank joints that converge, a shelf on the left, a door on the right.
  for (const side of [room.left, room.right]) p.within(side, () => {
    for (const y of [44, 60, 92]) {
      const x = side === room.left ? back.left : back.right;
      p.line([[x, y], stage.extend([x, y], { col: side === room.left ? 0 : 319 })], 'black');
    }
  });
  const shelfFar = [back.left, 62], shelfNear = stage.extend(shelfFar, { col: 24 });
  p.poly([shelfFar, shelfNear, [shelfNear[0], shelfNear[1] + 4], [shelfFar[0], shelfFar[1] + 2]], 'brown', { outline: 'black' });
  for (const t of [0.25, 0.5, 0.72]) {                                   // jars on the shelf: taller as they come nearer
    const [x, y] = [shelfFar[0] + (shelfNear[0] - shelfFar[0]) * t, shelfFar[1] + (shelfNear[1] - shelfFar[1]) * t];
    const h = 6 + t * 8;
    p.rect(x - 3, y - h, x + 2, y - 1, r.pick(['red', 'cyan', 'lightGrey']), { outline: 'black' });
  }
  const doorFar = stage.extend([back.right, back.bottom], { col: 262 }), doorNear = stage.extend([back.right, back.bottom], { col: 292 });
  const doorTopFar = stage.extend([back.right, 44], { col: 262 }), doorTopNear = stage.extend([back.right, 44], { col: 292 });
  p.poly([doorTopFar, doorTopNear, doorNear, doorFar], 'brown', { outline: 'black' });
  p.dots([[286, (doorTopNear[1] + doorNear[1]) / 2]], 'yellow');

  // ---- the back wall: the room's features go here -----------------------------------------------------
  const wall = room.back;
  p.within(wall, () => p.hatch(wall, 'darkGrey', { spacing: 9, jitter: 0.3, seed: 2 }));             // courses of planks
  p.line([[back.left, back.top], [back.left, back.bottom]], 'black');
  p.line([[back.right, back.top], [back.right, back.bottom]], 'black');
  p.line([[back.left, back.bottom], [back.right, back.bottom]], 'black');
  // A window with the evening outside: the cool accent in a warm room.
  p.rect(176, 48, 214, 78, 'blue/magenta', { outline: 'black' });
  p.poly([[176, 78], [176, 68], [186, 64], [198, 70], [214, 62], [214, 78]], 'black/blue');
  p.dots([[183, 53], [196, 51], [207, 57], [190, 59]], 'white');
  p.line([[195, 48], [195, 78]], 'brown'); p.line([[176, 62], [214, 62]], 'brown');
  p.rect(172, 79, 218, 81, 'lightGrey', { outline: 'black' });
  // A stone hearth with a fire: the warm accent.
  const hearth = [[96, 112], [96, 62], [104, 54], [142, 54], [150, 62], [150, 112]];
  p.poly(hearth, 'lightGrey/darkGrey', { outline: 'black' });
  p.within(hearth, () => {
    p.hatch(hearth, 'darkGrey', { spacing: 8, seed: 4 });
    p.hatch(hearth, 'darkGrey', { dx: 0, dy: 1, spacing: 13, jitter: 0.8, dash: [7, 9], seed: 5 });
  });
  p.poly([[106, 112], [106, 80], [112, 72], [134, 72], [140, 80], [140, 112]], 'black', { outline: 'black' });
  p.poly(shapes.blob(123, 103, 11, 8, { lumps: 5, rough: 0.5, seed: 9 }), 'red');
  p.poly(shapes.blob(123, 105, 7, 6, { lumps: 5, rough: 0.5, seed: 4 }), 'lightRed/yellow');
  p.poly(shapes.blob(123, 107, 3, 3, { lumps: 4, seed: 2 }), 'yellow');
  p.rect(110, 109, 136, 111, 'brown', { outline: 'black' });
  p.rect(92, 50, 154, 54, 'brown', { outline: 'black' });                                             // mantel
  // Glow of the fire on the floor in front of it.
  p.poly(shapes.blob(124, 119, 26, 5, { lumps: 6, seed: 8 }), 'brown/yellow');
});

// ---- things standing on the floor: each with the priority of the row it stands on --------------------
// Furniture is boxes in the room's perspective: stage.box gives the faces from the front's columns, the row it
// stands on, and its depth and height in person-heights.
function box(x0, x1, row, depth, height, top, side, front) {
  const b = stage.box({ x0, x1, row, depth, height });
  const pri = { base: row };
  p.poly(b.shadow, 'black/brown');
  p.poly(b.top, top, { pri, outline: 'black' });
  if (b.side) p.poly(b.side, side, { pri, outline: 'black' });
  p.poly(b.front, front, { pri, outline: 'black' });
  p.block([[x0 - 2, row - 6], [x1 + 2, row - 6], [x1 + 2, row + 2], [x0 - 2, row + 2]]);     // its footprint on the floor
  return { top: b.topRow, x0, x1 };
}
const table = box(40, 100, 150, 0.9, 0.5, 'brown/yellow', 'black/brown', 'brown');
p.poly(shapes.ellipse(62, table.top - 5, 6, 3), 'lightGrey', { outline: 'black', pri: { base: 150 } });       // a bowl
p.rect(82, table.top - 14, 84, table.top - 5, 'white', { outline: 'black', pri: { base: 150 } });             // a candle
p.dots([[83, table.top - 16], [83, table.top - 17]], 'yellow', { pri: { base: 150 } });
const chest = box(212, 262, 142, 0.6, 0.42, 'brown', 'black/brown', 'red/brown');
p.line([[212, chest.top + 6], [262, chest.top + 6]], 'black', { pri: { base: 142 } });
p.rect(234, chest.top + 4, 240, chest.top + 10, 'yellow', { outline: 'black', pri: { base: 142 } });
// A rug in the middle of the floor: flat, so no priority, and the player walks over it.
const rug = [stage.ground(-1.4, stage.z(170)), stage.ground(1.3, stage.z(170)), stage.ground(1.3, stage.z(130)), stage.ground(-1.4, stage.z(130))];
p.poly(rug, 'red', { outline: 'black' });
p.within(rug, () => p.poly(shapes.scale(rug, 0.8, 0.7, 160, 148), 'red/brown', { outline: 'yellow' }));

// ---- control: the floor inside the opening is walkable (the furniture keeps the footprints it was given);
// the floor in front of the door is green for the room's script to test.
p.walkable([[30, 182], [back.left + 4, back.bottom + 4], [back.right - 4, back.bottom + 4], [292, 182]]);
p.control([[250, 118], [262, 118], [284, 150], [268, 150]], 'green');

await p.save(process.argv[2] ?? 'out/cottage-interior', { number: 2, style: 'painterly' });
