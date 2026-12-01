#!/usr/bin/env node
// An enlarged, ruled crop of a picture, for looking at pixels: edges, dithers, small details.
//
//   node zoom.mjs PICTURE.png --region X0,Y0,X1,Y1 [--out FILE.png]
//   node zoom.mjs --reference IMAGE --region X0,Y0,X1,Y1 [--fit cover|contain|stretch] [--out FILE.png]
//
// PICTURE.png is the kit's true-size picture (<name>.png) or any 320 x 190 or 320 x 200 EGA picture (a game
// screenshot: there the picture starts 10 rows down). With --reference, IMAGE is a concept image of any size
// and format: it is resampled to the 320 x 190 picture as Pic.fromImage does and shown in its own colours, so
// the rulers give picture coordinates. The region is in picture pixels, inclusive; the crop is enlarged to
// about 900 pixels across.

import { writeFileSync } from 'node:fs';
import { Sheet, ruled, readAsIndices, loadImage, resample } from './image.mjs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const reference = opt('--reference');
const file = reference ?? args.find((a, i) => !a.startsWith('--') && !['--region', '--out', '--reference', '--fit'].includes(args[i - 1]));
if (!file || !opt('--region')) { console.error('usage: node zoom.mjs PICTURE.png --region X0,Y0,X1,Y1 [--out FILE.png]\n       node zoom.mjs --reference IMAGE --region X0,Y0,X1,Y1 [--fit cover|contain|stretch] [--out FILE.png]'); process.exit(2); }
const linear = reference ? resample(await loadImage(reference), { fit: opt('--fit') ?? 'cover' }) : null;
const g = reference ? { indices: new Uint8Array(320 * 190), width: 320, height: 190 } : await readAsIndices(file);
let [x0, y0, x1, y1] = opt('--region').split(',').map(Number);
x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(g.width - 1, x1); y1 = Math.min(g.height - 1, y1);
const w = x1 - x0 + 1, h = y1 - y0 + 1;
const sx = Math.max(3, Math.min(16, Math.floor(900 / w))), sy = sx * 1.2;
const sheet = new Sheet(22 + w * sx + 4, 12 + Math.round(h * sy) + 4);
ruled(sheet, g.indices, { sx, sy, grid: 0, region: [x0, y0, x1, y1], width: g.width, height: g.height, linear });
const out = opt('--out') ?? file.replace(/\.[a-z]+$/i, '') + `-zoom-${x0}-${y0}-${x1}-${y1}.png`;
writeFileSync(out, await sheet.png());
console.log(`${out}: columns ${x0}-${x1}, rows ${y0}-${y1}, each art pixel ${sx} x ${sy.toFixed(1)} screen pixels`);
