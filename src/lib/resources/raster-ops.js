// Editing operations for the raster resources (views, fonts, cursors).
// Port of SCICompanion's Resources/RasterOperations.cpp and of the image commands of its raster editor
// (MFCViews/RasterView.cpp, Dialogs/ColorShifterDialog.cpp) - GPL-2.0-or-later, (c) Philip Fortier.
//
// Three layers, with different mutation rules:
//
// 1. DRAWING PRIMITIVES (setPixel, drawLine, drawRect, drawEllipse, drawRoundRect, floodFill, drawPen,
//    replaceColorInBuffer, pasteRegion, clearRegion) work on any `{ width, height, pixels }` buffer - a view
//    cel, a font character, `cursorBuffer(cursor)` - and MUTATE `pixels` IN PLACE (they are called many
//    times per mouse drag). They clip to the buffer and return the buffer. Use `drawOnCel(cel, fn)` to
//    get a modified copy instead.
//
// 2. CEL OPERATIONS (resizeCel, scaleCel, flipCelHorizontal, rotateCel, shiftCel, invertCel, ...) are PURE:
//    they return a new object (all other properties of the input are carried over) with a new pixel
//    array, and never touch their argument. They too accept any `{ width, height, pixels }` object.
//
// 3. VIEW OPERATIONS (insertCel, deleteLoop, makeMirror, updateCels, setPlacement, ...) are PURE: they
//    return a new view and never modify the one passed in. Loops and cels that did not change are
//    shared by reference between the old and the new view, so keeping the old view object is all an
//    undo stack needs - provided nobody mutates a view that has been handed to these functions
//    (in particular: don't run the drawing primitives on a cel that is still part of a view; go through
//    `updateCels` / `drawOnCel`).
//    Every view operation keeps mirror loops consistent with their source loop (see syncMirrors).
//
// A "view" here is anything with `loops: [{ cels, isMirror, mirrorOf }]`.

import { ViewFormat } from '../core/version.js';
import { createLoop, cloneCel, mirrorCel, MAX_CEL_WIDTH, MAX_CEL_HEIGHT, MAX_LOOP_CELS, MAX_VIEW_LOOPS } from './view.js';
import { MAX_FONT_CHAR_SIZE, MAX_FONT_CHAR_COUNT, SCI0_FONT_CHAR_COUNT } from './font.js';
import { CURSOR_SIZE } from './cursor.js';

// ---- limits ----------------------------------------------------------------------------------------

/**
 * What the editor may do with each kind of raster resource (the original's RasterTraits).
 *   maxWidth / maxHeight  size limit of one cel (minimum is always 1x1)
 *   canResize, canMirror, canReorder, hasTransparency, hasPlacement
 *   placement: 'int8' (x -128..127, y 0..127), 'int16', 'cursor0' (0,0 or 8,8), 'cursor' (0..15), 'none'
 *   colors: number of palette entries a pixel can take (2, 4, 16 or 256)
 *   maxLoops / maxCels; maxMirrorLoop (views): highest loop index that may be a mirror
 *   defaultColor / defaultAltColor: initial pen colours
 * @param {'view'|'font'|'cursor'} kind
 * @param {object} version SCI version traits
 */
export function getRasterLimits(kind, version) {
  if (kind === 'font') {
    return {
      maxWidth: MAX_FONT_CHAR_SIZE, maxHeight: MAX_FONT_CHAR_SIZE, canResize: true, canMirror: false, canReorder: false,
      hasTransparency: false, hasPlacement: false, placement: 'none', colors: 2, maxLoops: 1,
      maxCels: version?.FontExtendedChars ? MAX_FONT_CHAR_COUNT : SCI0_FONT_CHAR_COUNT, defaultColor: 1, defaultAltColor: 0,
    };
  }
  if (kind === 'cursor') {
    return {
      maxWidth: CURSOR_SIZE, maxHeight: CURSOR_SIZE, canResize: false, canMirror: false, canReorder: false,
      hasTransparency: true, hasPlacement: true, placement: version?.GrayScaleCursors ? 'cursor' : 'cursor0',
      colors: version?.GrayScaleCursors ? 4 : 3, maxLoops: 1, maxCels: 1, defaultColor: 1, defaultAltColor: 0,
    };
  }
  const format = version?.ViewFormat ?? ViewFormat.EGA;
  const vga = format !== ViewFormat.EGA;
  return {
    maxWidth: MAX_CEL_WIDTH, maxHeight: MAX_CEL_HEIGHT, canResize: true, canMirror: true, canReorder: true,
    hasTransparency: true, hasPlacement: true, placement: format === ViewFormat.VGA1_1 ? 'int16' : 'int8',
    colors: vga ? 256 : 16, maxLoops: MAX_VIEW_LOOPS, maxCels: MAX_LOOP_CELS,
    // SCI0/SCI1 flag mirrors in a 16-bit mask: only loops 0-15 can be mirrors there (writeView rejects others).
    maxMirrorLoop: format === ViewFormat.VGA1_1 ? MAX_VIEW_LOOPS - 1 : 15,
    canScale: format === ViewFormat.VGA1_1, defaultColor: vga ? 7 : 15, defaultAltColor: 0,
  };
}

/** Clamps a size to 1..max (ClampSize). */
export function clampCelSize(width, height, limits) {
  return {
    width: Math.max(1, Math.min(limits?.maxWidth ?? MAX_CEL_WIDTH, Math.trunc(width))),
    height: Math.max(1, Math.min(limits?.maxHeight ?? MAX_CEL_HEIGHT, Math.trunc(height))),
  };
}

