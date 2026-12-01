#!/usr/bin/env node
// Looks inside an existing EGA pic before you change it: what it is made of, and which commands drew what.
//
//   node inspect.mjs --game GAME_FOLDER --pic N [--out DIR]       summary and pictures (crt, screens, stages)
//   node inspect.mjs pic.005 [--out DIR]                            the same for a pic patch file
//       --at X,Y          what is at a pixel: its unit, priority and control, and the commands that drew them
//       --range A-B       paint what commands A to B draw in magenta over a dimmed picture (<name>-range.png)
//       --commands        list the pic's strokes: runs of drawing commands between colour changes
//       --upto N          show the picture as it is after the first N commands
//       --region X0,Y0,X1,Y1  enlarged, ruled crops of the three screens for that part (<name>-region.png)
//       --dump X0,Y0,X1,Y1    print that part as text, one character a pixel: --screen control (default),
//                             priority (both as hex digits) or visual (a letter per unit, with a key)
//       --overlay N       draw pic N of the same game over this one first (a game's night version of a room)
//
// Pictures go to --out (default: the current folder) as pic<N>-*.png.

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Pic, unitName, COLOUR_NAMES, bandOf } from './egakit.mjs';
import { Sheet, ruled, EGA_COLORS, unitsToIndices } from './image.mjs';
import { measure, vectorStats } from './measure.mjs';
import { drawPic, createPicScreens, createPicState, drawCommand } from '../../../../src/lib/resources/pic-render.js';
import { describeCommand } from '../../../../src/lib/resources/pic-ops.js';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const valued = ['--game', '--pic', '--out', '--at', '--range', '--upto', '--region', '--dump', '--screen', '--overlay'];
const file = args.find((a, i) => !a.startsWith('--') && !valued.includes(args[i - 1]));
if (!opt('--game') && !file) {
  console.error('usage: node inspect.mjs --game GAME_FOLDER --pic N [--out DIR] [--at X,Y] [--range A-B] [--commands] [--upto N]\n                        [--region X0,Y0,X1,Y1] [--dump X0,Y0,X1,Y1 [--screen control|priority|visual]] [--overlay N]\n       node inspect.mjs pic.005 [...]');
  process.exit(2);
}
const W = 320, H = 190, N = W * H;
const p = opt('--game') ? Pic.fromGame(opt('--game'), Number(opt('--pic'))) : Pic.fromFile(file);
const all = p.base.commands;
if (opt('--upto') !== undefined) p.editCommands((c) => c.slice(0, Number(opt('--upto'))));
if (opt('--overlay') !== undefined) {
  if (!opt('--game')) throw new Error('--overlay needs --game: the overlay is another pic of the same game');
  const over = Pic.fromGame(opt('--game'), Number(opt('--overlay'))).base.commands;
  p.editCommands((c) => [...c, ...over]);
}
const commands = p.base.commands;
const out = opt('--out') ?? '.';
mkdirSync(out, { recursive: true });
const name = `pic${p.number ?? ''}`;
const model = { isVGA: false, width: W, height: H, commands, palette: null };

// Who drew each pixel last, per screen.
const owner = [new Int32Array(N).fill(-1), new Int32Array(N).fill(-1), new Int32Array(N).fill(-1)];
{
  const s = createPicScreens(W, H, { undithered: true }), st = createPicState(0);
  let before = [s.visual.slice(), s.priority.slice(), s.control.slice()];
  commands.forEach((c, i) => {
    drawCommand(c, s, st);
    if (c.type !== 'line' && c.type !== 'fill' && c.type !== 'pattern') return;
    const now = [s.visual, s.priority, s.control];
    for (let k = 0; k < 3; k++) {
      if (!(st.drawEnable & (1 << k))) continue;
      for (let q = 0; q < N; q++) if (now[k][q] !== before[k][q]) { owner[k][q] = i; before[k][q] = now[k][q]; }
    }
  });
}

// Strokes: runs of drawing commands that share a colour and screens.
const strokes = [];
{
  const st = createPicState(0), s = createPicScreens(W, H, { undithered: true });
  let cur = null;
  commands.forEach((c, i) => {
    const draws = c.type === 'line' || c.type === 'fill' || c.type === 'pattern';
    if (!draws) { drawCommand(c, s, st); cur = null; return; }
    if (!cur) {
      const on = st.drawEnable;
      cur = { from: i, to: i, screens: `${on & 1 ? 'V' : ''}${on & 2 ? 'P' : ''}${on & 4 ? 'C' : ''}`, unit: on & 1 ? unitName(st.egaColor) : '', pri: on & 2 ? st.priorityValue : null, ctl: on & 4 ? st.controlValue : null,
        lines: 0, fills: 0, marks: 0, x0: W, y0: H, x1: 0, y1: 0 };
      strokes.push(cur);
    }
    cur.to = i;
    if (c.type === 'line') { cur.lines++; for (const [x, y] of [[c.xFrom, c.yFrom], [c.xTo, c.yTo]]) { cur.x0 = Math.min(cur.x0, x); cur.x1 = Math.max(cur.x1, x); cur.y0 = Math.min(cur.y0, y); cur.y1 = Math.max(cur.y1, y); } }
    else { if (c.type === 'fill') cur.fills++; else cur.marks++; cur.x0 = Math.min(cur.x0, c.x); cur.x1 = Math.max(cur.x1, c.x); cur.y0 = Math.min(cur.y0, c.y); cur.y1 = Math.max(cur.y1, c.y); }
  });
}
const strokeText = (s) => `${String(s.from).padStart(5)}-${String(s.to).padEnd(5)} ${s.screens.padEnd(3)} ${(s.unit || '').padEnd(22)}${s.pri !== null ? ` pri ${s.pri}` : ''}${s.ctl !== null ? ` ctl ${s.ctl}` : ''}  ${s.lines} lines, ${s.fills} fills${s.marks ? `, ${s.marks} pen marks` : ''}  columns ${s.x0}-${s.x1}, rows ${s.y0}-${s.y1}`;

