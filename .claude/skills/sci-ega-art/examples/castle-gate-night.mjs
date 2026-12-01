// A castle gate across a moat at night, painterly: an original scene.
//   node castle-gate-night.mjs [OUT_PREFIX]          (default: out/castle-gate-night)
//
// A worked example of night, water, a building and something the player walks on (the bridge). Three things
// make night work: something pale behind dark linework (the glow round the moon), ground in black pairs with
// only a little of the lit unit, and a few warm lights left in their day colours.

import { Pic, Stage, shapes, rng } from '../scripts/egakit.mjs';

const p = new Pic();
// The hero is 44 rows tall and never shrinks, so everything he can reach is sized against that: the gateway is
// 52 rows tall although it stands well back. `feet` is the row he mostly walks on.
const stage = new Stage({ horizon: 58, hero: 44, feet: 160 });
const r = rng(11);
const full = (y0, y1) => [[0, y0], [319, y0], [319, y1], [0, y1]];

const WALL_FOOT = 118;       // where the castle wall meets the far bank
const MOAT = [124, 150];     // rows of the moat's far and near edges
const BRIDGE = [138, 182];   // columns of the bridge

// ---- sky -------------------------------------------------------------------------------------------
p.section('sky');
p.rect(0, 0, 319, WALL_FOOT, 'black/blue');
p.poly(shapes.blob(244, 26, 46, 20, { lumps: 9, rough: 0.3, seed: 4 }), 'blue');            // the glow round the moon
p.ellipse(244, 26, 11, 9, 'white');
p.ellipse(240, 23, 3, 2, 'lightGrey'); p.ellipse(248, 29, 2, 2, 'lightGrey');
p.poly(shapes.blob(214, 34, 30, 3, { lumps: 6, seed: 7, flatBottom: 0.6 }), 'black/blue');     // a cloud across it
p.speckle(full(0, 50), 'white', { count: 34, seed: 3 });
p.speckle(full(0, 40), 'lightCyan', { count: 8, seed: 5 });
p.poly(shapes.ridge(-5, 325, 72, { peaks: 4, height: 22, seed: 9 }), 'black');                  // far hills

// ---- the castle: a wall square to the camera, two towers, a gateway ------------------------------------
p.section('castle');
const stone = 'black/darkGrey', lit = 'lightGrey/darkGrey';
const wall = [[-2, 62], [322, 62], [322, WALL_FOOT], [-2, WALL_FOOT]];
p.poly(wall, stone);
for (let x = 4; x < 320; x += 16) p.rect(x, 55, x + 8, 62, stone);                               // battlements
p.courses(wall, 'black', { height: 8, length: 18, seed: 2 });
for (const [x, w] of [[96, 34], [190, 34]]) {                                                     // towers either side of the gate
  const tower = [[x, 30], [x + w, 30], [x + w, WALL_FOOT + 2], [x, WALL_FOOT + 2]];
  p.poly(tower, stone, { pri: { base: WALL_FOOT + 2 } });
  p.side(tower, lit, { from: 'right', share: 0.35 });                                             // the side the moon lights
  for (let k = 0; k < 4; k++) p.rect(x - 2 + k * 10, 23, x + 4 + k * 10, 30, stone);
  p.within(tower, () => p.courses(tower, 'black', { height: 9, length: 15, seed: x }));
  p.rect(x + w / 2 - 2, 52, x + w / 2 + 1, 62, 'black');                                          // an arrow slit
  p.outline(tower, 'black');
}
const gate = shapes.arch(BRIDGE[0] + 2, BRIDGE[1] - 2, WALL_FOOT, 82, 66, { pointed: true });   // 52 rows: the hero fits
p.poly(gate, 'black');
p.hatch(gate, 'brown', { dx: 0, dy: 1, spacing: 6 });                                             // the portcullis
p.hatch(gate, 'brown', { dx: 1, dy: 0, spacing: 9 });
p.outline(gate, 'lightGrey');
for (const x of [130, 190]) {                                                                     // torches: the warm accent
  p.poly(shapes.blob(x, 84, 3, 4, { lumps: 4, rough: 0.4, seed: x }), 'lightRed/yellow');
  p.dots([[x, 84], [x, 83]], 'yellow');
  p.poly(shapes.blob(x, 92, 7, 9, { lumps: 6, seed: x + 1 }), lit);                              // their light on the wall
  p.rect(x - 1, 88, x, 96, 'brown');
}