/** Clamps a placement / hot spot to what the format can store (SetPlacement). */
export function clampPlacement(x, y, limits) {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.trunc(v)));
  switch (limits?.placement) {
    case 'int8': return { x: clamp(x, -128, 127), y: clamp(y, 0, 127) }; // negative y placements are not allowed
    case 'cursor0': { const v = x < 4 && y < 4 ? 0 : 8; return { x: v, y: v }; }
    case 'cursor': return { x: clamp(x, 0, CURSOR_SIZE - 1), y: clamp(y, 0, CURSOR_SIZE - 1) };
    case 'none': return { x: 0, y: 0 };
    default: return { x: clamp(x, -32768, 32767), y: clamp(y, -32768, 32767) };
  }
}

// ---- inks ------------------------------------------------------------------------------------------

/**
 * An ink is either a palette index, or `{ color, alt }` for the editor's "dithered" mode: a checkerboard of
 * the two colours aligned to the buffer (pixels where x + y is even get `color`).
 */
function inkAt(ink, x, y) {
  return typeof ink === 'number' ? ink : ((x + y) & 1 ? ink.alt : ink.color);
}

/** Normalises a rectangle given by two corner points (inclusive) to {x0, y0, x1, y1} with x0 <= x1, y0 <= y1. */
function order(xa, ya, xb, yb) {
  return { x0: Math.min(xa, xb), y0: Math.min(ya, yb), x1: Math.max(xa, xb), y1: Math.max(ya, yb) };
}

/** Clips an effect rectangle `{x, y, width, height}` (default: everything) to a buffer. */
function effectArea(buf, rect) {
  if (!rect) return { x0: 0, y0: 0, x1: buf.width, y1: buf.height };
  const x0 = Math.max(0, rect.x), y0 = Math.max(0, rect.y);
  return { x0, y0, x1: Math.max(x0, Math.min(buf.width, rect.x + rect.width)), y1: Math.max(y0, Math.min(buf.height, rect.y + rect.height)) };
}

// ---- drawing primitives (mutate buf.pixels) ----------------------------------------------------------

export function getPixel(buf, x, y) {
  return x >= 0 && y >= 0 && x < buf.width && y < buf.height ? buf.pixels[y * buf.width + x] : undefined;
}

/** Sets one pixel (ignored outside the buffer). */
export function setPixel(buf, x, y, ink) {
  if (x >= 0 && y >= 0 && x < buf.width && y < buf.height) buf.pixels[y * buf.width + x] = inkAt(ink, x, y);
  return buf;
}

function hline(buf, xa, xb, y, ink) {
  if (y < 0 || y >= buf.height) return;
  const x0 = Math.max(0, Math.min(xa, xb)), x1 = Math.min(buf.width - 1, Math.max(xa, xb));
  const row = y * buf.width;
  if (typeof ink === 'number') {
    if (x1 >= x0) buf.pixels.fill(ink, row + x0, row + x1 + 1);
  } else {
    for (let x = x0; x <= x1; x++) buf.pixels[row + x] = (x + y) & 1 ? ink.alt : ink.color;
  }
}

/**
 * Stamps the pen: a `size` x `size` square whose top-left is offset by floor(size / 2) from (x, y).
 * @param {number} [size=1]
 */
export function drawPen(buf, x, y, ink, size = 1) {
  if (size <= 1) return setPixel(buf, x, y, ink);
  const o = size >> 1;
  for (let yy = y - o; yy < y - o + size; yy++) hline(buf, x - o, x - o + size - 1, yy, ink);
  return buf;
}

/**
 * Line from (x0, y0) to (x1, y1), both ends included (Bresenham).
 * @param {object} [options] @param {number} [options.penSize=1]
 */
