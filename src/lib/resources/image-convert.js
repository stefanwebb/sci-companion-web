// Conversion between palettised cels and RGBA images: rendering cels for display / export, and importing
// true-colour images (colour matching, palette quantisation, dithering, alpha cut-out).
// Port of SCICompanion's Util/ImageUtil.cpp, Util/ColorQuantization.cpp, Util/VGADither.{h,cpp} and the
// conversion logic of Dialogs/BitmapToVGADialog.cpp and MFCDocuments/NewRasterResourceDocument.cpp
// (GPL-2.0-or-later, (c) Philip Fortier; the octree quantiser is adapted from Rosetta Code as in the original).
//
// Images are `{ width, height, data }` with `data` holding RGBA bytes, row-major, top-down - the shape of
// a browser ImageData (which can be passed directly). Nothing here mutates its arguments.

import { clonePalette, createPalette, colorDistanceRGB, colorDistanceCCIR, EGA_PALETTE } from './palette.js';
import { updateCels, celTargets } from './raster-ops.js';

export const DitherAlgorithm = Object.freeze({
  None: 'none',
  FloydSteinberg: 'floydSteinberg',
  JarvisJudiceNinke: 'jarvisJudiceNinke',
  OrderedBayer: 'orderedBayer',
});
export const ColorMatching = Object.freeze({ RGB: 'rgb', CCIR: 'ccir' });
export const DEFAULT_ALPHA_THRESHOLD = 128;

// ---- cel -> RGBA -----------------------------------------------------------------------------------

/**
 * Renders a cel (or any {width, height, pixels} buffer) to RGBA.
 * @param {{width:number,height:number,pixels:Uint8Array,transparentColor?:number}} cel
 * @param {ArrayLike<number>} rgba32Palette colours as 0xAABBGGRR words indexed by pixel value
 *   (paletteToRGBA32(palette), EGA_RGBA32, cursorRGBA32(version), ...)
 * @param {object} [options]
 * @param {boolean} [options.transparent=true] give pixels of the cel's transparent colour alpha 0
 * @param {number} [options.transparentColor=cel.transparentColor] override which index is transparent
 * @returns {{width:number,height:number,data:Uint8ClampedArray}}
 */
export function celToRGBA(cel, rgba32Palette, { transparent = true, transparentColor = cel.transparentColor } = {}) {
  const n = cel.width * cel.height;
  const data = new Uint8ClampedArray(n * 4);
  const count = rgba32Palette.length;
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const v = cel.pixels[i];
    if (transparent && v === transparentColor) continue;
    const c = rgba32Palette[v % count];
    data[o] = c & 0xff;
    data[o + 1] = (c >>> 8) & 0xff;
    data[o + 2] = (c >>> 16) & 0xff;
    data[o + 3] = c >>> 24;
  }
  return { width: cel.width, height: cel.height, data };
}

/**
 * Lays out cels of a view as one image, the way the original exports a cel / loop / view as a bitmap
 * (CreateBitmapFromResource): one row per loop, cels left to right, one pixel of background between
 * neighbours. Returns the image plus where each cel went, so the sheet can be split again.
 * @param {{loops:Array}} view
 * @param {ArrayLike<number>} rgba32Palette
 * @param {object} [options]
 * @param {number} [options.loop] only this loop (default: all loops)
 * @param {number} [options.cel] only this cel of `options.loop`
 * @param {boolean} [options.transparent=false] leave transparent pixels and the background at alpha 0
 *   (default: transparent colours drawn opaque on opaque black, like the original)
 * @returns {{width:number,height:number,data:Uint8ClampedArray,rects:Array<{loop:number,cel:number,x:number,y:number,width:number,height:number}>}}
 */
export function renderViewSheet(view, rgba32Palette, { loop, cel, transparent = false } = {}) {
  const loopIndices = loop === undefined ? view.loops.map((_, i) => i) : [loop];
  const rects = [];
  let width = 0, y = 0;
  for (const li of loopIndices) {
    const cels = view.loops[li].cels;
    const celIndices = loop !== undefined && cel !== undefined ? [cel] : cels.map((_, i) => i);
    let x = 0, rowHeight = 0;
    for (const ci of celIndices) {
      const c = cels[ci];
      rects.push({ loop: li, cel: ci, x, y, width: c.width, height: c.height });
      x += c.width + 1;
      rowHeight = Math.max(rowHeight, c.height);
    }
    width = Math.max(width, x - 1);
    y += rowHeight + 1;
  }
  const height = Math.max(1, y - 1);
  width = Math.max(1, width);
  const data = new Uint8ClampedArray(width * height * 4);
  if (!transparent) for (let i = 3; i < data.length; i += 4) data[i] = 255;
  for (const r of rects) {
    const img = celToRGBA(view.loops[r.loop].cels[r.cel], rgba32Palette, { transparent });
    for (let yy = 0; yy < r.height; yy++) {
      data.set(img.data.subarray(yy * r.width * 4, (yy + 1) * r.width * 4), ((r.y + yy) * width + r.x) * 4);
    }
  }
  return { width, height, data, rects };
}

