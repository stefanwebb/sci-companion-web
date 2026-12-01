#!/usr/bin/env node
// Shows a pic in a running game: the SCI0 template game with your pic as its first room and the player
// character standing where you say. This is the test of the priority and control screens - does the player
// go behind the tree, stop at the wall, look the right size beside the door?
//
//   node ingame.mjs pic.005 --ego X,Y [--ego X,Y:DIRECTION:SECONDS ...] [--region X0,Y0,X1,Y1] [--out FILE.png]
//
//   --ego X,Y             where the player's feet are (default 160,150). Give it several times: one shot each.
//   --ego X,Y:right:4     ... then hold a direction (up, down, left, right) for that many seconds before the
//                         shot: he walks until the control screen stops him
//   --region X0,Y0,X1,Y1  show only this part of the picture, enlarged (picture coordinates)
//   --scratch DIR         where the scratch game is kept (default: .ingame beside the pic); created on first
//                         use and reused. It and the sheet are all this script writes.
//
// The template game's hero is 44 rows tall and about 20 columns wide, and his feet are at the point you give.
// The sheet numbers the shots in the order given. Each shot is the 320 x 200 game screen: the picture starts
// 10 rows down, under the menu bar.

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Sheet, loadImage, COLOUR_NAMES, EGA_COLORS } from './image.mjs';
import { Pic, bandOf } from './egakit.mjs';

