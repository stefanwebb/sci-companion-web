// Graphics converters: views, pics, fonts, cursors and palettes to and from PNG / TIFF / GIF / text formats.
// Registered with ./registry.js (see its header for the exporter / importer shapes). Pure: bytes in, bytes out.
//
// Lossless round trips. Every image we export is palette-indexed, and carries a JSON description of what it
// shows in a metadata block - a PNG tEXt chunk with the keyword "sci-companion", the TIFF ImageDescription
// tag, or a GIF comment:
//
//   { "format": "sci-companion/view", "version": 1, "number": 0, "layout": "sheet" | "cel" | "gif",
//     "scale": 1, "loops": [{ "cels": 8, "mirrorOf": -1 }, …],          the structure of the whole view
//     "cels": [{ "loop": 0, "cel": 1, "frame"?: 0, "x": 17, "y": 0, "width": 16, "height": 30,
//                "placement": { "x": 0, "y": 0 }, "transparentColor": 3 }, …],   where each cel is in the image
//     "gifTransparent"?: 13 }
//
// On import the metadata puts each cel back where it came from (loop, cel, placement, transparent colour),
// and when the image's palette matches the colours the view is shown with, pixels keep their palette index
// (no colour matching) - so `extract --format png` (sheet or --layout cels) followed by `import` reproduces
// the view exactly. Images from elsewhere (or whose palette differs) are colour matched / quantised.
// Pics, fonts and cursors carry similar metadata ("sci-companion/pic", "/font", "/cursor", "/palette").

import { registerExporter, registerImporter, registerModelCodec, ResourceType } from './registry.js';
import { ViewFormat, PicFormat } from '../core/version.js';
import { readView, writeView, createView, createLoop, MAX_CEL_WIDTH, MAX_CEL_HEIGHT } from '../resources/view.js';
import { readPic, writePic, createDefaultPic, PIC_HEIGHT_MAX, DEFAULT_PIC_HEIGHT, EGA_PALETTE_SIZE } from '../resources/pic.js';
import { drawPic, getVisualColors, EGA_COLORS_RGBA32 } from '../resources/pic-render.js';
import { describeCommand, convertImageToEGACommands, setBackgroundBitmap, getBackgroundBitmap, overlayBitmap } from '../resources/pic-ops.js';
import {
  readPalette, writePalette, createPalette, clonePalette, getDisplayPalette, loadGlobalPalette, paletteToRGBA32,
  importPalFile, exportPalFile, EGA_PALETTE, PALETTE_SIZE,
} from '../resources/palette.js';
import { readFont, writeFont, renderText, validFontCharCount } from '../resources/font.js';
import { readCursor, writeCursor, createCursor, cursorRGBA32, constrainCursorHotspot, CURSOR_SIZE, CursorPixel } from '../resources/cursor.js';
import { getRasterLimits, syncAllMirrors, setLoopCels, replaceCel, insertCelAt } from '../resources/raster-ops.js';
import { renderViewSheet, importImage, importImageSequence, encodeGif } from '../resources/image-convert.js';
import { encodeIndexedPNG, decodePNG, isPNG } from '../image/png.js';
import { encodeIndexedTIFF, decodeTIFF, isTIFF } from '../image/tiff.js';
import { decodeGIF, compositeGIF, addGIFComment, isGIF } from '../image/gif.js';

export const META_KEY = 'sci-companion';
const SIERRA_ASPECT = 1.2;

// ---- small helpers ---------------------------------------------------------------------------------

function parsePoint(text, what) {
  const m = /^\s*(-?\d+)\s*[,x ]\s*(-?\d+)\s*$/i.exec(String(text));
  if (!m) throw new Error(`${what} must be two numbers like "3,-2", not "${text}"`);
  return { x: Number(m[1]), y: Number(m[2]) };
}

function parseRange(text) {
  const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(String(text));
  if (!m) throw new Error(`--palette-range must look like "64-254", not "${text}"`);
  const from = Number(m[1]), to = Number(m[2]);
  if (from > to || to > 255) throw new Error(`--palette-range ${text} is not a range within 0-255`);
  return { from, to };
}