// ---- RGBA helpers ----------------------------------------------------------------------------------

/** Copies a rectangle out of an RGBA image (clipped; areas outside the image are transparent black). */
export function cropRGBA(image, x, y, width, height) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let yy = 0; yy < height; yy++) {
    const sy = y + yy;
    if (sy < 0 || sy >= image.height) continue;
    const x0 = Math.max(0, x), x1 = Math.min(image.width, x + width);
    if (x1 > x0) data.set(image.data.subarray((sy * image.width + x0) * 4, (sy * image.width + x1) * 4), (yy * width + x0 - x) * 4);
  }
  return { width, height, data };
}

/** Nearest-neighbour scaling of an RGBA image. */
export function scaleRGBA(image, width, height) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(image.height - 1, Math.floor((y * image.height) / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(image.width - 1, Math.floor((x * image.width) / width));
      const s = (sy * image.width + sx) * 4, o = (y * width + x) * 4;
      data[o] = image.data[s]; data[o + 1] = image.data[s + 1]; data[o + 2] = image.data[s + 2]; data[o + 3] = image.data[s + 3];
    }
  }
  return { width, height, data };
}

/**
 * Splits a sprite sheet laid out on a regular grid into images, row by row.
 * Give either the number of `columns` and `rows`, or the `cellWidth` and `cellHeight`.
 * (The original has no such command - it imports image sequences from separate files - but sheets are the
 * common interchange format today.)
 * @param {object} grid
 * @param {number} [grid.columns] @param {number} [grid.rows]
 * @param {number} [grid.cellWidth] @param {number} [grid.cellHeight]
 * @param {number} [grid.spacing=0] pixels between neighbouring cells
 * @param {number} [grid.margin=0] pixels around the whole grid
 * @param {number} [grid.count] stop after this many cells
 */
export function splitImageGrid(image, { columns, rows, cellWidth, cellHeight, spacing = 0, margin = 0, count } = {}) {
  const innerW = image.width - 2 * margin, innerH = image.height - 2 * margin;
  if (!cellWidth) {
    if (!columns) throw new Error('splitImageGrid needs either columns/rows or cellWidth/cellHeight');
    cellWidth = Math.floor((innerW - (columns - 1) * spacing) / columns);
  }
  if (!cellHeight) cellHeight = rows ? Math.floor((innerH - (rows - 1) * spacing) / rows) : innerH;
  if (cellWidth < 1 || cellHeight < 1) throw new Error('The image is too small for that grid');
  columns ??= Math.max(1, Math.floor((innerW + spacing) / (cellWidth + spacing)));
  rows ??= Math.max(1, Math.floor((innerH + spacing) / (cellHeight + spacing)));
  const out = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      if (count !== undefined && out.length >= count) return out;
      out.push(cropRGBA(image, margin + c * (cellWidth + spacing), margin + r * (cellHeight + spacing), cellWidth, cellHeight));
    }
  }
  return out;
}

/** Cuts the given rectangles ({x, y, width, height}) out of an image, e.g. the `rects` of renderViewSheet. */
export function splitImageByRects(image, rects) {
  return rects.map((r) => cropRGBA(image, r.x, r.y, r.width, r.height));
}

// ---- gamma -----------------------------------------------------------------------------------------

const TO_LINEAR = (() => {
  const lut = new Uint8Array(256);
  for (let i = 1; i < 256; i++) {
    const srgb = Math.fround(i / 255);
    lut[i] = Math.trunc(Math.fround(Math.fround(Math.pow(Math.fround((srgb + 0.055) / 1.055), 2.4)) * 255));
  }
  return lut;
})();

/** sRGB channel value -> linear light, 0..255 (the original's _ToLinear, including its truncation). */
export function toLinear(channel) {
  return TO_LINEAR[channel];
}

// ---- dithering -------------------------------------------------------------------------------------

const FLOYD_STEINBERG = { divisor: 16, expandX: 2, expandY: 1, matrix: [[1, 0, 7], [-1, 1, 3], [0, 1, 5], [1, 1, 1]] };
const JARVIS_JUDICE_NINKE = {
  divisor: 42, expandX: 4, expandY: 2,
  matrix: [[1, 0, 7], [2, 0, 5], [-2, 1, 3], [-1, 1, 5], [0, 1, 7], [1, 1, 5], [2, 1, 3], [-2, 2, 1], [-1, 2, 3], [0, 2, 5], [1, 2, 3], [2, 2, 1]],
};
const BAYER = [[1, 9, 3, 11], [13, 5, 15, 7], [4, 12, 2, 10], [16, 8, 14, 6]];

const clamp8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