export function drawLine(buf, x0, y0, x1, y1, ink, { penSize = 1 } = {}) {
  const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  let x = x0, y = y0;
  for (;;) {
    drawPen(buf, x, y, ink, penSize);
    if (x === x1 && y === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
  return buf;
}

/**
 * Rectangle with corners (xa, ya) and (xb, yb), both included.
 * @param {object} [options]
 * @param {boolean} [options.filled=false] fill the interior
 * @param {number|object} [options.fillInk=ink] ink for the interior when filled
 * @param {number} [options.penSize=1] outline thickness (grows inwards)
 */
export function drawRect(buf, xa, ya, xb, yb, ink, { filled = false, fillInk = ink, penSize = 1 } = {}) {
  const { x0, y0, x1, y1 } = order(xa, ya, xb, yb);
  if (filled) for (let y = y0; y <= y1; y++) hline(buf, x0, x1, y, fillInk);
  for (let t = 0; t < penSize && x0 + t <= x1 - t && y0 + t <= y1 - t; t++) {
    hline(buf, x0 + t, x1 - t, y0 + t, ink);
    hline(buf, x0 + t, x1 - t, y1 - t, ink);
    for (let y = y0 + t; y <= y1 - t; y++) {
      setPixel(buf, x0 + t, y, ink);
      setPixel(buf, x1 - t, y, ink);
    }
  }
  return buf;
}

// Horizontal extent of an ellipse inscribed in a w x h pixel box, per row: returns the inset of the
// leftmost pixel of row y (0-based within the box), symmetric on the right.
function ellipseInsets(w, h) {
  const insets = new Array(h);
  const rx = w / 2, ry = h / 2;
  for (let y = 0; y < h; y++) {
    const cy = (y + 0.5 - ry) / ry;
    const half = rx * Math.sqrt(Math.max(0, 1 - cy * cy));
    insets[y] = Math.max(0, Math.min(Math.floor((w - 1) / 2), Math.round(rx - half)));
  }
  return insets;
}

function drawSpans(buf, x0, y0, w, h, insets, ink, filled, fillInk) {
  // insets[y] = distance of the shape's edge from the box edge on row y (symmetric).
  for (let y = 0; y < h; y++) {
    const a = x0 + insets[y], b = x0 + w - 1 - insets[y];
    if (filled) hline(buf, a, b, y0 + y, fillInk);
    // Outline: on each row cover everything between this row's edge and the neighbouring rows' edges,
    // so the outline is connected where the curve moves more than one pixel per row.
    const prev = y > 0 ? insets[y - 1] : w;
    const next = y < h - 1 ? insets[y + 1] : w;
    const reach = Math.max(insets[y], Math.min(Math.max(prev, next) - 1, Math.floor((w - 1) / 2)));
    hline(buf, a, Math.min(b, x0 + reach), y0 + y, ink);
    hline(buf, Math.max(a, x0 + w - 1 - reach), b, y0 + y, ink);
  }
}

/**
 * Ellipse inscribed in the box with corners (xa, ya) and (xb, yb), both included.
 * @param {object} [options] @param {boolean} [options.filled=false] @param {number|object} [options.fillInk=ink]
 */
export function drawEllipse(buf, xa, ya, xb, yb, ink, { filled = false, fillInk = ink } = {}) {
  const { x0, y0, x1, y1 } = order(xa, ya, xb, yb);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  drawSpans(buf, x0, y0, w, h, ellipseInsets(w, h), ink, filled, fillInk);
  return buf;
}

/**
 * Rounded rectangle with corners (xa, ya) and (xb, yb), both included.
 * @param {object} [options]
 * @param {number} [options.radius=4] corner radius (the original uses an 8x8 corner ellipse)
 * @param {boolean} [options.filled=false] @param {number|object} [options.fillInk=ink]
 */
export function drawRoundRect(buf, xa, ya, xb, yb, ink, { radius = 4, filled = false, fillInk = ink } = {}) {
  const { x0, y0, x1, y1 } = order(xa, ya, xb, yb);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const r = Math.max(0, Math.min(radius, Math.floor(w / 2), Math.floor(h / 2)));
  const corner = ellipseInsets(2 * r, 2 * r);
  const insets = new Array(h).fill(0);
  for (let y = 0; y < r; y++) {
    insets[y] = corner[y];
    insets[h - 1 - y] = corner[y];
  }
  drawSpans(buf, x0, y0, w, h, insets, ink, filled, fillInk);
  // Straight top and bottom edges between the corners.
  hline(buf, x0 + insets[0], x1 - insets[0], y0, ink);
  hline(buf, x0 + insets[h - 1], x1 - insets[h - 1], y1, ink);
  return buf;
}

/**
 * Flood fill: replaces the 4-connected area of the colour found at (x, y).
 * With a dithered ink the area is filled with the checkerboard.
 */
export function floodFill(buf, x, y, ink) {
  const { width, height, pixels } = buf;
  if (x < 0 || y < 0 || x >= width || y >= height) return buf;
  const target = pixels[y * width + x];
  const dithered = typeof ink !== 'number';
  if (!dithered && ink === target) return buf;
  // Scan-line fill; `done` guards against revisiting when an ink colour equals the target colour.
  const done = dithered ? new Uint8Array(width * height) : null;
  const matches = (i) => pixels[i] === target && !(done && done[i]);
  const stack = [x, y];
  while (stack.length) {
    const sy = stack.pop();
    let sx = stack.pop();
    let i = sy * width + sx;
    if (!matches(i)) continue;
    while (sx > 0 && matches(i - 1)) { sx--; i--; }
    let up = false, down = false;
    for (; sx < width && matches(i); sx++, i++) {
      pixels[i] = dithered ? ((sx + sy) & 1 ? ink.alt : ink.color) : ink;
      if (done) done[i] = 1;
      if (sy > 0) {
        const m = matches(i - width);
        if (m && !up) stack.push(sx, sy - 1);
        up = m;
      }
      if (sy < height - 1) {
        const m = matches(i + width);
        if (m && !down) stack.push(sx, sy + 1);
        down = m;
      }
    }
  }
  return buf;
}

/**
 * Replaces every pixel of colour `from` with `to`, in the whole buffer or inside `rect` ({x, y, width, height}).
 */
export function replaceColorInBuffer(buf, from, to, rect) {
  const { x0, y0, x1, y1 } = effectArea(buf, rect);
  for (let y = y0; y < y1; y++) {
    const row = y * buf.width;
    for (let x = x0; x < x1; x++) if (buf.pixels[row + x] === from) buf.pixels[row + x] = to;
  }
  return buf;
}

/**
 * The editor's "replace colour" brush: within the pen's footprint at (x, y), pixels of colour `from` become `to`.
 */
export function replaceColorWithPen(buf, x, y, from, to, size = 1) {
  const o = size > 1 ? size >> 1 : 0;
  return replaceColorInBuffer(buf, from, to, { x: x - o, y: y - o, width: Math.max(1, size), height: Math.max(1, size) });
}

/**
 * Copies a rectangle out of a buffer.
 * @param {{x:number,y:number,width:number,height:number}} rect clipped to the buffer
 * @returns {{width:number,height:number,pixels:Uint8Array}} a new buffer (possibly 0x0)
 */
export function copyRegion(buf, rect) {
  const { x0, y0, x1, y1 } = effectArea(buf, rect);
  const width = x1 - x0, height = y1 - y0;
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) pixels.set(buf.pixels.subarray((y0 + y) * buf.width + x0, (y0 + y) * buf.width + x1), y * width);
  return { width, height, pixels };
}

/** Fills a rectangle with one colour (what "cut" and "delete selection" leave behind: the transparent colour). */
export function clearRegion(buf, rect, color) {
  const { x0, y0, x1, y1 } = effectArea(buf, rect);
  for (let y = y0; y < y1; y++) buf.pixels.fill(color, y * buf.width + x0, y * buf.width + x1);
  return buf;
}

/**
 * Pastes a region with its top-left corner at (x, y), clipped to the buffer.
 * @param {object} [options]
 * @param {number} [options.transparentColor] when given, pixels of this colour in the region are not
 *   copied ("paste transparent")
 */
export function pasteRegion(buf, region, x, y, { transparentColor } = {}) {
  for (let sy = 0; sy < region.height; sy++) {
    const dy = y + sy;
    if (dy < 0 || dy >= buf.height) continue;
    for (let sx = 0; sx < region.width; sx++) {
      const dx = x + sx;
      if (dx < 0 || dx >= buf.width) continue;
      const v = region.pixels[sy * region.width + sx];
      if (v !== transparentColor) buf.pixels[dy * buf.width + dx] = v;
    }
  }
  return buf;
}

/**
 * Runs drawing primitives on a copy of a cel and returns the copy: `drawOnCel(cel, (b) => drawLine(b, ...))`.
 */
export function drawOnCel(cel, fn) {
  const copy = { ...cel, pixels: cel.pixels.slice() };
  if (cel.placement) copy.placement = { x: cel.placement.x, y: cel.placement.y };
  fn(copy);
  return copy;
}

// ---- cel operations (pure) -------------------------------------------------------------------------

export const ResizeMode = Object.freeze({
  /** Keep the content anchored at the top left; new area is filled, excess is cropped. */
  Normal: 'normal',
  /** Keep the content anchored at the bottom right. */
  AnchorBottomRight: 'anchorBottomRight',
  /** Scale the content to the new size (nearest neighbour). */
  Stretch: 'stretch',
});

/**
 * Changes the size of a cel (SetSize / ReallocBits).
 * @param {object} [options]
 * @param {'normal'|'anchorBottomRight'|'stretch'} [options.mode='normal'] ResizeMode
 * @param {number} [options.fill=cel.transparentColor ?? 0] colour of newly exposed pixels
 * @param {object} [options.limits] from getRasterLimits; the size is clamped to 1..max (320x200 by default)
 */
export function resizeCel(cel, width, height, { mode = ResizeMode.Normal, fill = cel.transparentColor ?? 0, limits } = {}) {
  const size = clampCelSize(width, height, limits ?? { maxWidth: MAX_CEL_WIDTH, maxHeight: MAX_CEL_HEIGHT });
  const w = size.width, h = size.height;
  if (w === cel.width && h === cel.height) return cel;
  const pixels = new Uint8Array(w * h);
  const ow = cel.width, oh = cel.height;
  if (mode === ResizeMode.Stretch && ow > 0 && oh > 0) {
    for (let y = 0; y < h; y++) {
      const srcRow = Math.floor((y * oh) / h) * ow;
      for (let x = 0; x < w; x++) pixels[y * w + x] = cel.pixels[srcRow + Math.floor((x * ow) / w)];
    }
  } else {
    if (fill) pixels.fill(fill);
    const bottomRight = mode === ResizeMode.AnchorBottomRight;
    const copyW = Math.min(w, ow), copyH = Math.min(h, oh);
    const sx = bottomRight ? ow - copyW : 0, dx = bottomRight ? w - copyW : 0;
    const sy = bottomRight ? oh - copyH : 0, dy = bottomRight ? h - copyH : 0;
    for (let y = 0; y < copyH; y++) pixels.set(cel.pixels.subarray((sy + y) * ow + sx, (sy + y) * ow + sx + copyW), (dy + y) * w + dx);
  }
  return { ...cel, width: w, height: h, pixels };
}

/** Scales a cel to a new size with nearest-neighbour sampling (resizeCel in Stretch mode). */
export function scaleCel(cel, width, height, limits) {
  return resizeCel(cel, width, height, { mode: ResizeMode.Stretch, limits });
}

/** A cel of the same size, placement and transparent colour, filled with `fill` (FillEmpty). */
export function clearCel(cel, fill = cel.transparentColor ?? 0) {
  return { ...cel, pixels: new Uint8Array(cel.width * cel.height).fill(fill) };
}

/** Mirrors the pixels left-right, inside `rect` ({x, y, width, height}) when given. */
export function flipCelHorizontal(cel, rect) {
  const { x0, y0, x1, y1 } = effectArea(cel, rect);
  const pixels = cel.pixels.slice();
  for (let y = y0; y < y1; y++) {
    const row = y * cel.width;
    for (let a = x0, b = x1 - 1; a < b; a++, b--) {
      const t = pixels[row + a];
      pixels[row + a] = pixels[row + b];
      pixels[row + b] = t;
    }
  }
  return { ...cel, pixels };
}

/** Mirrors the pixels top-bottom, inside `rect` when given. */
export function flipCelVertical(cel, rect) {
  const { x0, y0, x1, y1 } = effectArea(cel, rect);
  const pixels = cel.pixels.slice();
  for (let a = y0, b = y1 - 1; a < b; a++, b--) {
    for (let x = x0; x < x1; x++) {
      pixels[a * cel.width + x] = cel.pixels[b * cel.width + x];
      pixels[b * cel.width + x] = cel.pixels[a * cel.width + x];
    }
  }
  return { ...cel, pixels };
}

/**
 * Moves the pixels by (dx, dy), wrapping around the edges of the cel - or of `rect` when given.
 */
export function shiftCel(cel, dx, dy, rect) {
  const { x0, y0, x1, y1 } = effectArea(cel, rect);
  const w = x1 - x0, h = y1 - y0;
  if (w <= 0 || h <= 0) return cel;
  const pixels = cel.pixels.slice();
  const mod = (v, n) => ((v % n) + n) % n;
  for (let y = 0; y < h; y++) {
    const ty = y0 + mod(y + dy, h);
    for (let x = 0; x < w; x++) pixels[ty * cel.width + x0 + mod(x + dx, w)] = cel.pixels[(y0 + y) * cel.width + x0 + x];
  }
  return { ...cel, pixels };
}

/**
 * Inverts colour indices: each pixel p becomes `maxColor - p` (the EGA "invert" command; use maxColor 1
 * for font characters). Pixels above maxColor are left alone.
 */
export function invertCel(cel, maxColor = 15, rect) {
  const { x0, y0, x1, y1 } = effectArea(cel, rect);
  const pixels = cel.pixels.slice();
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * cel.width + x;
      if (pixels[i] <= maxColor) pixels[i] = maxColor - pixels[i];
    }
  }
  return { ...cel, pixels };
}

