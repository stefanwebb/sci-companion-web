// Pictures in and out: EGA colour units, previews an agent can look at, and turning a concept image into units.

import { readFileSync, writeFileSync, mkdtempSync, existsSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, extname, dirname } from 'node:path';
import { encodeIndexedPNG, encodeRGBAPNG, decodePNG, isPNG } from '../../../../src/lib/image/png.js';
import { EGA_COLORS } from '../../../../src/lib/core/ega.js';
import { WIDTH, HEIGHT, PIXEL_ASPECT } from './shapes.mjs';

export { EGA_COLORS };

export const COLOUR_NAMES = ['black', 'blue', 'green', 'cyan', 'red', 'magenta', 'brown', 'lightGrey',
  'darkGrey', 'lightBlue', 'lightGreen', 'lightCyan', 'lightRed', 'lightMagenta', 'yellow', 'white'];

const ALIASES = { grey: 7, gray: 7, lightgray: 7, darkgray: 8, pink: 13, purple: 5, orange: 6, tan: 6, navy: 1, aqua: 3, teal: 3, lime: 10 };
const LOOKUP = new Map(COLOUR_NAMES.map((n, i) => [n.toLowerCase(), i]));
for (const [k, v] of Object.entries(ALIASES)) LOOKUP.set(k, v);

/** The index (0-15) of an EGA colour given by name ("lightGreen", "light green", "LIGHT_GREEN") or number. */
export function colour(spec) {
  if (typeof spec === 'number' && spec >= 0 && spec < 16) return spec | 0;
  const key = String(spec).replace(/[\s_-]/g, '').toLowerCase();
  const i = LOOKUP.get(key);
  if (i === undefined) throw new Error(`"${spec}" is not an EGA colour. The sixteen are: ${COLOUR_NAMES.join(', ')}`);
  return i;
}

/**
 * A colour unit: what a pic draws with. Either one EGA colour ("green") or a 50% checkerboard of two
 * ("green/lightGreen"), stored as one byte, (colour1 << 4) | colour2, as in a pic's palette. A pixel shows
 * colour1 where (x ^ y) is odd and colour2 elsewhere. Pairs given by name are put in one order (lower colour
 * index first) so that two areas in the same pair always line up; a number is used as it is.
 * @param {string|number} spec "green", "green/lightGreen", "black+blue", or a unit byte
 * @returns {number} 0-255
 */
export function unit(spec) {
  if (typeof spec === 'number') {
    if (!(spec >= 0 && spec <= 255)) throw new Error(`A colour unit is a byte, not ${spec}`);
    return spec | 0;
  }
  const parts = String(spec).split(/[\/+]/).map((s) => colour(s.trim()));
  if (parts.length === 1) return parts[0] * 17;
  if (parts.length !== 2) throw new Error(`"${spec}": a colour unit is one colour or two ("green/lightGreen")`);
  const a = Math.min(parts[0], parts[1]), b = Math.max(parts[0], parts[1]);
  return (a << 4) | b;
}

/** "green" or "green/lightGreen" for a unit byte. */
export function unitName(u) {
  const a = u >> 4, b = u & 15;
  return a === b ? COLOUR_NAMES[a] : `${COLOUR_NAMES[a]}/${COLOUR_NAMES[b]}`;
}

/** The EGA colour a unit shows at a pixel. */
export const shown = (u, x, y) => ((x ^ y) & 1 ? u >> 4 : u & 15);

/** The 16-colour picture (one colour index per pixel) a screen of units shows. */
export function unitsToIndices(units, width = WIDTH, height = HEIGHT) {
  const out = new Uint8Array(width * height);
  for (let y = 0, p = 0; y < height; y++) for (let x = 0; x < width; x++, p++) out[p] = shown(units[p], x, y);
  return out;
}

// ---- colour -----------------------------------------------------------------------------------------

const toLinear = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
function linearToOklab(r, g, b) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
const EGA_LINEAR = EGA_COLORS.map(([r, g, b]) => [toLinear(r), toLinear(g), toLinear(b)]);
const EGA_LAB = EGA_LINEAR.map(([r, g, b]) => linearToOklab(r, g, b));