if (opt('--at')) {
  const [x, y] = opt('--at').split(',').map(Number);
  const q = y * W + x;
  console.log(`(${x}, ${y}): ${p.unitAt(x, y)}, priority ${p.pri[q]}, control ${p.ctl[q]} (${COLOUR_NAMES[p.ctl[q]]}); an actor standing on this row has priority ${bandOf(y)}`);
  ['visual', 'priority', 'control'].forEach((label, k) => {
    const i = owner[k][q];
    if (i < 0) { console.log(`  ${label}: untouched`); return; }
    const s = strokes.find((t) => t.from <= i && i <= t.to);
    console.log(`  ${label}: drawn by command ${i} (${describeCommand(commands[i])}), in the stroke\n    ${strokeText(s)}`);
  });
  const area = p.areaAt(x, y);
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  for (const a of area) { x0 = Math.min(x0, a % W); x1 = Math.max(x1, a % W); y0 = Math.min(y0, (a / W) | 0); y1 = Math.max(y1, (a / W) | 0); }
  console.log(`  the area of ${p.unitAt(x, y)} it belongs to: ${area.length} pixels, columns ${x0}-${x1}, rows ${y0}-${y1}`);
  process.exit(0);
}

if (opt('--dump')) {
  const [x0, y0, x1, y1] = opt('--dump').split(',').map(Number);
  const screen = opt('--screen') ?? 'control';
  const key = new Map();
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const rows = [`      ${Array.from({ length: x1 - x0 + 1 }, (_, i) => ((x0 + i) % 10 === 0 ? String(Math.floor((x0 + i) / 10) % 10) : ' ')).join('')}   (tens of the column)`];
  for (let y = y0; y <= y1; y++) {
    let line = '';
    for (let x = x0; x <= x1; x++) {
      const q = y * W + x;
      if (screen === 'visual') { const u = p.vis[q]; if (!key.has(u)) key.set(u, letters[key.size % letters.length]); line += key.get(u); } else line += (screen === 'priority' ? p.pri[q] : p.ctl[q]).toString(16);
    }
    rows.push(`${String(y).padStart(4)}  ${line}`);
  }
  console.log(`${screen} screen, columns ${x0}-${x1}, rows ${y0}-${y1}${screen === 'visual' ? '' : ' (hex: f is 15)'}`);
  console.log(rows.join('\n'));
  if (screen === 'visual') console.log([...key].map(([u, ch]) => `${ch} ${unitName(u)}`).join(', '));
  process.exit(0);
}

if (opt('--region')) {
  const [x0, y0, x1, y1] = opt('--region').split(',').map(Number);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const sx = Math.max(2, Math.min(12, Math.floor(420 / w))), sy = sx * 1.2;
  const tw = 22 + w * sx + 8;
  const sheet = new Sheet(tw * 3, 12 + Math.round(h * sy) + 6);
  [p.indices(), p.pri, p.ctl].forEach((buf, i) => ruled(sheet, buf, { ox: i * tw, sx, sy, grid: 0, region: [x0, y0, x1, y1] }));
  const path = join(out, `${name}-region.png`);
  writeFileSync(path, await sheet.png());
  console.log(`${path}: visual, priority and control screens, columns ${x0}-${x1}, rows ${y0}-${y1} (priority and control shown in the EGA colour of their value)`);
  process.exit(0);
}

if (opt('--range')) {
  const [a, b] = opt('--range').split('-').map(Number);
  const idx = p.indices();
  const sheet = new Sheet(22 + 960 + 4, 12 + 684 + 4);
  const dim = EGA_COLORS.map(([r, g, bl]) => [r * 0.35 + 30, g * 0.35 + 30, bl * 0.35 + 30]);
  const palette = [...dim, [255, 0, 255], [255, 255, 0], [0, 255, 255]];
  const shownIdx = Uint8Array.from(idx);
  let count = 0;
  for (let q = 0; q < N; q++) {
    for (let k = 0; k < 3; k++) if (owner[k][q] >= a && owner[k][q] <= b) { shownIdx[q] = 16 + k; count++; break; }
  }
  ruled(sheet, shownIdx, { palette });
  const path = join(out, `${name}-range.png`);
  writeFileSync(path, await sheet.png());
  console.log(`commands ${a}-${b} own ${count} pixels of the finished picture (magenta: visual, yellow: priority only, cyan: control only): ${path}`);
  for (const s of strokes.filter((t) => t.to >= a && t.from <= b)) console.log(`  ${strokeText(s)}`);
  process.exit(0);
}