function intOption(value, name, min, max) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} must be a whole number from ${min} to ${max}, not ${value}`);
  return n;
}

function scaleOption(value, fallback = 1) {
  return intOption(value, 'scale', 1, 32) ?? fallback;
}

function rgbList(palette, count = PALETTE_SIZE) {
  return palette.colors.slice(0, count).map((c) => [c.r, c.g, c.b]);
}

function wordsToRGB(words, count = words.length) {
  return Array.from(words).slice(0, count).map((c) => [c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff]);
}

/** Nearest-neighbour enlargement of an index buffer. */
function scaleIndices(pixels, width, height, s) {
  if (s === 1) return { width, height, pixels };
  const w = width * s, h = height * s;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const src = Math.floor(y / s) * width;
    for (let x = 0; x < w; x++) out[y * w + x] = pixels[src + Math.floor(x / s)];
  }
  return { width: w, height: h, pixels: out };
}

function parseMeta(text, format) {
  if (!text || text[0] !== '{') return null;
  try {
    const meta = JSON.parse(text);
    if (typeof meta?.format !== 'string' || !meta.format.startsWith('sci-companion/')) return null;
    if (format && meta.format !== `sci-companion/${format}`) return null;
    return meta;
  } catch {
    return null;
  }
}

/** Writes a palette-indexed PNG or TIFF with our metadata. */
async function encodeIndexed(format, { width, height, pixels, colors, transparentIndex = -1, pixelAspect = 1, meta, description }) {
  const metaText = meta ? JSON.stringify(meta) : undefined;
  if (format === 'tiff') {
    return encodeIndexedTIFF({ width, height, pixels, palette: colors, pixelAspect, description: metaText ?? description });
  }
  const text = { Software: 'SCI Companion' };
  if (description) text.Description = description;
  if (metaText) text[META_KEY] = metaText;
  return encodeIndexedPNG({ width, height, pixels, palette: colors, transparentIndex, pixelAspect, text });
}

/**
 * Decodes a PNG, TIFF or GIF file into images.
 * @returns {Promise<{kind:string, meta:object|null, images:Array<{width,height,data,indices?,palette?,transparentIndex:number}>, gif?:object}>}
 *   PNG / TIFF give one image; GIF one per frame (composited to the full canvas). `palette` entries are [r,g,b,a].
 */
export async function decodeImageFile(file, metaFormat) {
  const { bytes, name } = file;
  if (isPNG(bytes)) {
    const d = await decodePNG(bytes);
    const transparentIndex = d.palette ? d.palette.findIndex((c) => c[3] === 0) : -1;
    return { kind: 'png', meta: parseMeta(d.text?.[META_KEY], metaFormat), images: [{ ...d, transparentIndex }] };
  }
  if (isTIFF(bytes)) {
    const d = decodeTIFF(bytes);
    return { kind: 'tiff', meta: parseMeta(d.description, metaFormat), images: [{ ...d, transparentIndex: -1 }] };
  }
  if (isGIF(bytes)) {
    const gif = decodeGIF(bytes);
    const meta = gif.comments.map((c) => parseMeta(c, metaFormat)).find(Boolean) ?? null;
    const palette = (gif.globalPalette ?? []).map(([r, g, b]) => [r, g, b, 255]);
    const frames = compositeGIF(gif);
    const images = frames.map((f, i) => {
      // Frames stored at full size with the global palette (as we write them) keep their raw indices.
      const raw = gif.frames[i];
      const full = raw.x === 0 && raw.y === 0 && raw.width === gif.width && raw.height === gif.height && !raw.localPalette;
      const indices = full ? raw.indices : f.indices;
      return { width: f.width, height: f.height, data: f.data, ...(indices && gif.globalPalette ? { indices, palette } : {}), transparentIndex: raw.transparentIndex };
    });
    return { kind: 'gif', meta, images, gif };
  }
  throw new Error(`${name} is not a PNG, TIFF or GIF image`);
}

/** Every `s`th pixel of an image (undoes an export --scale). */
function downscaleImage(img, s) {
  if (!s || s === 1) return img;
  const width = Math.floor(img.width / s), height = Math.floor(img.height / s);
  const data = new Uint8ClampedArray(width * height * 4);
  const indices = img.indices ? new Uint8Array(width * height) : undefined;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = y * s * img.width + x * s;
      data.set(img.data.subarray(src * 4, src * 4 + 4), (y * width + x) * 4);
      if (indices) indices[y * width + x] = img.indices[src];
    }
  }
  return { ...img, width, height, data, indices };
}

function cropImage(img, x, y, width, height) {
  if (x < 0 || y < 0 || x + width > img.width || y + height > img.height) {
    throw new Error(`The image is ${img.width}x${img.height}, too small for a ${width}x${height} cel at ${x},${y}`);
  }
  const data = new Uint8ClampedArray(width * height * 4);
  const indices = img.indices ? new Uint8Array(width * height) : undefined;
  for (let yy = 0; yy < height; yy++) {
    const src = (y + yy) * img.width + x;
    data.set(img.data.subarray(src * 4, (src + width) * 4), yy * width * 4);
    if (indices) indices.set(img.indices.subarray(src, src + width), yy * width);
  }
  return { ...img, width, height, data, indices };
}

/** Makes every pixel of one colour transparent (`auto` = the colour of the top-left pixel). */
function applyKeyColor(img, key) {
  if (key === undefined) return img;
  let rgb;
  if (String(key).toLowerCase() === 'auto') rgb = [img.data[0], img.data[1], img.data[2]];
  else {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(key));
    if (!m) throw new Error(`--key-color must be "auto" or a hex colour like ff00ff, not "${key}"`);
    const v = parseInt(m[1], 16);
    rgb = [v >> 16, (v >> 8) & 0xff, v & 0xff];
  }
  const data = new Uint8ClampedArray(img.data);
  for (let i = 0; i < data.length; i += 4) if (data[i] === rgb[0] && data[i + 1] === rgb[1] && data[i + 2] === rgb[2]) data[i + 3] = 0;
  // A keyed image is no longer a faithful indexed image.
  return { ...img, data, indices: undefined };
}

/**
 * True when every index the images use shows the same colour in `palette` (so the indices can be kept).
 * An image's `ignoreIndex` (a GIF's stand-in transparent index) is not checked.
 */
function paletteMatches(images, palette, colorCount) {
  for (const img of images) {
    const ignore = img.ignoreIndex ?? -1;
    if (!img.indices || !img.palette) return false;
    const seen = new Uint8Array(256);
    for (const v of img.indices) seen[v] = 1;
    for (let i = 0; i < 256; i++) {
      if (!seen[i] || i === ignore) continue;
      if (i >= colorCount || i >= img.palette.length) return false;
      const a = img.palette[i], b = palette.colors[i];
      if (a[0] !== b.r || a[1] !== b.g || a[2] !== b.b) return false;
    }
  }
  return true;
}

/** The longest run of entries the global palette leaves free (the view editor's suggestion for new colours). */
function largestFreeRun(global, exclude) {
  let best = null, start = -1;
  for (let i = 0; i <= 256; i++) {
    const free = i < 256 && (!global || !global.colors[i].used) && i !== exclude;
    if (free && start < 0) start = i;
    if (!free && start >= 0) {
      if (!best || i - start > best.to - best.from + 1) best = { from: start, to: i - 1 };
      start = -1;
    }
  }
  return best;
}

// ---- views ------------------------------------------------------------------------------------------

function isEgaView(version) {
  return version.ViewFormat === ViewFormat.EGA;
}

/** The palette a view is shown with and how many of its colours a pixel can use. */
function viewDisplay(game, view) {
  if (isEgaView(game.version)) return { palette: EGA_PALETTE, colorCount: 16 };
  return { palette: getDisplayPalette(game, view?.palette ?? null), colorCount: 256 };
}

function loopStructure(view) {
  return view.loops.map((l) => ({ cels: l.cels.length, mirrorOf: l.isMirror ? l.mirrorOf : -1 }));
}

function celMeta(cel, loop, index, rect) {
  return { loop, cel: index, ...rect, placement: { x: cel.placement.x, y: cel.placement.y }, transparentColor: cel.transparentColor };
}

function selectCels(view, { loop, cel }) {
  if (cel !== undefined && loop === undefined) throw new Error('--cel needs --loop');
  if (loop !== undefined && (loop < 0 || loop >= view.loops.length)) throw new Error(`The view has loops 0-${view.loops.length - 1}; there is no loop ${loop}`);
  if (cel !== undefined && (cel < 0 || cel >= view.loops[loop].cels.length)) throw new Error(`Loop ${loop} has cels 0-${view.loops[loop].cels.length - 1}; there is no cel ${cel}`);
  const out = [];
  view.loops.forEach((l, li) => {
    if (loop !== undefined && li !== loop) return;
    l.cels.forEach((c, ci) => { if (cel === undefined || ci === cel) out.push({ loop: li, cel: ci, c }); });
  });
  return out;
}

function mostCommon(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best, n = -1;
  for (const [v, c] of counts) if (c > n) { best = v; n = c; }
  return best;
}

const viewImageOptions = {
  loop: { type: 'number', description: 'Only this loop' },
  cel: { type: 'number', description: 'Only this cel of --loop' },
  layout: { type: 'string', choices: ['sheet', 'cels'], description: 'sheet: one image, a row per loop (default); cels: one file per cel, named view.NNN.l<loop>c<cel>.<ext>' },
  transparent: { type: 'boolean', description: 'Make the transparent colour transparent in the file (default; --no-transparent keeps it opaque)' },
  scale: { type: 'number', description: 'Enlarge every pixel to N x N (default 1; re-import undoes it)' },
};

async function exportViewImage(format, game, blob, options) {
  const view = readView(blob.data, game.version);
  const { palette, colorCount } = viewDisplay(game, view);
  const colors = rgbList(palette, colorCount);
  const scale = scaleOption(options.scale);
  const transparent = options.transparent !== false;
  const loop = intOption(options.loop, 'loop', 0, 999);
  const cel = intOption(options.cel, 'cel', 0, 999);
  const selected = selectCels(view, { loop, cel });
  const base = { format: 'sci-companion/view', version: 1, number: blob.number, scale, loops: loopStructure(view) };
  const items = [];
  if (options.layout === 'cels') {
    for (const s of selected) {
      const { c } = s;
      const img = scaleIndices(c.pixels, c.width, c.height, scale);
      const meta = { ...base, layout: 'cel', cels: [celMeta(c, s.loop, s.cel, { x: 0, y: 0, width: c.width, height: c.height })] };
      const bytes = await encodeIndexed(format, { ...img, colors, transparentIndex: transparent ? c.transparentColor : -1, meta });
      items.push({ suffix: `l${s.loop}c${s.cel}`, bytes });
    }
    return items;
  }
  // The sheet uses renderViewSheet's layout (a row per loop, one pixel between cels), but stays indexed.
  const sheet = renderViewSheet(view, paletteToRGBA32(palette), { loop, cel });
  const background = mostCommon(selected.map((s) => s.c.transparentColor)) ?? 0;
  const pixels = new Uint8Array(sheet.width * sheet.height).fill(background);
  const cels = [];
  for (const r of sheet.rects) {
    const c = view.loops[r.loop].cels[r.cel];
    for (let y = 0; y < r.height; y++) pixels.set(c.pixels.subarray(y * r.width, (y + 1) * r.width), (r.y + y) * sheet.width + r.x);
    cels.push(celMeta(c, r.loop, r.cel, { x: r.x, y: r.y, width: r.width, height: r.height }));
  }
  const img = scaleIndices(pixels, sheet.width, sheet.height, scale);
  const bytes = await encodeIndexed(format, { ...img, colors, transparentIndex: transparent ? background : -1, meta: { ...base, layout: 'sheet', cels } });
  return [{ bytes }];
}

/** Bounds of a loop's cels around their common origin (as the view editor animates them). */
function loopBounds(cels) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const cel of cels) {
    const ox = Math.floor(cel.width / 2) - cel.placement.x, oy = cel.height - 1 - cel.placement.y;
    x0 = Math.min(x0, -ox); y0 = Math.min(y0, -oy);
    x1 = Math.max(x1, cel.width - ox); y1 = Math.max(y1, cel.height - oy);
  }
  return { x0, y0, width: x1 - x0, height: y1 - y0 };
}

async function exportViewGif(game, blob, options) {
  const view = readView(blob.data, game.version);
  const { palette } = viewDisplay(game, view);
  const colors = rgbList(palette, 256);
  const scale = scaleOption(options.scale);
  const delayMs = intOption(options.delay, 'delay', 10, 60000) ?? 100;
  const only = intOption(options.loop, 'loop', 0, 999);
  if (only !== undefined && only >= view.loops.length) throw new Error(`The view has loops 0-${view.loops.length - 1}; there is no loop ${only}`);
  const loops = only !== undefined ? [only] : view.loops.map((_, i) => i);
  const items = [];
  for (const li of loops) {
    const cels = view.loops[li].cels;
    const b = loopBounds(cels);
    // The cels' common transparent colour shows as transparent; if they differ, an index no cel uses does.
    const shared = cels.every((c) => c.transparentColor === cels[0].transparentColor);
    let transparent = cels[0].transparentColor;
    if (!shared) {
      const used = new Uint8Array(256);
      for (const c of cels) for (const p of c.pixels) if (p !== c.transparentColor) used[p] = 1;
      const free = used.indexOf(0);
      if (free >= 0) transparent = free;
    }
    const metaCels = [];
    const frames = cels.map((cel, ci) => {
      const pixels = new Uint8Array(b.width * b.height).fill(transparent);
      const x = -(Math.floor(cel.width / 2) - cel.placement.x) - b.x0;
      const y = -(cel.height - 1 - cel.placement.y) - b.y0;
      for (let yy = 0; yy < cel.height; yy++) {
        for (let xx = 0; xx < cel.width; xx++) {
          const p = cel.pixels[yy * cel.width + xx];
          pixels[(y + yy) * b.width + x + xx] = p === cel.transparentColor ? transparent : p;
        }
      }
      metaCels.push({ ...celMeta(cel, li, ci, { x, y, width: cel.width, height: cel.height }), frame: ci });
      return scaleIndices(pixels, b.width, b.height, scale).pixels;
    });
    const meta = { format: 'sci-companion/view', version: 1, number: blob.number, layout: 'gif', scale, loops: loopStructure(view), gifTransparent: transparent, cels: metaCels };
    let bytes = encodeGif({ width: b.width * scale, height: b.height * scale, colors, frames, transparentIndex: transparent, delayMs });
    bytes = addGIFComment(bytes, JSON.stringify(meta));
    items.push(only !== undefined ? { bytes } : { suffix: `loop${li}`, bytes });
  }
  return items;
}

for (const format of ['png', 'tiff']) {
  registerExporter({
    types: [ResourceType.View],
    format,
    extension: format,
    isDefault: format === 'png',
    description: `Palette-indexed ${format.toUpperCase()} (lossless): a sprite sheet of every loop, or one file per cel; placements are kept in the file for re-import`,
    options: viewImageOptions,
    run: (game, blob, options) => exportViewImage(format, game, blob, options),
  });
}

registerExporter({
  types: [ResourceType.View],
  format: 'gif',
  extension: 'gif',
  description: 'Animated GIF of each loop (one file per loop, or just --loop), cels aligned on their origin',
  options: {
    loop: viewImageOptions.loop,
    delay: { type: 'number', description: 'Milliseconds per frame (default 100)' },
    scale: viewImageOptions.scale,
  },
  run: exportViewGif,
});

// ---- view import ------------------------------------------------------------------------------------

const viewImportOptions = {
  palette: { type: 'string', choices: ['auto', 'match', 'quantize', 'keep'], description: 'How colours are found: auto (keep palette indices when the image\'s palette matches, else keep the image\'s colours for a new VGA view/pic, else match), match (nearest existing colour), quantize (VGA: generate new colours), keep (VGA: use the image\'s own palette entries)' },
  dither: { type: 'boolean', description: 'Dither when colour matching / quantising' },
  'transparent-color': { type: 'number', description: 'Palette index of the transparent colour (default: from the file, else the cel being replaced, else 3 for EGA / 255 for VGA)' },
  'key-color': { type: 'string', description: 'Treat this colour as transparent: a hex colour like ff00ff, or "auto" for the top-left pixel' },
  'alpha-threshold': { type: 'number', description: 'Alpha below this is transparent (default 128)' },
  columns: { type: 'number', description: 'Split each image into this many columns of cels' },
  rows: { type: 'number', description: 'Split each image into this many rows of cels' },
  'cell-width': { type: 'number', description: 'Split each image into cels this wide' },
  'cell-height': { type: 'number', description: 'Split each image into cels this tall' },
  spacing: { type: 'number', description: 'Pixels between grid cells (with --columns/--cell-width…)' },
  margin: { type: 'number', description: 'Pixels around the grid' },
  count: { type: 'number', description: 'Only the first N grid cells' },
  'rows-as-loops': { type: 'boolean', description: 'Each grid row becomes its own loop' },
  loop: { type: 'string', description: 'Put the cels in this loop (replacing its cels; the loop count appends a loop) or "append" for a new loop. Default: images exported by sci-companion go back where they came from; others replace the whole view' },
  cel: { type: 'number', description: 'With --loop N: replace cels starting at this one instead of the whole loop' },
  placement: { type: 'string', description: 'Placement (origin offset) for every imported cel, "x,y" (default: from the file, else the replaced cel\'s, else 0,0)' },
  'palette-range': { type: 'string', description: 'quantize: palette entries for new colours, e.g. 64-254 (default: the largest run the global palette leaves free)' },
};

/** Turns the images of the pieces into cel pixels. */
function convertPieces(pieces, ctx) {
  const { isVGA, display, colorCount, mode, dither, alphaThreshold, allowKeep, global } = ctx;
  const images = pieces.map((p) => p.image);
  const indexed = images.every((img) => img.indices && img.palette);
  const direct = indexed && mode !== 'match' && mode !== 'quantize' && paletteMatches(images, display, colorCount);
  const keepIndices = direct || (indexed && (mode === 'keep' || (mode === 'auto' && isVGA && allowKeep)));
  // Pieces without a known transparent colour: the file's transparent index when its indices are kept, else the default.
  for (const p of pieces) {
    if (p.transparentColor === undefined) p.transparentColor = keepIndices && p.image.transparentIndex >= 0 ? p.image.transparentIndex : ctx.defaultTransparent;
  }
  if (keepIndices) {
    if (!direct && !isVGA) throw new Error('EGA views can only use the 16 EGA colours; use --palette match');
    let palette;
    if (!direct) {
      if (!allowKeep) throw new Error('--palette keep needs a new view or a whole-view replacement (other cels may use those palette entries); use --palette match or quantize');
      palette = clonePalette(ctx.viewPalette ?? createPalette());
    }
    const cels = pieces.map((p) => {
      const pixels = p.image.indices.slice();
      const ignore = p.image.ignoreIndex ?? -1;
      if (ignore >= 0) for (let i = 0; i < pixels.length; i++) if (pixels[i] === ignore) pixels[i] = p.transparentColor;
      if (palette) {
        for (const v of pixels) {
          if (v === p.transparentColor) continue;
          const c = p.image.palette[v] ?? [0, 0, 0];
          palette.colors[v] = { r: c[0], g: c[1], b: c[2], used: 3 };
        }
      }
      return { width: p.image.width, height: p.image.height, pixels, transparentColor: p.transparentColor };
    });
    return { cels, palette, method: direct ? 'indices' : 'keep' };
  }
  if (mode === 'keep') throw new Error('--palette keep needs palette-indexed images (PNG, TIFF or GIF)');
  const transparentColor = pieces[0].transparentColor;
  const options = { transparentColor, excludeTransparentColor: true, dither, alphaThreshold, colorCount };
  let palette;
  if (mode === 'quantize') {
    if (!isVGA) throw new Error('EGA views can only use the 16 EGA colours; use --palette match');
    const range = ctx.paletteRange ? parseRange(ctx.paletteRange) : largestFreeRun(global, transparentColor);
    if (!range) throw new Error('The global palette has no free entries for new colours; give --palette-range or use --palette match');
    const free = new Uint8Array(256);
    for (let i = range.from; i <= range.to; i++) if (i !== transparentColor) free[i] = 1;
    Object.assign(options, { mode: 'quantize', palette: display, free, refine: true });
  } else {
    Object.assign(options, { mode: 'match', palette: display });
  }
  const result = images.length === 1 ? importImage(images[0], options) : importImageSequence(images, options);
  const cels = result.cels ?? [result.cel];
  if (mode === 'quantize') {
    palette = clonePalette(ctx.viewPalette ?? createPalette());
    for (let i = 0; i < 256; i++) if (options.free[i] && result.palette.colors[i].used === 3) palette.colors[i] = { ...result.palette.colors[i] };
  }
  return { cels, palette, method: mode === 'quantize' ? 'quantize' : 'match' };
}

function gridOptions(o) {
  const grid = {
    columns: intOption(o.columns, 'columns', 1, 512), rows: intOption(o.rows, 'rows', 1, 512),
    cellWidth: intOption(o.cellWidth, 'cell-width', 1, 4096), cellHeight: intOption(o.cellHeight, 'cell-height', 1, 4096),
    spacing: intOption(o.spacing, 'spacing', 0, 4096) ?? 0, margin: intOption(o.margin, 'margin', 0, 4096) ?? 0,
    count: intOption(o.count, 'count', 1, 100000),
  };
  return grid.columns || grid.rows || grid.cellWidth || grid.cellHeight ? grid : null;
}

/** Splits an image into grid cells (the layout of splitImageGrid), row by row, keeping palette indices. */
function splitGrid(img, grid) {
  let { columns, rows, cellWidth, cellHeight } = grid;
  const { spacing, margin, count } = grid;
  const innerW = img.width - 2 * margin, innerH = img.height - 2 * margin;
  if (!cellWidth) cellWidth = columns ? Math.floor((innerW - (columns - 1) * spacing) / columns) : innerW;
  if (!cellHeight) cellHeight = rows ? Math.floor((innerH - (rows - 1) * spacing) / rows) : innerH;
  if (cellWidth < 1 || cellHeight < 1) throw new Error(`The image (${img.width}x${img.height}) is too small for that grid`);
  columns ??= Math.max(1, Math.floor((innerW + spacing) / (cellWidth + spacing)));
  rows ??= Math.max(1, Math.floor((innerH + spacing) / (cellHeight + spacing)));
  const out = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      if (count !== undefined && out.length >= count) return out;
      out.push({ image: cropImage(img, margin + c * (cellWidth + spacing), margin + r * (cellHeight + spacing), cellWidth, cellHeight), row: r });
    }
  }
  return out;
}

function checkCelSize(img, label) {
  if (img.width > MAX_CEL_WIDTH || img.height > MAX_CEL_HEIGHT) {
    throw new Error(`${label} is ${img.width}x${img.height}; a cel can be at most ${MAX_CEL_WIDTH}x${MAX_CEL_HEIGHT}. Split the image with --columns/--rows or --cell-width/--cell-height, or scale it down first`);
  }
  if (img.width < 1 || img.height < 1) throw new Error(`${label} is empty`);
}

function nameNumber(name) {
  const m = /^[a-z]+\.(\d{1,5})\./i.exec(name);
  return m ? Number(m[1]) : undefined;
}

async function importViewImages(game, { type, number, files, existing }, o) {
  const version = game.version;
  const isVGA = !isEgaView(version);
  const decoded = [];
  for (const file of files) decoded.push({ file, ...(await decodeImageFile(file, 'view')) });
  const metas = decoded.map((d) => d.meta).filter(Boolean);
  const meta = metas.length === decoded.length ? metas[0] : null;
  const target = number ?? meta?.number ?? nameNumber(files[0].name);
  const base = existing ? readView(existing.data, version) : (target !== undefined && game.get(type, target) ? readView(game.getData(type, target), version) : null);
  const limits = getRasterLimits('view', version);
  const placementOption = o.placement !== undefined ? parsePoint(o.placement, '--placement') : undefined;
  const transparentOption = intOption(o.transparentColor, 'transparent-color', 0, limits.colors - 1);
  const loopOption = o.loop === undefined ? undefined : String(o.loop).toLowerCase() === 'append' ? 'append' : intOption(o.loop, 'loop', 0, limits.maxLoops - 1);
  const celOption = intOption(o.cel, 'cel', 0, limits.maxCels - 1);
  if (celOption !== undefined && typeof loopOption !== 'number') throw new Error('--cel needs --loop N');
  const mode = o.palette ?? 'auto';
  const defaultTransparent = () => {
    if (typeof loopOption === 'number' && base?.loops[loopOption]) return base.loops[loopOption].cels[Math.min(celOption ?? 0, base.loops[loopOption].cels.length - 1)].transparentColor;
    return base?.loops[0]?.cels[0]?.transparentColor ?? (isVGA ? 255 : 3);
  };

  // 1. Pieces: one image per cel, with where it goes (from metadata) or in sequence.
  let pieces = [];
  if (meta && o.keyColor === undefined && !gridOptions(o)) {
    for (const d of decoded) {
      const scale = d.meta.scale ?? 1;
      for (const m of d.meta.cels ?? []) {
        const frame = downscaleImage(d.images[m.frame ?? 0] ?? d.images[0], scale);
        const image = { ...cropImage(frame, m.x, m.y, m.width, m.height), ignoreIndex: d.meta.gifTransparent };
        pieces.push({ image, loop: m.loop, cel: m.cel, placement: m.placement, transparentColor: transparentOption ?? m.transparentColor });
      }
    }
    pieces.sort((a, b) => (a.loop - b.loop) || (a.cel - b.cel));
  } else {
    const grid = gridOptions(o);
    for (const d of decoded) {
      for (const img0 of d.images) {
        const img = applyKeyColor(img0, o.keyColor);
        const parts = grid ? splitGrid(img, grid) : [{ image: img, row: 0 }];
        for (const p of parts) pieces.push({ image: p.image, row: p.row, file: d.file.name });
      }
    }
    for (const p of pieces) p.transparentColor = transparentOption;
  }
  if (!pieces.length) throw new Error('No images to import');
  // (Cels that come back from our own exports keep whatever size the game had.)
  if (!meta || pieces.some((p) => p.loop === undefined)) pieces.forEach((p, i) => checkCelSize(p.image, files.length === 1 && pieces.length === 1 ? files[0].name : `Cel ${i + 1}`));

  const sequence = !pieces.every((p) => p.loop !== undefined) || loopOption !== undefined;
  const coversAll = !sequence && meta?.loops && meta.loops.every((l, li) => l.mirrorOf >= 0 || pieces.filter((p) => p.loop === li).length === l.cels);
  const wholeView = (sequence && loopOption === undefined) || (!sequence && (coversAll || !base));

  // 2. Pixels.
  // (A whole-view replacement keeps the view's embedded palette, so the view's display palette applies throughout.)
  const { palette: display, colorCount } = viewDisplay(game, base);
  const converted = convertPieces(pieces, {
    isVGA, display, colorCount, mode, defaultTransparent: defaultTransparent(),
    dither: Boolean(o.dither), alphaThreshold: intOption(o.alphaThreshold, 'alpha-threshold', 0, 256) ?? 128,
    allowKeep: wholeView, global: isVGA ? loadGlobalPalette(game) : null, viewPalette: base?.palette ?? null,
    paletteRange: o.paletteRange,
  });
  const cels = converted.cels.map((c, i) => {
    const p = pieces[i];
    return { width: c.width, height: c.height, transparentColor: c.transparentColor, pixels: c.pixels, placement: placementOption ?? (p.placement ? { x: p.placement.x, y: p.placement.y } : undefined) };
  });

  // 3. Into the view.
  const fresh = () => ({ ...createView(version), ...(base ? { scaleFlags: base.scaleFlags, resolution: base.resolution, palette: base.palette, encoding: base.encoding, egaMapping: base.egaMapping } : {}) });
  const withPlacement = (c, fallback) => ({ ...c, placement: c.placement ?? (fallback ? { ...fallback } : { x: 0, y: 0 }) });
  let view;
  if (!sequence) {
    if (coversAll || !base) {
      const structure = meta.loops ?? [];
      const loops = structure.map((l, li) => {
        const mine = cels.filter((_, i) => pieces[i].loop === li);
        if (l.mirrorOf < 0 && mine.length !== l.cels) {
          throw new Error(`The files hold ${mine.length} of the ${l.cels} cels of loop ${li}. Import all of the view's cel files together (--together), or import into an existing view with --as`);
        }
        return { ...createLoop(mine.map((c) => withPlacement(c))), isMirror: l.mirrorOf >= 0, mirrorOf: l.mirrorOf, unknown: base?.loops[li]?.unknown ?? 0 };
      });
      for (const l of loops) if (!l.cels.length) l.cels = loops[l.mirrorOf]?.cels.slice() ?? [];
      view = syncAllMirrors({ ...(base ?? fresh()), loops });
    } else {
      view = base;
      const byLoop = new Map();
      cels.forEach((c, i) => {
        if (!byLoop.has(pieces[i].loop)) byLoop.set(pieces[i].loop, []);
        byLoop.get(pieces[i].loop).push({ c, cel: pieces[i].cel });
      });
      for (const [li, list] of byLoop) {
        const complete = meta.loops?.[li] && list.length === meta.loops[li].cels && list.every((e, k) => e.cel === k);
        if (li > view.loops.length) throw new Error(`Loop ${li} doesn't exist in the view (it has ${view.loops.length}); import the earlier loops first`);
        if (li === view.loops.length) {
          if (!complete) throw new Error(`Loop ${li} would be new, but only some of its cels were given`);
          view = { ...view, loops: [...view.loops, createLoop(list.map((e) => withPlacement(e.c)))] };
        } else if (complete) {
          view = setLoopCels(view, li, list.map((e) => withPlacement(e.c)));
        } else {
          for (const e of list) {
            const old = view.loops[li].cels[e.cel];
            if (old) view = replaceCel(view, li, e.cel, withPlacement(e.c, old.placement));
            else if (e.cel === view.loops[li].cels.length) view = insertCelAt(view, li, e.cel, withPlacement(e.c));
            else throw new Error(`Loop ${li} has ${view.loops[li].cels.length} cels; cel ${e.cel} can't be added`);
          }
        }
      }
    }
  } else {
    // Group into loops (one, or one per grid row).
    const groups = [];
    cels.forEach((c, i) => {
      const g = o.rowsAsLoops ? (pieces[i].row ?? 0) : 0;
      (groups[g] ??= []).push(c);
    });
    const loopsToAdd = groups.filter(Boolean);
    if (loopOption === undefined || !base) {
      if (loopOption !== undefined && loopOption !== 'append' && loopOption !== 0) throw new Error('The view doesn\'t exist yet, so the cels can only go in loop 0');
      view = { ...(base ? { ...base } : fresh()), loops: loopsToAdd.map((g) => createLoop(g.map((c) => withPlacement(c)))) };
    } else {
      view = base;
      let li = loopOption === 'append' ? view.loops.length : loopOption;
      for (const group of loopsToAdd) {
        if (li > view.loops.length) throw new Error(`The view has ${view.loops.length} loops; use --loop ${view.loops.length} (or append) to add one`);
        if (li === view.loops.length) {
          if (li >= limits.maxLoops) throw new Error(`A view can have at most ${limits.maxLoops} loops`);
          view = { ...view, loops: [...view.loops, createLoop(group.map((c) => withPlacement(c)))] };
        } else if (celOption === undefined) {
          view = setLoopCels(view, li, group.map((c) => withPlacement(c)));
        } else {
          group.forEach((c, k) => {
            const at = celOption + k;
            const old = view.loops[li].cels[at];
            if (old) view = replaceCel(view, li, at, withPlacement(c, old.placement));
            else if (at === view.loops[li].cels.length) view = insertCelAt(view, li, at, withPlacement(c));
            else throw new Error(`Loop ${li} has ${view.loops[li].cels.length} cels; --cel ${celOption} is past its end`);
          });
        }
        li++;
      }
    }
  }
  for (const [li, l] of view.loops.entries()) {
    if (l.cels.length > limits.maxCels) throw new Error(`Loop ${li} would have ${l.cels.length} cels; the limit is ${limits.maxCels}`);
  }
  if (view.loops.length > limits.maxLoops) throw new Error(`The view would have ${view.loops.length} loops; the limit is ${limits.maxLoops}`);
  if (converted.palette) view = { ...view, palette: converted.palette };
  return [{ type, number: target, bytes: writeView(view, version) }];
}

