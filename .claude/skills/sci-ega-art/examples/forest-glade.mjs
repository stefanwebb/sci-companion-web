// A forest glade in the flat manner of King's Quest IV: an original scene, drawn back to front.
//   node forest-glade.mjs [OUT_PREFIX]          (default: out/forest-glade)
//
// Read it as a worked example of the order of work: plan rows, paint the big areas, add the things that stand
// on the ground (each with its priority), then linework and texture, then the frame, then the control screen.

import { Pic, Stage, shapes, rng } from '../scripts/egakit.mjs';

const p = new Pic();
const stage = new Stage({ horizon: 52, hero: 44, feet: 160 });   // the template game's hero; the eye 2.5 person-heights up
const r = rng(7);

// ---- plan (rows) ---------------------------------------------------------------------------------
const SKY = 26;          // sky is the top eighth of the picture
const TREELINE = 78;     // the foot of the forest wall: everything behind it is backdrop
const full = (y0, y1) => [[0, y0], [319, y0], [319, y1], [0, y1]];

// ---- backdrop: sky, far hills, the forest wall -------------------------------------------------------
p.rect(0, 0, 319, 60, 'lightBlue');
p.poly(shapes.blob(70, 12, 34, 6, { lumps: 6, seed: 3, flatBottom: 0.7 }), 'white');
p.poly(shapes.blob(215, 18, 26, 5, { lumps: 5, seed: 9, flatBottom: 0.7 }), 'white');
p.poly(shapes.ridge(-5, 325, 62, { peaks: 5, height: 32, seed: 12 }), 'blue');                     // far: blue
p.poly(shapes.scallopBand(-2, 322, 44, 80, { bump: 20, height: 9, seed: 5 }), 'black/blue');     // nearer: darker
// The forest wall: a dark mass with firs standing in front of it, in clumps, no two alike. Smaller and
// higher-footed ones first, so nearer trees overlap the ones behind.
p.poly(shapes.scallopBand(-2, 322, 52, TREELINE + 4, { bump: 14, height: 7, seed: 21 }), 'black');   // flat manner: solid darks
const firs = [[44, 0.7], [118, 0.75], [205, 0.7], [300, 0.72], [62, 1], [84, 0.85], [150, 1.1], [172, 0.8], [238, 1], [262, 1.2], [284, 0.9]];
firs.forEach(([x, size], i) => {
  const foot = TREELINE - 4 + size * 5, tall = 46 * size;
  p.poly(shapes.trunk(x, foot - 8, foot + 2, 3, 4), 'brown', { outline: 'black' });
  const boughs = shapes.fir(x, foot - tall, foot - 4, 13 * size, { tiers: Math.round(5 + size * 2), seed: 40 + i });
  p.poly(boughs, size < 0.8 ? 'black/green' : 'green');                    // far firs dimmer: the one pair up here
  // Bough shadows: short black strokes inside the green, the way KQ4 drew its firs.
  if (size >= 0.8) p.within(boughs, () => p.hatch(boughs, 'black', { dx: 3, dy: 1, spacing: 6, jitter: 0.6, dash: [5, 4], seed: 60 + i }));
  p.outline(boughs, 'black');
});

// ---- ground -------------------------------------------------------------------------------------------
p.rect(0, TREELINE, 319, 189, 'green');
p.poly([[0, TREELINE - 1], [319, TREELINE - 1], [319, TREELINE + 5], [0, TREELINE + 7]], 'black/green');   // shade at the wall's foot
p.streaks(full(TREELINE + 6, 189), ['lightGreen', 'green/lightGreen', 'green/lightGreen'], { count: 26, length: [40, 110], thick: [3, 7], seed: 4 });
p.streaks(full(TREELINE + 4, 150), 'black/green', { count: 7, length: [30, 70], thick: [2, 4], seed: 11 });

// A dirt path from the bottom edge, winding back to a gap in the trees.
const path = shapes.wobble([[96, 189], [118, 160], [150, 136], [176, 116], [182, 98], [176, 84], [188, 84], [198, 98],
  [196, 118], [182, 140], [168, 164], [166, 189]], { amp: 1.5, step: 9, seed: 2 });
p.poly(path, 'brown/lightGrey', { outline: 'brown' });
p.within(path, () => {
  p.streaks(path, ['brown', 'yellow/white'], { count: 12, length: [10, 34], thick: [1, 3], seed: 8 });
  p.strokes(path, 'brown', { count: 26, kind: 'dash', size: 4, seed: 3 });
});

// A stream crossing the right-hand side: near water lighter than far.
const stream = shapes.wobble([[319, 106], [286, 108], [262, 116], [248, 130], [252, 146], [276, 158], [319, 164], [319, 176],
  [268, 170], [236, 154], [230, 130], [246, 112], [280, 100], [319, 98]], { amp: 1.2, step: 8, seed: 6 });