/** Error diffusion over `channels` values per pixel (ErrorDiffusionDither). Errors are kept un-normalised. */
class ErrorDiffusion {
  constructor(width, height, algorithm, channels) {
    this.a = algorithm;
    this.channels = channels;
    this.stride = width + algorithm.expandX;
    this.error = new Int32Array(this.stride * (height + algorithm.expandY) * channels);
  }

  /** value + accumulated error / divisor, clamped to a byte. */
  apply(value, x, y, channel = 0) {
    return clamp8(value + Math.trunc(this.error[(y * this.stride + x) * this.channels + channel] / this.a.divisor));
  }

  propagate(error, x, y, channel = 0) {
    if (!error) return;
    for (const [ox, oy, weight] of this.a.matrix) {
      // (An offset of -1 at x == 0 lands in the previous row's padding, exactly as in the original.)
      const index = ((y + oy) * this.stride + x + ox) * this.channels + channel;
      if (index >= 0) this.error[index] += error * weight;
    }
  }
}

/**
 * Turns the alpha channel into a hard on/off mask (CutoutAlpha).
 * @param {{width:number,height:number,data:ArrayLike<number>}} image
 * @param {object} [options]
 * @param {number} [options.threshold=128] alpha below this is transparent
 * @param {'none'|'floydSteinberg'|'jarvisJudiceNinke'|'orderedBayer'} [options.dither='none'] dithers
 *   partially transparent areas instead of cutting them off sharply
 * @returns {Uint8Array} one byte per pixel: 1 = opaque, 0 = transparent
 */
export function cutoutAlpha(image, { threshold = DEFAULT_ALPHA_THRESHOLD, dither = DitherAlgorithm.None } = {}) {
  const { width, height, data } = image;
  const mask = new Uint8Array(width * height);
  const diffusion = dither === DitherAlgorithm.FloydSteinberg ? new ErrorDiffusion(width, height, FLOYD_STEINBERG, 1)
    : dither === DitherAlgorithm.JarvisJudiceNinke ? new ErrorDiffusion(width, height, JARVIS_JUDICE_NINKE, 1) : null;
  const ordered = dither === DitherAlgorithm.OrderedBayer;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const original = data[(y * width + x) * 4 + 3];
      let alpha = 0;
      // Completely transparent pixels never become opaque.
      if (original) {
        if (diffusion) alpha = diffusion.apply(original, x, y);
        else if (ordered) alpha = clamp8(original + Math.trunc((BAYER[x % 4][y % 4] * 255 - 128 * 17) / 17));
        else alpha = original;
      }
      const opaque = alpha >= threshold;
      mask[y * width + x] = opaque ? 1 : 0;
      if (diffusion) diffusion.propagate(alpha - (opaque ? 255 : 0), x, y);
    }
  }
  return mask;
}

// ---- matching to an existing palette -----------------------------------------------------------------

function usableFlags(colors, usable, count) {
  const flags = new Uint8Array(256);
  for (let i = 0; i < count && i < colors.length; i++) flags[i] = usable ? (usable[i] ? 1 : 0) : (colors[i].used ? 1 : 0);
  return flags;
}

/**
 * Maps an RGBA image onto a fixed set of palette colours (RGBToPalettized / GdiPlusBitmapToCel).
 * @param {{width:number,height:number,data:ArrayLike<number>}} image
 * @param {Array<{r:number,g:number,b:number,used?:number}>} colors the palette's colours (`palette.colors`)
 * @param {object} [options]
 * @param {number} [options.colorCount=min(256, colors.length)] only the first N entries are candidates (16 for EGA)
 * @param {ArrayLike<boolean|number>} [options.usable] which entries may be used; default: those with a non-zero `used` flag
 * @param {number} [options.transparentColor=0] index written for transparent pixels
 * @param {boolean} [options.excludeTransparentColor=false] never map an opaque pixel to `transparentColor`
 * @param {boolean} [options.dither=false] Floyd-Steinberg error diffusion of the colour error
 * @param {boolean} [options.gammaCorrected=true] compare colours in linear light (the original's default)
 * @param {'rgb'|'ccir'} [options.colorMatching='rgb'] distance metric
 * @param {number} [options.alphaThreshold=128] @param {string} [options.alphaDither='none'] see cutoutAlpha
 * @param {Uint8Array} [options.mask] a precomputed opacity mask (skips the alpha cut-out)
 * @returns {{pixels: Uint8Array, mappedToTransparent: boolean}} `mappedToTransparent` reports that some
 *   opaque pixel was matched to the transparent colour's index and will therefore show as a hole - the
 *   original then offers to retry with excludeTransparentColor
 */
