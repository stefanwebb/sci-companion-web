// egakit: paint a Sierra SCI0 EGA background and get a real pic resource out.
//
// You paint on a 320 x 190 canvas in picture space, back to front, with colour units (an EGA colour or a 50%
// checkerboard of two): polygons, one-pixel lines, pen marks, plus the priority and control screens. The kit
// then writes the pic as the interpreter needs it - outlines first, one flood fill per area, pen marks and
// loose lines last - and checks the result pixel for pixel against the app's own pic renderer.
//
//   import { Pic, Stage, shapes } from '<skill>/scripts/egakit.mjs';
//   const p = new Pic();
//   p.rect(0, 0, 319, 60, 'lightBlue');
//   p.poly(shapes.scallopBand(0, 319, 70, 100, { seed: 3 }), 'green', { outline: 'black' });
//   await p.save('out/meadow', { number: 5 });
//
// See references/kit.md for every call.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Game, ResourceType, makePatchFile, parsePatchFile } from '../../../../src/lib/core/game.js';
import { sciVersion0 } from '../../../../src/lib/core/version.js';
import { readPic, writePic, EGA_PALETTE_SIZE } from '../../../../src/lib/resources/pic.js';
import { drawPic, createPicScreens, drawCommandOverride } from '../../../../src/lib/resources/pic-render.js';
import * as shapes from './shapes.mjs';
import { Stage, rng, WIDTH, HEIGHT, PIXEL_ASPECT } from './shapes.mjs';
import { traceScreen, pixelsToRuns, linePixels, nearestOrder } from './trace.mjs';
import {
  unit, unitName, colour, shown, unitsToIndices, COLOUR_NAMES, SIERRA_PAIRS, EGA_COLORS, Sheet, ruled, writeIndexedPNG,
  loadImage, resample, quantise, distanceToReference, unitColour, nearestUnits,
} from './image.mjs';
import { measure, compare, loadReference, vectorStats } from './measure.mjs';

export { Stage, shapes, rng, unit, unitName, colour, COLOUR_NAMES, SIERRA_PAIRS, WIDTH, HEIGHT, PIXEL_ASPECT };

const W = WIDTH, H = HEIGHT, N = W * H;
const BLANK = 0xff;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/** Names of the 16 control colours, as scripts test them (ctlBLACK ... ctlWHITE). */
export const CONTROL_NAMES = COLOUR_NAMES;

/**
 * The first row of each priority band 1-14, as an SCI0 interpreter works them out for a 190-row picture
 * (ScummVM's GfxPorts::priorityBandsInit(14, 42, 190)): rows 0-41 are band 0, 42-52 band 1 ... 180-189 band 14.
 * (SCI Companion's pic editor draws its band lines a row lower at five of these; the earliest SCI0
 * interpreters, with 15 bands down to row 200, differ by a row at three. Keep a thing's base row a couple of
 * rows inside its band and none of that matters.)
 */
export const BAND_ROWS = Object.freeze(Array.from({ length: 14 }, (_, k) => { let y = 42; while (1 + Math.trunc(((y - 42) * 2000) / 21142) < k + 1) y++; return y; }));

/** The priority band (0-14) of a row: what an actor standing with its feet on that row is drawn with. */
export function bandOf(row) {
  const y = Math.round(row);
  return y < 42 ? 0 : Math.min(14, 1 + Math.trunc(((y - 42) * 2000) / 21142));
}

/** The first row of a priority band. */
export function bandTop(band) { return band <= 0 ? 0 : BAND_ROWS[Math.min(band, 14) - 1]; }

function readGameFolder(dir) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`No such game folder: ${dir}`);
  const files = new Map();
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && e.name !== '.DS_Store') files.set(e.name, new Uint8Array(readFileSync(join(dir, e.name))));
  }
  if (![...files.keys()].some((n) => n.toLowerCase() === 'resource.map')) throw new Error(`${dir} has no resource.map: point at the game folder itself`);
  return files;
}

const VISUAL = 0, PRIORITY = 1, CONTROL = 2;

export class Pic {
  constructor() {
    /** Colour unit of every pixel of the visual screen (0xff: blank, which shows white). */
    this.vis = new Uint8Array(N).fill(BLANK);
    /** Priority (0-15) of every pixel. */
    this.pri = new Uint8Array(N);
    /** Control colour (0-15) of every pixel. */
    this.ctl = new Uint8Array(N);
    /** First rows of priority bands 1-14. */
    this.bars = [...BAND_ROWS];
    /** Set by fromGame / fromFile: the pic being modified. */
    this.base = null;
    /** Set by fromImage / attachReference: the concept picture, 320 x 190 linear RGB. */
    this.reference = null;
    this.number = null;
    this._ops = [];
    this._initial = null;
    this._clip = null;
    this._scratch = createPicScreens(W, H, { undithered: true });
    this._rng = rng(12345);
    this._mask = new Uint8Array(N);
    /** 1 where something has been painted on the visual screen (white paint and blank canvas look the same). */
    this._painted = new Uint8Array(N);
    this._pairLines = 0;
    this._pairLineSections = [];
    this._sections = [];
  }

  // ---- starting points -----------------------------------------------------------------------------

  /**
   * Opens a pic of a game to modify it. What you paint is added to the pic's own commands (see `save`).
   * @param {string} gameDir the folder with resource.map @param {number} number the pic's number
   */
  static fromGame(gameDir, number) {
    const game = new Game(readGameFolder(gameDir));
    const blob = game.get(ResourceType.Pic, number);
    if (!blob) throw new Error(`${gameDir} has no pic ${number}. Its pics: ${game.list(ResourceType.Pic).map((b) => b.number).join(', ') || 'none'}`);
    const model = readPic(blob.data, game.version);
    if (model.isVGA) throw new Error(`Pic ${number} of ${gameDir} is a VGA pic (a 256-colour bitmap). This kit draws EGA vector pics: SCI0 games.`);
    const p = new Pic();
    p._setBase(model.commands, { number, gameDir });
    return p;
  }

  /** Opens a pic patch file (pic.005) or raw pic data to modify it. */
  static fromFile(path) {
    const bytes = new Uint8Array(readFileSync(path));
    const patch = parsePatchFile(bytes, ResourceType.Pic);
    const model = readPic(patch ? patch.payload : bytes, sciVersion0);
    const p = new Pic();
    const m = /(\d+)\D*$/.exec(basename(path));
    p._setBase(model.commands, { number: m ? +m[1] : null, file: path });
    return p;
  }

  /**
   * Starts from a concept image: it is resampled to 320 x 190, matched to EGA colour units and tidied into
   * flat areas, which become the canvas; the image itself is kept as the reference `save` compares against.
   * Paint over whatever the conversion got wrong. Options: those of `resample` (fit) and `quantise` (pairs,
   * maxUnits, smooth, minRegion, saturation, harsh), plus `paint: false` to keep the canvas blank and use the
   * image as a reference only.
   */
  static async fromImage(path, options = {}) {
    const p = new Pic();
    await p.attachReference(path, options);
    if (options.paint !== false) {
      p.vis.set(quantise(p.reference, options));
      p._painted.fill(1);
      p._initial = { vis: p.vis.slice(), pri: p.pri.slice(), ctl: p.ctl.slice() };
    }
    return p;
  }

  /** Keeps an image as the reference to compare the picture with (it is not painted). */
  async attachReference(path, options = {}) {
    this.reference = resample(await loadImage(path), options);
    return this;
  }

  _setBase(commands, meta) {
    this.base = { commands: commands.map((c) => ({ ...c })), ...meta };
    this.number = meta.number ?? null;
    this._render();
  }

  _render() {
    const r = drawPic({ isVGA: false, width: W, height: H, commands: this.base.commands, palette: null }, { undithered: true });
    this.vis.set(r.visual); this.pri.set(r.priority); this.ctl.set(r.control);
    for (let q = 0; q < N; q++) this._painted[q] = r.visual[q] !== BLANK || (r.aux[q] & 1) ? 1 : 0;
    this._initial = { vis: this.vis.slice(), pri: this.pri.slice(), ctl: this.ctl.slice() };
  }

  /**
   * Edits the commands of the pic being modified (delete a range, change a colour): `fn` gets the array and
   * returns the new one. Do this before painting anything; the canvas is redrawn from the result.
   */
  editCommands(fn) {
    if (!this.base) throw new Error('editCommands is for a pic opened with fromGame or fromFile');
    if (this._ops.length) throw new Error('Edit the commands before painting: the canvas is redrawn from them');
    this.base.commands = fn(this.base.commands.slice()) ?? this.base.commands;
    this._render();
    return this;
  }

  // ---- low level -----------------------------------------------------------------------------------

  _screen(s) { return s === VISUAL ? this.vis : s === PRIORITY ? this.pri : this.ctl; }