for (const [format, extensions, detect] of [['png', ['png'], isPNG], ['tiff', ['tif', 'tiff'], isTIFF], ['gif', ['gif'], isGIF]]) {
  registerImporter({
    types: [ResourceType.View],
    format,
    extensions,
    description: format === 'gif'
      ? 'Animated or still GIF: frames become the cels of a loop (GIFs exported by sci-companion go back exactly)'
      : `${format.toUpperCase()} image(s) as cels: a sheet or cel file exported by sci-companion goes back exactly; other images are colour matched, optionally split into a grid`,
    options: viewImportOptions,
    detect: (name, bytes) => detect(bytes),
    run: importViewImages,
  });
}

registerModelCodec(ResourceType.View, {
  read: (bytes, version) => readView(bytes, version),
  write: (model, version) => writeView(model, version),
});

// ---- pics -------------------------------------------------------------------------------------------

const PIC_SCREENS = ['visual', 'priority', 'control'];

function picDisplayPalette(game, pic) {
  return pic.isVGA ? getDisplayPalette(game, pic.palette) : undefined;
}

async function exportPicImage(format, game, blob, options) {
  const pic = readPic(blob.data, game.version);
  const screen = options.screen ?? 'visual';
  const asked = intOption(options.position, 'position', 0, 1e6);
  const position = asked === undefined ? undefined : Math.min(asked, pic.commands.length);
  const undithered = Boolean(options.undithered) && !pic.isVGA;
  const render = drawPic(pic, { upTo: position, undithered });
  const pixelAspect = options.aspect ? SIERRA_ASPECT : 1;
  const scale = scaleOption(options.scale);
  const screens = screen === 'all' ? PIC_SCREENS : [screen];
  const items = [];
  for (const s of screens) {
    let pixels, colors;
    if (s === 'visual') {
      pixels = render.visual;
      const words = getVisualColors(pic, { palette: picDisplayPalette(game, pic), undithered });
      colors = wordsToRGB(words, pic.isVGA || undithered ? 256 : 16);
    } else {
      pixels = s === 'priority' ? render.priority : render.control;
      colors = wordsToRGB(EGA_COLORS_RGBA32, 16);
    }
    const img = scaleIndices(pixels, render.width, render.height, scale);
    const meta = { format: 'sci-companion/pic', version: 1, number: blob.number, screen: s, position: position ?? pic.commands.length, undithered, scale };
    const bytes = await encodeIndexed(format, { ...img, colors, pixelAspect, meta, description: `SCI pic ${blob.number}, ${s} screen` });
    items.push(screens.length > 1 || s !== 'visual' ? { suffix: s, bytes } : { bytes });
  }
  return items;
}