export function rgbaToIndexed(image, colors, {
  colorCount = Math.min(256, colors.length), usable, transparentColor = 0, excludeTransparentColor = false,
  dither = false, gammaCorrected = true, colorMatching = ColorMatching.RGB,
  alphaThreshold = DEFAULT_ALPHA_THRESHOLD, alphaDither = DitherAlgorithm.None, mask,
} = {}) {
  const { width, height, data } = image;
  const opaque = mask ?? cutoutAlpha(image, { threshold: alphaThreshold, dither: alphaDither });
  const flags = usableFlags(colors, usable, colorCount);
  // Candidate colours, in the space the comparison happens in.
  const cand = [];
  const tr = new Uint8Array(256), tg = new Uint8Array(256), tb = new Uint8Array(256);
  for (let i = 0; i < colorCount && i < colors.length; i++) {
    const c = colors[i];
    tr[i] = gammaCorrected ? TO_LINEAR[c.r] : c.r;
    tg[i] = gammaCorrected ? TO_LINEAR[c.g] : c.g;
    tb[i] = gammaCorrected ? TO_LINEAR[c.b] : c.b;
    if (flags[i] && !(excludeTransparentColor && i === transparentColor)) cand.push(i);
  }
  const dist = colorMatching === ColorMatching.CCIR ? colorDistanceCCIR : colorDistanceRGB;
  const diffusion = dither ? new ErrorDiffusion(width, height, FLOYD_STEINBERG, 3) : null;
  const pixels = new Uint8Array(width * height);
  let mappedToTransparent = false;
  const cache = diffusion ? null : new Map();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!opaque[i]) {
        pixels[i] = transparentColor;
        continue;
      }
      let r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
      if (gammaCorrected) { r = TO_LINEAR[r]; g = TO_LINEAR[g]; b = TO_LINEAR[b]; }
      if (diffusion) { r = diffusion.apply(r, x, y, 0); g = diffusion.apply(g, x, y, 1); b = diffusion.apply(b, x, y, 2); }
      const key = (r << 16) | (g << 8) | b;
      let best = cache?.get(key);
      if (best === undefined) {
        best = cand.length ? cand[0] : 0;
        let bestDistance = Infinity;
        for (const c of cand) {
          const dd = dist(r, g, b, tr[c], tg[c], tb[c]);
          if (dd < bestDistance) { bestDistance = dd; best = c; }
        }
        cache?.set(key, best);
      }
      pixels[i] = best;
      if (diffusion) {
        diffusion.propagate(r - tr[best], x, y, 0);
        diffusion.propagate(g - tg[best], x, y, 1);
        diffusion.propagate(b - tb[best], x, y, 2);
      }
      if (best === transparentColor) mappedToTransparent = true;
    }
  }
  return { pixels, mappedToTransparent };
}

// ---- octree colour quantisation ----------------------------------------------------------------------

function newNode(kidIndex, depth, parent) {
  if (parent) parent.nKids++;
  return { r: 0, g: 0, b: 0, count: 0, heapIndex: 0, nKids: 0, kidIndex, inHeap: false, depth, kids: new Array(8).fill(null), parent };
}

function compareNodes(a, b) {
  if (a.nKids < b.nKids) return -1;
  if (a.nKids > b.nKids) return 1;
  const ac = a.count >> a.depth, bc = b.count >> b.depth;
  return ac < bc ? -1 : ac > bc ? 1 : 0;
}

// A 1-based binary min-heap of octree nodes, ordered by compareNodes.
class NodeHeap {
  constructor() { this.buf = [null]; }
  get n() { return this.buf.length; }

  down(p) {
    const buf = this.buf;
    let n = p.heapIndex;
    for (;;) {
      let m = n * 2;
      if (m >= buf.length) break;
      if (m + 1 < buf.length && compareNodes(buf[m], buf[m + 1]) > 0) m++;
      if (compareNodes(p, buf[m]) <= 0) break;
      buf[n] = buf[m];
      buf[n].heapIndex = n;
      n = m;
    }
    buf[n] = p;
    p.heapIndex = n;
  }

  up(p) {
    const buf = this.buf;
    let n = p.heapIndex;
    while (n > 1) {
      const prev = buf[n >> 1];
      if (compareNodes(p, prev) >= 0) break;
      buf[n] = prev;
      prev.heapIndex = n;
      n >>= 1;
    }
    buf[n] = p;
    p.heapIndex = n;
  }

  add(p) {
    if (p.inHeap) {
      this.down(p);
      this.up(p);
      return;
    }
    p.inHeap = true;
    p.heapIndex = this.buf.length;
    this.buf.push(p);
    this.up(p);
  }

  pop() {
    const buf = this.buf;
    if (buf.length <= 1) return null;
    const ret = buf[1];
    const last = buf.pop();
    if (buf.length > 1) {
      buf[1] = last;
      last.heapIndex = 1;
      this.down(last);
    }
    return ret;
  }
}

function octant(c0, c1, c2, bit) {
  return (c1 & bit ? 4 : 0) + (c0 & bit ? 2 : 0) + (c2 & bit ? 1 : 0);
}

