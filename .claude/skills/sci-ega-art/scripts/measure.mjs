// How a picture is measured, and Sierra's ranges to compare it with. Used by egakit's save() and by check.mjs.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const NAMES = ['black', 'blue', 'green', 'cyan', 'red', 'magenta', 'brown', 'lightGrey',
  'darkGrey', 'lightBlue', 'lightGreen', 'lightCyan', 'lightRed', 'lightMagenta', 'yellow', 'white'];
const NEUTRAL = new Set([0, 7, 8, 15]);

/**
 * Measures a picture.
 * @param {Uint8Array} idx one EGA colour index per pixel @param {number} W @param {number} H
 */
export function measure(idx, W = 320, H = 190) {
  const at = (x, y) => idx[y * W + x], n = W * H;
  // Dither: a pixel belongs to a 50% checkerboard if a 2x2 block it is in reads a b / b a with a != b.
  const pair = new Int16Array(n).fill(-1);
  for (let y = 0; y < H - 1; y++) for (let x = 0; x < W - 1; x++) {
    const a = at(x, y), b = at(x + 1, y);
    if (a !== b && at(x + 1, y + 1) === a && at(x, y + 1) === b) {
      const id = 16 + Math.min(a, b) * 16 + Math.max(a, b);
      pair[y * W + x] = pair[y * W + x + 1] = pair[(y + 1) * W + x] = pair[(y + 1) * W + x + 1] = id;
    }
  }
  const unit = new Int16Array(n);
  let dithered = 0;
  for (let i = 0; i < n; i++) { unit[i] = pair[i] >= 0 ? pair[i] : idx[i]; if (pair[i] >= 0) dithered++; }
  const hist = new Array(16).fill(0);
  for (let i = 0; i < n; i++) hist[idx[i]]++;
  const share = hist.map((v) => v / n);
  const colours = share.filter((s) => s >= 0.002).length;
  const neutral = [...NEUTRAL].reduce((a, c) => a + share[c], 0);
  const units = new Map();
  for (let i = 0; i < n; i++) units.set(unit[i], (units.get(unit[i]) ?? 0) + 1);
  const unitList = [...units].sort((a, b) => b[1] - a[1]);
  const unitsUsed = unitList.filter(([, c]) => c / n >= 0.002).length;
  const ditherPairs = unitList.filter(([u, c]) => u >= 16 && c / n >= 0.002).length;
  const unitName = (u) => (u < 16 ? NAMES[u] : `${NAMES[(u - 16) >> 4]}/${NAMES[(u - 16) & 15]}`);
  // Detail: changes between units, by row and column.
  const edgeRow = new Array(H).fill(0), edgeCol = new Array(W).fill(0);
  for (let y = 0; y < H - 1; y++) for (let x = 0; x < W - 1; x++) {
    const u = unit[y * W + x];
    if (u !== unit[y * W + x + 1] || u !== unit[(y + 1) * W + x]) { edgeRow[y]++; edgeCol[x]++; }
  }
  const meanRow = edgeRow.slice(0, H - 1).reduce((a, b) => a + b, 0) / (H - 1) || 1;
  const band = (from, to) => { let s = 0, k = 0; for (let y = Math.floor(from * H); y < Math.floor(to * H) && y < H - 1; y++) { s += edgeRow[y]; k++; } return k ? s / k / meanRow : 0; };
  let sx = 0, st = 0, sy = 0;
  edgeCol.forEach((v, i) => { sx += v * i; st += v; });
  edgeRow.forEach((v, i) => { sy += v * i; });
  // One-pixel lines: a solid pixel whose two opposite neighbours match each other and not it.
  let thin = 0, thinDark = 0;
  const darker = (c, around) => c === 0 || (c < 8 && around === c + 8) || (c === 8 && (around === 7 || around === 15)) || (c === 7 && around === 15);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x; if (pair[i] >= 0) continue;
    const c = idx[i], l = unit[i - 1], r = unit[i + 1], u = unit[i - W], d = unit[i + W];
    let around = -1;
    if (l === r && l !== c && l < 16) around = l; else if (u === d && u !== c && u < 16) around = u;
    if (around >= 0) { thin++; if (darker(c, around)) thinDark++; }
  }
  // Dark frame: how much darker the left and right edges are than the middle (Sierra framed its scenes).
  const lum = [0, 0.1, 0.35, 0.45, 0.2, 0.25, 0.3, 0.65, 0.3, 0.45, 0.8, 0.85, 0.55, 0.6, 0.9, 1];
  const meanLum = (x0, x1, y0, y1) => { let s = 0, k = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += lum[idx[y * W + x]]; k++; } return s / k; };
  const edges = (meanLum(0, 40, 0, H) + meanLum(W - 40, W, 0, H)) / 2, middle = meanLum(100, 220, 40, 150);
  // Sky: rows from the top whose commonest unit is a sky colour.
  const skyColours = [1, 9, 3, 11, 15, 4, 12, 5, 13, 14];
  const skyUnits = new Set(skyColours);
  for (const a of skyColours) for (const b of skyColours) if (a < b) skyUnits.add(16 + a * 16 + b);
  const rowMode = (y) => { const m = new Map(); for (let x = 0; x < W; x++) { const u = unit[y * W + x]; m.set(u, (m.get(u) ?? 0) + 1); } return [...m].sort((a, b) => b[1] - a[1])[0][0]; };
  let skyRows = 0;
  while (skyRows < H && skyUnits.has(rowMode(skyRows))) skyRows++;
  // The largest single flat area: a picture that is one big fill reads as empty.
  const seen = new Uint8Array(n);
  let largest = 0;
  for (let s = 0; s < n; s++) {
    if (seen[s]) continue;
    const u = unit[s], stack = [s];
    let size = 0;
    seen[s] = 1;
    while (stack.length) {
      const p = stack.pop(), x = p % W;
      size++;
      if (x > 0 && !seen[p - 1] && unit[p - 1] === u) { seen[p - 1] = 1; stack.push(p - 1); }
      if (x < W - 1 && !seen[p + 1] && unit[p + 1] === u) { seen[p + 1] = 1; stack.push(p + 1); }
      if (p >= W && !seen[p - W] && unit[p - W] === u) { seen[p - W] = 1; stack.push(p - W); }
      if (p + W < n && !seen[p + W] && unit[p + W] === u) { seen[p + W] = 1; stack.push(p + W); }
    }
    if (size > largest) largest = size;
  }
  return {
    size: [W, H], colours, unitsUsed, ditherPairs,
    black: share[0], neutral, dithered: dithered / n,
    detailDensity: st / n, detailTop: band(0, 0.16), detailMiddle: band(0.26, 0.58), detailBottom: band(0.84, 1),
    detailX: st ? sx / st / W : NaN, detailY: st ? sy / st / H : NaN,
    thinLines: thin / n, thinDarkShare: thin ? thinDark / thin : NaN,
    frameDarkness: middle - edges, largestArea: largest / n,
    skyRows: skyRows ? skyRows / H : NaN,
    shares: Object.fromEntries(share.map((s, i) => [NAMES[i], +s.toFixed(4)]).filter(([, s]) => s > 0)),
    topUnits: unitList.slice(0, 8).map(([u, c]) => [unitName(u), +(c / n).toFixed(3)]),
  };
}