p.poly(stream, 'blue', { outline: 'black', ctl: 'blue' });
p.within(stream, () => {
  p.strokes(stream, 'lightBlue', { count: 22, kind: 'ripple', size: 4, seed: 5 });
  p.strokes(stream, 'white', { count: 6, kind: 'dash', size: 3, seed: 6 });
});

// Ground texture goes on before the things that stand on the ground, so it never runs over them.
const meadow = full(TREELINE + 12, 186);
p.strokes(meadow, 'black/green', { count: 30, kind: 'tuft', size: 4, seed: 12 });
p.strokes(meadow, 'lightGreen', { count: 24, kind: 'tuft', size: 4, seed: 13 });
// Flowers are the one warm accent: in two drifts, not scattered evenly.
p.spray(shapes.blob(50, 166, 30, 9, { seed: 3 }), 'lightRed', { count: 12, size: [1, 2], seed: 5 });
p.spray(shapes.blob(58, 168, 22, 6, { seed: 3 }), 'white', { count: 5, size: 1, seed: 7 });
p.spray(shapes.blob(206, 174, 22, 7, { seed: 4 }), 'yellow', { count: 9, size: [1, 2], seed: 6 });

// ---- things standing on the ground: each gets the priority of the row it stands on -----------------------
function rock(cx, base, rx, ry, seed) {
  const body = shapes.blob(cx, base - ry, rx, ry, { lumps: 6, rough: 0.3, seed, flatBottom: 0.5 });
  p.poly(shapes.blob(cx + 3, base + 1, rx + 4, 2.5, { lumps: 5, seed: seed + 1 }), 'black/green');        // shadow patch
  p.poly(body, 'lightGrey', { pri: { base } });
  p.block([[cx - rx, base - 3], [cx + rx, base - 3], [cx + rx, base + 1], [cx - rx, base + 1]]);       // its footprint, not its whole shape
  p.within(body, () => {
    p.poly(shapes.blob(cx + rx * 0.45, base - ry * 0.6, rx * 0.7, ry * 0.8, { seed: seed + 4 }), 'darkGrey'); // the side turned away
    p.poly(shapes.blob(cx - rx * 0.35, base - ry * 1.35, rx * 0.4, ry * 0.3, { seed: seed + 2 }), 'white');  // the top catching light
    p.strokes(body, 'black', { count: 3, kind: 'tick', size: 5, seed: seed + 3 });                           // cracks
  });
  p.outline(body, 'black');
}
rock(226, 124, 15, 9, 31);
rock(246, 150, 9, 6, 37);
rock(74, 132, 20, 12, 43);
rock(50, 139, 9, 6, 47);

// A bush by the path: a dark mass, a lit top, leaves sprayed on.
const bush = shapes.blob(126, 114, 17, 11, { lumps: 9, seed: 15, flatBottom: 0.5 });
p.poly(shapes.blob(129, 121, 20, 3, { seed: 16 }), 'black/green');
p.poly(bush, 'black/green', { pri: { base: 121 } });
p.block([[110, 117], [143, 117], [143, 122], [110, 122]]);
p.within(bush, () => p.poly(shapes.blob(122, 108, 13, 6, { lumps: 7, seed: 18 }), 'green'));
p.spray(shapes.blob(124, 110, 13, 6, { seed: 2 }), 'lightGreen', { count: 10, size: [1, 2], seed: 2 });
p.outline(bush, 'black');

// ---- the frame: a big dark tree at the left edge, its foliage closing the top; a dark bush bottom right --
const bole = [[-2, -2], [24, -2], [22, 60], [26, 120], [34, 168], [44, 189], [-2, 189]];
p.poly(shapes.wobble(bole, { amp: 1.2, step: 12, seed: 9 }), 'black/brown', { outline: 'black', pri: 15, ctl: 15 });
p.within(bole, () => p.hatch(bole, 'black', { dx: 1, dy: 9, spacing: 5, jitter: 0.7, dash: [9, 5], seed: 4 }));
const canopy = [[-2, -2], [158, -2], ...shapes.scallop(-2, 158, 0, { bump: 17, height: 6, seed: 30 }).reverse().map(([x, y]) => [x, 8 - y + (1 - x / 158) * 16])];
p.poly(canopy, 'black', { pri: 15 });                                    // the frame is solid black in the flat manner
p.spray(canopy, 'green', { count: 26, size: [1, 3], seed: 8 });
p.outline(canopy, 'black');
const corner = [...shapes.scallop(232, 322, 176, { bump: 16, height: 10, vary: 0.8, seed: 33 }), [322, 192], [232, 192]];
p.poly(corner, 'black', { pri: 15, ctl: 15 });
p.spray(corner, 'black/green', { count: 12, size: [1, 2], seed: 9 });

// ---- control: the player walks on the ground in front of the trees; the stream keeps its own colour (blue)
// and the rocks, bush and frame the white patches they were given as they were painted.
p.walkable(full(TREELINE + 6, 189));

await p.save(process.argv[2] ?? 'out/forest-glade', { number: 1, style: 'flat' });