/**
 * Reduces a set of colours to at most `maxColors` with an octree (color_quant): the least populated
 * leaves are folded into their parents until few enough remain; each survivor's colour is the mean of
 * the pixels it absorbed.
 * @param {{width:number,height:number,data:ArrayLike<number>}} image RGBA
 * @param {number} maxColors 1..256
 * @param {Uint8Array} [mask] when given, only pixels with a non-zero mask byte are considered
 * @returns {{colors: Array<{r:number,g:number,b:number}>, pixels: Uint8Array}} `pixels[i]` indexes `colors`
 *   (0 for masked-out pixels)
 */
export function quantizeColors(image, maxColors, mask) {
  const { width, height, data } = image;
  const n = width * height;
  const pixels = new Uint8Array(n);
  if (maxColors < 1) return { colors: [], pixels };
  const root = newNode(0, 0, null);
  const heap = new NodeHeap();
  // The original feeds the octree B,G,R triples; channel order matters only for tie-breaking, so keep it.
  for (let i = 0; i < n; i++) {
    if (mask && !mask[i]) continue;
    const c0 = data[i * 4 + 2], c1 = data[i * 4 + 1], c2 = data[i * 4];
    let node = root;
    for (let bit = 0x80, depth = 1; depth < 8; depth++, bit >>= 1) {
      const k = octant(c0, c1, c2, bit);
      node = node.kids[k] ?? (node.kids[k] = newNode(k, depth, node));
    }
    node.r += c0; node.g += c1; node.b += c2;
    node.count++;
    heap.add(node);
  }
  while (heap.n > maxColors + 1) {
    const p = heap.pop();
    const q = p.parent;
    if (!q) { p.inHeap = false; heap.add(p); break; }
    q.count += p.count;
    q.r += p.r; q.g += p.g; q.b += p.b;
    q.nKids--;
    q.kids[p.kidIndex] = null;
    heap.add(q);
  }
  const colors = [];
  for (let i = 1; i < heap.n; i++) {
    const got = heap.buf[i];
    const c = got.count;
    got.r = Math.trunc(got.r / c + 0.5);
    got.g = Math.trunc(got.g / c + 0.5);
    got.b = Math.trunc(got.b / c + 0.5);
    colors.push({ r: got.b, g: got.g, b: got.r });
  }
  for (let i = 0; i < n; i++) {
    if (mask && !mask[i]) continue;
    const c0 = data[i * 4 + 2], c1 = data[i * 4 + 1], c2 = data[i * 4];
    let node = root;
    for (let bit = 0x80; bit; bit >>= 1) {
      const kid = node.kids[octant(c0, c1, c2, bit)];
      if (!kid) break;
      node = kid;
    }
    pixels[i] = Math.max(0, node.heapIndex - 1);
  }
  return { colors, pixels };
}

/**
 * Quantises an image into the free slots of a palette (QuantizeImage + the "Quantize" branch of the
 * import dialog): the image gets its own optimal colours, placed in the palette entries that are free,
 * while the entries already in use are left for the rest of the game.
 * @param {{width:number,height:number,data:ArrayLike<number>}} image RGBA
 * @param {object} [options]
 * @param {Palette} [options.palette] reference palette; default: an empty one (all 256 slots free)
 * @param {ArrayLike<boolean|number>} [options.free] which slots may be overwritten; default: entries of
 *   `palette` whose `used` flag is 0
 * @param {number} [options.maxColors] use at most this many of the free slots (the lowest ones)
 * @param {number} [options.transparentColor=255] index written for transparent pixels
 * @param {boolean} [options.excludeTransparentColor=true] don't hand the transparent colour's slot to the
 *   quantiser (otherwise opaque pixels may end up with the transparent index)
 * @param {boolean} [options.includeTransparentPixels=false] true reproduces the original exactly: transparent
 *   pixels take part in the quantisation as black, usually costing a palette slot. Off by default.
 * @param {boolean} [options.dither=false] re-map the image onto the new colours with Floyd-Steinberg dithering
 * @param {boolean} [options.refine=false] after quantising, give every pixel the nearest generated colour.
 *   The octree assigns a few pixels to a coarser cluster than necessary, which shows as stray dots in
 *   smooth gradients; the original leaves them. (Implied by `dither`.)
 * @param {boolean} [options.gammaCorrected=true] @param {'rgb'|'ccir'} [options.colorMatching='rgb'] for the dither pass
 * @param {number} [options.alphaThreshold=128] @param {string} [options.alphaDither='none']
 * @returns {{pixels: Uint8Array, palette: Palette, colorsUsed: number}} the new palette has the generated
 *   colours flagged used = 3, every other slot that was not free flagged used = 1 (as the original does),
 *   and free slots that were not needed left untouched.
 */