/** What a unit looks like from a distance, in OKLab: the mix of its two colours' light. */
export function unitLab(u) {
  const a = EGA_LINEAR[u >> 4], b = EGA_LINEAR[u & 15];
  return linearToOklab((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2);
}

/** The sRGB colour a unit reads as from a distance: [r, g, b]. */
export function unitColour(u) {
  const a = EGA_LINEAR[u >> 4], b = EGA_LINEAR[u & 15];
  const enc = (v) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
  return [enc((a[0] + b[0]) / 2), enc((a[1] + b[1]) / 2), enc((a[2] + b[2]) / 2)];
}

/**
 * The units nearest to a colour, nearest first: what to paint an area of a concept image with.
 * @param {[number, number, number]} linear linear RGB @param {{count?: number, pairs?: string[]}} [options]
 * @returns {Array<[string, number]>} [unit name, distance]
 */
export function nearestUnits(linear, { count = 4, pairs = SIERRA_PAIRS, chroma = 2 } = {}) {
  // Hue counts for more in dark colours than plain distance allows: a dark navy is nearer black/blue than
  // black/darkGrey to the eye, though both are about as dark. So colourfulness is taken relative to lightness.
  const hue = ([L, a, b]) => [L, (a / (L + 0.25)) * 0.6, (b / (L + 0.25)) * 0.6];
  const want = hue(linearToOklab(linear[0], linear[1], linear[2]));
  const all = [...Array.from({ length: 16 }, (_, i) => i * 17), ...pairs.map(unit)];
  return all.map((u) => { const l = hue(unitLab(u)); return [unitName(u), Math.hypot(want[0] - l[0], chroma * (want[1] - l[1]), chroma * (want[2] - l[2]))]; })
    .sort((a, b) => a[1] - b[1]).slice(0, count).map(([n, d]) => [n, +d.toFixed(3)]);
}

/** How unlike the two colours of a pair are (0 for a solid): harsh pairs read as noise, not as a colour. */
export function unitContrast(u) {
  const a = EGA_LAB[u >> 4], b = EGA_LAB[u & 15];
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * The dither pairs Sierra's artists used, most used first (share of all painted area in 837 backgrounds).
 * Sticking to these keeps a picture in period; any two colours can be paired, but most other pairs look harsh.
 */
export const SIERRA_PAIRS = ['black/darkGrey', 'yellow/white', 'black/blue', 'black/green', 'green/lightGreen', 'black/brown',
  'brown/lightGrey', 'lightGrey/yellow', 'green/darkGrey', 'brown/darkGrey', 'black/red', 'blue/lightBlue', 'lightGrey/white',
  'lightGrey/darkGrey', 'black/magenta', 'red/brown', 'green/cyan', 'lightCyan/white', 'brown/lightRed', 'red/lightRed',
  'cyan/lightCyan', 'black/cyan', 'blue/darkGrey', 'lightBlue/lightCyan', 'cyan/darkGrey', 'blue/magenta', 'magenta/lightMagenta',
  'cyan/lightGrey', 'magenta/lightBlue', 'red/darkGrey', 'lightRed/yellow', 'red/magenta', 'green/brown', 'blue/cyan',
  'lightBlue/white', 'brown/yellow', 'magenta/darkGrey', 'lightGreen/yellow', 'lightMagenta/white', 'lightRed/white'];

// ---- reading images ---------------------------------------------------------------------------------

/**
 * Reads an image file as RGBA. PNG is read directly; anything else (JPEG, WebP, GIF, TIFF, BMP...) is first
 * converted with a tool the machine has: `sips` (macOS), ImageMagick (`magick` / `convert`) or `ffmpeg`.
 * @returns {Promise<{width: number, height: number, data: Uint8Array}>}
 */
export async function loadImage(path) {
  if (!existsSync(path)) throw new Error(`No such image: ${path}`);
  let bytes = new Uint8Array(readFileSync(path));
  if (!isPNG(bytes)) {
    const out = join(mkdtempSync(join(tmpdir(), 'egakit-')), 'image.png');
    const tries = [['sips', ['-s', 'format', 'png', path, '--out', out]], ['magick', [path, out]], ['convert', [path, out]], ['ffmpeg', ['-y', '-loglevel', 'error', '-i', path, out]]];
    let done = false;
    for (const [tool, args] of tries) {
      try { execFileSync(tool, args, { stdio: 'ignore' }); if (existsSync(out)) { done = true; break; } } catch { /* try the next tool */ }
    }
    if (!done) throw new Error(`${path} is not a PNG (it looks like ${extname(path) || 'another format'}) and no converter was found. Convert it to PNG first (sips, ImageMagick or ffmpeg).`);
    bytes = new Uint8Array(readFileSync(out));
    rmSync(dirname(out), { recursive: true, force: true });
  }
  const img = await decodePNG(bytes);
  return { width: img.width, height: img.height, data: img.data };
}

/**
 * Resamples an image to the 320 x 190 picture, averaging in linear light. Art pixels are 1.2 times as tall as
 * wide, so the picture's shape on the monitor is 320 : 228.
 * @param {{width, height, data}} image RGBA
 * @param {{fit?: 'cover'|'stretch'|'contain', width?: number, height?: number}} [options] `cover` (default)
 *   crops the image's longer side evenly, `contain` letterboxes with black, `stretch` ignores its shape
 * @returns {Float32Array} width * height * 3 linear RGB
 */
export function resample(image, { fit = 'cover', width = WIDTH, height = HEIGHT } = {}) {
  const out = new Float32Array(width * height * 3);
  const want = width / (height * PIXEL_ASPECT), have = image.width / image.height;
  let sx0 = 0, sy0 = 0, sw = image.width, sh = image.height;
  if (fit === 'cover') {
    if (have > want) { sw = image.height * want; sx0 = (image.width - sw) / 2; } else { sh = image.width / want; sy0 = (image.height - sh) / 2; }
  } else if (fit === 'contain') {
    if (have > want) { sh = image.width / want; sy0 = (image.height - sh) / 2; } else { sw = image.height * want; sx0 = (image.width - sw) / 2; }
  }
  const lut = Float32Array.from({ length: 256 }, (_, i) => toLinear(i));
  for (let y = 0; y < height; y++) {
    const ya = sy0 + (y / height) * sh, yb = sy0 + ((y + 1) / height) * sh;
    for (let x = 0; x < width; x++) {
      const xa = sx0 + (x / width) * sw, xb = sx0 + ((x + 1) / width) * sw;
      let r = 0, g = 0, b = 0, n = 0;
      const stepY = Math.max(1, (yb - ya) / 4), stepX = Math.max(1, (xb - xa) / 4);
      for (let yy = ya + stepY / 2; yy < yb; yy += stepY) {
        const iy = Math.floor(yy);
        if (iy < 0 || iy >= image.height) { n++; continue; }
        for (let xx = xa + stepX / 2; xx < xb; xx += stepX) {
          const ix = Math.floor(xx);
          n++;
          if (ix < 0 || ix >= image.width) continue;
          const o = (iy * image.width + ix) * 4;
          r += lut[image.data[o]]; g += lut[image.data[o + 1]]; b += lut[image.data[o + 2]];
        }
      }
      const o = (y * width + x) * 3;
      out[o] = r / (n || 1); out[o + 1] = g / (n || 1); out[o + 2] = b / (n || 1);
    }
  }
  return out;
}

/**
 * Chooses a colour unit for every pixel of a resampled image and tidies the result into flat areas.
 *
 * @param {Float32Array} rgb linear RGB from `resample`
 * @param {object} [options]
 * @param {'sierra'|'solid'|'all'|string[]} [options.pairs='sierra'] which dither pairs may be used: Sierra's
 *   own, none, every pair, or a list of unit names
 * @param {number} [options.maxUnits=20] keep only this many units, the most used (Sierra's median is 17)
 * @param {number} [options.harsh=0.15] how much a pair is held back for being made of two unlike colours
 * @param {number} [options.smooth=1] passes of a 3x3 majority filter, which removes speckle
 * @param {number} [options.minRegion=6] areas smaller than this many pixels are merged into a neighbour
 * @param {number} [options.saturation=1.2] colour boost before matching (concept art is usually duller than EGA)
 * @param {number} [options.chroma=2] how much more a difference of hue counts than one of lightness; lower it
 *   if dark areas come out too colourful, raise it if they come out grey
 * @returns {Uint8Array} one unit per pixel
 */
export function quantise(rgb, { pairs = 'sierra', maxUnits = 20, harsh = 0.15, smooth = 1, minRegion = 6, saturation = 1.2, chroma = 2, width = WIDTH, height = HEIGHT } = {}) {
  const n = width * height;
  let candidates = Array.from({ length: 16 }, (_, i) => i * 17);
  if (pairs === 'all') { for (let a = 0; a < 16; a++) for (let b = a + 1; b < 16; b++) candidates.push((a << 4) | b); }
  else if (pairs !== 'solid') candidates.push(...(pairs === 'sierra' ? SIERRA_PAIRS : pairs).map(unit));
  candidates = [...new Set(candidates)];
  const labs = candidates.map(unitLab), cost = candidates.map((u) => harsh * unitContrast(u) * 0.2);
  const lab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const [L, a, b] = linearToOklab(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]);
    lab[i * 3] = L; lab[i * 3 + 1] = a * saturation; lab[i * 3 + 2] = b * saturation;
  }
  const match = (allowed) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      let best = 0, bd = Infinity;
      for (const k of allowed) {
        const d = Math.hypot(lab[i * 3] - labs[k][0], chroma * (lab[i * 3 + 1] - labs[k][1]), chroma * (lab[i * 3 + 2] - labs[k][2])) + cost[k];
        if (d < bd) { bd = d; best = k; }
      }
      out[i] = best;
    }
    return out;
  };
  let pick = match(candidates.map((_, k) => k));
  const counts = new Int32Array(candidates.length);
  for (let i = 0; i < n; i++) counts[pick[i]]++;
  const kept = [...counts.keys()].filter((k) => counts[k] > 0).sort((a, b) => counts[b] - counts[a]).slice(0, maxUnits);
  if (kept.length < counts.filter((c) => c > 0).length) pick = match(kept);
  let units = new Uint8Array(n);
  for (let i = 0; i < n; i++) units[i] = candidates[pick[i]];

  // Majority filter: a pixel takes the commonest unit among itself and its eight neighbours when it is alone.
  for (let pass = 0; pass < smooth; pass++) {
    const next = units.slice();
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const tally = new Map();
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = Math.min(width - 1, Math.max(0, x + dx)), yy = Math.min(height - 1, Math.max(0, y + dy));
        const u = units[yy * width + xx];
        tally.set(u, (tally.get(u) ?? 0) + (dx === 0 && dy === 0 ? 1.5 : 1));
      }
      let best = units[y * width + x], bc = 0;
      for (const [u, c] of tally) if (c > bc) { bc = c; best = u; }
      next[y * width + x] = best;
    }
    units = next;
  }
  mergeSmallRegions(units, width, height, minRegion);
  return units;
}