  /** Pixels a list of native commands draws, found by running the app's own renderer on a scratch screen. */
  _sim(cmds) {
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (const c of cmds) {
      if (c.type === 'line') {
        x0 = Math.min(x0, c.xFrom, c.xTo); x1 = Math.max(x1, c.xFrom, c.xTo);
        y0 = Math.min(y0, c.yFrom, c.yTo); y1 = Math.max(y1, c.yFrom, c.yTo);
      } else {
        x0 = Math.min(x0, c.x - 17); x1 = Math.max(x1, c.x + 17);
        y0 = Math.min(y0, c.y - 17); y1 = Math.max(y1, c.y + 17);
      }
    }
    x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(W - 1, x1); y1 = Math.min(H - 1, y1);
    const v = this._scratch.visual;
    for (let y = y0; y <= y1; y++) v.fill(0x10, y * W + x0, y * W + x1 + 1);
    for (const c of cmds) drawCommandOverride(c, this._scratch, { color: 0x20, drawEnable: 1 });
    const out = [];
    for (let y = y0; y <= y1; y++) for (let p = y * W + x0, e = y * W + x1; p <= e; p++) if (v[p] === 0x20) out.push(p);
    return out;
  }

  /** The pixels of a closed outline: its edges as the interpreter draws lines, plus everything inside. */
  _polyPixels(points) {
    const pts = points.map(([x, y]) => [Math.round(x), Math.round(y)]);
    if (pts.length < 3) throw new Error('An outline needs at least three points');
    const mask = this._mask;
    const touched = [];
    const put = (p) => { if (!mask[p]) { mask[p] = 1; touched.push(p); } };
    let yMin = Infinity, yMax = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      yMin = Math.min(yMin, a[1]); yMax = Math.max(yMax, a[1]);
      // Clip far-off edges before walking them pixel by pixel.
      if (Math.max(a[0], b[0]) < 0 || Math.min(a[0], b[0]) >= W || Math.max(a[1], b[1]) < 0 || Math.min(a[1], b[1]) >= H) continue;
      const px = linePixels(a[0], a[1], b[0], b[1]);
      for (let k = 0; k < px.length; k += 2) {
        const x = px[k], y = px[k + 1];
        if (x >= 0 && y >= 0 && x < W && y < H) put(y * W + x);
      }
    }
    for (let y = Math.max(0, yMin); y <= Math.min(H - 1, yMax); y++) {
      const xs = [];
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
      }
      xs.sort((m, n) => m - n);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        for (let x = Math.max(0, Math.ceil(xs[k])); x <= Math.min(W - 1, Math.floor(xs[k + 1])); x++) put(y * W + x);
      }
    }
    for (const p of touched) mask[p] = 0;
    return touched;
  }

  _paint(screen, pixels, value, stroke = false, cmds = null) {
    let px = pixels;
    if (this._clip) {
      px = pixels.filter((p) => this._clip[p]);
      if (px.length !== pixels.length) stroke = false;
    }
    if (!px.length) return;
    const buf = this._screen(screen);
    if (screen === VISUAL) for (const p of px) this._painted[p] = 1;
    if (typeof value === 'number') for (const p of px) buf[p] = value;
    else for (let i = 0; i < px.length; i++) buf[px[i]] = value[i];
    this._ops.push({ screen, px: Int32Array.from(px), value, stroke, cmds });
  }

  _priorityValue(spec, pixels) {
    if (spec === true || spec === 'base') {
      let low = 0;
      for (const p of pixels) low = Math.max(low, (p / W) | 0);
      return bandOf(low);
    }
    if (typeof spec === 'object' && spec) return bandOf(spec.base);
    if (!(spec >= 0 && spec <= 15)) throw new Error(`A priority is 0-15, "base" or {base: row}; got ${spec}`);
    return spec | 0;
  }

  _extras(pixels, { pri, ctl } = {}) {
    if (pri !== undefined && pri !== false && pixels.length) this._paint(PRIORITY, pixels, this._priorityValue(pri, pixels));
    if (ctl !== undefined && ctl !== false && pixels.length) this._paint(CONTROL, pixels, typeof ctl === 'string' ? colour(ctl) : ctl | 0);
  }

  // ---- drawing on the visual screen ------------------------------------------------------------------

  /**
   * A filled outline. Edges are the interpreter's own one-pixel lines between the (rounded) points, so a
   * polygon covers exactly what its outline encloses.
   * @param {Array<[number, number]>} points [column, row] corners; may run off the picture
   * @param {string|number} u colour unit: "green", "green/lightGreen"
   * @param {{outline?: string|number|boolean, pri?: number|'base'|{base: number}, ctl?: number|string}} [options]
   *   `outline`: also draw the outline in this unit (true: black). `pri`: give the same pixels a priority - a
   *   number, "base" for the band of the shape's lowest row, or {base: row}. `ctl`: give them a control colour.
   */
  poly(points, u, options = {}) {
    const px = this._polyPixels(points);
    this._paint(VISUAL, px, unit(u));
    this._extras(px, options);
    if (options.outline !== undefined && options.outline !== false) this.line(points, options.outline === true ? 'black' : options.outline, { close: true });
    return this;
  }

  /** A filled rectangle from (x0, y0) to (x1, y1) inclusive. Options as for `poly`. */
  rect(x0, y0, x1, y1, u, options) { return this.poly([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], u, options); }

  /** A filled ellipse. For a circle on the monitor use `ry = rx / 1.2`. Options as for `poly`. */
  ellipse(cx, cy, rx, ry, u, options = {}) {
    // Tested pixel by pixel: a polygon of a small ellipse comes out with notches.
    const px = [], edge = [];
    const inside = (x, y) => ((x - cx) / (rx + 0.35)) ** 2 + ((y - cy) / (ry + 0.35)) ** 2 <= 1;
    for (let y = Math.max(0, Math.floor(cy - ry - 1)); y <= Math.min(H - 1, Math.ceil(cy + ry + 1)); y++) {
      for (let x = Math.max(0, Math.floor(cx - rx - 1)); x <= Math.min(W - 1, Math.ceil(cx + rx + 1)); x++) {
        if (!inside(x, y)) continue;
        px.push(y * W + x);
        if (!inside(x - 1, y) || !inside(x + 1, y) || !inside(x, y - 1) || !inside(x, y + 1)) edge.push(y * W + x);
      }
    }
    this._paint(VISUAL, px, unit(u));
    this._extras(px, options);
    if (options.outline !== undefined && options.outline !== false) this._paint(VISUAL, edge, unit(options.outline === true ? 'black' : options.outline));
    return this;
  }

  /**
   * One-pixel lines through the points (a polyline), exactly as the interpreter draws them. In a dither pair
   * a line comes out dotted, and at 45 degrees as one of its two colours: use solid colours for linework.
   * @param {Array<[number, number]>} points
   * @param {string|number} u
   * @param {{close?: boolean, pri?: any, ctl?: any}} [options] `close` joins the last point to the first
   */
  line(points, u, options = {}) {
    const pts = points.map(([x, y]) => [Math.round(x), Math.round(y)]);
    if (options.close && pts.length > 2) pts.push(pts[0]);
    if (pts.length === 1) pts.push(pts[0]);
    const cmds = [];
    let native = true;
    for (let i = 0; i + 1 < pts.length; i++) {
      cmds.push({ type: 'line', xFrom: pts[i][0], yFrom: pts[i][1], xTo: pts[i + 1][0], yTo: pts[i + 1][1] });
    }
    for (const [x, y] of pts) if (x < 0 || y < 0 || x >= W || y >= H) native = false;
    if (!cmds.length) return this;
    const px = this._sim(cmds);
    const uu = unit(u);
    if ((uu >> 4) !== (uu & 15) && !this._quietPairs) {
      this._pairLines++;
      const where = this._sections.length ? this._sections[this._sections.length - 1].label : null;
      if (where && !this._pairLineSections.includes(where)) this._pairLineSections.push(where);
    }
    this._paint(VISUAL, px, uu, native, cmds);
    this._extras(px, options);
    return this;
  }

  /** The closed outline of a shape as one-pixel lines: `line(points, u, { close: true })`. Draw it after the shape's inside is finished. */
  outline(points, u = 'black', options = {}) { return this.line(points, u, { ...options, close: true }); }

  /** Single pixels. */
  dots(points, u, options = {}) {
    const pts = points.map(([x, y]) => [Math.round(x), Math.round(y)]).filter(([x, y]) => x >= 0 && y >= 0 && x < W && y < H);
    if (!pts.length) return this;
    const cmds = nearestOrder(pts).map(([x, y]) => ({ type: 'pattern', x, y, size: 0, patternNR: 0, usePattern: false, rectangle: false }));
    const px = pts.map(([x, y]) => y * W + x);
    this._paint(VISUAL, px, unit(u), true, cmds);
    this._extras(px, options);
    return this;
  }

  /**
   * One mark of the interpreter's pen: a disc or square 2*size+1 rows tall (and one column wider), solid or
   * sprayed with one of 120 speckle textures. Sprayed marks are how Sierra's artists put leaves on trees,
   * flowers in grass and grit on stone.
   * @param {number} x @param {number} y centre
   * @param {string|number} u
   * @param {{size?: number, texture?: boolean|number, square?: boolean, pri?: any, ctl?: any}} [options]
   *   `size` 0-7 (default 1), `texture` true for a random speckle texture or its number 0-119 (default: solid)
   */
  brush(x, y, u, options = {}) {
    const { size = 1, texture = false, square = false } = options;
    const c = {
      type: 'pattern', x: Math.max(0, Math.min(W - 1, Math.round(x))), y: Math.max(0, Math.min(H - 1, Math.round(y))), size: Math.max(0, Math.min(7, size | 0)),
      patternNR: texture === true ? this._rng.int(0, 119) : texture === false ? 0 : (texture | 0) % 120, usePattern: texture !== false, rectangle: !!square,
    };
    const px = this._sim([c]);
    this._paint(VISUAL, px, unit(u), true, [c]);
    this._extras(px, options);
    return this;
  }

  /**
   * The paint bucket: gives the whole connected area under (x, y) another unit. (This repaints a finished
   * area of the canvas; it is not the interpreter's fill, which the kit works out for you.)
   */
  flood(x, y, u, options = {}) {
    const px = this.areaAt(x, y);
    this._paint(VISUAL, px, unit(u));
    this._extras(px, options);
    return this;
  }

  /** The pixels (indices y * 320 + x) of the connected area of one unit under (x, y). */
  areaAt(x, y, screen = VISUAL) {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= W || y >= H) throw new Error(`(${x}, ${y}) is outside the picture`);
    const buf = this._screen(screen), want = buf[y * W + x];
    const seen = this._mask, out = [y * W + x];
    seen[out[0]] = 1;
    for (let k = 0; k < out.length; k++) {
      const p = out[k], px = p % W;
      if (px > 0 && !seen[p - 1] && buf[p - 1] === want) { seen[p - 1] = 1; out.push(p - 1); }
      if (px < W - 1 && !seen[p + 1] && buf[p + 1] === want) { seen[p + 1] = 1; out.push(p + 1); }
      if (p >= W && !seen[p - W] && buf[p - W] === want) { seen[p - W] = 1; out.push(p - W); }
      if (p + W < N && !seen[p + W] && buf[p + W] === want) { seen[p + W] = 1; out.push(p + W); }
    }
    for (const p of out) seen[p] = 0;
    return out;
  }

  /**
   * Changes every pixel of one unit into another: recolouring for dusk, night, autumn, snow.
   * @param {string|number} from @param {string|number} to
   * @param {{within?: Array<[number, number]>}} [options] only inside this outline
   */
  replaceUnit(from, to, { within } = {}) {
    const a = unit(from), b = unit(to);
    const px = [];
    if (within) { for (const p of this._polyPixels(within)) if (this.vis[p] === a) px.push(p); } else for (let p = 0; p < N; p++) if (this.vis[p] === a) px.push(p);
    this._paint(VISUAL, px, b);
    return this;
  }

  /**
   * Recolours the whole picture (or the inside of an outline) through a table of units, in one step:
   * `p.recolour({ lightBlue: 'blue', 'green/lightGreen': 'black/green' })`. Units not in the table stay.
   */
  recolour(table, { within } = {}) {
    const map = new Map(Object.entries(table).map(([k, v]) => [unit(k), unit(v)]));
    const region = within ? this._polyPixels(within) : null;
    const groups = new Map();
    const visit = (p) => { const to = map.get(this.vis[p]); if (to !== undefined && to !== this.vis[p]) { if (!groups.has(to)) groups.set(to, []); groups.get(to).push(p); } };
    if (region) for (const p of region) visit(p); else for (let p = 0; p < N; p++) visit(p);
    for (const [to, px] of groups) this._paint(VISUAL, px, to);
    return this;
  }

  // ---- priority and control --------------------------------------------------------------------------

  /**
   * Paints an outline on the priority screen. An actor is hidden by a pixel whose priority is higher than the
   * band of the row its feet are on, so give each thing that can hide the player the band of the row where
   * it stands: `value` is 0-15, "base" (the band of the outline's lowest row) or {base: row}.
   */
  priority(points, value = 'base') {
    const px = this._polyPixels(points);
    this._paint(PRIORITY, px, this._priorityValue(value, px));
    return this;
  }

  /**
   * Paints an outline on the control screen: 0 (black) is free ground, 15 (white) stops actors in the template
   * game and Sierra's own, and the other colours are for the room's script to test (water, a doorway, a trigger).
   */
  control(points, value) {
    this._paint(CONTROL, this._polyPixels(points), typeof value === 'string' ? colour(value) : value | 0);
    return this;
  }

  /** One-pixel lines on the control screen: a wall an actor cannot cross. */
  controlLine(points, value = 15, { close = false } = {}) {
    const pts = points.map(([x, y]) => [Math.round(x), Math.round(y)]);
    if (close) pts.push(pts[0]);
    const cmds = [];
    for (let i = 0; i + 1 < pts.length; i++) cmds.push({ type: 'line', xFrom: pts[i][0], yFrom: pts[i][1], xTo: pts[i + 1][0], yTo: pts[i + 1][1] });
    this._paint(CONTROL, this._sim(cmds), typeof value === 'string' ? colour(value) : value | 0);
    return this;
  }

  /**
   * The usual control screen in one call: everything that is not inside one of the walkable outlines, and has
   * no control colour yet, becomes blocked (white). Control colours given earlier (`{ ctl }` on shapes,
   * `control`, `controlLine`) are kept, inside the outlines and outside them, so it can be called at any point.
   * @param {Array<Array<[number, number]>>} areas one or more outlines of ground the player may walk on
   */
  walkable(...areas) {
    const free = new Uint8Array(N);
    for (const a of areas) for (const q of this._polyPixels(a)) free[q] = 1;
    const block = [];
    for (let q = 0; q < N; q++) if (!free[q] && this.ctl[q] === 0) block.push(q);
    this._paint(CONTROL, block, 15);
    return this;
  }

  /**
   * Blocks an outline on the control screen (white): the footprint of a thing on the ground. A footprint is
   * about as wide as the thing and a few rows deep, at its foot; not its whole shape.
   */
  block(points) { return this.control(points, 15); }

  // ---- masks, copying, erasing -----------------------------------------------------------------------

  /** Limits everything painted inside `fn` to the inside of an outline. */
  within(points, fn) {
    const before = this._clip;
    const mask = new Uint8Array(N);
    for (const p of this._polyPixels(points)) if (!before || before[p]) mask[p] = 1;
    this._clip = mask;
    try { fn(this); } finally { this._clip = before; }
    return this;
  }

  /**
   * Limits everything painted inside `fn` to pixels that now have one of the given units: a shadow that falls
   * on water only, moss on the stone but not the mortar, ripples that stop at the bank.
   * @param {Array<string|number>|string|number} units
   */
  withinUnits(units, fn) {
    const want = new Set((Array.isArray(units) ? units : [units]).map(unit));
    const before = this._clip;
    const mask = new Uint8Array(N);
    for (let q = 0; q < N; q++) if (want.has(this.vis[q]) && (!before || before[q])) mask[q] = 1;
    this._clip = mask;
    try { fn(this); } finally { this._clip = before; }
    return this;
  }

  /**
   * Starts a named part of the scene ("sky", "sea", "cottages"): `save` then reports how many bytes of the pic
   * each part cost, which is how to find what makes a pic large.
   */
  section(label) {
    this._sections.push({ label: String(label), ops: this._ops.length });
    return this;
  }

  /**
   * What to paint a part of the reference image with: the units nearest to the mean colour of a rectangle of
   * it, nearest first, as [[name, distance], ...]. Judging by eye tends to pick units a step too light.
   */
  referenceUnits(x0, y0, x1, y1, count = 4) {
    if (!this.reference) throw new Error('referenceUnits needs a reference image: Pic.fromImage or attachReference');
    const sum = [0, 0, 0];
    let k = 0;
    for (let y = Math.max(0, Math.round(y0)); y <= Math.min(H - 1, Math.round(y1)); y++) {
      for (let x = Math.max(0, Math.round(x0)); x <= Math.min(W - 1, Math.round(x1)); x++) {
        const o = (y * W + x) * 3;
        sum[0] += this.reference[o]; sum[1] += this.reference[o + 1]; sum[2] += this.reference[o + 2]; k++;
      }
    }
    return nearestUnits(sum.map((v) => v / (k || 1)), { count });
  }

  /**
   * Removes what is inside an outline by growing the surroundings inwards over it, on all three screens: for
   * taking a small object out of a picture. Repaint large areas yourself.
   */
  erase(points) {
    const px = this._polyPixels(points);
    for (const [screen, buf] of [[VISUAL, this.vis], [PRIORITY, this.pri], [CONTROL, this.ctl]]) {
      const hole = new Uint8Array(N);
      for (const p of px) hole[p] = 1;
      const value = new Uint8Array(px.length);
      const index = new Map(px.map((p, i) => [p, i]));
      let frontier = px.slice(), left = px.length, guard = 0;
      const got = new Map();
      while (left > 0 && guard++ < 400) {
        const round = [];
        for (const p of frontier) {
          if (!hole[p]) continue;
          const x = p % W, tally = new Map();
          for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, p - W, p + W]) {
            if (q < 0 || q >= N || hole[q]) continue;
            const v = got.has(q) ? got.get(q) : buf[q];
            tally.set(v, (tally.get(v) ?? 0) + 1);
          }
          if (tally.size) {
            // Prefer what is to the sides: backgrounds run in horizontal bands.
            const side = [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1].find((q) => q >= 0 && !hole[q]);
            let best = side !== undefined ? (got.has(side) ? got.get(side) : buf[side]) : null;
            if (best === null) { let bc = 0; for (const [v, c] of tally) if (c > bc) { bc = c; best = v; } }
            round.push([p, best]);
          }
        }
        if (!round.length) break;
        for (const [p, v] of round) { hole[p] = 0; got.set(p, v); value[index.get(p)] = v; left--; }
        frontier = frontier.filter((p) => hole[p]);
      }
      this._paint(screen, px, value);
    }
    return this;
  }

  /**
   * Copies what is inside an outline (all three screens) to a place (dx, dy) away. With `move: true` the
   * original is erased first.
   */
  copy(points, dx, dy, { move = false } = {}) {
    const px = this._polyPixels(points);
    const grabbed = [VISUAL, PRIORITY, CONTROL].map((s) => { const buf = this._screen(s); return px.map((p) => buf[p]); });
    if (move) this.erase(points);
    const dest = [], keep = [];
    px.forEach((p, i) => {
      const x = (p % W) + Math.round(dx), y = ((p / W) | 0) + Math.round(dy);
      if (x >= 0 && y >= 0 && x < W && y < H) { dest.push(y * W + x); keep.push(i); }
    });
    [VISUAL, PRIORITY, CONTROL].forEach((s, k) => this._paint(s, dest, Uint8Array.from(keep.map((i) => grabbed[k][i]))));
    return this;
  }

  /** Paints every pixel nothing has been painted on with the unit of the nearest painted one (to close seams). */
  healBlank() {
    const hole = [];
    for (let p = 0; p < N; p++) if (!this._painted[p]) hole.push(p);
    if (!hole.length || hole.length === N) return this;
    const buf = this.vis.slice();
    const BLANKED = 0x100;
    const tmp = new Int16Array(N);
    for (let p = 0; p < N; p++) tmp[p] = this._painted[p] ? buf[p] : BLANKED;
    let frontier = hole;
    for (let guard = 0; frontier.length && guard < 400; guard++) {
      const round = [];
      for (const p of frontier) {
        const x = p % W;
        for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, p - W, p + W]) {
          if (q >= 0 && q < N && tmp[q] !== BLANKED) { round.push([p, tmp[q]]); break; }
        }
      }
      if (!round.length) break;
      for (const [p, v] of round) tmp[p] = v;
      frontier = frontier.filter((p) => tmp[p] === BLANKED);
    }
    for (const p of hole) buf[p] = tmp[p] === BLANKED ? BLANK : tmp[p];
    this._paint(VISUAL, hole, Uint8Array.from(hole.map((p) => buf[p])));
    return this;
  }

  // ---- looking ---------------------------------------------------------------------------------------

  /** The unit at a pixel, by name. */
  unitAt(x, y) { return unitName(this.vis[Math.round(y) * W + Math.round(x)]); }

  /** Share of the picture each unit covers, largest first: [[name, share], ...]. */
  unitsUsed() {
    const counts = new Map();
    for (let p = 0; p < N; p++) counts.set(this.vis[p], (counts.get(this.vis[p]) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]).map(([u, c]) => [unitName(u), c / N]);
  }

  /** The picture as the game shows it: one EGA colour index per pixel. */
  indices() { return unitsToIndices(this.vis); }

  // ---- textures --------------------------------------------------------------------------------------

  _points(area, count, r) {
    const b = shapes.bounds(area);
    const out = [];
    for (let tries = 0; out.length < count && tries < count * 30; tries++) {
      const x = r.range(b.x0, b.x1), y = r.range(b.y0, b.y1);
      if (shapes.inside(area, x, y)) out.push([x, y]);
    }
    return out;
  }

  /**
   * Horizontal streaks of colour over an area: how Sierra's artists made flat ground recede. Each streak is a
   * long thin ragged patch; they get thinner, shorter and closer together towards the top of the area.
   * @param {Array<[number, number]>} area outline to stay inside
   * @param {string|number|Array<string|number>} units one unit, or several to alternate between
   * @param {{count?: number, length?: [number, number], thick?: [number, number], seed?: number}} [options]
   *   `length` in columns for the nearest streaks (default [25, 90]), `thick` in rows ([2, 6]); `even: true`
   *   spreads them evenly at one size instead (a pool, a wall, a sky: anything that does not recede)
   */
  streaks(area, units, { count = 14, length = [25, 90], thick = [2, 6], seed = 1, even = false } = {}) {
    const list = Array.isArray(units) ? units : [units];
    const r = rng(seed);
    const b = shapes.bounds(area);
    this.within(area, () => {
      for (let i = 0; i < count; i++) {
        // More streaks near the top, where they are small.
        const f = even ? r() : r() ** 1.6;
        const y = b.y0 + (b.y1 - b.y0) * f;
        const near = even ? 1 : 0.3 + 0.7 * f;
        const len = r.range(length[0], length[1]) * near, th = Math.max(1, r.range(thick[0], thick[1]) * near);
        const x = r.range(b.x0 - len * 0.3, b.x1 - len * 0.7);
        const top = shapes.ragged([x, y], [x + len, y + r.range(-1, 1)], { amp: Math.min(1.2, th / 2), step: 9, seed: seed * 31 + i });
        const bottom = shapes.ragged([x + len * r.range(0.85, 1), y + th], [x + len * r.range(0, 0.15), y + th + r.range(-1, 1)], { amp: Math.min(1.2, th / 2), step: 9, seed: seed * 57 + i });
        this.poly([...top, ...bottom], r.pick(list));
      }
    });
    return this;
  }

  /**
   * Short strokes scattered over an area: grass tufts, reeds, chips in stone, ripples. Sierra's pictures are
   * full of these: three lines in five are single short strokes.
   * @param {Array<[number, number]>} area @param {string|number} u
   * @param {{count?: number, size?: number, kind?: 'tuft'|'dash'|'tick'|'ripple', seed?: number}} [options]
   *   `tuft` two or three blades from one foot, `dash` a short level line, `tick` one leaning stroke,
   *   `ripple` a longer level line with a kink. `size` in pixels (default 4).
   */
  strokes(area, u, { count = 30, size = 4, kind = 'tuft', seed = 1 } = {}) {
    const r = rng(seed);
    const b = shapes.bounds(area);
    for (const [x, y] of this._points(area, count, r)) {
      // Smaller towards the top of the area: further away.
      const s = Math.max(1, size * (0.5 + 0.5 * ((y - b.y0) / Math.max(1, b.y1 - b.y0))));
      if (kind === 'tuft') {
        const blades = r.int(2, 3) + (s > 6 ? 1 : 0);
        for (let k = 0; k < blades; k++) {
          // Blades fan out from one foot; long ones bend over at the tip.
          const lean = ((k + 0.5) / blades - 0.5) * s * 1.2 + r.range(-0.2, 0.2) * s, tall = r.range(s * 0.6, s);
          if (s > 5) this.line([[x, y], [x + lean * 0.35, y - tall * 0.6], [x + lean, y - tall]], u);
          else this.line([[x, y], [x + lean, y - tall]], u);
        }
      } else if (kind === 'dash') this.line([[x, y], [x + r.range(s * 0.6, s * 1.6), y]], u);
      else if (kind === 'tick') this.line([[x, y], [x + r.range(-s * 0.4, s * 0.4), y - r.range(s * 0.5, s)]], u);
      else this.line([[x, y], [x + s, y + r.int(-1, 0)], [x + s * 2, y]], u);
    }
    return this;
  }

  /**
   * Sprayed pen marks scattered over an area: leaves, blossom, pebbles, moss, stars of dust. Each mark is a
   * few dozen speckles in a disc.
   * @param {Array<[number, number]>} area @param {string|number} u
   * @param {{count?: number, size?: number|[number, number], seed?: number, solid?: boolean}} [options]
   */
  spray(area, u, { count = 20, size = [1, 3], seed = 1, solid = false } = {}) {
    const r = rng(seed);
    for (const [x, y] of this._points(area, count, r)) {
      this.brush(x, y, u, { size: Array.isArray(size) ? r.int(size[0], size[1]) : size, texture: solid ? false : r.int(0, 119) });
    }
    return this;
  }

  /**
   * Single pixels scattered over an area: stars, sparkle on water, grit, distant flowers.
   * @param {Array<[number, number]>} area @param {string|number} u
   * @param {{count?: number, seed?: number}} [options]
   */
  speckle(area, u, { count = 30, seed = 1 } = {}) {
    return this.dots(this._points(area, count, rng(seed)), u);
  }

  /**
   * Level bands of colour with ragged edges between them, top to bottom: a sunset sky, strata in a cliff,
   * water going from far to near. Sierra's skies are flat bands like this, never a gradient.
   * @param {number} x0 @param {number} y0 @param {number} x1 @param {number} y1 the rectangle to fill
   * @param {Array<string|number>} units top band first
   * @param {{weights?: number[], amp?: number, seed?: number}} [options] `weights` relative heights of the bands
   *   (default equal), `amp` how ragged the edges are in rows (1.5)
   */
  bands(x0, y0, x1, y1, units, { weights, amp = 1.5, seed = 1 } = {}) {
    const w = weights ?? units.map(() => 1);
    const total = w.reduce((a, b) => a + b, 0);
    let y = y0;
    units.forEach((u, i) => {
      const next = i === units.length - 1 ? y1 : y + ((y1 - y0) * w[i]) / total;
      const top = i === 0 ? [[x0, y0], [x1, y0]] : shapes.ragged([x0, y], [x1, y], { amp, step: 14, seed: seed * 13 + i });
      this.poly([...top, [x1, y1], [x0, y1]], u);
      y = next;
    });
    return this;
  }

  /**
   * Masonry joints over an area: level courses with staggered upright joints (a stone or brick wall).
   * @param {Array<[number, number]>} area @param {string|number} u the joints' colour
   * @param {{height?: number, length?: number, vary?: number, seed?: number}} [options] `height` of a course in
   *   rows (7), `length` of a stone in columns (14), `vary` 0-1 how unequal the stones are (0.4), `open` (default
   *   true) leaves gaps in the joints; `open: false` rules every joint through
   */
  courses(area, u, { height = 7, length = 14, vary = 0.4, seed = 1, open = true } = {}) {
    const r = rng(seed);
    const b = shapes.bounds(area);
    this.within(area, () => {
      let odd = false;
      for (let y = Math.round(b.y0); y <= b.y1; y += height) {
        if (!open) this.line([[Math.round(b.x0), y], [Math.round(b.x1), y]], u);
        else {
          // Broken course lines: joints that do not close each stone off look hand drawn, and cost far less.
          for (let x = b.x0 + r.range(-4, 2); x < b.x1;) {
            const run = length * r.range(0.8, 2.2);
            this.line([[Math.round(x), y], [Math.round(Math.min(b.x1, x + run)), y]], u);
            x += run + r.range(2, 5);
          }
        }
        for (let x = b.x0 + (odd ? length / 2 : 0) + r.range(-1, 1) * vary * length * 0.5; x <= b.x1; x += length * (1 + r.range(-vary, vary))) {
          const y0 = open ? y + 1 + r.int(0, 1) : y, y1 = Math.min(y + height - (open ? 1 + r.int(0, 1) : 0), Math.round(b.y1));
          if (y1 > y0) this.line([[Math.round(x), y0], [Math.round(x), y1]], u);
        }
        odd = !odd;
      }
    });
    return this;
  }

  /**
   * The path of the sun or moon on water: a column of short level dashes that widens towards the viewer.
   * @param {number} x the column under the sun @param {number} y0 the far row (at the horizon) @param {number} y1 the near row
   * @param {string|number|Array<string|number>} units one unit or several to mix (yellow, white, lightRed)
   * @param {{width?: [number, number], seed?: number}} [options] half-width of the column at the far and near ends ([3, 22])
   */
  glitter(x, y0, y1, units, { width = [3, 22], seed = 1 } = {}) {
    const list = Array.isArray(units) ? units : [units];
    const r = rng(seed);
    for (let y = y0; y <= y1;) {
      const f = (y - y0) / Math.max(1, y1 - y0);
      const half = width[0] + (width[1] - width[0]) * f;
      const dashes = 1 + Math.round(f * 2 + r());
      for (let k = 0; k < dashes; k++) {
        const len = Math.max(2, half * r.range(0.4, 1.1)), cx = x + r.range(-half, half) * 0.7;
        this.line([[cx - len / 2, y], [cx + len / 2, y]], r.pick(list));
      }
      y += 1 + Math.round(1 + f * 2 * r());
    }
    return this;
  }

  /**
   * A veil of mist, smoke or steam: level one-pixel strokes on alternate rows inside an ellipse, so what is
   * behind shows through between them. Paint it last, over the things it drifts across.
   * @param {number} cx @param {number} cy @param {number} rx @param {number} ry
   * @param {string|number} u a pale solid: white, lightGrey, lightCyan
   * @param {{seed?: number, gaps?: number}} [options] `gaps` 0-1: how broken the strokes are (0.3)
   */
  mist(cx, cy, rx, ry, u, { seed = 1, gaps = 0.3 } = {}) {
    const r = rng(seed);
    for (let y = Math.round(cy - ry); y <= cy + ry; y += 2) {
      const half = rx * Math.sqrt(Math.max(0, 1 - ((y - cy) / ry) ** 2)) * r.range(0.7, 1.1);
      for (let x = cx - half + r.range(-3, 3); x < cx + half;) {
        const run = r.range(6, 26);
        if (r() > gaps) this.line([[x, y], [Math.min(cx + half, x + run), y]], u);
        x += run + r.range(1, 5);
      }
    }
    return this;
  }

  /**
   * A band just inside the edge of an area: crust round a lava pool, a lit rim on a rock, wet sand along a
   * shore, shade gathered at the edges of a path.
   * @param {Array<[number, number]>} area @param {string|number} u
   * @param {{width?: number, side?: 'all'|'left'|'right'|'top'|'bottom'}} [options] `width` in pixels (2);
   *   `side` keeps only the band along the edges facing that way (the lit or shaded side of a thing)
   */
  rim(area, u, { width = 2, side = 'all', pri, ctl } = {}) {
    const px = this._polyPixels(area);
    const mask = new Uint8Array(N);
    for (const q of px) mask[q] = 1;
    const out = [];
    const step = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1] };
    const dirs = side === 'all' ? Object.values(step) : [step[side]];
    if (!dirs[0]) throw new Error(`rim: side is all, left, right, top or bottom; got "${side}"`);
    for (const q of px) {
      const x = q % W, y = (q / W) | 0;
      let near = false;
      for (const [dx, dy] of dirs) {
        for (let k = 1; k <= width && !near; k++) {
          const xx = x + dx * k, yy = y + dy * k;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) { near = false; break; }
          if (!mask[yy * W + xx]) near = true;
        }
        if (near) break;
      }
      if (near) out.push(q);
    }
    this._paint(VISUAL, out, unit(u));
    this._extras(out, { pri, ctl });
    return this;
  }

  /**
   * A band along the edge of what is now painted in the given units, wherever it meets anything else: crust
   * where lava meets its banks, foam along a shore, a dark line round the foot of whatever stands in grass.
   * Unlike `rim`, it follows what is on the canvas, not an outline of yours.
   * @param {Array<string|number>|string|number} units the area, by its units
   * @param {string|number} u @param {{width?: number, within?: Array<[number, number]>}} [options]
   */
  edge(units, u, { width = 2, within } = {}) {
    const want = new Set((Array.isArray(units) ? units : [units]).map(unit));
    const inside = within ? new Uint8Array(N) : null;
    if (within) for (const q of this._polyPixels(within)) inside[q] = 1;
    const out = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const q = y * W + x;
      if (!want.has(this.vis[q]) || (inside && !inside[q])) continue;
      let near = false;
      for (let dy = -width; dy <= width && !near; dy++) for (let dx = -width; dx <= width && !near; dx++) {
        if (Math.abs(dx) + Math.abs(dy) > width) continue;
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < W && yy < H && !want.has(this.vis[yy * W + xx])) near = true;
      }
      if (near) out.push(q);
    }
    this._paint(VISUAL, out, unit(u));
    return this;
  }

  /**
   * Angular patches over an area: the facets of a cliff, a cave wall, a boulder, crystal, a tiled roof seen
   * rough. Each is a leaning four-sided patch in one of the units (dark and lit ones alternating reads as rock).
   * @param {Array<[number, number]>} area @param {Array<string|number>} units
   * @param {{count?: number, size?: [number, number], lean?: number, seed?: number}} [options] `size` of a facet
   *   in pixels, [width, height] ([10, 16]); `lean` columns a facet's top is shifted per row of height (0.3)
   */
  facets(area, units, { count = 20, size = [10, 16], lean = 0.3, seed = 1 } = {}) {
    const r = rng(seed);
    const list = Array.isArray(units) ? units : [units];
    this.within(area, () => {
      this._points(area, count, r).forEach(([x, y], i) => {
        const w = size[0] * r.range(0.6, 1.3), h = size[1] * r.range(0.6, 1.3), k = lean * r.range(0.5, 1.5) * (r() < 0.5 ? -1 : 1);
        this.poly([[x + h * k, y - h / 2], [x + h * k + w * r.range(0.5, 1), y - h / 2 + r.range(-2, 2)], [x + w, y + h / 2], [x + r.range(-2, 2), y + h / 2 + r.range(-2, 2)]], list[i % list.length]);
      });
    });
    return this;
  }

  /**
   * The part of a shape on one side of it: its shaded side, or its lit one. Each row (or column) of the shape
   * is split at `share` of its own width, so the shade follows a leaning trunk or a lumpy rock.
   * @param {Array<[number, number]>} area @param {string|number} u
   * @param {{from?: 'left'|'right'|'top'|'bottom', share?: number, ragged?: number, seed?: number}} [options]
   *   `share` 0-1 of the shape to cover (0.4); `ragged` pixels of unevenness along the split (1)
   */
  side(area, u, { from = 'right', share = 0.4, ragged = 1, seed = 1, pri, ctl } = {}) {
    const r = rng(seed);
    const vertical = from === 'top' || from === 'bottom';
    const spans = new Map();
    const px = this._polyPixels(area);
    for (const q of px) {
      const x = q % W, y = (q / W) | 0, key = vertical ? x : y, v = vertical ? y : x;
      const e = spans.get(key);
      if (!e) spans.set(key, [v, v]); else { if (v < e[0]) e[0] = v; if (v > e[1]) e[1] = v; }
    }
    const cut = new Map();
    let drift = 0;
    for (const key of [...spans.keys()].sort((a, b) => a - b)) {
      const [lo, hi] = spans.get(key);
      drift = Math.max(-ragged, Math.min(ragged, drift + r.range(-0.6, 0.6)));
      cut.set(key, from === 'right' || from === 'bottom' ? hi - (hi - lo) * share + drift : lo + (hi - lo) * share + drift);
    }
    const out = px.filter((q) => {
      const x = q % W, y = (q / W) | 0, c = cut.get(vertical ? x : y), v = vertical ? y : x;
      return from === 'right' || from === 'bottom' ? v >= c : v <= c;
    });
    this._paint(VISUAL, out, unit(u));
    this._extras(out, { pri, ctl });
    return this;
  }

  /**
   * Parallel lines across an area, clipped to it: planks, courses of stone, bark, strata, shutters, rain.
   * @param {Array<[number, number]>} area @param {string|number} u
   * @param {{dx?: number, dy?: number, spacing?: number, jitter?: number, dash?: [number, number], seed?: number}} [options]
   *   (dx, dy) the direction of the lines (default level: 1, 0), `spacing` between them in pixels (6),
   *   `jitter` how unevenly spaced (0-1), `dash` [on, off] lengths to break them into strokes
   */
  hatch(area, u, { dx = 1, dy = 0, spacing = 6, jitter = 0, dash = null, seed = 1 } = {}) {
    const r = rng(seed);
    const mask = new Uint8Array(N);
    for (const p of this._polyPixels(area)) mask[p] = 1;
    const b = shapes.bounds(area);
    const len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, reach = Math.hypot(b.x1 - b.x0, b.y1 - b.y0) / 2 + 2;
    for (let o = -reach; o <= reach; o += spacing) {
      const off = o + (jitter ? r.range(-0.5, 0.5) * spacing * jitter : 0);
      const ax = Math.round(cx + nx * off - ux * reach), ay = Math.round(cy + ny * off - uy * reach);
      const bx = Math.round(cx + nx * off + ux * reach), by = Math.round(cy + ny * off + uy * reach);
      const px = linePixels(ax, ay, bx, by);
      let start = -1, run = 0, gap = dash ? r.int(0, dash[0]) : 0;
      const flush = (end) => {
        if (start >= 0 && end > start) this.line([[px[start * 2], px[start * 2 + 1]], [px[end * 2 - 2], px[end * 2 - 1]]], u);
        start = -1;
      };
      for (let k = 0; k < px.length / 2; k++) {
        const x = px[k * 2], y = px[k * 2 + 1];
        const on = x >= 0 && y >= 0 && x < W && y < H && mask[y * W + x];
        if (!on) { flush(k); continue; }
        if (dash) {
          if (gap > 0) { gap--; flush(k); continue; }
          if (start < 0) { start = k; run = 0; }
          if (++run >= dash[0]) { flush(k + 1); gap = dash[1] + r.int(0, 1); }
        } else if (start < 0) start = k;
      }
      flush(px.length / 2);
    }
    return this;
  }

  // ---- compiling -------------------------------------------------------------------------------------

  /** Which visual strokes can be drawn last, natively: those nothing painted later touches. */
  _topStrokes() {
    const covered = new Uint8Array(N);
    const top = new Set();
    for (let i = this._ops.length - 1; i >= 0; i--) {
      const op = this._ops[i];
      if (op.screen !== VISUAL) continue;
      let free = op.stroke;
      if (free) for (const p of op.px) if (covered[p]) { free = false; break; }
      if (free) top.add(i); else for (const p of op.px) covered[p] = 1;
    }
    return top;
  }

  _replay(skip) {
    const vis = this._initial ? this._initial.vis.slice() : new Uint8Array(N).fill(BLANK);
    this._ops.forEach((op, i) => {
      if (op.screen !== VISUAL || skip.has(i)) return;
      if (typeof op.value === 'number') for (const p of op.px) vis[p] = op.value;
      else for (let k = 0; k < op.px.length; k++) vis[op.px[k]] = op.value[k];
    });
    return vis;
  }

  _emitTop(top, indexOf, out) {
    let current = -1;
    this._ops.forEach((op, i) => {
      if (!top.has(i)) return;
      if (op.value !== current) { out.push({ type: 'setVisual', palette: 0, index: indexOf(op.value) }); current = op.value; }
      for (const c of op.cmds) out.push({ ...c });
    });
  }

  _emitRegions(regions, setCommand, out) {
    let current = -1;
    for (const r of regions) {
      if (r.value !== current) { out.push(setCommand(r.value)); current = r.value; }
      for (const line of r.polylines) {
        for (let i = 0; i + 1 < line.length; i++) out.push({ type: 'line', xFrom: line[i][0], yFrom: line[i][1], xTo: line[i + 1][0], yTo: line[i + 1][1] });
      }
      // Single pixels as the smallest pen mark: a run of marks is stored far more compactly than lines.
      for (const [x, y] of nearestOrder(r.dots)) out.push({ type: 'pattern', x, y, size: 0, patternNR: 0, usePattern: false, rectangle: false });
      for (const [x, y] of r.seeds) out.push({ type: 'fill', x, y });
    }
  }

  _emitRuns(target, current, setCommand, out) {
    const groups = new Map();
    for (let p = 0; p < N; p++) {
      if (target[p] === current[p]) continue;
      if (!groups.has(target[p])) groups.set(target[p], []);
      groups.get(target[p]).push(p);
    }
    let count = 0;
    for (const [value, px] of groups) {
      out.push(setCommand(value));
      for (const [x0, y0, x1, y1] of pixelsToRuns(px, W, H, this._mask)) out.push({ type: 'line', xFrom: x0, yFrom: y0, xTo: x1, yTo: y1 });
      count += px.length;
    }
    return count;
  }

  /**
   * Turns the canvas into pic commands.
   * @param {{mode?: 'patch'|'retrace'}} [options] for a pic opened with fromGame / fromFile: `patch` (default)
   *   keeps its commands and adds lines that paint your changes over them; `retrace` writes the whole picture
   *   afresh (smaller after heavy changes, but the original command list is gone)
   * @returns {{commands: object[], notes: string[]}}
   */
  compile({ mode } = {}) {
    const notes = [];
    const patch = this.base && mode !== 'retrace';
    const top = this._topStrokes();
    const body = this._replay(top);
    const commands = [];
    const visualSet = (index) => ({ type: 'setVisual', palette: 0, index });

    if (patch) {
      const render = (list) => drawPic({ isVGA: false, width: W, height: H, commands: list, palette: null }, { undithered: true });
      let kept = this.base.commands.map((c) => ({ ...c, ...(c.colors ? { colors: c.colors.slice() } : {}) }));
      let before = render(kept);
      // A change of colour over (nearly) the whole of a unit is best made the way the pic itself would make
      // it: by changing that palette entry, so everything drawn with it changes. Kept only when the picture
      // then comes out nearer to what was painted (a fill can behave differently once a unit gains or loses white).
      const differ = (r) => { let d = 0; for (let q = 0; q < N; q++) if (r.visual[q] !== body[q]) d++; return d; };
      let distance = differ(before);
      const recoloured = [];
      if (distance > N * 0.02) {
        const votes = new Map();
        for (let q = 0; q < N; q++) {
          const a = before.visual[q];
          if (!votes.has(a)) votes.set(a, new Map());
          votes.get(a).set(body[q], (votes.get(a).get(body[q]) ?? 0) + 1);
        }
        const wanted = [];
        for (const [a, to] of votes) {
          let total = 0, best = a, bc = 0;
          for (const [b, c] of to) { total += c; if (c > bc) { bc = c; best = b; } }
          if (best !== a && a !== BLANK && best !== BLANK && bc > total * 0.6 && bc > 40) wanted.push([a, best, bc]);
        }
        for (const [a, b] of wanted.sort((x, y) => y[2] - x[2])) {
          const palette = Array.from(before.state.palettes.subarray(0, EGA_PALETTE_SIZE));
          const indices = palette.map((u, i) => (u === a ? i : -1)).filter((i) => i >= 0);
          if (!indices.length) continue;
          const trial = [
            ...indices.map((i) => ({ type: 'setPaletteEntry', palette: 0, index: i, color: b })),
            ...kept.map((c) => {
              if (c.type === 'setPalette' && c.palette === 0) { const colors = c.colors.slice(); for (const i of indices) colors[i] = b; return { ...c, colors }; }
              if (c.type === 'setPaletteEntry' && c.palette === 0 && indices.includes(c.index)) return { ...c, color: b };
              return c;
            }),
          ];
          const r = render(trial);
          const d = differ(r);
          if (d < distance) { kept = trial; before = r; distance = d; recoloured.push(`${unitName(a)} to ${unitName(b)}`); }
        }
      }
      if (recoloured.length) notes.push(`palette entries changed: ${recoloured.join(', ')}`);
      commands.push(...kept);
      // The palette the pic ends with; entries no command uses are free for new units.
      const palette = Array.from(before.state.palettes.subarray(0, EGA_PALETTE_SIZE));
      const usedIndex = new Set(kept.filter((c) => c.type === 'setVisual').map((c) => c.index));
      const added = [];
      const indexOf = (u) => {
        let i = palette.indexOf(u);
        if (i >= 0) return i;
        for (i = EGA_PALETTE_SIZE - 1; i >= 0; i--) if (!usedIndex.has(i)) break;
        if (i < 0) throw new Error(`This pic's palette is full: no room for ${unitName(u)}. Use units the pic already has (p.unitsUsed()), or save with { mode: 'retrace' }.`);
        palette[i] = u; usedIndex.add(i); added.push(i);
        return i;
      };
      const tail = [];
      const changed = this._emitRuns(body, before.visual, (u) => visualSet(indexOf(u)), tail);
      this._emitTop(top, indexOf, tail);
      const priTail = [], ctlTail = [];
      this._emitRuns(this.pri, before.priority, (v) => ({ type: 'setPriority', value: v }), priTail);
      this._emitRuns(this.ctl, before.control, (v) => ({ type: 'setControl', value: v }), ctlTail);
      for (const i of added) commands.push({ type: 'setPaletteEntry', palette: 0, index: i, color: palette[i] });
      commands.push({ type: 'disablePriority' }, { type: 'disableControl' }, ...tail);
      if (priTail.length) commands.push({ type: 'disableVisual' }, ...priTail);
      if (ctlTail.length) commands.push({ type: 'disableVisual' }, { type: 'disablePriority' }, ...ctlTail);
      notes.push(`patch: ${this.base.commands.length} original commands kept, ${commands.length - this.base.commands.length} added (${changed} pixels repainted${added.length ? `, ${added.length} palette entries set for new units` : ''})`);
    } else {
      // Palette: every unit in use, solids first; four identical palettes, as a new SCI Companion pic has.
      const used = new Set();
      for (let p = 0; p < N; p++) used.add(this.vis[p]);
      for (const i of top) used.add(this._ops[i].value);
      used.delete(BLANK);
      const solid = (u) => (u >> 4) === (u & 15);
      const entries = [...used].sort((a, b) => (solid(a) === solid(b) ? a - b : solid(a) ? -1 : 1));
      if (entries.length > EGA_PALETTE_SIZE) {
        throw new Error(`The picture uses ${entries.length} colour units; a pic's palette holds ${EGA_PALETTE_SIZE}. Sierra's pictures use about 17. In use: ${entries.map(unitName).join(', ')}`);
      }
      for (let c = 0; entries.length < EGA_PALETTE_SIZE && c < 16; c++) if (!entries.includes(c * 17)) entries.push(c * 17);
      while (entries.length < EGA_PALETTE_SIZE) entries.push(0);
      const colors = Uint8Array.from(entries);
      for (let i = 0; i < 4; i++) commands.push({ type: 'setPalette', palette: i, colors: colors.slice() });
      commands.push({ type: 'disablePriority' }, { type: 'disableControl' });
      const indexOf = (u) => (u === BLANK ? entries.indexOf(0xff) : entries.indexOf(u));
      const regions = traceScreen(body, W, H, { blank: BLANK, open: (u, x, y) => shown(u, x, y) === 15 });
      this._emitRegions(regions, (u) => visualSet(indexOf(u)), commands);
      this._emitTop(top, indexOf, commands);
      const zero = { blank: 0, open: (v) => v === 0 };
      const pri = traceScreen(this.pri, W, H, zero);
      if (pri.length) { commands.push({ type: 'disableVisual' }); this._emitRegions(pri, (v) => ({ type: 'setPriority', value: v }), commands); }
      const ctl = traceScreen(this.ctl, W, H, zero);
      if (ctl.length) { commands.push({ type: 'disableVisual' }, { type: 'disablePriority' }); this._emitRegions(ctl, (v) => ({ type: 'setControl', value: v }), commands); }
    }

    // Check against the real renderer, and mend anything that differs with plain lines.
    const check = drawPic({ isVGA: false, width: W, height: H, commands, palette: null }, { undithered: true });
    const want = this.indices(), got = unitsToIndices(check.visual);
    let wrong = 0;
    for (let p = 0; p < N; p++) if (want[p] !== got[p] || check.priority[p] !== this.pri[p] || check.control[p] !== this.ctl[p]) wrong++;
    if (wrong) {
      notes.push(`${wrong} pixels did not come out as painted and were mended with extra lines (a kit bug worth reporting, but the pic is right)`);
      const palette = Array.from(check.state.palettes.subarray(0, EGA_PALETTE_SIZE));
      const fixV = [], fixP = [], fixC = [];
      const visFix = this.vis.slice();
      for (let p = 0; p < N; p++) if (want[p] === got[p]) visFix[p] = check.visual[p];
      this._emitRuns(visFix, check.visual, (u) => {
        const i = palette.indexOf(u === BLANK ? 0xff : u);
        if (i < 0) throw new Error(`Cannot mend the picture: ${unitName(u)} is not in the palette`);
        return visualSet(i);
      }, fixV);
      this._emitRuns(this.pri, check.priority, (v) => ({ type: 'setPriority', value: v }), fixP);
      this._emitRuns(this.ctl, check.control, (v) => ({ type: 'setControl', value: v }), fixC);
      commands.push({ type: 'disablePriority' }, { type: 'disableControl' }, ...fixV);
      if (fixP.length) commands.push({ type: 'disableVisual' }, ...fixP);
      if (fixC.length) commands.push({ type: 'disableVisual' }, { type: 'disablePriority' }, ...fixC);
    }
    return { commands, notes };
  }

  /** Bytes of the pic if the scene had stopped after its first `count` painting steps. */
  _bytesAfter(count, mode) {
    const q = new Pic();
    q.base = this.base;
    q._initial = this._initial;
    if (this._initial) { q.vis.set(this._initial.vis); q.pri.set(this._initial.pri); q.ctl.set(this._initial.ctl); }
    q._ops = this._ops.slice(0, count);
    for (const op of q._ops) {
      const buf = q._screen(op.screen);
      if (typeof op.value === 'number') for (const x of op.px) buf[x] = op.value;
      else for (let k = 0; k < op.px.length; k++) buf[op.px[k]] = op.value[k];
    }
    return q.toResource({ mode }).bytes.length;
  }

  /** The pic resource's bytes (uncompressed payload), and the commands they hold. */
  toResource(options) {
    const { commands, notes } = this.compile(options);
    const bytes = writePic({ isVGA: false, width: W, height: H, commands, palette: null }, sciVersion0);
    if (bytes.length > 0xffff) throw new Error(`The pic is ${bytes.length} bytes; a resource holds at most 65535. Simplify the picture (fewer small areas, less texture).`);
    return { bytes, commands, notes };
  }

  // ---- output ----------------------------------------------------------------------------------------

  /**
   * Writes the pictures to look at (see `save`) without writing a pic.
   * @returns {Promise<{picture, preview, screens, compare?}>} paths
   */
  async previews(prefix) {
    mkdirSync(dirname(resolve(prefix)), { recursive: true });
    const idx = this.indices();
    await writeIndexedPNG(`${prefix}.png`, idx);
    const crt = new Sheet(22 + 960 + 4, 12 + 684 + 4);
    ruled(crt, idx, { sx: 3, sy: 3.6 });
    writeFileSync(`${prefix}-crt.png`, await crt.png());

    // Visual (dithers melted into the colours they read as from a distance), priority and control.
    const sx = 2, sy = 2.4, tw = 22 + W * sx, th = 12 + Math.round(H * sy);
    const screens = new Sheet(tw * 3 + 16, th + 6);
    const mixed = [], slot = new Map(), far = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      const u = this.vis[i];
      if (!slot.has(u)) { slot.set(u, mixed.length); mixed.push(unitColour(u)); }
      far[i] = slot.get(u);
    }
    ruled(screens, far, { sx, sy, grid: 0, palette: mixed });
    ruled(screens, this.pri, { ox: tw + 8, sx, sy, grid: 0 });
    ruled(screens, this.ctl, { ox: (tw + 8) * 2, sx, sy, grid: 0 });
    for (let b = 0; b < 14; b++) {
      const y = 12 + Math.round(this.bars[b] * sy);
      for (let x = 0; x < W * sx; x += 6) screens.set(tw + 8 + 22 + x, y, [255, 255, 255], 0.55);
      screens.number(b + 1, tw + 8 + 22 + W * sx - 10, y + 2, [255, 255, 255]);
    }
    writeFileSync(`${prefix}-screens.png`, await screens.png());
    const files = { picture: `${prefix}.png`, preview: `${prefix}-crt.png`, screens: `${prefix}-screens.png` };
    if (this.reference) {
      const cmp = new Sheet(W * 2 * 2 + 12, Math.round(H * 2.4) + 4);
      cmp.blitLinear(this.reference, W, H, 2, 2, 2, 2.4);
      cmp.blit(far, W, H, W * 2 + 10, 2, 2, 2.4, mixed);
      writeFileSync(`${prefix}-compare.png`, await cmp.png());
      files.compare = `${prefix}-compare.png`;
      // The reference at the picture's size and shape with the same rulers as -crt.png: read coordinates off it.
      const ref = new Sheet(22 + 960 + 4, 12 + 684 + 4);
      ruled(ref, new Uint8Array(N), { sx: 3, sy: 3.6, linear: this.reference });
      writeFileSync(`${prefix}-reference.png`, await ref.png());
      files.reference = `${prefix}-reference.png`;
    }
    return files;
  }

  /**
   * Writes the pic and the pictures to look at, and prints a report.
   *
   *   <prefix>.png           the picture at its true size (320 x 190, exact EGA colours)
   *   <prefix>-crt.png       as on a 4:3 monitor, with row and column rulers: look at this one
   *   <prefix>-screens.png   the picture as seen from a distance (dithers melted), priority with its bands, control
   *   <prefix>-compare.png   the reference image beside the picture from a distance, when there is one
   *   <prefix>-reference.png the reference image alone, with the same rulers as -crt.png: trace from this
   *   <dir>/pic.NNN          the pic resource as a patch file, ready for `node cli/sci.js import`
   *
   * @param {string} prefix path without extension, e.g. "out/meadow"
   * @param {{number?: number, mode?: 'patch'|'retrace', style?: 'any'|'flat'|'painterly', quiet?: boolean}} [options]
   *   `number` the pic number to save as (default: the opened pic's, else 1), `style` which of Sierra's two
   *   manners to compare with
   * @returns {Promise<object>} what was written and measured
   */
  async save(prefix, { number, mode, style = 'any', quiet = false } = {}) {
    const dir = dirname(resolve(prefix));
    mkdirSync(dir, { recursive: true });
    const { bytes, commands, notes } = this.toResource({ mode });
    const n = number ?? this.number ?? 1;
    const patchPath = join(dir, `pic.${String(n).padStart(3, '0')}`);
    writeFileSync(patchPath, makePatchFile(ResourceType.Pic, bytes, sciVersion0));
    const idx = this.indices();
    const files = { pic: patchPath, ...(await this.previews(prefix)) };
    const match = this.reference ? distanceToReference(idx, this.reference) : null;

    const m = measure(idx, W, H);
    const v = vectorStats(commands, bytes.length, this.pri, this.ctl);
    // The kit writes commands its own way, so their counts are not compared with an artist's.
    const rows = compare({ ...m, ...v }, loadReference(), style, { commands: false });
    let flags = rows.filter((r) => r.verdict && r.verdict !== 'ok');
    const out = [];
    out.push(`pic ${n}: ${commands.length} commands, ${bytes.length} bytes (${v.lines} lines, ${v.fills} fills, ${v.penMarks} pen marks); ${m.unitsUsed} colour units, ${Math.round(m.dithered * 100)}% dithered, ${Math.round(m.black * 100)}% black pixels`);
    for (const note of notes) out.push(`  ${note}`);
    if (bytes.length > 20000) out.push(`  ! the pic is large (${bytes.length} bytes; Sierra's are 2-9 KB and up to about 20 KB is fine; 65,535 is the limit): see "where the bytes go" below, or p.section() to find out`);
    out.push(`  most used: ${m.topUnits.map(([u, s]) => `${u} ${Math.round(s * 100)}%`).join(', ')}`);

    let original = null;
    if (this.base) {
      // For a pic being modified, what matters is what changed: compare with the pic as it was opened.
      const was = this._initial;
      const before = unitsToIndices(was.vis);
      const box = (a, b) => { let x0 = W, y0 = H, x1 = -1, y1 = -1, k = 0; for (let q = 0; q < N; q++) if (a[q] !== b[q]) { k++; const x = q % W, y = (q / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return k ? `${k} pixels, columns ${x0}-${x1}, rows ${y0}-${y1}` : 'unchanged'; };
      const origBytes = writePic({ isVGA: false, width: W, height: H, commands: this.base.commands, palette: null }, sciVersion0).length;
      original = { bytes: origBytes, commands: this.base.commands.length };
      out.push(`  the pic as opened: ${original.commands} commands, ${origBytes} bytes`);
      out.push(`  changed - visual: ${box(idx, before)}; priority: ${box(this.pri, was.pri)}; control: ${box(this.ctl, was.ctl)}`);
      const m0 = measure(before, W, H);
      const old = new Set(compare({ ...m0, ...vectorStats(this.base.commands, origBytes, was.pri, was.ctl) }, loadReference(), style, { commands: false }).filter((r) => r.verdict && r.verdict !== 'ok').map((r) => r.key + r.verdict));
      flags = flags.filter((r) => !old.has(r.key + r.verdict));
    }

    let blank = 0;
    for (let q = 0; q < N; q++) if (!this._painted[q]) blank++;
    if (blank > N * 0.005 && !this.base) out.push(`  ! ${(100 * blank / N).toFixed(1)}% of the picture has never been painted (it shows white): paint a background first, or call healBlank()`);
    if (!this.pri.some((x) => x)) out.push('  ! the priority screen is empty: nothing can hide the player (fine for a title or cutscene picture)');
    if (!this.ctl.some((x) => x)) out.push('  ! the control screen is empty: the player can walk anywhere, sky included (fine for a title or cutscene picture)');
    if (style === 'flat' && m.dithered > 0.3) out.push(`  note: ${Math.round(m.dithered * 100)}% dithered is a lot for the flat manner (the flat games' medians are 8-24%); the pairs covering most: ${m.topUnits.filter(([u]) => u.includes('/')).slice(0, 3).map(([u, s]) => `${u} ${Math.round(s * 100)}%`).join(', ')}`);
    if (style === 'painterly' && m.dithered < 0.3) out.push(`  note: ${Math.round(m.dithered * 100)}% dithered is little for the painterly manner (those games' medians are 33-62%): dither the darks and the big areas`);
    if (this._pairLines) out.push(`  note: ${this._pairLines} line or outline call${this._pairLines === 1 ? ' was' : 's were'} drawn in a dither pair${this._pairLineSections.length ? ` (in ${this._pairLineSections.join(', ')})` : ''}, which comes out dotted; use a solid colour unless that is wanted`);
    if (match) {
      const l = match.lightness;
      out.push(`  against the reference image: distance ${match.distance.toFixed(3)} (a converted mosaic scores about 0.05-0.08, a faithful redraw 0.10-0.18; it only helps to compare your own runs), overall ${Math.abs(l) < 0.015 ? 'as light as it' : `${l > 0 ? 'lighter' : 'darker'} than it by ${Math.abs(l).toFixed(2)}`}`);
      const worst = match.regions.slice().sort((a, b) => b.distance - a.distance).slice(0, 3);
      out.push(`  furthest from it: ${worst.map((g) => `${g.name} (${Math.abs(g.lightness) < 0.02 ? 'hue' : g.lightness > 0 ? 'too light' : 'too dark'})`).join(', ')}`);
    }
    if (flags.length) {
      out.push(`  outside the range of Sierra's ${style === 'any' ? '' : `${style} `}pictures (10th-90th percentile)${this.base ? ' where the pic as opened was not' : ''}:`);
      for (const r of flags) out.push(`  ! ${r.label}: ${r.shown} is ${r.verdict} (${r.range})`);
    } else out.push(this.base ? "  no measure moved outside the range of Sierra's pictures" : "  every measure is inside the range of Sierra's pictures");

    const screens = { visual: [0, 0], priority: [0, 0], control: [0, 0] };
    {
      let on = 1;
      for (const c of commands) {
        if (c.type === 'setVisual') on |= 1; else if (c.type === 'setPriority') on |= 2; else if (c.type === 'setControl') on |= 4;
        else if (c.type === 'disableVisual') on &= ~1; else if (c.type === 'disablePriority') on &= ~2; else if (c.type === 'disableControl') on &= ~4;
        else if (c.type === 'line' || c.type === 'fill') { const k = c.type === 'line' ? 0 : 1; if (on & 1) screens.visual[k]++; else if (on & 2) screens.priority[k]++; else if (on & 4) screens.control[k]++; }
      }
    }
    out.push(`  lines / fills by screen: visual ${screens.visual.join(' / ')}, priority ${screens.priority.join(' / ')}, control ${screens.control.join(' / ')}`);
    let sections = null;
    if (this._sections.length) {
      // What each named part added to the pic, found by compiling the scene up to the end of each part.
      const marks = [...this._sections, { label: null, ops: this._ops.length }];
      let last = marks[0].ops ? this._bytesAfter(marks[0].ops, mode) : this._bytesAfter(0, mode);
      sections = [];
      for (let i = 0; i + 1 < marks.length; i++) {
        const now = this._bytesAfter(marks[i + 1].ops, mode);
        sections.push([marks[i].label, now - last]);
        last = now;
      }
      out.push(`  where the bytes go: ${sections.map(([l, b]) => `${l} ${b}`).join(', ')}${sections.some(([, b]) => b < 0) ? ' (a negative part covered up more than it added)' : ''}`);
    }
    out.push(`  look at ${files.preview}${files.compare ? `, ${files.compare}` : ''} and ${files.screens}`);
    out.push(`  install: node ${join(REPO, 'cli/sci.js')} import ${patchPath} --replace --backup -g ${this.base?.gameDir ? resolve(this.base.gameDir) : 'GAME_FOLDER'}   (changes the game's files; --backup keeps the old ones in .sci-backup/)`);
    if (!quiet) console.log(out.join('\n'));
    return { files, number: n, bytes: bytes.length, commands: commands.length, notes, metrics: { ...m, ...v }, flags, match: match?.distance ?? null, original, sections, text: out.join('\n') };
  }

  /** Imports the saved pic into a game folder with the SCI Companion CLI (the game's files are changed). */
  static install(patchPath, gameDir) {
    return execFileSync('node', [join(REPO, 'cli/sci.js'), 'import', patchPath, '--replace', '-g', gameDir], { encoding: 'utf8' });
  }
}

// Strokes scattered by the texture helpers are often meant to be dotted (dark tufts in a shade pair), so only
// lines drawn directly count towards save's note about lines in a dither pair.
for (const name of ['strokes', 'hatch', 'courses', 'glitter', 'mist', 'streaks']) {
  const method = Pic.prototype[name];
  Pic.prototype[name] = function quiet(...args) {
    this._quietPairs = (this._quietPairs ?? 0) + 1;
    try { return method.apply(this, args); } finally { this._quietPairs--; }
  };
}