/** Counts from a pic's commands and its priority and control screens. */
export function vectorStats(commands, bytes, priority, control) {
  let lines = 0, fills = 0, penMarks = 0;
  for (const c of commands) { if (c.type === 'line') lines++; else if (c.type === 'fill') fills++; else if (c.type === 'pattern') penMarks++; }
  const n = priority.length;
  let pri = 0, ctl = 0;
  const priValues = new Set(), ctlValues = new Set();
  for (let i = 0; i < n; i++) {
    if (priority[i]) { pri++; priValues.add(priority[i]); }
    if (control[i]) { ctl++; ctlValues.add(control[i]); }
  }
  return { commands: commands.length, bytes, lines, fills, penMarks, priorityCover: pri / n, priorities: priValues.size, controlCover: ctl / n, controls: ctlValues.size };
}

const pct = (v) => `${(100 * v).toFixed(0)}%`;
const METRICS = {
  colours: { label: 'EGA colours used (each over 0.2% of the picture)', fmt: (v) => v.toFixed(0) },
  unitsUsed: { label: 'colour units (solids and pairs)', fmt: (v) => v.toFixed(0) },
  black: { label: 'black pixels', fmt: pct },
  neutral: { label: 'neutral pixels (black, greys, white)', fmt: pct },
  dithered: { label: 'dithered area', fmt: pct },
  ditherPairs: { label: 'dither pairs', fmt: (v) => v.toFixed(0) },
  detailDensity: { label: 'detail (edges per pixel)', fmt: (v) => v.toFixed(3) },
  detailTop: { label: 'detail in the top sixth, against the average', fmt: (v) => v.toFixed(2), only: 'high' },
  detailMiddle: { label: 'detail in rows 50-110, against the average', fmt: (v) => v.toFixed(2), only: 'low' },
  detailBottom: { label: 'detail in the bottom sixth, against the average', fmt: (v) => v.toFixed(2), only: 'high' },
  detailX: { label: 'centre of detail across the picture (0 left, 1 right)', fmt: (v) => v.toFixed(2) },
  thinLines: { label: 'one-pixel line pixels', fmt: (v) => `${(100 * v).toFixed(1)}%`, only: 'low' },
  largestArea: { label: 'largest single flat area', fmt: pct, only: 'high' },
  frameDarkness: { label: 'edges darker than the middle by', fmt: (v) => v.toFixed(2), only: 'low' },
  skyRows: { label: 'sky rows at the top', fmt: pct, only: 'high' },
  lines: { label: 'line commands', fmt: (v) => v.toFixed(0), commands: true },
  fills: { label: 'fill commands', fmt: (v) => v.toFixed(0), commands: true },
  bytes: { label: 'pic size in bytes', fmt: (v) => v.toFixed(0), commands: true },
  priorityCover: { label: 'picture with a priority', fmt: pct, only: 'high' },
  controlCover: { label: 'picture with a control colour', fmt: pct },
};

export function loadReference() {
  try { return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'reference.json'), 'utf8')); } catch { return null; }
}

/**
 * Rows of {key, label, shown, range, verdict: 'low'|'ok'|'high'|''} for a measured picture.
 * `commands: false` leaves out the counts of lines, fills and bytes: the kit writes a pic's commands its own
 * way, so those only compare like with like for a pic an artist drew.
 */
export function compare(m, ref, style = 'any', { commands = true } = {}) {
  const r = ref?.[style] ?? ref?.any;
  const rows = [];
  for (const [key, def] of Object.entries(METRICS)) {
    const v = m[key];
    if (!Number.isFinite(v) || (def.commands && !commands)) continue;
    const q = r?.[key];
    let verdict = '';
    if (q && q.n) verdict = v < q.p10 ? 'low' : v > q.p90 ? 'high' : 'ok';
    // Some measures only matter on one side: a picture cannot have too little of one flat area.
    if (def.only && verdict !== def.only) verdict = verdict ? 'ok' : '';
    rows.push({ key, label: def.label, value: v, shown: def.fmt(v), range: q ? `Sierra ${def.fmt(q.p10)} to ${def.fmt(q.p90)}, median ${def.fmt(q.p50)}` : '', verdict });
  }
  return rows;
}