for (const format of ['png', 'tiff']) {
  registerExporter({
    types: [ResourceType.Pic],
    format,
    extension: format,
    isDefault: format === 'png',
    description: `Palette-indexed ${format.toUpperCase()} of a screen (lossless: each pixel keeps its palette index)`,
    options: {
      screen: { type: 'string', choices: ['visual', 'priority', 'control', 'all'], description: 'Which screen (default visual; all writes three files with .visual/.priority/.control suffixes)' },
      position: { type: 'number', description: 'Draw only the first N commands' },
      aspect: { type: 'boolean', description: 'Record the 1.2 Sierra pixel aspect ratio in the file\'s resolution' },
      undithered: { type: 'boolean', description: 'EGA: show each dithered colour pair as one blended colour' },
      scale: { type: 'number', description: 'Enlarge every pixel to N x N (default 1)' },
    },
    run: (game, blob, options) => exportPicImage(format, game, blob, options),
  });
}

registerExporter({
  types: [ResourceType.Pic],
  format: 'commands',
  extension: 'txt',
  description: 'The drawing commands as text, one numbered line per command (as in the pic editor\'s list)',
  async run(game, blob) {
    const pic = readPic(blob.data, game.version);
    const width = String(Math.max(0, pic.commands.length - 1)).length;
    const lines = pic.commands.map((c, i) => `${String(i).padStart(width)}  ${describeCommand(c)}`);
    return [{ bytes: `${lines.join('\n')}\n` }];
  },
});