/** Merges every 4-connected area smaller than `min` pixels into the neighbour it shares the longest border with. */
export function mergeSmallRegions(units, width, height, min) {
  if (min <= 1) return;
  const n = width * height;
  for (let round = 0; round < 3; round++) {
    const seen = new Uint8Array(n);
    let changed = false;
    for (let s = 0; s < n; s++) {
      if (seen[s]) continue;
      const u = units[s], piece = [s], border = new Map();
      seen[s] = 1;
      for (let k = 0; k < piece.length; k++) {
        const p = piece[k], x = p % width;
        for (const q of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width]) {
          if (q < 0 || q >= n) continue;
          if (units[q] === u) { if (!seen[q]) { seen[q] = 1; piece.push(q); } } else border.set(units[q], (border.get(units[q]) ?? 0) + 1);
        }
      }
      if (piece.length < min && border.size) {
        let to = u, bc = 0;
        for (const [v, c] of border) if (c > bc) { bc = c; to = v; }
        for (const p of piece) units[p] = to;
        changed = true;
      }
    }
    if (!changed) break;
  }
}

// ---- previews ---------------------------------------------------------------------------------------

// 3 x 5 digits for the rulers.
const DIGITS = ['111101101101111', '010110010010111', '111001111100111', '111001111001111', '101101111001001',
  '111100111001111', '111100111101111', '111001001001001', '111101111101111', '111101111001111'];