/** The EGA "grey scale" command: bright colours become light grey (7), other colours dark grey (8). */
export function greyscaleCelEGA(cel, rect) {
  const { x0, y0, x1, y1 } = effectArea(cel, rect);
  const pixels = cel.pixels.slice();
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * cel.width + x;
      const v = pixels[i];
      if (v === 0 || v === 15 || v === 7 || v === 8) continue;
      pixels[i] = v >= 11 && v <= 14 ? 7 : 8;
    }
  }
  return { ...cel, pixels };
}

/** Pure version of replaceColorInBuffer. */
export function replaceCelColor(cel, from, to, rect) {
  return drawOnCel(cel, (b) => replaceColorInBuffer(b, from, to, rect));
}

function cRound(v) { return v < 0 ? -Math.round(-v) : Math.round(v); }

function rotateQuarterTurns(cel, turns, fill) {
  const { width: w, height: h } = cel;
  if (turns === 0) return cel;
  const nw = turns === 2 ? w : h, nh = turns === 2 ? h : w;
  const pixels = new Uint8Array(nw * nh);
  if (fill) pixels.fill(fill);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let nx, ny;
      if (turns === 1) { nx = h - 1 - y; ny = x; } else if (turns === 2) { nx = w - 1 - x; ny = h - 1 - y; } else { nx = y; ny = w - 1 - x; }
      pixels[ny * nw + nx] = cel.pixels[y * w + x];
    }
  }
  return { ...cel, width: nw, height: nh, pixels };
}

