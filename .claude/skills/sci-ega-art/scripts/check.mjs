#!/usr/bin/env node
// Measures a 16-colour picture the way Sierra's SCI0 backgrounds were measured, and compares it with them.
//
//   node check.mjs PICTURE.png [--style any|flat|painterly] [--json]
//   node check.mjs --game GAME_FOLDER --pic N [...]
//
// PICTURE.png is a 320 x 190 picture (the kit's <name>.png, or `node cli/sci.js extract pic:N`), or an enlarged
// copy of one. With --game the pic's commands are measured too (lines, fills, pen marks, size, priority and
// control). The ranges are the 10th to 90th percentile of 934 backgrounds from eleven Sierra games (King's
// Quest I and IV, Space Quest III, Leisure Suit Larry 2 and 3, Police Quest 2, Hero's Quest, Quest for Glory II,
// Codename: Iceman, Conquests of Camelot, The Colonel's Bequest); see reference.json and build_reference.mjs.

import { fileURLToPath } from 'node:url';
import { measure, vectorStats, compare, loadReference } from './measure.mjs';

export { measure, vectorStats, compare, loadReference };

{
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const file = args.find((a, i) => !a.startsWith('--') && !['--style', '--game', '--pic'].includes(args[i - 1]));
  const style = opt('--style') ?? 'any';
  let m;
  if (opt('--game')) {
    const { Pic } = await import('./egakit.mjs');
    const p = Pic.fromGame(opt('--game'), Number(opt('--pic')));
    const { bytes, commands } = p.toResource();
    m = { ...measure(p.indices()), ...vectorStats(commands, bytes.length, p.pri, p.ctl) };
  } else if (file) {
    const { readAsIndices } = await import('./image.mjs');
    const g = await readAsIndices(file);
    m = measure(g.indices, g.width, g.height);
    if (g.offPalette > 0.01) console.error(`note: ${(100 * g.offPalette).toFixed(1)}% of the pixels are not EGA colours and were matched to the nearest`);
  } else {
    console.error('usage: node check.mjs PICTURE.png [--style any|flat|painterly] [--json]\n       node check.mjs --game GAME_FOLDER --pic N [--style ...] [--json]');
    process.exit(2);
  }
  const rows = compare(m, loadReference(), style);
  if (args.includes('--json')) { console.log(JSON.stringify({ metrics: m, compare: rows }, null, 1)); process.exit(0); }
  const w = Math.max(...rows.map((c) => c.label.length));
  for (const c of rows) console.log(`${c.verdict === 'low' || c.verdict === 'high' ? '! ' : '  '}${c.label.padEnd(w)}  ${c.shown.padStart(6)}   ${c.range}${c.verdict && c.verdict !== 'ok' ? `  <- ${c.verdict}` : ''}`);
  console.log(`  most used: ${m.topUnits.map(([u, s]) => `${u} ${(100 * s).toFixed(0)}%`).join(', ')}`);
}