export function quantizeImage(image, {
  palette, free, maxColors, transparentColor = 255, excludeTransparentColor = true, includeTransparentPixels = false,
  dither = false, refine = false, gammaCorrected = true, colorMatching = ColorMatching.RGB,
  alphaThreshold = DEFAULT_ALPHA_THRESHOLD, alphaDither = DitherAlgorithm.None,
} = {}) {
  const { width, height } = image;
  const base = palette ?? createPalette();
  const out = clonePalette(base);
  const mask = cutoutAlpha(image, { threshold: alphaThreshold, dither: alphaDither });
  const slots = [];
  for (let i = 0; i < 256; i++) {
    const isFree = free ? !!free[i] : !base.colors[i].used;
    if (isFree && !(excludeTransparentColor && i === transparentColor) && (maxColors === undefined || slots.length < maxColors)) {
      slots.push(i);
    } else if (!isFree || (excludeTransparentColor && i === transparentColor)) {
      out.colors[i].used = 1;
    }
  }
  let pixels = new Uint8Array(width * height).fill(transparentColor);
  let colorsUsed = 0;
  if (slots.length > 0) {
    let source = image;
    let quantMask = mask;
    if (includeTransparentPixels) {
      // The original quantises transparent pixels too, as black.
      const data = new Uint8ClampedArray(image.data);
      for (let i = 0; i < mask.length; i++) if (!mask[i]) data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 0;
      source = { width, height, data };
      quantMask = undefined;
    }
    const q = quantizeColors(source, slots.length, quantMask);
    colorsUsed = q.colors.length;
    q.colors.forEach((c, i) => { out.colors[slots[i]] = { r: c.r, g: c.g, b: c.b, used: 3 }; });
    for (let i = 0; i < pixels.length; i++) if (mask[i]) pixels[i] = slots[q.pixels[i]];
    if ((dither || refine) && colorsUsed > 0) {
      const usable = new Uint8Array(256);
      for (let i = 0; i < colorsUsed; i++) usable[slots[i]] = 1;
      pixels = rgbaToIndexed(image, out.colors, {
        usable, transparentColor, excludeTransparentColor, dither, gammaCorrected: dither ? gammaCorrected : false, colorMatching, mask,
      }).pixels;
    }
  }
  return { pixels, palette: out, colorsUsed };
}

// ---- importing -------------------------------------------------------------------------------------

/**
 * Converts an RGBA image into a cel - the logic behind the original's "Import image" dialog.
 * @param {{width:number,height:number,data:ArrayLike<number>}} image at most 320x200 for a view cel
 *   (scale it first, e.g. with scaleRGBA or a canvas)
 * @param {object} [options]
 * @param {'match'|'quantize'} [options.mode='match']
 *   'match'    - map to the colours of `options.palette` that are in use (or `options.usable`). This is
 *                the only choice for EGA (pass EGA_PALETTE, or use importImageEGA).
 *   'quantize' - generate new colours into the free slots of `options.palette` (or `options.free`);
 *                the returned palette must then be stored with the view (`view.palette`).
 * @param {Palette} [options.palette] the palette the resource is displayed with (for a VGA view: its embedded
 *   palette merged with the global one). Default: EGA_PALETTE for 'match', an empty palette for 'quantize'.
 * @param {number} [options.transparentColor=0] becomes the cel's transparent colour; transparent pixels get it
 * Other options are passed through to rgbaToIndexed (match) or quantizeImage (quantize):
 * `usable` / `free`, `colorCount`, `maxColors`, `excludeTransparentColor`, `dither`, `gammaCorrected`,
 * `colorMatching`, `alphaThreshold`, `alphaDither`, `includeTransparentPixels`.
 * @returns {{cel: Cel, palette: Palette, mappedToTransparent: boolean}} `palette` is the palette passed in
 *   for 'match', a new one for 'quantize'. The cel's placement is (0, 0).
 */
export function importImage(image, options = {}) {
  const { mode = 'match', transparentColor = 0 } = options;
  const palette = options.palette ?? (mode === 'quantize' ? createPalette() : EGA_PALETTE);
  if (image.width < 1 || image.height < 1) throw new Error('The image is empty');
  let pixels, outPalette = palette, mappedToTransparent = false;
  if (mode === 'quantize') {
    const result = quantizeImage(image, { ...options, palette, transparentColor });
    pixels = result.pixels;
    outPalette = result.palette;
  } else {
    const result = rgbaToIndexed(image, palette.colors, { ...options, transparentColor });
    pixels = result.pixels;
    mappedToTransparent = result.mappedToTransparent;
  }
  return {
    cel: { width: image.width, height: image.height, placement: { x: 0, y: 0 }, transparentColor, pixels },
    palette: outPalette,
    mappedToTransparent,
  };
}

/**
 * Imports an image for an EGA view: every pixel becomes the nearest of the 16 EGA colours, optionally
 * with Floyd-Steinberg dithering - which is exactly what the original does for EGA (its import dialog
 * with the fixed 16 colour palette).
 * @param {object} [options] `dither` (default false), `transparentColor`, `excludeTransparentColor`,
 *   `gammaCorrected`, `colorMatching`, `alphaThreshold`, `alphaDither`
 */
export function importImageEGA(image, options = {}) {
  return importImage(image, { ...options, mode: 'match', palette: EGA_PALETTE, colorCount: 16, usable: undefined });
}