/** An RGBA canvas with nearest-neighbour blits and tiny numerals: enough to compose previews. */
export class Sheet {
  constructor(width, height, background = [24, 24, 28]) {
    this.width = width; this.height = height;
    this.data = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) this.data.set([background[0], background[1], background[2], 255], i * 4);
  }

  set(x, y, [r, g, b], alpha = 1) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const o = (y * this.width + x) * 4;
    this.data[o] = this.data[o] * (1 - alpha) + r * alpha;
    this.data[o + 1] = this.data[o + 1] * (1 - alpha) + g * alpha;
    this.data[o + 2] = this.data[o + 2] * (1 - alpha) + b * alpha;
  }

  rect(x0, y0, w, h, colour, alpha = 1) {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) this.set(x, y, colour, alpha);
  }

  /** Draws a 16-colour picture enlarged by (sx, sy), its top left corner at (ox, oy). */
  blit(indices, width, height, ox, oy, sx, sy, palette = EGA_COLORS) {
    const outW = Math.round(width * sx), outH = Math.round(height * sy);
    for (let y = 0; y < outH; y++) {
      const srcY = Math.min(height - 1, Math.floor(y / sy));
      for (let x = 0; x < outW; x++) this.set(ox + x, oy + y, palette[indices[srcY * width + Math.min(width - 1, Math.floor(x / sx))]]);
    }
  }

  /** Draws linear RGB (as from `resample`) enlarged. */
  blitLinear(rgb, width, height, ox, oy, sx, sy) {
    const enc = (v) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
    const outW = Math.round(width * sx), outH = Math.round(height * sy);
    for (let y = 0; y < outH; y++) {
      const srcY = Math.min(height - 1, Math.floor(y / sy));
      for (let x = 0; x < outW; x++) {
        const o = (srcY * width + Math.min(width - 1, Math.floor(x / sx))) * 3;
        this.set(ox + x, oy + y, [enc(rgb[o]), enc(rgb[o + 1]), enc(rgb[o + 2])]);
      }
    }
  }

  number(value, x, y, colour = [255, 255, 255], scale = 1) {
    const text = String(value);
    for (let i = 0; i < text.length; i++) {
      const glyph = DIGITS[+text[i]];
      if (!glyph) continue;
      for (let gy = 0; gy < 5; gy++) for (let gx = 0; gx < 3; gx++) {
        if (glyph[gy * 3 + gx] === '1') this.rect(x + (i * 4 + gx) * scale, y + gy * scale, scale, scale, colour);
      }
    }
    return text.length * 4 * scale;
  }

  async png() { return encodeRGBAPNG({ width: this.width, height: this.height, data: this.data }); }
}