async function importPicImage(game, { type, number, files, existing }, o) {
  const version = game.version;
  if (files.length !== 1) throw new Error('Import one image per pic');
  const decodedFile = await decodeImageFile(files[0], 'pic');
  const meta = decodedFile.meta;
  let image = decodedFile.images[0];
  if (meta?.scale > 1) image = downscaleImage(image, meta.scale);
  if (meta && meta.screen && meta.screen !== 'visual') throw new Error(`${files[0].name} is the ${meta.screen} screen of a pic; only visual screens can be imported`);
  const target = number ?? meta?.number ?? nameNumber(files[0].name);
  const blob = existing ?? (target !== undefined ? game.get(type, target) : undefined);
  const base = blob ? readPic(blob.data, version) : createDefaultPic(version);
  const mode = o.palette ?? 'auto';
  if (o.keyColor !== undefined) image = applyKeyColor(image, o.keyColor);

  if (!base.isVGA) {
    // EGA: the image becomes drawing commands.
    const commands = convertImageToEGACommands(image, {
      colorSet: o.colorSet ?? 'all',
      maxColors: intOption(o.maxColors, 'max-colors', 1, EGA_PALETTE_SIZE) ?? EGA_PALETTE_SIZE,
      ignoreWhite: Boolean(o.ignoreWhite),
    });
    let pic;
    if (o.insertAt !== undefined) {
      const at = intOption(o.insertAt, 'insert-at', 0, base.commands.length);
      pic = { ...base, commands: [...base.commands.slice(0, at), ...commands, ...base.commands.slice(at)] };
    } else if (o.append) {
      pic = { ...base, commands: [...base.commands, ...commands] };
    } else {
      pic = { ...createDefaultPic(version), commands: [...createDefaultPic(version).commands, ...commands] };
    }
    const bytes = writePic(pic, version);
    if (bytes.length > 0xffff) throw new Error(`The converted pic is ${bytes.length} bytes, over the 64K resource limit. Use fewer colours (--max-colors 8, --color-set solid) or a simpler image`);
    return [{ type, number: target, bytes }];
  }

  // VGA: the image becomes the background bitmap.
  const maxHeight = version.PicFormat === PicFormat.VGA1_1 ? PIC_HEIGHT_MAX : DEFAULT_PIC_HEIGHT;
  if (image.width > base.width || image.height > maxHeight) {
    throw new Error(`The image is ${image.width}x${image.height}; a background can be at most ${base.width}x${maxHeight}. Scale or crop it first`);
  }
  const transparentColor = 255;
  const shownWith = getDisplayPalette(game, base.palette);
  const visual = { colors: getVisualColors(base, { palette: shownWith }) };
  const visualPalette = { colors: Array.from(visual.colors, (w) => ({ r: w & 0xff, g: (w >>> 8) & 0xff, b: (w >>> 16) & 0xff, used: 1 })) };
  const indexed = image.indices && image.palette;
  let cel, palette;
  if (indexed && mode !== 'match' && mode !== 'quantize' && paletteMatches([image], visualPalette, 256)) {
    cel = { width: image.width, height: image.height, transparentColor, pixels: image.indices.slice() };
  } else if (indexed && (mode === 'keep' || mode === 'auto')) {
    palette = clonePalette(base.palette ?? createPalette());
    const seen = new Uint8Array(256);
    for (const v of image.indices) seen[v] = 1;
    for (let i = 1; i < 255; i++) {
      if (!seen[i]) continue;
      const c = image.palette[i] ?? [0, 0, 0];
      palette.colors[i] = { r: c[0], g: c[1], b: c[2], used: 3 };
    }
    cel = { width: image.width, height: image.height, transparentColor, pixels: image.indices.slice() };
  } else if (mode === 'keep') {
    throw new Error('--palette keep needs a palette-indexed image');
  } else if (mode === 'match') {
    const r = importImage(image, { mode: 'match', palette: shownWith, transparentColor, excludeTransparentColor: true, dither: Boolean(o.dither), alphaThreshold: intOption(o.alphaThreshold, 'alpha-threshold', 0, 256) ?? 128 });
    cel = { width: r.cel.width, height: r.cel.height, transparentColor, pixels: r.cel.pixels };
  } else {
    const global = loadGlobalPalette(game);
    const keep = global && o.keepGlobal !== false;
    const free = Array.from({ length: 256 }, (_, i) => i > 0 && i < 255 && (!keep || !global.colors[i].used));
    if (!free.some(Boolean)) throw new Error('The global palette has no free entries; use --no-keep-global or --palette match');
    const r = importImage(image, { mode: 'quantize', palette: keep ? global : createPalette(), free, transparentColor, dither: Boolean(o.dither), alphaThreshold: intOption(o.alphaThreshold, 'alpha-threshold', 0, 256) ?? 128 });
    cel = { width: r.cel.width, height: r.cel.height, transparentColor, pixels: r.cel.pixels };
    palette = r.palette;
  }
  const current = getBackgroundBitmap(base);
  if (o.overlay && current) cel = overlayBitmap(cel, current);
  const pic = setBackgroundBitmap(base, cel, palette);
  return [{ type, number: target, bytes: writePic(pic, version) }];
}