/**
 * Rotates a cel clockwise by `degrees` (negative = counter-clockwise) about its centre (RotateGroup).
 * The cel grows to the bounding box of the rotated image; uncovered pixels get `fill`.
 * Multiples of 90 are exact and lossless; other angles use nearest-neighbour sampling like the original.
 * @param {object} [options]
 * @param {number} [options.fill=cel.transparentColor ?? 0]
 * @param {object} [options.limits] the result is cropped (keeping its top-left) if it exceeds the size limit
 */
export function rotateCel(cel, degrees, { fill = cel.transparentColor ?? 0, limits } = {}) {
  const max = limits ?? { maxWidth: MAX_CEL_WIDTH, maxHeight: MAX_CEL_HEIGHT };
  const norm = ((degrees % 360) + 360) % 360;
  if (norm % 90 === 0) {
    const out = rotateQuarterTurns(cel, norm / 90, fill);
    return out === cel ? cel : resizeCel(out, out.width, out.height, { fill, limits: max });
  }
  const theta = (degrees * Math.PI) / 180;
  let sin = Math.sin(theta);
  const cos = Math.cos(theta);
  const transform = (xs, ys, xd, yd, s, x, y) => {
    const xo = x - xs + 0.51; // not 0.5: that would be unstable when rounding at the end
    const yo = y - ys + 0.51;
    return [cRound(xo * cos - yo * s + xd - 0.51), cRound(xo * s + yo * cos + yd - 0.51)];
  };
  let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
  for (const [cx, cy] of [[0, 0], [cel.width, 0], [cel.width, cel.height], [0, cel.height]]) {
    const [x, y] = transform(0, 0, 0, 0, sin, cx, cy);
    xMin = Math.min(xMin, x); yMin = Math.min(yMin, y); xMax = Math.max(xMax, x); yMax = Math.max(yMax, y);
  }
  const fullW = Math.max(1, xMax - xMin), fullH = Math.max(1, yMax - yMin);
  const { width: w, height: h } = clampCelSize(fullW, fullH, max);
  const pixels = new Uint8Array(w * h);
  sin = -sin; // invert the transformation and pull pixels from the source
  const xs = cel.width * 0.5, ys = cel.height * 0.5, xd = fullW * 0.5, yd = fullH * 0.5;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [sx, sy] = transform(xd, yd, xs, ys, sin, x, y);
      pixels[y * w + x] = sx >= 0 && sx < cel.width && sy >= 0 && sy < cel.height ? cel.pixels[sy * cel.width + sx] : fill;
    }
  }
  return { ...cel, width: w, height: h, pixels };
}

/**
 * Changes a cel's transparent colour.
 * @param {object} [options]
 * @param {'none'|'replace'|'swap'} [options.remap='none']
 *   'none'    - only the designation changes, exactly like the original: pixels keep their indices, so
 *               what used to be transparent becomes visible and pixels of `color` become transparent.
 *   'replace' - pixels of the old transparent colour are repainted with the new one (the transparent
 *               area stays transparent; pixels that already had the new colour become transparent too).
 *   'swap'    - the two indices are exchanged throughout the cel: the picture looks the same as before,
 *               provided both indices are otherwise interchangeable in the palette.
 */