/**
 * A picture enlarged to the shape it has on a 4:3 monitor, with rulers: column numbers along the top, row
 * numbers down the left, a tick every 10 pixels and a faint line every `grid` pixels. This is the view to plan
 * coordinates on.
 * @param {Sheet} sheet @param {Uint8Array} indices 16-colour picture
 * @param {object} [options] `ox`, `oy` where the ruled picture goes, `sx`, `sy` enlargement, `grid` spacing of
 *   the faint lines (0 for none), `bars` priority band rows to mark on the left, `region` [x0, y0, x1, y1] to show
 * @returns {{width: number, height: number}} the size used, rulers included
 */
export function ruled(sheet, indices, { ox = 0, oy = 0, sx = 3, sy = 3.6, grid = 40, palette = EGA_COLORS, region, width = WIDTH, height = HEIGHT, linear = null } = {}) {
  const [x0, y0, x1, y1] = region ?? [0, 0, width - 1, height - 1];
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const margin = 22, top = 12;
  if (linear) {
    // A true-colour picture (linear RGB, as from `resample`) instead of a 16-colour one.
    const crop = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) crop[(y * w + x) * 3 + c] = linear[((y0 + y) * width + x0 + x) * 3 + c];
    sheet.blitLinear(crop, w, h, ox + margin, oy + top, sx, sy);
  } else {
    const crop = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) crop[y * w + x] = indices[(y0 + y) * width + x0 + x];
    sheet.blit(crop, w, h, ox + margin, oy + top, sx, sy, palette);
  }
  const step = w <= 80 ? 5 : w <= 170 ? 10 : 20;
  const light = [235, 235, 235];
  for (let x = Math.ceil(x0 / 5) * 5; x <= x1; x += 5) {
    const px = ox + margin + Math.round((x - x0 + 0.5) * sx);
    const major = x % step === 0;
    sheet.rect(px, oy + top - (major ? 4 : 2), 1, major ? 4 : 2, light);
    if (major) sheet.number(x, px - String(x).length * 2, oy + 1, light);
    if (grid && x % grid === 0 && x > x0) for (let y = 0; y < Math.round(h * sy); y += 2) sheet.set(px, oy + top + y, [255, 255, 255], 0.35);
  }
  const stepY = h <= 60 ? 5 : h <= 120 ? 10 : 20;
  for (let y = Math.ceil(y0 / 5) * 5; y <= y1; y += 5) {
    const py = oy + top + Math.round((y - y0 + 0.5) * sy);
    const major = y % stepY === 0;
    sheet.rect(ox + margin - (major ? 4 : 2), py, major ? 4 : 2, 1, light);
    if (major) sheet.number(y, ox + margin - 6 - String(y).length * 4, py - 2, light);
    if (grid && y % grid === 0 && y > y0) for (let x = 0; x < Math.round(w * sx); x += 2) sheet.set(ox + margin + x, py, [255, 255, 255], 0.35);
  }
  return { width: margin + Math.round(w * sx), height: top + Math.round(h * sy) };
}