const counts = {};
for (const c of commands) counts[c.type] = (counts[c.type] ?? 0) + 1;
const m = measure(p.indices());
console.log(`${name}: ${commands.length} commands${commands.length !== all.length ? ` (of ${all.length})` : ''} - ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
console.log(`colour units drawn with (${p.unitsUsed().length}): ${p.unitsUsed().slice(0, 14).map(([u, s]) => `${u} ${(100 * s).toFixed(s < 0.01 ? 1 : 0)}%`).join(', ')}`);
console.log(`  as the eye reads it (a black zigzag over green counts as a pair; this is what save() reports): ${m.unitsUsed} units, ${Math.round(100 * m.dithered)}% dithered, ${Math.round(100 * m.black)}% black pixels`);
const final = drawPic(model, { undithered: true });
const usedIndex = new Set(commands.filter((c) => c.type === 'setVisual').map((c) => c.index));
console.log(`palette: ${usedIndex.size} of 40 entries used by commands; ${40 - usedIndex.size} free for new units`);
const rowsOf = (buf) => { const r = new Map(); for (let q = 0; q < N; q++) { const v = buf[q]; if (!v) continue; const y = (q / W) | 0; const e = r.get(v) ?? { n: 0, y0: H, y1: 0 }; e.n++; e.y0 = Math.min(e.y0, y); e.y1 = Math.max(e.y1, y); r.set(v, e); } return [...r].sort((a, b) => a[0] - b[0]); };
console.log(`priority: ${rowsOf(final.priority).map(([v, e]) => `${v} (rows ${e.y0}-${e.y1}, ${(100 * e.n / N).toFixed(0)}%)`).join(', ') || 'none drawn'}`);
console.log(`  bands start at rows ${p.bars.join(', ')} (an actor with its feet on row y has the band of y; it is hidden by higher priorities)`);
console.log(`control: ${rowsOf(final.control).map(([v, e]) => `${v} ${COLOUR_NAMES[v]} (${(100 * e.n / N).toFixed(0)}%)`).join(', ') || 'none drawn'}`);
console.log(`${strokes.length} strokes (runs of drawing commands in one colour)${args.includes('--commands') ? ':' : '; list them with --commands'}`);
if (opt('--game')) {
  // The size of the game's hero, to scale additions by: view 0 is the usual ego.
  try {
    const { Game, ResourceType } = await import('../../../../src/lib/core/game.js');
    const { readView } = await import('../../../../src/lib/resources/view.js');
    const { readdirSync, readFileSync } = await import('node:fs');
    const files = new Map();
    for (const e of readdirSync(opt('--game'), { withFileTypes: true })) if (e.isFile()) files.set(e.name, new Uint8Array(readFileSync(join(opt('--game'), e.name))));
    const g = new Game(files);
    const blob = g.get(ResourceType.View, 0);
    if (blob) {
      const view = readView(blob.data, g.version);
      const cel = view.loops?.[0]?.cels?.[0];
      if (cel && cel.height >= 28 && cel.height <= 60) console.log(`view 0 looks like the hero: ${cel.width} x ${cel.height} pixels; size what you add against a figure ${cel.height} rows tall`);
      else console.log("the hero's size: view 0 is not a standing figure in this game; look for the ego's view in the game's scripts, or run the game and measure him in a screenshot (Sierra's heroes are 33-53 rows tall)");
    }
  } catch { /* not every game keeps its hero in view 0 */ }
}
if (args.includes('--commands')) for (const s of strokes) console.log(`  ${strokeText(s)}`);

const files = await p.previews(join(out, name));
// How the picture was built: six steps through its commands.
const sx = 2, sy = 2.4, tw = W * sx, th = Math.round(H * sy);
const sheet = new Sheet(tw * 3 + 8, th * 2 + 4 + 16);
[0.15, 0.3, 0.45, 0.6, 0.8, 1].forEach((f, i) => {
  const upTo = Math.round(commands.length * f);
  const r = drawPic(model, { upTo });
  const ox = (i % 3) * (tw + 4), oy = Math.floor(i / 3) * (th + 10);
  sheet.number(upTo, ox + 2, oy + 1);
  sheet.blit(r.visual, W, H, ox, oy + 8, sx, sy);
});
const stages = join(out, `${name}-stages.png`);
writeFileSync(stages, await sheet.png());
console.log(`pictures: ${files.preview} (ruled, true pixels), ${files.screens} (visual from a distance, priority, control), ${stages} (after 15, 30, 45, 60, 80 and 100% of the commands)`);