for (const [format, extensions, detect] of [['png', ['png'], isPNG], ['tiff', ['tif', 'tiff'], isTIFF]]) {
  registerImporter({
    types: [ResourceType.Pic],
    format,
    extensions,
    description: `${format.toUpperCase()} image: the background of a VGA pic (an exported visual screen goes back with its exact indices), or drawing commands for an EGA pic`,
    options: {
      palette: viewImportOptions.palette,
      dither: viewImportOptions.dither,
      'keep-global': { type: 'boolean', description: 'VGA quantize: leave the global palette\'s colours alone, use only its free entries (default; --no-keep-global uses all 254)' },
      overlay: { type: 'boolean', description: 'VGA: keep the current background where the image is transparent' },
      'key-color': viewImportOptions['key-color'],
      'alpha-threshold': viewImportOptions['alpha-threshold'],
      'color-set': { type: 'string', choices: ['all', 'smooth', 'solid'], description: 'EGA: which colour pairs may be used (default all)' },
      'max-colors': { type: 'number', description: 'EGA: at most this many colour pairs (1-40, default 40)' },
      'ignore-white': { type: 'boolean', description: 'EGA: don\'t draw white areas touching the left or right edge' },
      append: { type: 'boolean', description: 'EGA: add the commands to the end of the existing pic instead of replacing it' },
      'insert-at': { type: 'number', description: 'EGA: insert the commands at this command index of the existing pic' },
    },
    detect: (name, bytes) => detect(bytes),
    run: importPicImage,
  });
}