export function setCelTransparentColor(cel, color, { remap = 'none' } = {}) {
  const old = cel.transparentColor;
  if (old === color) return cel;
  let pixels = cel.pixels;
  if (remap === 'replace' || remap === 'swap') {
    pixels = cel.pixels.slice();
    for (let i = 0; i < pixels.length; i++) {
      if (pixels[i] === old) pixels[i] = color;
      else if (remap === 'swap' && pixels[i] === color) pixels[i] = old;
    }
  }
  return { ...cel, transparentColor: color, pixels };
}

/** Sets a cel's placement, clamped to what the format stores when `limits` is given. */
export function setCelPlacement(cel, x, y, limits) {
  const p = limits ? clampPlacement(x, y, limits) : { x: Math.trunc(x), y: Math.trunc(y) };
  return { ...cel, placement: p };
}

/**
 * The colour shifter: pixels whose index is selected move `shift` palette slots (wrapping at colorCount).
 * @param {ArrayLike<boolean|number>} selected indexed by palette index; truthy = shift this colour
 * @param {number} shift may be negative
 * @param {number} [colorCount=256] 16 for EGA
 */
export function shiftCelColors(cel, selected, shift, colorCount = 256) {
  const pixels = cel.pixels.slice();
  const s = ((shift % colorCount) + colorCount) % colorCount;
  for (let i = 0; i < pixels.length; i++) if (selected[pixels[i]]) pixels[i] = (pixels[i] + s) % colorCount;
  return { ...cel, pixels };
}

/**
 * Which palette indices occur in a set of cels (CountActualUsedColors).
 * @param {Iterable<{pixels:Uint8Array}>} cels
 * @returns {{used: Uint8Array, count: number}} `used[i]` is 1 when index i occurs
 */
export function findUsedColors(cels) {
  const used = new Uint8Array(256);
  for (const cel of cels) for (let i = 0; i < cel.pixels.length; i++) used[cel.pixels[i]] = 1;
  let count = 0;
  for (let i = 0; i < 256; i++) count += used[i];
  return { used, count };
}