/** Writes a 16-colour picture as an indexed PNG at its true size (320 x 190, exact EGA colours). */
export async function writeIndexedPNG(path, indices, width = WIDTH, height = HEIGHT) {
  writeFileSync(path, await encodeIndexedPNG({ width, height, pixels: indices, palette: EGA_COLORS, pixelAspect: PIXEL_ASPECT }));
}

/**
 * Reads a picture back as EGA colour indices: an exported pic PNG, a screenshot or an enlarged render of one.
 * Every pixel is matched to the nearest EGA colour; an enlarged picture is sampled at the middle of each art pixel.
 * @returns {Promise<{indices: Uint8Array, width: number, height: number, offPalette: number}>}
 */
export async function readAsIndices(path, { width = WIDTH } = {}) {
  const img = await loadImage(path);
  const scale = img.width / width;
  // 190 or 200 rows, enlarged by the same factor as the columns or by 1.2 times as much (the monitor's shape).
  let height = 190, err = Infinity;
  for (const h of [190, 200]) for (const k of [1, PIXEL_ASPECT]) {
    const e = Math.abs(img.height / (scale * k) - h);
    if (e < err) { err = e; height = h; }
  }
  if (err > 3) throw new Error(`${path} is ${img.width} x ${img.height}: not a 320 x 190 (or 320 x 200) picture or an enlargement of one`);
  const sy = img.height / height;
  const indices = new Uint8Array(width * height);
  let off = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (Math.min(img.height - 1, Math.floor((y + 0.5) * sy)) * img.width + Math.min(img.width - 1, Math.floor((x + 0.5) * scale))) * 4;
    let best = 0, bd = Infinity;
    for (let i = 0; i < 16; i++) {
      const d = (EGA_COLORS[i][0] - img.data[o]) ** 2 + (EGA_COLORS[i][1] - img.data[o + 1]) ** 2 + (EGA_COLORS[i][2] - img.data[o + 2]) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    if (bd > 300) off++;
    indices[y * width + x] = best;
  }
  return { indices, width, height, offPalette: off / (width * height) };
}

/**
 * How far a picture is from a reference image, as the eye sees both from a distance: the mean OKLab distance
 * between the two after a blur that melts dither into colour. 0 is identical; about 0.05 is a close match,
 * 0.15 a different picture.
 * @param {Uint8Array} indices 16-colour picture @param {Float32Array} reference linear RGB, same size
 * @returns {{distance: number, lightness: number, regions: Array<{name, distance, lightness}>, rows: Float32Array}}
 *   `lightness` is how much lighter (+) or darker (-) the picture is than the reference, in OKLab lightness (0-1)
 */
export function distanceToReference(indices, reference, width = WIDTH, height = HEIGHT) {
  const n = width * height;
  const mine = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) mine.set(EGA_LINEAR[indices[i]], i * 3);
  const blur = (src) => {
    const out = new Float32Array(src.length), r = 2;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      let a = 0, b = 0, c = 0, k = 0;
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
        const o = (yy * width + xx) * 3;
        a += src[o]; b += src[o + 1]; c += src[o + 2]; k++;
      }
      const o = (y * width + x) * 3;
      out[o] = a / k; out[o + 1] = b / k; out[o + 2] = c / k;
    }
    return out;
  };
  const A = blur(mine), B = blur(reference);
  let total = 0, lightness = 0;
  const rows = new Float32Array(height);
  // Nine regions, three by three: where the picture is furthest from the reference, and whether lighter or darker.
  const regions = Array.from({ length: 9 }, () => ({ d: 0, l: 0, n: 0 }));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const p = linearToOklab(A[o], A[o + 1], A[o + 2]), q = linearToOklab(B[o], B[o + 1], B[o + 2]);
      const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      total += d; rows[y] += d / width; lightness += p[0] - q[0];
      const g = regions[Math.min(2, Math.floor((y * 3) / height)) * 3 + Math.min(2, Math.floor((x * 3) / width))];
      g.d += d; g.l += p[0] - q[0]; g.n++;
    }
  }
  const names = ['top left', 'top middle', 'top right', 'middle left', 'centre', 'middle right', 'bottom left', 'bottom middle', 'bottom right'];
  return {
    distance: total / n, rows, lightness: lightness / n,
    regions: regions.map((g, i) => ({ name: names[i], distance: g.d / g.n, lightness: g.l / g.n })),
  };

}