registerModelCodec(ResourceType.Pic, {
  read: (bytes, version) => readPic(bytes, version),
  write: (model, version) => writePic(model, version),
});

// ---- fonts ------------------------------------------------------------------------------------------

const FONT_COLORS = [[255, 255, 255], [0, 0, 0], [200, 200, 210]]; // paper, ink, gutter

registerExporter({
  types: [ResourceType.Font],
  format: 'png',
  extension: 'png',
  isDefault: true,
  description: 'Glyph sheet (16 per row; each glyph\'s box on white, gutters grey), or --text rendered in the font',
  options: {
    text: { type: 'string', description: 'Render this text instead of the glyph sheet (\\n starts a new line)' },
    scale: { type: 'number', description: 'Enlarge every pixel to N x N (default 1; 2 for --text)' },
    columns: { type: 'number', description: 'Glyphs per row of the sheet (default 16)' },
  },
  async run(game, blob, options) {
    const font = readFont(blob.data, game.version);
    if (options.text !== undefined) {
      const scale = scaleOption(options.scale, 2);
      const text = String(options.text).replace(/\\n/g, '\n');
      const r = renderText(font, text);
      const img = scaleIndices(r.pixels, r.width, r.height, scale);
      return [{ suffix: 'text', bytes: await encodeIndexed('png', { ...img, colors: FONT_COLORS.slice(0, 2), description: text }) }];
    }
    const scale = scaleOption(options.scale);
    const columns = intOption(options.columns, 'columns', 1, 256) ?? 16;
    const cellW = Math.max(1, ...font.chars.map((c) => c.width)) + 1;
    const cellH = Math.max(1, font.lineHeight, ...font.chars.map((c) => c.height)) + 1;
    const rows = Math.ceil(font.chars.length / columns);
    const width = columns * cellW + 1, height = rows * cellH + 1;
    const pixels = new Uint8Array(width * height).fill(2);
    const chars = font.chars.map((ch, i) => {
      const x = 1 + (i % columns) * cellW, y = 1 + Math.floor(i / columns) * cellH;
      for (let yy = 0; yy < ch.height; yy++) for (let xx = 0; xx < ch.width; xx++) pixels[(y + yy) * width + x + xx] = ch.pixels[yy * ch.width + xx] ? 1 : 0;
      return [x, y, ch.width, ch.height];
    });
    const meta = { format: 'sci-companion/font', version: 1, number: blob.number, scale, lineHeight: font.lineHeight, chars };
    const img = scaleIndices(pixels, width, height, scale);
    return [{ bytes: await encodeIndexed('png', { ...img, colors: FONT_COLORS, meta }) }];
  },
});

registerImporter({
  types: [ResourceType.Font],
  format: 'png',
  extensions: ['png'],
  description: 'A glyph sheet exported by sci-companion (edit glyphs in an image editor: black = ink; glyph boxes are read from the file\'s metadata)',
  detect: (name, bytes) => isPNG(bytes),
  async run(game, { type, number, files }) {
    if (files.length !== 1) throw new Error('Import one glyph sheet per font');
    const d = await decodeImageFile(files[0], 'font');
    if (!d.meta?.chars) throw new Error(`${files[0].name} has no sci-companion font metadata; only glyph sheets exported by "extract font:N --format png" can be imported (or use the json format)`);
    const img = downscaleImage(d.images[0], d.meta.scale ?? 1);
    const ink = (i) => {
      if (img.indices && img.palette) return img.indices[i] === 1;
      const o = i * 4;
      return img.data[o + 3] >= 128 && img.data[o] + img.data[o + 1] + img.data[o + 2] < 3 * 96;
    };
    const chars = d.meta.chars.map(([x, y, w, h]) => {
      const pixels = new Uint8Array(w * h);
      for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) pixels[yy * w + xx] = ink((y + yy) * img.width + x + xx) ? 1 : 0;
      return { width: w, height: h, pixels };
    });
    const count = validFontCharCount(game.version, chars.length);
    if (count !== chars.length) throw new Error(`The sheet has ${chars.length} characters; this game's fonts hold ${count}`);
    return [{ type, number: number ?? d.meta.number ?? nameNumber(files[0].name), bytes: writeFont({ lineHeight: d.meta.lineHeight, chars }, game.version) }];
  },
});

registerModelCodec(ResourceType.Font, {
  read: (bytes, version) => readFont(bytes, version),
  write: (model, version) => writeFont(model, version),
});

// ---- cursors ----------------------------------------------------------------------------------------

function cursorColors(version) {
  const words = cursorRGBA32(version);
  const colors = wordsToRGB(words);
  colors[CursorPixel.Transparent] = [255, 0, 255]; // shown transparent (tRNS); magenta in viewers that ignore it
  return colors;
}

registerExporter({
  types: [ResourceType.Cursor],
  format: 'png',
  extension: 'png',
  isDefault: true,
  description: '16x16 indexed PNG: black, white, transparent (and grey where the game has grey cursors); the hot spot is kept in the file',
  options: { scale: { type: 'number', description: 'Enlarge every pixel to N x N (default 1)' } },
  async run(game, blob, options) {
    const cursor = readCursor(blob.data, game.version);
    const scale = scaleOption(options.scale);
    const img = scaleIndices(cursor.pixels, CURSOR_SIZE, CURSOR_SIZE, scale);
    const meta = { format: 'sci-companion/cursor', version: 1, number: blob.number, scale, hotspot: cursor.hotspot };
    return [{ bytes: await encodeIndexed('png', { ...img, colors: cursorColors(game.version), transparentIndex: CursorPixel.Transparent, meta }) }];
  },
});