// ---- ground and moat ---------------------------------------------------------------------------------
p.section('ground');
p.rect(0, WALL_FOOT, 319, 189, 'black/green');
p.poly([[0, WALL_FOOT - 1], [319, WALL_FOOT - 1], [319, WALL_FOOT + 3], [0, WALL_FOOT + 4]], 'black');   // shade at the wall's foot
const moat = [...shapes.ragged([0, MOAT[0]], [319, MOAT[0] - 2], { amp: 1.5, seed: 3 }), ...shapes.ragged([319, MOAT[1]], [0, MOAT[1] + 3], { amp: 2, seed: 4 })];
p.poly(moat, 'black/blue', { ctl: 'blue' });
p.within(moat, () => {
  p.rim(moat, 'black', { width: 3, side: 'top' });                                                // the bank's shadow on the water
  p.strokes(moat, 'blue', { count: 26, kind: 'ripple', size: 4, seed: 6 });
  p.glitter(244, MOAT[0] + 2, MOAT[1], ['white', 'lightGrey', 'lightCyan'], { width: [4, 14], seed: 2 });
});
const near = full(MOAT[1] + 2, 189);
p.streaks(near, ['green/darkGrey', 'black'], { count: 16, length: [30, 90], thick: [2, 5], seed: 8 });
p.strokes(near, 'green', { count: 26, kind: 'tuft', size: 4, seed: 9 });
// The road: from the bottom edge to the bridge.
const road = shapes.ribbon(shapes.curve([[150, 192], [156, 172], [160, 156], [160, MOAT[1] - 2]]), [64, 40]);
p.poly(road, 'black/brown');
p.within(road, () => {
  p.streaks(road, 'brown/darkGrey', { count: 9, length: [12, 30], thick: [1, 3], seed: 5 });
  p.strokes(road, 'black', { count: 14, kind: 'dash', size: 4, seed: 4 });
});

// ---- the bridge: something the player walks on --------------------------------------------------------
p.section('bridge');
const deck = [[BRIDGE[0], WALL_FOOT - 1], [BRIDGE[1], WALL_FOOT - 1], [BRIDGE[1] + 6, MOAT[1] + 3], [BRIDGE[0] - 6, MOAT[1] + 3]];
p.poly(shapes.shift(deck, 3, 5), 'black');                                                        // its shadow on the water
p.poly(deck, 'brown/darkGrey');                                                                   // flat ground: no priority
p.within(deck, () => { for (const row of stage.rows(MOAT[1] + 2, WALL_FOOT, 0.5)) p.line([[BRIDGE[0] - 8, row], [BRIDGE[1] + 8, row]], 'black'); });
p.outline(deck, 'black');
p.control(deck, 0);                                                                               // walkable, over the moat's blue
// Posts: far ones in the band of the far edge, near ones a band lower so they pass in front of him.
for (const [x, y, base] of [[BRIDGE[0], 120, 120], [BRIDGE[1], 120, 120], [BRIDGE[0] - 6, MOAT[1] + 3, MOAT[1] + 12], [BRIDGE[1] + 6, MOAT[1] + 3, MOAT[1] + 12]]) {
  p.rect(x - 2, y - 14, x + 1, y, 'brown', { outline: 'black', pri: { base } });
  p.dots([[x - 1, y - 13]], 'yellow', { pri: { base } });
}

// ---- things on the near bank, and mist -------------------------------------------------------------------
p.section('things');
function stoneBlock(cx, base, rx, ry, seed) {
  const body = shapes.blob(cx, base - ry, rx, ry, { lumps: 6, rough: 0.3, seed, flatBottom: 0.5 });
  p.poly(shapes.blob(cx + 3, base + 1, rx + 4, 2.5, { seed: seed + 1 }), 'black');
  p.poly(body, 'darkGrey', { pri: { base } });
  p.side(body, 'black/darkGrey', { from: 'left', share: 0.45 });
  p.rim(body, 'lightGrey', { width: 1, side: 'right' });                                          // the moonlit edge
  p.outline(body, 'black');
  p.block([[cx - rx, base - 5], [cx + rx, base - 5], [cx + rx, base + 1], [cx - rx, base + 1]]);
}
stoneBlock(84, 168, 16, 10, 21);
stoneBlock(104, 174, 8, 5, 25);
stoneBlock(246, 164, 12, 8, 29);
p.mist(70, MOAT[1] - 2, 80, 6, 'lightGrey', { seed: 3 });                                         // mist lying on the moat
p.mist(262, MOAT[1] - 6, 66, 5, 'lightGrey', { seed: 5 });

// ---- frame --------------------------------------------------------------------------------------------
p.section('frame');
const tree = shapes.wobble([[296, -2], [322, -2], [322, 189], [286, 189], [292, 150], [300, 90]], { amp: 1.5, step: 12, seed: 6 });
p.poly(tree, 'black', { pri: 15 });
for (const limb of [[[300, 60], [270, 40], [246, 44]], [[302, 96], [276, 84], [262, 90]], [[300, 30], [282, 14], [262, 12]]]) {
  p.poly(shapes.ribbon(shapes.curve(limb), [7, 1]), 'black', { pri: 15 });
}
const corner = [...shapes.scallop(-2, 70, 174, { bump: 14, height: 9, vary: 0.8, seed: 12 }), [70, 192], [-2, 192]];
p.poly(corner, 'black', { pri: 15 });
p.block(corner); p.block([[284, 150], [322, 150], [322, 189], [284, 189]]);                       // no walking behind the frame

// ---- control: the near bank and the road; the bridge was freed above; the gateway is the exit ---------------
p.walkable(full(MOAT[1] + 3, 189), deck);
p.control([[BRIDGE[0] + 4, WALL_FOOT - 2], [BRIDGE[1] - 4, WALL_FOOT - 2], [BRIDGE[1] - 4, WALL_FOOT + 2], [BRIDGE[0] + 4, WALL_FOOT + 2]], 'green');

await p.save(process.argv[2] ?? 'out/castle-gate-night', { number: 3, style: 'painterly' });