/**
 * Packs images into one sheet the way the original does before converting an image sequence
 * (_DrawImageSequenceToLargeBitmap), so that all frames are converted - and quantised - together.
 * @returns {{image: {width,height,data}, rects: Array<{x,y,width,height}>}}
 */
export function packImages(images) {
  if (!images.length) throw new Error('No images to import');
  let totalWidth = 0, totalHeight = 0, maxWidth = 0;
  for (const img of images) {
    totalWidth += img.width;
    totalHeight += img.height;
    maxWidth = Math.max(maxWidth, img.width);
  }
  const n = images.length;
  const idealAspect = 1.7;
  const rows = Math.max(1, Math.trunc(Math.sqrt(n / (idealAspect / (totalWidth / totalHeight)))));
  const columns = Math.max(1, Math.trunc(n / rows));
  const width = Math.max(maxWidth, Math.trunc((columns * totalWidth) / n));
  const rects = [];
  let x = 0, y = 0, rowHeight = 0;
  for (const img of images) {
    if (x + img.width > width) {
      y += rowHeight;
      rowHeight = 0;
      x = 0;
    }
    rowHeight = Math.max(rowHeight, img.height);
    rects.push({ x, y, width: img.width, height: img.height });
    x += img.width;
  }
  const height = y + rowHeight;
  const data = new Uint8ClampedArray(width * height * 4);
  images.forEach((img, i) => {
    const r = rects[i];
    for (let yy = 0; yy < r.height; yy++) data.set(img.data.subarray(yy * r.width * 4, (yy + 1) * r.width * 4), ((r.y + yy) * width + r.x) * 4);
  });
  return { image: { width, height, data }, rects };
}

/**
 * Imports several images as the cels of one loop ("Import image sequence"): the frames are packed into
 * one sheet, converted in a single pass with importImage (so they share one palette), and cut apart again.
 * @param {Array<{width,height,data}>} images in cel order
 * @param {object} [options] as importImage
 * @returns {{cels: Cel[], palette: Palette, mappedToTransparent: boolean}}
 */
export function importImageSequence(images, options = {}) {
  const { image, rects } = packImages(images);
  const result = importImage(image, options);
  const big = result.cel;
  const cels = rects.map((r) => {
    const pixels = new Uint8Array(r.width * r.height);
    for (let y = 0; y < r.height; y++) pixels.set(big.pixels.subarray((r.y + y) * big.width + r.x, (r.y + y) * big.width + r.x + r.width), y * r.width);
    return { width: r.width, height: r.height, placement: { x: 0, y: 0 }, transparentColor: big.transparentColor, pixels };
  });
  return { cels, palette: result.palette, mappedToTransparent: result.mappedToTransparent };
}

/**
 * Imports an image that is already palettised (e.g. decoded from an 8-bit BMP/PNG/GIF by other code),
 * keeping its own colours: they are moved into the free slots of the game's global palette and the
 * pixels renumbered accordingly (_RemapImagePalette, the "use imported palette" choice).
 * @param {{width:number,height:number,pixels:Uint8Array}} indexed
 * @param {Array<{r,g,b}>} imageColors the image's own palette (up to 256 entries)
 * @param {Palette} globalPalette entries with used == 0 are free
 * @param {number} [transparentColor=255] transparent colour for the new cel (an index in the new palette)
 * @returns {{cel: Cel, palette: Palette, overflow: number}} `overflow` = how many image colours did not
 *   fit (their pixels map to index 0). In the returned palette the image's colours are flagged used = 3
 *   and the global palette's own colours used = 0, i.e. it is ready to embed in a view.
 */
export function importIndexedImage(indexed, imageColors, globalPalette, transparentColor = 255) {
  const palette = clonePalette(globalPalette);
  const remap = new Uint8Array(256);
  let next = 0;
  for (let i = 0; i < 256; i++) {
    if (!globalPalette.colors[i].used) {
      if (next < imageColors.length) {
        remap[next] = i;
        const c = imageColors[next];
        palette.colors[i] = { r: c.r, g: c.g, b: c.b, used: 3 };
      }
      next++;
    } else {
      palette.colors[i].used = 0;
    }
  }
  const pixels = new Uint8Array(indexed.pixels.length);
  for (let i = 0; i < pixels.length; i++) pixels[i] = remap[indexed.pixels[i]];
  return {
    cel: { width: indexed.width, height: indexed.height, placement: { x: 0, y: 0 }, transparentColor, pixels },
    palette,
    overflow: Math.max(0, imageColors.length - next),
  };
}

// ---- palette to palette ----------------------------------------------------------------------------

/**
 * Re-maps a cel drawn for one palette onto another by nearest RGB colour (ConvertCelToNewPalette).
 * Transparent pixels stay transparent; opaque pixels are never mapped onto the transparent index.
 * @param {Cel} cel
 * @param {{colors:Array}} fromPalette the palette the cel currently looks right with
 * @param {{colors:Array}} toPalette only its entries with a non-zero `used` flag are candidates
 * @param {object} [options]
 * @param {number} [options.transparentColor=cel.transparentColor] transparent index in the result
 * @param {number} [options.colorCount=256]
 */