registerImporter({
  types: [ResourceType.Cursor],
  format: 'png',
  extensions: ['png'],
  description: '16x16 PNG: transparent pixels stay transparent, others become black, white (or grey where supported)',
  options: { hotspot: { type: 'string', description: 'Hot spot "x,y" (default: from the file, else the cursor being replaced, else 0,0)' } },
  detect: (name, bytes) => isPNG(bytes),
  async run(game, { type, number, files, existing }, o) {
    if (files.length !== 1) throw new Error('Import one image per cursor');
    const d = await decodeImageFile(files[0], 'cursor');
    const img = downscaleImage(d.images[0], d.meta?.scale ?? 1);
    if (img.width !== CURSOR_SIZE || img.height !== CURSOR_SIZE) throw new Error(`A cursor is ${CURSOR_SIZE}x${CURSOR_SIZE} pixels; ${files[0].name} is ${img.width}x${img.height}`);
    const target = number ?? d.meta?.number ?? nameNumber(files[0].name);
    const blob = existing ?? (target !== undefined ? game.get(type, target) : undefined);
    const base = blob ? readCursor(blob.data, game.version) : createCursor();
    const grey = Boolean(game.version.GrayScaleCursors);
    const colors = cursorColors(game.version);
    // (Index 3 is grey, or in SCI0 the rare "grey" bit pattern shown as white: kept as is when the palette matches.)
    const direct = img.indices && img.palette && paletteMatches([img], { colors: colors.map(([r, g, b]) => ({ r, g, b })) }, 4);
    const pixels = new Uint8Array(CURSOR_SIZE * CURSOR_SIZE);
    for (let i = 0; i < pixels.length; i++) {
      if (direct) { pixels[i] = img.indices[i]; continue; }
      const o4 = i * 4;
      if (img.data[o4 + 3] < 128) { pixels[i] = CursorPixel.Transparent; continue; }
      const lum = (img.data[o4] * 299 + img.data[o4 + 1] * 587 + img.data[o4 + 2] * 114) / 1000;
      pixels[i] = grey && lum >= 64 && lum < 192 ? CursorPixel.Grey : lum >= 128 ? CursorPixel.White : CursorPixel.Black;
    }
    const spot = o.hotspot !== undefined ? parsePoint(o.hotspot, '--hotspot') : d.meta?.hotspot ?? base.hotspot;
    const hotspot = constrainCursorHotspot(spot.x, spot.y, game.version);
    const cursor = { ...base, pixels, hotspot };
    return [{ type, number: target, bytes: writeCursor(cursor, game.version) }];
  },
});

registerModelCodec(ResourceType.Cursor, {
  read: (bytes, version) => readCursor(bytes, version),
  write: (model, version) => writeCursor(model, version),
});

// ---- palettes ---------------------------------------------------------------------------------------

/** GIMP palette text. Entries the palette doesn't use are named "Index N (unused)" so the flags round-trip. */
export function paletteToGpl(palette, name = 'SCI palette') {
  const lines = ['GIMP Palette', `Name: ${name}`, 'Columns: 16', '#'];
  palette.colors.forEach((c, i) => {
    lines.push(`${String(c.r).padStart(3)} ${String(c.g).padStart(3)} ${String(c.b).padStart(3)}\tIndex ${i}${c.used ? '' : ' (unused)'}`);
  });
  return `${lines.join('\n')}\n`;
}

/**
 * Reads a GIMP palette into `palette` (a copy), starting at entry `start`. Entries named "... (unused)" get
 * used = 0, others keep a non-zero flag (1 when they were unused).
 */
export function gplToPalette(text, palette = createPalette(), start = 0) {
  const lines = text.split(/\r?\n/);
  if (!/^GIMP Palette/.test(lines[0] ?? '')) throw new Error('Not a GIMP palette (.gpl) file: the first line must be "GIMP Palette"');
  const out = clonePalette(palette);
  let i = start;
  for (const line of lines.slice(1)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || /^(Name|Columns):/i.test(t)) continue;
    const m = /^(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/.exec(t);
    if (!m) throw new Error(`Can't read the palette line "${t}"`);
    if (i >= PALETTE_SIZE) break;
    const [r, g, b] = [m[1], m[2], m[3]].map((v) => Math.min(255, Number(v)));
    const unused = /\(unused\)\s*$/.test(m[4]);
    out.colors[i] = { r, g, b, used: unused ? 0 : (palette.colors[i].used || 1) };
    i++;
  }
  return out;
}

function decodeText(bytes) {
  return typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
}

function basePalette(game, type, number, existing) {
  const blob = existing ?? (number !== undefined ? game.get(type, number) : undefined);
  return blob ? readPalette(blob.data) : createPalette();
}

registerExporter({
  types: [ResourceType.Palette],
  format: 'png',
  extension: 'png',
  isDefault: true,
  description: '16x16 grid of swatches, one per entry (indexed: the file\'s palette is the palette)',
  options: { scale: { type: 'number', description: 'Swatch size in pixels (default 8)' } },
  async run(game, blob, options) {
    const palette = readPalette(blob.data);
    const s = scaleOption(options.scale, 8);
    const index = Uint8Array.from({ length: 256 }, (_, i) => i);
    const img = scaleIndices(index, 16, 16, s);
    const meta = { format: 'sci-companion/palette', version: 1, number: blob.number, scale: s, used: palette.colors.map((c) => c.used) };
    return [{ bytes: await encodeIndexed('png', { ...img, colors: rgbList(palette), meta }) }];
  },
});

registerImporter({
  types: [ResourceType.Palette],
  format: 'png',
  extensions: ['png'],
  description: 'An indexed PNG\'s colour table becomes the palette (used flags from sci-companion metadata, else every entry used)',
  detect: (name, bytes) => isPNG(bytes),
  async run(game, { type, number, files, existing }) {
    const d = await decodeImageFile(files[0], 'palette');
    const img = d.images[0];
    if (!img.palette) throw new Error(`${files[0].name} is not a palette-indexed PNG`);
    const target = number ?? d.meta?.number ?? nameNumber(files[0].name);
    const out = clonePalette(basePalette(game, type, target, existing));
    img.palette.slice(0, 256).forEach(([r, g, b], i) => { out.colors[i] = { r, g, b, used: d.meta?.used?.[i] ?? 1 }; });
    return [{ type, number: target, bytes: writePalette(out, game.version) }];
  },
});

registerExporter({
  types: [ResourceType.Palette],
  format: 'pal',
  extension: 'pal',
  description: 'Microsoft RIFF palette (.pal), as the original\'s palette editor saves it',
  async run(game, blob) {
    return [{ bytes: exportPalFile(readPalette(blob.data)) }];
  },
});

registerExporter({
  types: [ResourceType.Palette],
  format: 'gpl',
  extension: 'gpl',
  description: 'GIMP palette text (.gpl); unused entries are marked "(unused)"',
  async run(game, blob) {
    return [{ bytes: paletteToGpl(readPalette(blob.data), `${game.name} palette ${blob.number}`.replace(/[\r\n]/g, ' ')) }];
  },
});

const paletteStart = { start: { type: 'number', description: 'First palette entry to fill (default 0)' } };

registerImporter({
  types: [ResourceType.Palette],
  format: 'pal',
  extensions: ['pal'],
  description: 'Microsoft RIFF palette (.pal); loaded entries are marked used, others are kept',
  options: paletteStart,
  detect: (name, bytes) => bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'PAL ',
  async run(game, { type, number, files, existing }, o) {
    const target = number ?? nameNumber(files[0].name);
    const palette = importPalFile(files[0].bytes, basePalette(game, type, target, existing), intOption(o.start, 'start', 0, 255) ?? 0);
    return [{ type, number: target, bytes: writePalette(palette, game.version) }];
  },
});

registerImporter({
  types: [ResourceType.Palette],
  format: 'gpl',
  extensions: ['gpl'],
  description: 'GIMP palette text (.gpl); entries named "... (unused)" are marked unused',
  options: paletteStart,
  async run(game, { type, number, files, existing }, o) {
    const target = number ?? nameNumber(files[0].name);
    const palette = gplToPalette(decodeText(files[0].bytes), basePalette(game, type, target, existing), intOption(o.start, 'start', 0, 255) ?? 0);
    return [{ type, number: target, bytes: writePalette(palette, game.version) }];
  },
});

registerModelCodec(ResourceType.Palette, {
  read: (bytes) => readPalette(bytes),
  write: (model, version) => writePalette(model, version),
});