/** Bounding box `{x, y, width, height}` of the pixels that differ from `background`, or null if there are none. */
export function contentBounds(cel, background = cel.transparentColor ?? 0) {
  let x0 = cel.width, y0 = cel.height, x1 = -1, y1 = -1;
  for (let y = 0; y < cel.height; y++) {
    for (let x = 0; x < cel.width; x++) {
      if (cel.pixels[y * cel.width + x] === background) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

// ---- view operations (pure) ------------------------------------------------------------------------

function withLoops(view, loops) {
  return { ...view, loops };
}

function validIndex(view, loop, cel) {
  return loop >= 0 && loop < view.loops.length && (cel === undefined || (cel >= 0 && cel < view.loops[loop].cels.length));
}

/**
 * Brings mirror relationships back in line after loop `loop` (or just its cel `cel`) changed (UpdateMirrors):
 * - if `loop` is itself a mirror, its source loop is rebuilt from it (so editing a mirror edits the original),
 * - then every other mirror of that source is rebuilt from the source.
 * Returns a new view (or the same one if nothing mirrors anything).
 * @param {number} [cel] when given, only that cel index is re-mirrored - valid only if the loops still have
 *   the same number of cels
 */
export function syncMirrors(view, loop, cel) {
  if (!validIndex(view, loop)) return view;
  const loops = view.loops.slice();
  let source = loop;
  let skip = -1;
  const rebuild = (target, from) => {
    const fromLoop = loops[from];
    const targetLoop = loops[target];
    let cels;
    if (cel !== undefined && targetLoop.cels.length === fromLoop.cels.length && cel < fromLoop.cels.length) {
      cels = targetLoop.cels.slice();
      cels[cel] = mirrorCel(fromLoop.cels[cel]);
    } else {
      cels = fromLoop.cels.map(mirrorCel);
    }
    loops[target] = { ...targetLoop, cels };
  };
  if (loops[loop].isMirror && validIndex(view, loops[loop].mirrorOf)) {
    source = loops[loop].mirrorOf;
    rebuild(source, loop);
    skip = loop;
  }
  let changed = skip !== -1;
  for (let i = 0; i < loops.length; i++) {
    if (i === source || i === skip) continue;
    if (loops[i].isMirror && loops[i].mirrorOf === source) {
      rebuild(i, source);
      changed = true;
    }
  }
  return changed ? withLoops(view, loops) : view;
}

/** Re-derives every mirror loop from its source (e.g. after building a view by hand). */
export function syncAllMirrors(view) {
  const loops = view.loops.map((loop) => {
    if (!loop.isMirror) return loop;
    const source = view.loops[loop.mirrorOf];
    return source && !source.isMirror ? { ...loop, cels: source.cels.map(mirrorCel) } : loop;
  });
  return withLoops(view, loops);
}

/**
 * Replaces the cels of a loop (ApplyCelsToLoop) and syncs mirrors.
 * @param {Cel[]} cels must not be empty
 */
export function setLoopCels(view, loop, cels) {
  if (!validIndex(view, loop) || cels.length === 0) return view;
  const loops = view.loops.slice();
  loops[loop] = { ...loops[loop], cels: cels.slice() };
  return syncMirrors(withLoops(view, loops), loop);
}

/** Replaces one cel (ReplaceCel) and syncs mirrors. */
export function replaceCel(view, loop, cel, newCel) {
  if (!validIndex(view, loop, cel)) return view;
  const loops = view.loops.slice();
  const cels = loops[loop].cels.slice();
  cels[cel] = newCel;
  loops[loop] = { ...loops[loop], cels };
  return syncMirrors(withLoops(view, loops), loop, cel);
}

/**
 * The cels an editing command applies to.
 * @param {'cel'|'loop'|'view'} scope 'cel' = just (loop, cel); 'loop' = every cel of the loop (the
 *   original's "apply to all cels"); 'view' = every cel of every loop that is not a mirror
 * @returns {Array<{loop:number, cel:number}>}
 */
export function celTargets(view, scope, loop = 0, cel = 0) {
  if (scope === 'view') {
    const out = [];
    view.loops.forEach((l, li) => {
      if (!l.isMirror) l.cels.forEach((_, ci) => out.push({ loop: li, cel: ci }));
    });
    return out;
  }
  if (!validIndex(view, loop)) return [];
  if (scope === 'loop') return view.loops[loop].cels.map((_, ci) => ({ loop, cel: ci }));
  return validIndex(view, loop, cel) ? [{ loop, cel }] : [];
}

/**
 * Applies a cel operation to a set of cels and syncs mirrors: the workhorse for editing commands.
 *   updateCels(view, celTargets(view, 'loop', 2), (cel) => flipCelHorizontal(cel))
 * @param {Array<{loop:number, cel:number}>} targets
 * @param {(cel: Cel, target: {loop:number, cel:number}, index: number) => Cel} fn must return a cel (may
 *   return its argument for "no change")
 */
export function updateCels(view, targets, fn) {
  let out = view;
  targets.forEach((target, index) => {
    if (!validIndex(out, target.loop, target.cel)) return;
    const current = out.loops[target.loop].cels[target.cel];
    const next = fn(current, target, index);
    if (next && next !== current) out = replaceCel(out, target.loop, target.cel, next);
  });
  return out;
}

/** updateCels for a single cel. */
export function updateCel(view, loop, cel, fn) {
  return updateCels(view, [{ loop, cel }], fn);
}

/**
 * Inserts a new cel next to an existing one (InsertCel). The new cel takes the size, placement and
 * transparent colour of the cel at `cel`; it is blank (filled with the transparent colour) unless `duplicate`.
 * Nothing happens when the loop is full (128 cels).
 * @param {object} [options] @param {boolean} [options.before=false] @param {boolean} [options.duplicate=false]
 */
export function insertCel(view, loop, cel, { before = false, duplicate = false, maxCels = MAX_LOOP_CELS } = {}) {
  if (!validIndex(view, loop, cel)) return view;
  const template = view.loops[loop].cels[cel];
  if (view.loops[loop].cels.length >= maxCels) return view;
  const newCel = duplicate ? cloneCel(template) : clearCel(cloneCel(template));
  return insertCelAt(view, loop, before ? cel : cel + 1, newCel);
}

/** Copy of a cel inserted right after it. */
export function duplicateCel(view, loop, cel) {
  return insertCel(view, loop, cel, { duplicate: true });
}

/** Inserts a given cel at a position (0..cel count) of a loop and syncs mirrors. */
export function insertCelAt(view, loop, index, cel) {
  if (!validIndex(view, loop)) return view;
  const loops = view.loops.slice();
  const cels = loops[loop].cels.slice();
  cels.splice(Math.max(0, Math.min(cels.length, index)), 0, cel);
  loops[loop] = { ...loops[loop], cels };
  return syncMirrors(withLoops(view, loops), loop);
}

function isLastLoop(view, loop) {
  const loops = view.loops;
  if (loops.length === 1) return true;
  if (loops.length === 2 && loops[loop].isMirror) return true; // two loops left, and this one only mirrors the other
  return loops.every((l, i) => i === loop || (l.isMirror && l.mirrorOf === loop)); // all others mirror this one
}

/**
 * Removes a cel (RemoveCel). Removing the only cel of a loop removes the loop; the last cel of the last
 * real loop can't be removed (the view is returned unchanged).
 */
export function deleteCel(view, loop, cel) {
  if (!validIndex(view, loop, cel)) return view;
  if (view.loops[loop].cels.length === 1) return isLastLoop(view, loop) ? view : deleteLoop(view, loop);
  const loops = view.loops.slice();
  const cels = loops[loop].cels.slice();
  cels.splice(cel, 1);
  loops[loop] = { ...loops[loop], cels };
  return syncMirrors(withLoops(view, loops), loop);
}

/**
 * Moves a cel within its loop (MoveCelFromTo). `to` is the position to insert before, counted before the
 * move (0..cel count); `to === from` and `to === from + 1` are no-ops.
 */
export function moveCel(view, loop, from, to) {
  if (!validIndex(view, loop, from) || to < 0 || to > view.loops[loop].cels.length) return view;
  if (to === from || to === from + 1) return view;
  const loops = view.loops.slice();
  const cels = loops[loop].cels.slice();
  const [moved] = cels.splice(from, 1);
  cels.splice(to > from ? to - 1 : to, 0, moved);
  loops[loop] = { ...loops[loop], cels };
  return syncMirrors(withLoops(view, loops), loop);
}

function remapMirrors(loops, map) {
  // map(oldIndex) -> new index, or -1 when the source loop is gone (the mirror becomes a normal loop).
  return loops.map((l) => {
    if (!l.isMirror) return l;
    const target = map(l.mirrorOf);
    return target < 0 ? { ...l, isMirror: false, mirrorOf: -1 } : target === l.mirrorOf ? l : { ...l, mirrorOf: target };
  });
}

/**
 * Inserts a loop next to loop `loop` (InsertLoop). The new loop has one cel: a copy of the first cel of
 * loop `loop`. Mirror references of the other loops are renumbered (the original forgets to).
 * @param {object} [options] @param {boolean} [options.before=false]
 */
export function insertLoop(view, loop, { before = false, maxLoops = MAX_VIEW_LOOPS } = {}) {
  if (!validIndex(view, loop) || view.loops.length >= maxLoops) return view;
  const at = before ? loop : loop + 1;
  const loops = remapMirrors(view.loops, (i) => (i >= at ? i + 1 : i));
  loops.splice(at, 0, createLoop([cloneCel(view.loops[loop].cels[0])]));
  return withLoops(view, loops);
}

/**
 * Inserts a copy of a loop right after it. The copy is an ordinary (non-mirror) loop holding the same
 * images, even if the loop copied was a mirror.
 */
export function duplicateLoop(view, loop, { maxLoops = MAX_VIEW_LOOPS } = {}) {
  if (!validIndex(view, loop) || view.loops.length >= maxLoops) return view;
  const at = loop + 1;
  const loops = remapMirrors(view.loops, (i) => (i >= at ? i + 1 : i));
  loops.splice(at, 0, { ...createLoop(view.loops[loop].cels.map(cloneCel)), unknown: view.loops[loop].unknown ?? 0 });
  return withLoops(view, loops);
}

/**
 * Removes a loop (RemoveLoop). Loops that mirrored it keep their images and become ordinary loops.
 * The only loop of a view can't be removed.
 */
export function deleteLoop(view, loop) {
  if (!validIndex(view, loop) || view.loops.length <= 1) return view;
  const loops = remapMirrors(view.loops, (i) => (i === loop ? -1 : i > loop ? i - 1 : i));
  loops.splice(loop, 1);
  return withLoops(view, loops);
}

/**
 * Moves a loop (MoveLoopFromTo). `to` is the position to insert before, counted before the move
 * (0..loop count). Mirror references follow the loops they point at.
 */
export function moveLoop(view, from, to) {
  if (!validIndex(view, from) || to < 0 || to > view.loops.length) return view;
  if (to === from || to === from + 1) return view;
  const dest = to > from ? to - 1 : to;
  const order = view.loops.map((_, i) => i);
  order.splice(from, 1);
  order.splice(dest, 0, from);
  const newIndex = new Array(order.length);
  order.forEach((old, now) => { newIndex[old] = now; });
  const remapped = remapMirrors(view.loops, (i) => newIndex[i] ?? -1);
  return withLoops(view, order.map((old) => remapped[old]));
}

/**
 * Turns loop `loop` into a mirror of loop `source` (MakeMirrorOf): its cels are replaced by flipped
 * copies of the source's. The source must be an ordinary loop other than `loop`; otherwise an Error is
 * thrown. If other loops mirrored `loop`, they become ordinary loops.
 */
export function makeMirror(view, loop, source) {
  if (!validIndex(view, loop) || !validIndex(view, source)) return view;
  if (loop === source) throw new Error("A loop can't be a mirror of itself");
  if (view.loops[source].isMirror) throw new Error(`Loop ${source} is itself a mirror, so it can't be mirrored`);
  const loops = view.loops.map((l) => (l.isMirror && l.mirrorOf === loop ? { ...l, isMirror: false, mirrorOf: -1 } : l));
  loops[loop] = { ...loops[loop], isMirror: true, mirrorOf: source, cels: loops[source].cels.map(mirrorCel) };
  return withLoops(view, loops);
}

/** Makes a mirror loop an ordinary loop again; it keeps its (flipped) images. */
export function unmakeMirror(view, loop) {
  if (!validIndex(view, loop) || !view.loops[loop].isMirror) return view;
  const loops = view.loops.slice();
  loops[loop] = { ...loops[loop], isMirror: false, mirrorOf: -1 };
  return withLoops(view, loops);
}

/** Loops that `loop` could be made a mirror of: ordinary loops other than itself. */
export function mirrorCandidates(view, loop) {
  const out = [];
  view.loops.forEach((l, i) => {
    if (i !== loop && !l.isMirror) out.push(i);
  });
  return out;
}

/** Sets the placement of a set of cels (SetGroupPlacement), clamped via `limits` when given. */
export function setPlacement(view, targets, x, y, limits) {
  return updateCels(view, targets, (cel) => setCelPlacement(cel, x, y, limits));
}

/** Sets the transparent colour of a set of cels (SetGroupTransparentColor). Options as setCelTransparentColor. */
export function setTransparentColor(view, targets, color, options) {
  return updateCels(view, targets, (cel) => setCelTransparentColor(cel, color, options));
}

/**
 * Resizes a set of cels (SetGroupSize).
 * @param {{width:number,height:number}|Array<{width:number,height:number}>} sizes one size for all, or one per target
 * @param {object} [options] as resizeCel
 */
export function resizeCels(view, targets, sizes, options) {
  return updateCels(view, targets, (cel, _t, i) => {
    const size = Array.isArray(sizes) ? sizes[i] : sizes;
    return resizeCel(cel, size.width, size.height, options);
  });
}

/** Rotates a set of cels clockwise (RotateGroup). Options as rotateCel. */
export function rotateCels(view, targets, degrees, options) {
  return updateCels(view, targets, (cel) => rotateCel(cel, degrees, options));
}

/** Marks an SCI1.1 view as scalable by the interpreter or not (SetScalable). */
export function setScalable(view, scalable) {
  return { ...view, scaleFlags: scalable ? 0 : 1 };
}