export function convertCelToPalette(cel, fromPalette, toPalette, { transparentColor = cel.transparentColor, colorCount = 256 } = {}) {
  const map = new Int16Array(256).fill(-1);
  const to = toPalette.colors;
  const pixels = new Uint8Array(cel.pixels.length);
  for (let i = 0; i < pixels.length; i++) {
    const v = cel.pixels[i];
    if (v === cel.transparentColor) {
      pixels[i] = transparentColor;
      continue;
    }
    if (map[v] < 0) {
      const c = fromPalette.colors[v];
      let best = 1, bestDistance = Infinity; // (1 is the original's fallback when nothing is usable)
      for (let k = 0; k < colorCount && k < to.length; k++) {
        if (k === transparentColor || !to[k].used) continue;
        const dd = colorDistanceRGB(c.r, c.g, c.b, to[k].r, to[k].g, to[k].b);
        if (dd < bestDistance) { bestDistance = dd; best = k; }
      }
      map[v] = best;
    }
    pixels[i] = map[v];
  }
  return { ...cel, transparentColor, pixels };
}

/** convertCelToPalette for every cel of a view ("Remap palette"); mirrors are kept in sync. Returns a new view. */
export function remapViewPalette(view, fromPalette, toPalette) {
  return updateCels(view, celTargets(view, 'view'), (cel) => convertCelToPalette(cel, fromPalette, toPalette));
}

// ---- animated GIF ------------------------------------------------------------------------------------

/**
 * Encodes palette-indexed frames as an animated GIF89a (looping forever, each frame replacing the last).
 * @param {object} gif
 * @param {number} gif.width @param {number} gif.height size of every frame
 * @param {Array<[number, number, number]>} gif.colors up to 256 [r, g, b] entries
 * @param {Uint8Array[]} gif.frames width * height palette indices each, top-down
 * @param {number} [gif.transparentIndex] palette index shown as transparent
 * @param {number} [gif.delayMs=100] time per frame (GIF stores hundredths of a second)
 * @returns {Uint8Array}
 */
export function encodeGif({ width, height, colors, frames, transparentIndex, delayMs = 100 }) {
  const out = [];
  const u16 = (v) => out.push(v & 0xff, (v >> 8) & 0xff);
  const text = (s) => { for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i)); };
  text('GIF89a');
  u16(width);
  u16(height);
  out.push(0xf7, 0, 0); // 256-entry global colour table, background 0, square pixels
  for (let i = 0; i < 256; i++) {
    const c = colors[i] ?? [0, 0, 0];
    out.push(c[0], c[1], c[2]);
  }
  out.push(0x21, 0xff, 0x0b);
  text('NETSCAPE2.0');
  out.push(3, 1, 0, 0, 0); // loop forever
  const delay = Math.max(2, Math.round(delayMs / 10));
  const hasTransparency = transparentIndex !== undefined && transparentIndex >= 0;
  for (const pixels of frames) {
    out.push(0x21, 0xf9, 4, (2 << 2) | (hasTransparency ? 1 : 0)); // dispose to background
    u16(delay);
    out.push(hasTransparency ? transparentIndex : 0, 0);
    out.push(0x2c);
    u16(0); u16(0); u16(width); u16(height);
    out.push(0);
    // LZW with 8-bit symbols, emitted in sub-blocks of up to 255 bytes.
    const MIN = 8, CLEAR = 256, END = 257;
    out.push(MIN);
    let block = [];
    let bits = 0, bitCount = 0;
    let codeSize = MIN + 1;
    const emit = (code) => {
      bits |= code << bitCount;
      bitCount += codeSize;
      while (bitCount >= 8) {
        block.push(bits & 0xff);
        bits >>>= 8;
        bitCount -= 8;
        if (block.length === 255) { out.push(255, ...block); block = []; }
      }
    };
    let table = new Map();
    let next = END + 1;
    emit(CLEAR);
    let prefix = pixels[0] ?? 0;
    for (let i = 1; i < pixels.length; i++) {
      const k = pixels[i];
      const key = (prefix << 8) | k;
      const found = table.get(key);
      if (found !== undefined) {
        prefix = found;
        continue;
      }
      emit(prefix);
      if (next === 4096) {
        emit(CLEAR);
        table = new Map();
        next = END + 1;
        codeSize = MIN + 1;
      } else {
        // The decoder grows its code size one entry later than we add ours.
        if (next >= (1 << codeSize)) codeSize++;
        table.set(key, next++);
      }
      prefix = k;
    }
    emit(prefix);
    emit(END);
    if (bitCount > 0) block.push(bits & 0xff);
    if (block.length) out.push(block.length, ...block);
    out.push(0);
  }
  out.push(0x3b);
  return Uint8Array.from(out);
}