const args = process.argv.slice(2);
const valued = ['--ego', '--walk', '--out', '--scratch', '--game', '--region'];
const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const pic = args.find((a, i) => !a.startsWith('--') && !valued.includes(args[i - 1]));
if (!pic || !existsSync(pic)) { console.error('usage: node ingame.mjs pic.005 --ego X,Y [--ego X,Y:right:4 ...] [--region X0,Y0,X1,Y1] [--out FILE.png] [--scratch DIR]'); process.exit(2); }
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const sci = (...a) => execFileSync('node', [join(repo, 'cli/sci.js'), ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const game = resolve(all('--scratch')[0] ?? all('--game')[0] ?? join(dirname(resolve(pic)), '.ingame'));
if (!existsSync(join(game, 'resource.map'))) {
  mkdirSync(dirname(game), { recursive: true });
  sci('new-game', game, '--template', 'sci0', '--name', 'Pic test');
}
// The pic becomes pic 1, the template's first room.
mkdirSync(join(game, '.import'), { recursive: true });
const asOne = join(game, '.import', 'pic.001');
writeFileSync(asOne, readFileSync(pic));
sci('import', asOne, '--replace', '-g', game);
rmSync(join(game, '.import'), { recursive: true, force: true });

const model = Pic.fromFile(pic);
const keys = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
const defaultWalk = all('--walk')[0];
const egos = (all('--ego').length ? all('--ego') : ['160,150']).map((spec) => {
  const [point, dir, secs] = (spec.includes(':') || !defaultWalk ? spec : `${spec}:${defaultWalk}`).split(':');
  const [x, y] = point.split(',').map(Number);
  if (!(x >= 0 && x < 320 && y >= 0 && y < 190)) throw new Error(`--ego ${spec}: the point must be inside the picture (0-319, 0-189)`);
  if (dir && !keys[dir]) throw new Error(`--ego ${spec}: the direction is up, down, left or right`);
  return { x, y, dir, secs: Number(secs ?? 3), spec };
});
const roomPath = join(game, 'src', 'rm001.sc');
const original = readFileSync(roomPath, 'utf8');
const shots = [];
const lines = [];
try {
  for (const [i, ego] of egos.entries()) {
    const source = original.replace(/\(gEgo posn: \d+ \d+ loop: \d+\)/, `(gEgo posn: ${ego.x} ${ego.y} loop: 2)`);
    if (source === original && (ego.x !== 150 || ego.y !== 130)) throw new Error(`Could not find the player's starting position in ${roomPath}`);
    writeFileSync(roomPath, source);
    sci('compile', 'src/rm001.sc', '-g', game);
    const shot = join(game, `shot${i + 1}.png`);
    const run = ['run', '-g', game, '--seconds', String(20 + ego.secs), '--do', '3 key Enter', '--do', '+2 key Enter', '--do', '+2 key Enter'];
    if (ego.dir) run.push('--do', `+2 key ${keys[ego.dir]}`, '--do', `+${ego.secs} shot ${basename(shot)}`);
    else run.push('--do', `+2 shot ${basename(shot)}`);
    run.push('--do', '+1 quit', '--out', game);
    sci(...run);
    shots.push(shot);
    const q = ego.y * 320 + ego.x, ctl = model.ctl[q];
    lines.push(`  ${i + 1}: feet at ${ego.x},${ego.y}${ego.dir ? `, then ${ego.dir} for ${ego.secs} s` : ''} - starts on control ${ctl} (${COLOUR_NAMES[ctl]}${ctl === 15 ? ': BLOCKED ground, he could not have walked here' : ''}), priority band ${bandOf(ego.y)}; things with a higher priority hide him`);
  }
} finally {
  writeFileSync(roomPath, original);
}
const images = [];
for (const s of shots) images.push(await loadImage(s));
// Where the hero is in each shot: the pixels that differ from the pic are his sprite (the part not hidden).
const picture = model.indices();
images.forEach((img, i) => {
  let x0 = 320, x1 = -1, y1 = -1, count = 0;
  for (let y = 0; y < 190; y++) for (let x = 0; x < 320; x++) {
    const o = ((y + 10) * img.width + x) * 4, c = EGA_COLORS[picture[y * 320 + x]];
    if (img.data[o] !== c[0] || img.data[o + 1] !== c[1] || img.data[o + 2] !== c[2]) { count++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y > y1) y1 = y; }
  }
  if (img.width !== 320 || count < 12) { lines[i] += '\n     in the shot: not to be seen (hidden behind something, or walked off the picture)'; return; }
  const fx = Math.round((x0 + x1) / 2), fy = y1, ctl = model.ctl[Math.min(189, fy) * 320 + fx];
  const moved = Math.hypot(fx - egos[i].x, fy - egos[i].y) > 6;
  lines[i] += `\n     in the shot: the lowest part of him that shows is at about ${fx},${fy} (control ${ctl} ${COLOUR_NAMES[ctl]})${egos[i].dir ? (moved ? '' : ': he has not moved, so he was blocked from the start') : (moved ? ': not where he was put, so part of him is hidden' : '')}`;
});
// The part of the screen to show: all of it, or a region of the picture (which starts 10 rows down).
let region = [0, 0, 319, 199];
if (all('--region')[0]) {
  const [x0, y0, x1, y1] = all('--region')[0].split(',').map(Number);
  region = [Math.max(0, x0), Math.max(0, y0 + 10), Math.min(319, x1), Math.min(199, y1 + 10)];
}
const rw = region[2] - region[0] + 1, rh = region[3] - region[1] + 1;
const cols = images.length === 1 ? 1 : images.length <= 4 ? 2 : 3, rows = Math.ceil(images.length / cols);
const sx = Math.max(2, Math.min(8, Math.floor((cols === 1 ? 960 : 640) / rw))), sy = sx * 1.2;
const tw = rw * sx, th = Math.round(rh * sy);
const sheet = new Sheet(cols * (tw + 4), rows * (th + 4));
images.forEach((img, i) => {
  const ox = (i % cols) * (tw + 4), oy = Math.floor(i / cols) * (th + 4);
  const kx = img.width / 320, ky = img.height / 200;
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    const o = (Math.min(img.height - 1, Math.floor((region[1] + y / sy) * ky)) * img.width + Math.min(img.width - 1, Math.floor((region[0] + x / sx) * kx))) * 4;
    sheet.set(ox + x, oy + y, [img.data[o], img.data[o + 1], img.data[o + 2]]);
  }
  sheet.rect(ox + tw - 16, oy + 2, 14, 13, [0, 0, 0]);
  sheet.number(i + 1, ox + tw - 13, oy + 4, [255, 255, 85], 2);
});
const out = resolve(all('--out')[0] ?? join(dirname(resolve(pic)), `${basename(pic).replace(/\W/g, '')}-ingame.png`));
writeFileSync(out, await sheet.png());
console.log(`${out}: ${shots.length} shot${shots.length === 1 ? '' : 's'}, numbered at the top right of each${all('--region')[0] ? `; picture columns ${region[0]}-${region[2]}, rows ${region[1] - 10}-${region[3] - 10}` : ' (the game screen: the picture starts 10 rows down, under the menu bar)'}`);
console.log(lines.join('\n'));
console.log(`  single shots: ${join(game, 'shotN.png')}`);
