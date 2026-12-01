#!/usr/bin/env node
// Rebuilds reference.json, the ranges check.mjs compares a picture with, from the pics of real games.
//
//   node build_reference.mjs GAMES_FOLDER [--out reference.json] [--flat-below 0.3] [--skip NAME,NAME]
//
// GAMES_FOLDER holds one folder per SCI0 game (each with resource.map). Every EGA pic is redrawn from its
// commands and measured (measure and vectorStats in check.mjs). Pictures that are mostly blank (overlays drawn
// over another picture) or nearly empty are left out. A game whose median picture is less than --flat-below
// dithered counts as "flat", the rest as "painterly".

import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pic } from './egakit.mjs';
import { measure, vectorStats } from './measure.mjs';
import { Game, ResourceType } from '../../../../src/lib/core/game.js';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const root = args.find((a, i) => !a.startsWith('--') && !['--out', '--flat-below', '--skip'].includes(args[i - 1]));
if (!root) { console.error('usage: node build_reference.mjs GAMES_FOLDER [--out reference.json] [--flat-below 0.3] [--skip NAME,NAME]'); process.exit(2); }
const out = opt('--out', join(dirname(fileURLToPath(import.meta.url)), 'reference.json'));
const flatBelow = Number(opt('--flat-below', 0.3));
const skip = new Set((opt('--skip', '') || '').split(',').filter(Boolean));

const rows = [];
for (const name of readdirSync(root).sort()) {
  const dir = join(root, name);
  if (skip.has(name) || !statSync(dir).isDirectory() || !readdirSync(dir).some((f) => f.toLowerCase() === 'resource.map')) continue;
  let numbers;
  try {
    const files = new Map();
    const { readFileSync } = await import('node:fs');
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isFile()) files.set(e.name, new Uint8Array(readFileSync(join(dir, e.name))));
    numbers = new Game(files).list(ResourceType.Pic).map((b) => b.number);
  } catch (e) { console.error(`${name}: ${e.message}`); continue; }
  let kept = 0;
  for (const number of numbers) {
    let p;
    try { p = Pic.fromGame(dir, number); } catch { continue; }
    let blank = 0;
    for (let i = 0; i < p.vis.length; i++) if (p.vis[i] === 0xff) blank++;
    const m = measure(p.indices());
    if (blank / p.vis.length > 0.4 || m.detailDensity < 0.01) continue;
    const bytes = p.base.commands.length ? (await import('../../../../src/lib/resources/pic.js')).writePic({ isVGA: false, width: 320, height: 190, commands: p.base.commands, palette: null }, (await import('../../../../src/lib/core/version.js')).sciVersion0).length : 0;
    rows.push({ game: name, number, ...m, ...vectorStats(p.base.commands, bytes, p.pri, p.ctl) });
    kept++;
  }
  console.error(`${name}: ${kept} of ${numbers.length} pics`);
}
if (!rows.length) { console.error('No EGA pics found'); process.exit(1); }
const keys = ['colours', 'unitsUsed', 'ditherPairs', 'black', 'neutral', 'dithered', 'detailDensity', 'detailTop', 'detailMiddle', 'detailBottom',
  'detailX', 'detailY', 'thinLines', 'thinDarkShare', 'frameDarkness', 'largestArea', 'skyRows', 'commands', 'bytes', 'lines', 'fills', 'penMarks',
  'priorityCover', 'priorities', 'controlCover', 'controls'];
const q = (a, p) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(4) : null; };
const dist = (subset) => Object.fromEntries(keys.map((k) => { const a = subset.map((r) => r[k]); return [k, { p10: q(a, 0.1), p25: q(a, 0.25), p50: q(a, 0.5), p75: q(a, 0.75), p90: q(a, 0.9), n: a.filter(Number.isFinite).length }]; }));
const games = {};
for (const g of [...new Set(rows.map((r) => r.game))]) games[g] = Object.fromEntries(keys.map((k) => [k, q(rows.filter((r) => r.game === g).map((r) => r[k]), 0.5)]));
const flat = new Set(Object.entries(games).filter(([, m]) => m.dithered < flatBelow).map(([g]) => g));
const ref = {
  source: `${Object.keys(games).length} games: ${Object.keys(games).join(', ')}`, pics: rows.length,
  flatGames: [...flat], painterlyGames: Object.keys(games).filter((g) => !flat.has(g)),
  any: dist(rows), flat: dist(rows.filter((r) => flat.has(r.game))), painterly: dist(rows.filter((r) => !flat.has(r.game))), games,
};
writeFileSync(out, JSON.stringify(ref, null, 1));
console.log(`Wrote ${out}: ${rows.length} pictures from ${Object.keys(games).length} games (flat: ${[...flat].join(', ') || 'none'})`);
