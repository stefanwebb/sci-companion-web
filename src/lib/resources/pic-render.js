// Software rendering of pics: turns a list of pic commands into the visual, priority and control screens.
// Port of the drawing half of SCICompanion's Resources/PicCommands.cpp plus PicDrawManager / PicOperations
// (GPL-2.0-or-later, (c) Philip Fortier; the dither-fill, pen and line code derives from SCI Studio by
// Brian Provinciano).
//
// Screens are top-down, row-major Uint8Array(width * height):
//   visual    EGA: colour 0-15 per pixel (already dithered); VGA: palette index. Starts out white (15 / 255).
//             With the `undithered` option an EGA pixel holds the whole colour pair (color1 << 4) | color2.
//   priority  0-15, starts at 0.
//   control   0-15, starts at 0.
//   aux       per pixel PicScreenFlags of the screens that something has been drawn on - the fill
//             algorithm's notion of "boundary".

import { EGA_COLORS, EGA_RGBA32 } from '../core/ega.js';
import { paletteToRGBA32 } from './palette.js';
import {
  DEFAULT_EGA_PALETTE, DEFAULT_PRIORITY_BARS, NUM_PRIORITY_BARS, EGA_PALETTE_SIZE,
  DEFAULT_PIC_WIDTH, DEFAULT_PIC_HEIGHT, circleToLines,
} from './pic.js';

export const PicScreen = Object.freeze({ Visual: 0, Priority: 1, Control: 2, Aux: 3 });
export const PicScreenFlags = Object.freeze({ None: 0, Visual: 1, Priority: 2, Control: 4, Aux: 8, All: 7 });

const VISUAL = 1, PRIORITY = 2, CONTROL = 4;

// ---- pen data ------------------------------------------------------------------------------------

/** Bitmaps of the round pens, sizes 0-7; each row is 2*size+2 bits. */
const CIRCLES = [
  [0x80],
  [0x4e, 0x40],
  [0x73, 0xef, 0xbe, 0x70],
  [0x38, 0x7c, 0xfe, 0xfe, 0xfe, 0x7c, 0x38, 0x00],
  [0x1c, 0x1f, 0xcf, 0xfb, 0xfe, 0xff, 0xbf, 0xef, 0xf9, 0xfc, 0x1c],
  [0x0e, 0x03, 0xf8, 0x7f, 0xc7, 0xfc, 0xff, 0xef, 0xfe, 0xff, 0xe7, 0xfc, 0x7f, 0xc3, 0xf8, 0x1f, 0x00],
  [0x0f, 0x80, 0xff, 0x87, 0xff, 0x1f, 0xfc, 0xff, 0xfb, 0xff, 0xef, 0xff, 0xbf, 0xfe, 0xff, 0xf9, 0xff, 0xc7, 0xff, 0x0f, 0xf8, 0x0f, 0x80],
  [0x07, 0xc0, 0x1f, 0xf0, 0x3f, 0xf8, 0x7f, 0xfc, 0x7f, 0xfc, 0xff, 0xfe, 0xff, 0xfe, 0xff, 0xfe, 0xff, 0xfe, 0xff, 0xfe, 0x7f, 0xfc, 0x7f, 0xfc, 0x3f, 0xf8, 0x1f, 0xf0, 0x07, 0xc0],
].map((rows) => Uint8Array.from(rows));

/** Random-looking spray pattern. */
const JUNQ = Uint8Array.from([
  0x20, 0x94, 0x02, 0x24, 0x90, 0x82, 0xa4, 0xa2, 0x82, 0x09, 0x0a, 0x22,
  0x12, 0x10, 0x42, 0x14, 0x91, 0x4a, 0x91, 0x11, 0x08, 0x12, 0x25, 0x10,
  0x22, 0xa8, 0x14, 0x24, 0x00, 0x50, 0x24, 0x04,
]);

/** Starting bit in JUNQ for each pattern number (the last 8 of the 128 entries are zero). */
const JUNQ_INDEX = (() => {
  const t = new Uint8Array(128);
  t.set([
    0x00, 0x18, 0x30, 0xc4, 0xdc, 0x65, 0xeb, 0x48,
    0x60, 0xbd, 0x89, 0x04, 0x0a, 0xf4, 0x7d, 0x6d,
    0x85, 0xb0, 0x8e, 0x95, 0x1f, 0x22, 0x0d, 0xdf,
    0x2a, 0x78, 0xd5, 0x73, 0x1c, 0xb4, 0x40, 0xa1,
    0xb9, 0x3c, 0xca, 0x58, 0x92, 0x34, 0xcc, 0xce,
    0xd7, 0x42, 0x90, 0x0f, 0x8b, 0x7f, 0x32, 0xed,
    0x5c, 0x9d, 0xc8, 0x99, 0xad, 0x4e, 0x56, 0xa6,
    0xf7, 0x68, 0xb7, 0x25, 0x82, 0x37, 0x3a, 0x51,
    0x69, 0x26, 0x38, 0x52, 0x9e, 0x9a, 0x4f, 0xa7,
    0x43, 0x10, 0x80, 0xee, 0x3d, 0x59, 0x35, 0xcf,
    0x79, 0x74, 0xb5, 0xa2, 0xb1, 0x96, 0x23, 0xe0,
    0xbe, 0x05, 0xf5, 0x6e, 0x19, 0xc5, 0x66, 0x49,
    0xf0, 0xd1, 0x54, 0xa9, 0x70, 0x4b, 0xa4, 0xe2,
    0xe6, 0xe5, 0xab, 0xe4, 0xd2, 0xaa, 0x4c, 0xe3,
    0x06, 0x6f, 0xc6, 0x4a, 0x75, 0xa3, 0x97, 0xe1,
  ]);
  return t;
})();

// ---- state and screens ---------------------------------------------------------------------------

/**
 * The drawing state a pic's commands act on (ViewPort in the original).
 *
 *   drawEnable      PicScreenFlags of the screens drawing commands currently write to
 *   priorityValue, controlValue   current priority / control colour
 *   egaColor        EGA: the current dither pair, (color1 << 4) | color2
 *   paletteNumber, paletteOffset  EGA: palette / index of the last set visual command; VGA: paletteOffset
 *                   is the current colour
 *   patternNR, patternSize        pen state (informational)
 *   palettes        Uint8Array(160): the four 40 entry EGA dither palettes
 *   paletteToDraw   which of the four palettes the pic is being drawn with (0-3)
 *   locked          Uint8Array(40): palette 0 entries pinned by set palette entry commands
 *   priorityLines   Uint16Array(14): priority bars; priorityLines[i] is the first y of band i + 1
 *
 * @param {number} [paletteNumber=0] EGA: which of the four palettes to draw with
 */
export function createPicState(paletteNumber = 0) {
  const palettes = new Uint8Array(4 * EGA_PALETTE_SIZE);
  for (let i = 0; i < 4; i++) palettes.set(DEFAULT_EGA_PALETTE, i * EGA_PALETTE_SIZE);
  return {
    drawEnable: VISUAL,
    priorityValue: 0,
    controlValue: 0,
    egaColor: 0,
    paletteNumber: 0,
    paletteOffset: 0,
    patternNR: 0,
    patternSize: 0,
    palettes,
    paletteToDraw: paletteNumber & 3,
    locked: new Uint8Array(EGA_PALETTE_SIZE),
    priorityLines: Uint16Array.from(DEFAULT_PRIORITY_BARS),
  };
}

export function clonePicState(state) {
  return {
    ...state,
    palettes: state.palettes.slice(),
    locked: state.locked.slice(),
    priorityLines: state.priorityLines.slice(),
  };
}

function copyPicState(dst, src) {
  dst.drawEnable = src.drawEnable;
  dst.priorityValue = src.priorityValue;
  dst.controlValue = src.controlValue;
  dst.egaColor = src.egaColor;
  dst.paletteNumber = src.paletteNumber;
  dst.paletteOffset = src.paletteOffset;
  dst.patternNR = src.patternNR;
  dst.patternSize = src.patternSize;
  dst.palettes.set(src.palettes);
  dst.paletteToDraw = src.paletteToDraw;
  dst.locked.set(src.locked);
  dst.priorityLines.set(src.priorityLines);
}

/**
 * Blank screens.
 * @param {number} width @param {number} height
 * @param {object} [options]
 * @param {boolean} [options.isVGA=false]
 * @param {boolean} [options.undithered=false] EGA only: keep both colours of the dither pair in each
 *   visual pixel, (color1 << 4) | color2, instead of the dithered result
 * @returns {{width, height, isVGA, undithered, visual: Uint8Array, priority: Uint8Array, control: Uint8Array, aux: Uint8Array}}
 */
export function createPicScreens(width = DEFAULT_PIC_WIDTH, height = DEFAULT_PIC_HEIGHT, { isVGA = false, undithered = false } = {}) {
  const n = width * height;
  const screens = {
    width,
    height,
    isVGA: !!isVGA,
    undithered: !isVGA && !!undithered,
    visual: new Uint8Array(n),
    priority: new Uint8Array(n),
    control: new Uint8Array(n),
    aux: new Uint8Array(n),
  };
  screens.visual.fill(screens.isVGA || screens.undithered ? 0xff : 0x0f);
  return screens;
}

function resetPicScreens(s) {
  s.visual.fill(s.isVGA || s.undithered ? 0xff : 0x0f);
  s.priority.fill(0);
  s.control.fill(0);
  s.aux.fill(0);
}

function copyPicScreens(dst, src) {
  dst.visual.set(src.visual);
  dst.priority.set(src.priority);
  dst.control.set(src.control);
  dst.aux.set(src.aux);
}

/** Deep copy of a set of screens. */
export function clonePicScreens(s) {
  return { ...s, visual: s.visual.slice(), priority: s.priority.slice(), control: s.control.slice(), aux: s.aux.slice() };
}

// ---- primitives ----------------------------------------------------------------------------------

// The colour drawing commands use, as the two values a pixel can get: (x ^ y) odd -> c1, even -> c2.
// `white` is true for the "no colour" value, which never marks the aux screen.
function currentColor(s, state) {
  if (s.isVGA) {
    const c = state.paletteOffset;
    return { c1: c, c2: c, white: c === 0xff };
  }
  const ega = state.egaColor;
  if (s.undithered) return { c1: ega, c2: ega, white: ega === 0xff };
  return { c1: ega >> 4, c2: ega & 0x0f, white: ega === 0xff };
}

function getAuxSet(drawEnable, white, pri, ctl) {
  let auxSet = drawEnable;
  if (white) auxSet &= ~VISUAL;
  if (pri === 0) auxSet &= ~PRIORITY;
  if (ctl === 0) auxSet &= ~CONTROL;
  return auxSet;
}

function ditherLine(s, xStart, yStart, xEnd, yEnd, c1, c2, pri, ctl, drawEnable, auxSet) {
  const { width, height, visual, priority, control, aux } = s;
  const drawV = (drawEnable & VISUAL) !== 0, drawP = (drawEnable & PRIORITY) !== 0, drawC = (drawEnable & CONTROL) !== 0;
  let x = xStart, y = yStart;
  const dx = Math.abs(xEnd - x), dy = Math.abs(yEnd - y);
  const plot = () => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const p = y * width + x;
    if (drawV) visual[p] = (x ^ y) & 1 ? c1 : c2;
    if (drawP) priority[p] = pri;
    if (drawC) control[p] = ctl;
    aux[p] |= auxSet;
  };
  if (dx > dy) {
    const xMod = xEnd < x ? -1 : 1, yMod = yEnd < y ? -1 : 1;
    const incrNE = dx << 1, incrE = -(dy << 1);
    let d = dx - 1;
    while (x !== xEnd) {
      plot();
      x += xMod;
      if ((d += incrE) < 0) {
        d += incrNE;
        y += yMod;
      }
    }
  } else {
    const yMod = yEnd < y ? -1 : 1, xMod = xEnd < x ? -1 : 1;
    const incrNE = dy << 1, incrE = -(dx << 1);
    let d = dy - 1;
    while (y !== yEnd) {
      plot();
      y += yMod;
      if ((d += incrE) < 0) {
        d += incrNE;
        x += xMod;
      }
    }
  }
  plot();
}

function drawPattern(s, x, y, c1, c2, pri, ctl, drawEnable, auxSet, usePattern, size, patternNR, rectangle) {
  const { width, height, visual, priority, control, aux } = s;
  const drawV = (drawEnable & VISUAL) !== 0, drawP = (drawEnable & PRIORITY) !== 0, drawC = (drawEnable & CONTROL) !== 0;
  size &= 7;
  const xMax = width - 1, yMax = height - 1;
  // Keep the pen on the screen.
  if (x < size) x = size;
  if (x + size > xMax) x = xMax - size;
  if (y < size) y = size;
  if (y + size > yMax) y = yMax - size;
  if (!(patternNR >= 0 && patternNR < JUNQ_INDEX.length)) return;

  let junqbit = JUNQ_INDEX[patternNR];
  const circle = rectangle ? null : CIRCLES[size];
  let circlebit = 0;
  for (let l = y - size; l <= y + size; l++) {
    for (let k = x - size; k <= x + size + 1; k++) {
      if (circle) {
        const inside = (circle[circlebit >> 3] >> (7 - (circlebit & 7))) & 1;
        circlebit++;
        if (!inside) continue;
      }
      if (usePattern) {
        const on = (JUNQ[junqbit >> 3] >> (7 - (junqbit & 7))) & 1;
        junqbit = (junqbit + 1) & 0xff;
        if (junqbit === 0xff) junqbit = 0;
        if (!on) continue;
      }
      if (k < 0 || l < 0 || k >= width || l >= height) continue;
      const p = l * width + k;
      if (drawV) visual[p] = (k ^ l) & 1 ? c1 : c2;
      if (drawP) priority[p] = pri;
      if (drawC) control[p] = ctl;
      aux[p] |= auxSet;
    }
  }
}

let fillStack = new Int32Array(4096);

function ditherFill(s, x, y, c1, c2, white, pri, ctl, drawEnable) {
  // Only the screens that are being given a "real" value take part in a fill.
  drawEnable = getAuxSet(drawEnable, white, pri, ctl);
  if (drawEnable === 0) return;
  const { width, height, visual, priority, control, aux } = s;
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const drawV = (drawEnable & VISUAL) !== 0, drawP = (drawEnable & PRIORITY) !== 0, drawC = (drawEnable & CONTROL) !== 0;
  const xMax = width - 1, yMax = height - 1;
  const emptyVisual = s.isVGA ? 0xff : 0x0f;
  const undithered = s.undithered;

  // A pixel stops the fill if something was drawn on one of the screens being filled - except that, when
  // filling the visual screen, a white pixel never does.
  const blocked = (p, px, py) => {
    if ((drawEnable & aux[p]) === 0) return false;
    if (!drawV) return true;
    const v = visual[p];
    if (undithered) return (px ^ py) & 1 ? (v & 0xf0) !== 0xf0 : (v & 0x0f) !== 0x0f;
    return v !== emptyVisual;
  };

  if (blocked(y * width + x, x, y)) return;

  let stack = fillStack;
  let sp = 0;
  stack[sp++] = y * width + x;
  while (sp > 0) {
    const p = stack[--sp];
    const py = (p / width) | 0;
    const px = p - py * width;
    if (blocked(p, px, py)) continue;
    if (drawV) visual[p] = (px ^ py) & 1 ? c1 : c2;
    if (drawP) priority[p] = pri;
    if (drawC) control[p] = ctl;
    aux[p] |= drawEnable;
    if (sp + 4 > stack.length) {
      const bigger = new Int32Array(stack.length * 2);
      bigger.set(stack);
      stack = fillStack = bigger;
    }
    if (py !== 0 && !blocked(p - width, px, py - 1)) stack[sp++] = p - width;
    if (px !== 0 && !blocked(p - 1, px - 1, py)) stack[sp++] = p - 1;
    if (px !== xMax && !blocked(p + 1, px + 1, py)) stack[sp++] = p + 1;
    if (py !== yMax && !blocked(p + width, px, py + 1)) stack[sp++] = p + width;
  }
}

/**
 * Copies a cel onto the visual screen wherever the priority screen is at or below `priority`
 * (DrawImageWithPriority in the original). Pixels equal to `transparentColor` are skipped.
 * @param {Uint8Array} visual destination, width * height
 * @param {Uint8Array|null} priorityScreen priority screen to test against, or null to draw everything
 * @param {number} width @param {number} height size of the screens
 * @param {number} priority
 * @param {number} xLeft @param {number} yTop where the cel's top left corner goes
 * @param {{width, height, pixels, transparentColor}} cel
 * @param {object} [options]
 * @param {boolean} [options.undithered=false] the destination is an undithered EGA screen
 * @param {boolean} [options.showOutline=false] mark the first and last hidden pixel of each row with `priority`
 */
export function drawImageWithPriority(visual, priorityScreen, width, height, priority, xLeft, yTop, cel, { undithered = false, showOutline = false } = {}) {
  const cx = cel.width, cy = cel.height, src = cel.pixels, transparent = cel.transparentColor;
  const xRight = xLeft + cx;
  for (let yView = 0; yView < cy; yView++) {
    const yPic = yTop + yView;
    if (yPic < 0 || yPic >= height) continue;
    const xViewLeft = xLeft < 0 ? -xLeft : 0;
    const xViewRight = xRight >= width ? cx - (xRight - width) : cx;
    let xFirst = -1, xLast = -1;
    let p = yPic * width + Math.max(0, xLeft);
    let q = yView * cx + xViewLeft;
    for (let xView = xViewLeft; xView < xViewRight; xView++, p++, q++) {
      let b = src[q];
      if (b === transparent) continue;
      if (!priorityScreen || priorityScreen[p] <= priority) {
        if (undithered) b |= (b << 4) & 0xf0;
        visual[p] = b;
        xLast = -1;
      } else if (showOutline) {
        xLast = p - yPic * width;
        if (xFirst === -1) xFirst = xLast;
      }
    }
    if (showOutline) {
      if (xFirst >= 0 && xFirst < width) visual[yPic * width + xFirst] = priority;
      if (xLast >= 0 && xLast < width) visual[yPic * width + xLast] = priority;
    }
  }
}

// ---- commands ------------------------------------------------------------------------------------

// What the original reads when a set visual command names a palette number above 3 (its palette table is
// followed in memory by the palette-to-draw, the locked flags and the priority lines).
function paletteByteAt(state, offset) {
  if (offset < 160) return state.palettes[offset];
  if (offset === 160) return state.paletteToDraw;
  if (offset <= 200) return state.locked[offset - 161];
  const i = offset - 201;
  if (i < NUM_PRIORITY_BARS * 2) return (state.priorityLines[i >> 1] >> ((i & 1) * 8)) & 0xff;
  return 0;
}

/**
 * Executes one command: updates `state` and, for drawing commands, the screens.
 * @param {PicCommand} command
 * @param {object} screens from createPicScreens
 * @param {object} state from createPicState
 */
export function drawCommand(command, screens, state) {
  switch (command.type) {
    case 'line': {
      const { c1, c2, white } = currentColor(screens, state);
      const auxSet = getAuxSet(state.drawEnable, white, state.priorityValue, state.controlValue);
      ditherLine(screens, command.xFrom, command.yFrom, command.xTo, command.yTo, c1, c2, state.priorityValue, state.controlValue, state.drawEnable, auxSet);
      break;
    }
    case 'pattern': {
      const { c1, c2, white } = currentColor(screens, state);
      const auxSet = getAuxSet(state.drawEnable, white, state.priorityValue, state.controlValue);
      drawPattern(screens, command.x, command.y, c1, c2, state.priorityValue, state.controlValue, state.drawEnable, auxSet,
        !!command.usePattern, command.size, command.patternNR, !!command.rectangle);
      state.patternSize = command.size;
      break;
    }
    case 'fill': {
      const { c1, c2, white } = currentColor(screens, state);
      ditherFill(screens, command.x, command.y, c1, c2, white, state.priorityValue, state.controlValue, state.drawEnable);
      break;
    }
    case 'circle': {
      const { c1, c2, white } = currentColor(screens, state);
      const auxSet = getAuxSet(state.drawEnable, white, state.priorityValue, state.controlValue);
      for (const l of circleToLines(command)) {
        ditherLine(screens, l.xFrom, l.yFrom, l.xTo, l.yTo, c1, c2, state.priorityValue, state.controlValue, state.drawEnable, auxSet);
      }
      break;
    }
    case 'setVisual':
      if (command.color !== undefined) {
        state.paletteOffset = command.color & 0xff;
      } else {
        // The interpreter ignores the palette number in the command when it is zero (it uses the palette
        // the pic is being drawn with).
        const number = command.palette;
        const index = command.index;
        const toUse = number === 0 ? state.paletteToDraw : number;
        state.paletteNumber = number;
        state.paletteOffset = index;
        // Entries of palette 0 that were set individually stay "locked" to palette 0.
        state.egaColor = state.locked[index] ? state.palettes[index] : paletteByteAt(state, toUse * EGA_PALETTE_SIZE + index);
      }
      state.drawEnable |= VISUAL;
      break;
    case 'setPriority':
      state.priorityValue = command.value & 0xff;
      state.drawEnable |= PRIORITY;
      break;
    case 'setControl':
      state.controlValue = command.value & 0xff;
      state.drawEnable |= CONTROL;
      break;
    case 'disableVisual':
      state.drawEnable &= ~VISUAL;
      break;
    case 'disablePriority':
      state.drawEnable &= ~PRIORITY;
      break;
    case 'disableControl':
      state.drawEnable &= ~CONTROL;
      break;
    case 'setPalette':
      if (command.palette >= 0 && command.palette < 4) {
        const base = command.palette * EGA_PALETTE_SIZE;
        for (let i = 0; i < EGA_PALETTE_SIZE; i++) state.palettes[base + i] = command.colors[i] ?? 0;
        // The colour in use may have just been redefined.
        if (command.palette === state.paletteNumber) state.egaColor = state.palettes[command.palette * EGA_PALETTE_SIZE + state.paletteOffset];
      }
      break;
    case 'setPaletteEntry':
      if (command.palette >= 0 && command.palette < 4 && command.index >= 0 && command.index < EGA_PALETTE_SIZE) {
        state.palettes[command.palette * EGA_PALETTE_SIZE + command.index] = command.color;
        // (The interpreter doesn't update the colour in use here.)
        if (command.palette === 0) state.locked[command.index] = 0xff;
      }
      break;
    case 'setPriorityBars':
      for (let i = 0; i < NUM_PRIORITY_BARS; i++) state.priorityLines[i] = command.bars[i] ?? 0;
      break;
    case 'drawBitmap': {
      const { width, height } = screens;
      drawImageWithPriority(screens.visual, screens.priority, width, height, state.priorityValue, command.x, command.y, command);
      // The whole rectangle of the image counts as drawn for fills.
      const x0 = Math.max(0, command.x), x1 = Math.min(width, command.x + command.width);
      const y1 = Math.min(height, command.y + command.height);
      for (let y = Math.max(0, command.y); y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) screens.aux[row + x] |= VISUAL;
      }
      break;
    }
    default:
      break;
  }
}

/**
 * Executes commands[start .. end) in order.
 * @param {PicCommand[]} commands
 * @param {number} [start=0] @param {number} [end=commands.length]
 */
export function drawCommands(commands, screens, state, start = 0, end = commands.length) {
  end = Math.min(end, commands.length);
  for (let i = start; i < end; i++) drawCommand(commands[i], screens, state);
}

/**
 * Draws a line or pen mark with explicit colours instead of the pic state - for tool previews and
 * overlays (LineCommand_DrawOverride / DrawPatternInRect in the original). `color` is an EGA colour pair
 * for EGA screens or a palette index for VGA screens.
 */
export function drawCommandOverride(command, screens, { color = 0, priority = 0, control = 0, drawEnable = VISUAL } = {}) {
  const fake = { paletteOffset: color, egaColor: color };
  const { c1, c2, white } = currentColor(screens, fake);
  const auxSet = getAuxSet(drawEnable, white, priority, control);
  if (command.type === 'line') {
    ditherLine(screens, command.xFrom, command.yFrom, command.xTo, command.yTo, c1, c2, priority, control, drawEnable, auxSet);
  } else if (command.type === 'circle') {
    for (const l of circleToLines(command)) ditherLine(screens, l.xFrom, l.yFrom, l.xTo, l.yTo, c1, c2, priority, control, drawEnable, auxSet);
  } else if (command.type === 'pattern') {
    drawPattern(screens, command.x, command.y, c1, c2, priority, control, drawEnable, auxSet, !!command.usePattern, command.size, command.patternNR, !!command.rectangle);
  } else if (command.type === 'fill') {
    ditherFill(screens, command.x, command.y, c1, c2, white, priority, control, drawEnable);
  }
}

/**
 * Renders a pic from scratch.
 * @param {Pic} pic
 * @param {object} [options]
 * @param {number} [options.upTo] number of commands to execute (default: all of them)
 * @param {number} [options.paletteNumber=0] EGA: which of the pic's four palettes to draw with
 * @param {boolean} [options.undithered=false] EGA: see createPicScreens
 * @returns {{width, height, isVGA, undithered, visual, priority, control, aux, state}} fresh screens plus
 *   the drawing state after the last executed command
 */
export function drawPic(pic, { upTo, paletteNumber = 0, undithered = false } = {}) {
  const screens = createPicScreens(pic.width ?? DEFAULT_PIC_WIDTH, pic.height ?? DEFAULT_PIC_HEIGHT, { isVGA: pic.isVGA, undithered });
  const state = createPicState(paletteNumber);
  drawCommands(pic.commands, screens, state, 0, upTo === undefined || upTo < 0 ? pic.commands.length : upTo);
  screens.state = state;
  return screens;
}

// ---- incremental rendering -----------------------------------------------------------------------

/**
 * Keeps a pic rendered at a movable "draw position" for an editor (PicDrawManager in the original).
 * Intermediate screens are cached every few commands, so moving the position back and forth - or
 * re-rendering after commands were inserted, removed or changed late in the list - only replays a
 * handful of commands.
 *
 *   const r = new PicRenderer(pic);
 *   const s = r.seek(120);         // screens after the first 120 commands
 *   r.setPic(editedPic);           // after an edit; unchanged leading commands keep their cache
 *   const s2 = r.seek(121);
 *
 * The object returned by seek() is owned by the renderer and is overwritten by the next seek(); copy the
 * buffers (clonePicScreens) if they must survive, and never write to them - use overlay() for that.
 */
export class PicRenderer {
  /**
   * @param {Pic} pic
   * @param {object} [options]
   * @param {number} [options.paletteNumber=0] EGA: which of the four palettes to draw with
   * @param {boolean} [options.undithered=false] EGA: see createPicScreens
   * @param {number} [options.maxSnapshots=48] cap on cached intermediate renders (each is 4 screens)
   */
  constructor(pic, { paletteNumber = 0, undithered = false, maxSnapshots = 48 } = {}) {
    this._maxSnapshots = Math.max(2, maxSnapshots);
    this._paletteNumber = paletteNumber & 3;
    this._undithered = !!undithered;
    this._pic = null;
    this._commands = [];
    this._snapshots = []; // sorted by pos: { pos, screens, state }
    this._work = null; // screens at this._pos
    this._state = null;
    this._pos = -1;
    this._overlayScreens = null;
    this.setPic(pic);
  }

  get pic() { return this._pic; }
  get commandCount() { return this._commands.length; }
  /** The position of the last seek() (number of commands drawn), or -1 before the first one. */
  get position() { return this._pos; }
  get paletteNumber() { return this._paletteNumber; }
  get undithered() { return this._undithered; }

  /**
   * Switches to a new version of the pic. Cached renders stay valid up to the first command that differs
   * from the previous version (commands are compared by identity first, then by value, so this works both
   * for edits made with the helpers in pic-ops.js and for whole pics restored by undo / redo).
   */
  setPic(pic) {
    const old = this._commands;
    const commands = pic.commands;
    const sameShape = this._pic && this._pic.isVGA === pic.isVGA
      && (this._pic.width ?? DEFAULT_PIC_WIDTH) === (pic.width ?? DEFAULT_PIC_WIDTH)
      && (this._pic.height ?? DEFAULT_PIC_HEIGHT) === (pic.height ?? DEFAULT_PIC_HEIGHT);
    let firstDiff = 0;
    if (sameShape) {
      const n = Math.min(old.length, commands.length);
      while (firstDiff < n && commandsEqual(old[firstDiff], commands[firstDiff])) firstDiff++;
    }
    this._pic = pic;
    this._commands = commands.slice();
    if (!sameShape) {
      this._snapshots = [];
      this._work = null;
      this._pos = -1;
    } else {
      this.invalidate(firstDiff);
    }
    return this;
  }

  /** Forgets every cached render that includes commands at or after `fromIndex` (default: everything). */
  invalidate(fromIndex = 0) {
    this._snapshots = this._snapshots.filter((s) => s.pos <= fromIndex);
    if (this._pos > fromIndex) this._pos = -1;
    return this;
  }

  /** EGA: draw with another of the pic's four palettes (0-3). */
  setPaletteNumber(paletteNumber) {
    paletteNumber &= 3;
    if (paletteNumber !== this._paletteNumber) {
      this._paletteNumber = paletteNumber;
      this._snapshots = [];
      this._pos = -1;
    }
    return this;
  }

  /** EGA: switch between dithered and undithered rendering of the visual screen. */
  setUndithered(undithered) {
    undithered = !!undithered;
    if (undithered !== this._undithered) {
      this._undithered = undithered;
      this._snapshots = [];
      this._work = null;
      this._pos = -1;
    }
    return this;
  }

  _newScreens() {
    return createPicScreens(this._pic.width ?? DEFAULT_PIC_WIDTH, this._pic.height ?? DEFAULT_PIC_HEIGHT, { isVGA: this._pic.isVGA, undithered: this._undithered });
  }

  _interval() {
    return Math.max(8, Math.ceil(this._commands.length / (this._maxSnapshots - 1)));
  }

  _storeSnapshot(pos) {
    const snaps = this._snapshots;
    let i = 0;
    while (i < snaps.length && snaps[i].pos < pos) i++;
    if (i < snaps.length && snaps[i].pos === pos) return;
    let snap;
    if (snaps.length >= this._maxSnapshots) {
      // Recycle the snapshot that is closest to its predecessor (the least useful one).
      let victim = 0, best = Infinity;
      for (let k = 0; k < snaps.length; k++) {
        const gap = snaps[k].pos - (k ? snaps[k - 1].pos : 0);
        if (gap < best) { best = gap; victim = k; }
      }
      snap = snaps.splice(victim, 1)[0];
      if (victim < i) i--;
    } else {
      snap = { pos: 0, screens: this._newScreens(), state: createPicState(this._paletteNumber) };
    }
    snap.pos = pos;
    copyPicScreens(snap.screens, this._work);
    copyPicState(snap.state, this._state);
    snaps.splice(i, 0, snap);
  }

  /**
   * Renders the pic up to a position.
   * @param {number} [pos] number of commands to draw; -1 or omitted draws them all
   * @returns {{width, height, isVGA, undithered, visual, priority, control, aux, state, position}}
   *   read-only, valid until the next call
   */
  seek(pos = -1) {
    const count = this._commands.length;
    if (pos < 0 || pos > count) pos = count;
    if (!this._work) {
      this._work = this._newScreens();
      this._state = createPicState(this._paletteNumber);
      this._pos = -1;
    }
    if (pos !== this._pos) {
      // Start from the closest earlier render: the current one, or a snapshot.
      let from = this._pos >= 0 && this._pos <= pos ? this._pos : -1;
      let snap = null;
      for (const s of this._snapshots) {
        if (s.pos <= pos && s.pos > from) snap = s;
      }
      if (snap) {
        copyPicScreens(this._work, snap.screens);
        copyPicState(this._state, snap.state);
        from = snap.pos;
      } else if (from < 0) {
        resetPicScreens(this._work);
        this._state = createPicState(this._paletteNumber);
        from = 0;
      }
      const interval = this._interval();
      const commands = this._commands;
      let i = from;
      while (i < pos) {
        const stop = Math.min(pos, (Math.floor(i / interval) + 1) * interval);
        for (; i < stop; i++) drawCommand(commands[i], this._work, this._state);
        this._pos = i;
        if (i % interval === 0 && i < count) this._storeSnapshot(i);
      }
      this._pos = pos;
    }
    return this._result(this._work, this._state, pos);
  }

  _result(screens, state, position) {
    return {
      width: screens.width, height: screens.height, isVGA: screens.isVGA, undithered: screens.undithered,
      visual: screens.visual, priority: screens.priority, control: screens.control, aux: screens.aux,
      state, position,
    };
  }

  /** The drawing state (current colours, palettes, priority bars...) after `pos` commands. */
  stateAt(pos = -1) {
    return this.seek(pos).state;
  }

  /**
   * A scratch copy of the render at `pos` for the editor to draw previews on (the tool being dragged, pasted
   * commands...; the original's "post plugin" position): `draw(screens, state)` may modify both freely.
   * With `drawRest`, the commands after `pos` are then drawn on top, giving the finished picture as it
   * would look with the preview in place (the original's "final" position).
   * @param {number} pos
   * @param {(screens: object, state: object) => void} [draw]
   * @param {object} [options] @param {boolean} [options.drawRest=false]
   * @returns {{width, height, isVGA, undithered, visual, priority, control, aux, state, position}} valid until the next call
   */
  overlay(pos, draw, { drawRest = false } = {}) {
    const base = this.seek(pos);
    if (!this._overlayScreens) this._overlayScreens = this._newScreens();
    if (this._overlayScreens.visual.length !== base.visual.length || this._overlayScreens.isVGA !== base.isVGA || this._overlayScreens.undithered !== base.undithered) {
      this._overlayScreens = this._newScreens();
    }
    const screens = this._overlayScreens;
    copyPicScreens(screens, this._work);
    const state = clonePicState(base.state);
    if (draw) draw(screens, state);
    if (drawRest) drawCommands(this._commands, screens, state, base.position);
    return this._result(screens, state, base.position);
  }

  /**
   * The index of the last command (among the first `upTo`) that changed the pixel at (x, y) on a screen,
   * or -1 if nothing ever drew there (PosFromPoint / GetLastChangedSpot in the original, which only
   * looks at the visual screen).
   * @param {number} x @param {number} y
   * @param {object} [options]
   * @param {number} [options.upTo] only consider this many commands (default: all)
   * @param {number} [options.screen=PicScreen.Visual]
   */
  commandIndexAtPoint(x, y, { upTo, screen = PicScreen.Visual } = {}) {
    return commandIndexAtPoint(this._pic, x, y, { upTo, screen, paletteNumber: this._paletteNumber, undithered: this._undithered });
  }
}

function sameBytes(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Whether two commands draw the same thing (structural comparison; used to keep cached renders after undo / redo). */
export function commandsEqual(a, b) {
  if (a === b) return true;
  if (a.type !== b.type) return false;
  switch (a.type) {
    case 'line':
    case 'circle':
      return a.xFrom === b.xFrom && a.yFrom === b.yFrom && a.xTo === b.xTo && a.yTo === b.yTo;
    case 'fill':
      return a.x === b.x && a.y === b.y;
    case 'pattern':
      return a.x === b.x && a.y === b.y && a.size === b.size && a.patternNR === b.patternNR && !a.usePattern === !b.usePattern && !a.rectangle === !b.rectangle;
    case 'setVisual':
      return a.color === b.color && a.palette === b.palette && a.index === b.index;
    case 'setPriority':
    case 'setControl':
      return a.value === b.value;
    case 'disableVisual':
    case 'disablePriority':
    case 'disableControl':
      return true;
    case 'setPalette':
      return a.palette === b.palette && sameBytes(a.colors, b.colors);
    case 'setPaletteEntry':
      return a.palette === b.palette && a.index === b.index && a.color === b.color;
    case 'setPriorityBars':
      return sameBytes(a.bars, b.bars);
    case 'drawBitmap':
      return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
        && a.transparentColor === b.transparentColor && sameBytes(a.pixels, b.pixels);
    default:
      return false;
  }
}

/**
 * The index of the last command that changed the pixel at (x, y), or -1 (see PicRenderer#commandIndexAtPoint).
 * @param {Pic} pic
 */
export function commandIndexAtPoint(pic, x, y, { upTo, screen = PicScreen.Visual, paletteNumber = 0, undithered = false } = {}) {
  const screens = createPicScreens(pic.width ?? DEFAULT_PIC_WIDTH, pic.height ?? DEFAULT_PIC_HEIGHT, { isVGA: pic.isVGA, undithered });
  if (x < 0 || y < 0 || x >= screens.width || y >= screens.height) return -1;
  const state = createPicState(paletteNumber);
  const buffer = screen === PicScreen.Priority ? screens.priority : screen === PicScreen.Control ? screens.control : screens.visual;
  const p = y * screens.width + x;
  let value = buffer[p];
  let last = -1;
  const end = upTo === undefined || upTo < 0 ? pic.commands.length : Math.min(upTo, pic.commands.length);
  for (let i = 0; i < end; i++) {
    drawCommand(pic.commands[i], screens, state);
    if (buffer[p] !== value) {
      value = buffer[p];
      last = i;
    }
  }
  return last;
}

// ---- priority bands ------------------------------------------------------------------------------

/**
 * The priority band a y coordinate falls in (PriorityFromY).
 * @param {number} y
 * @param {ArrayLike<number>} [bars] 14 priority bars (a setPriorityBars command's `bars`, or
 *   `state.priorityLines`); the standard bands when omitted
 * @returns {number} 0-14
 */
export function priorityFromY(y, bars = DEFAULT_PRIORITY_BARS) {
  let priority = 0;
  for (; priority < NUM_PRIORITY_BARS; priority++) {
    if (y < bars[priority]) break;
  }
  return priority;
}

/**
 * The first y coordinate of a priority band - the inverse of priorityFromY.
 * @param {number} priority 0-15
 * @returns {number} 0 for band 0, otherwise the bar that starts the band
 */
export function yFromPriority(priority, bars = DEFAULT_PRIORITY_BARS) {
  if (priority <= 0) return 0;
  return bars[Math.min(priority, NUM_PRIORITY_BARS) - 1];
}

/**
 * The rows a priority band covers.
 * @returns {{top: number, bottom: number}} `bottom` is exclusive; the band is empty when top >= bottom
 */
export function priorityBandRange(priority, bars = DEFAULT_PRIORITY_BARS, height = DEFAULT_PIC_HEIGHT) {
  const top = yFromPriority(priority, bars);
  const bottom = priority >= NUM_PRIORITY_BARS ? height : bars[Math.max(0, priority)];
  return { top, bottom: Math.min(bottom, height) };
}

// ---- conversion to RGBA --------------------------------------------------------------------------

/** EGA colours repeated to 256 entries, as 0xAABBGGRR words (for the priority and control screens). */
export const EGA_COLORS_RGBA32 = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) t[i] = EGA_RGBA32[i & 15];
  return t;
})();

const toLinear = (channel) => Math.pow((channel / 255 + 0.055) / 1.055, 2.4);
const toSRGB = (linear) => Math.round(Math.min(1, Math.max(0, 1.055 * Math.pow(linear, 1 / 2.4) - 0.055)) * 255);

/**
 * [r, g, b] of the 256 EGA colour pairs (index (color1 << 4) | color2) blended in linear light - what a
 * dithered pair looks like from a distance. Used to show undithered EGA pics and to match image colours.
 */
export const EGA_MIXED_COLORS = Object.freeze((() => {
  const out = [];
  for (let i = 0; i < 256; i++) {
    const a = EGA_COLORS[i >> 4], b = EGA_COLORS[i & 15];
    out.push(Object.freeze([0, 1, 2].map((k) => (a[k] === b[k] ? a[k] : toSRGB((toLinear(a[k]) + toLinear(b[k])) / 2)))));
  }
  return out;
})());

/** EGA_MIXED_COLORS as 0xAABBGGRR words. */
export const EGA_MIXED_RGBA32 = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = EGA_MIXED_COLORS[i];
    t[i] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
  }
  return t;
})();

/**
 * The colour table for a pic's visual screen, as 256 0xAABBGGRR words.
 * EGA: the 16 EGA colours (or the 256 mixed pairs for undithered renders). VGA: the palette, with
 * index 0 forced to black and 255 to white as in the original.
 * @param {Pic|{isVGA: boolean}} pic
 * @param {object} [options]
 * @param {Palette} [options.palette] VGA: palette to show the pic with; defaults to the pic's own. Pass the
 *   merged palette (palette.js getMergedPalette) so colours the pic leaves to the global palette show up.
 * @param {boolean} [options.undithered=false]
 * @returns {Uint32Array}
 */
export function getVisualColors(pic, { palette, undithered = false } = {}) {
  if (!pic.isVGA) return undithered ? EGA_MIXED_RGBA32 : EGA_COLORS_RGBA32;
  const pal = palette ?? pic.palette;
  const out = pal ? paletteToRGBA32(pal) : new Uint32Array(256).fill(0xff000000);
  out[0] = 0xff000000;
  out[255] = 0xffffffff;
  return out;
}

/**
 * Converts a screen of colour indices to RGBA bytes (ready for `new ImageData(out, width, height)`).
 * @param {Uint8Array} indices
 * @param {Uint32Array} colors 256 colours as 0xAABBGGRR words
 * @param {Uint8ClampedArray} [out] reused when it has the right length
 * @returns {Uint8ClampedArray} indices.length * 4 bytes
 */
export function screenToRGBA(indices, colors, out) {
  const n = indices.length;
  if (!out || out.length !== n * 4) out = new Uint8ClampedArray(n * 4);
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const c = colors[indices[i]];
    out[o] = c & 0xff;
    out[o + 1] = (c >> 8) & 0xff;
    out[o + 2] = (c >> 16) & 0xff;
    out[o + 3] = c >>> 24;
  }
  return out;
}

/**
 * RGBA bytes of one screen of a render.
 * @param {object} render result of drawPic / PicRenderer#seek
 * @param {number} screen PicScreen.Visual, Priority or Control
 * @param {Pic} pic the pic that was rendered (for its palette)
 * @param {object} [options] `palette` (see getVisualColors), `out` (buffer to reuse)
 * @returns {Uint8ClampedArray}
 */
export function picScreenToRGBA(render, screen, pic, { palette, out } = {}) {
  if (screen === PicScreen.Priority) return screenToRGBA(render.priority, EGA_COLORS_RGBA32, out);
  if (screen === PicScreen.Control) return screenToRGBA(render.control, EGA_COLORS_RGBA32, out);
  if (screen === PicScreen.Aux) return screenToRGBA(render.aux, EGA_COLORS_RGBA32, out);
  return screenToRGBA(render.visual, getVisualColors(pic, { palette, undithered: render.undithered }), out);
}

// ---- fake ego ------------------------------------------------------------------------------------

/**
 * Draws a view cel standing at (x, y) - x is the cel's centre, y its bottom row - behind anything on the
 * priority screen with a higher priority (DrawViewWithPriority).
 * @param {object} screens render to draw on (its visual screen is modified; use PicRenderer#overlay)
 * @param {number} priority the ego's priority, e.g. priorityFromY(y, state.priorityLines)
 * @param {{width, height, pixels, transparentColor, placement?: {x, y}}} cel a view cel (view.js)
 * @returns {{left, top, right, bottom}} the area that was touched, clipped to the screen
 */
export function drawViewWithPriority(screens, priority, x, y, cel, { showOutline = false } = {}) {
  y += cel.placement?.y ?? 0;
  x += cel.placement?.x ?? 0;
  const xLeft = x - (cel.width >> 1);
  const yTop = y - cel.height + 1;
  drawImageWithPriority(screens.visual, screens.priority, screens.width, screens.height, priority, xLeft, yTop, cel, { undithered: screens.undithered, showOutline });
  let left = xLeft, top = yTop, right = xLeft + cel.width, bottom = yTop + cel.height;
  if (showOutline) { left--; top--; right++; bottom++; }
  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.max(left, Math.min(right, screens.width));
  bottom = Math.max(top, Math.min(bottom, screens.height));
  return { left, top, right, bottom };
}

/**
 * Draws a stand-in box for the ego at (x, y), obeying the priority screen (DrawBoxWithPriority): a white
 * border filled with the colour of its priority. EGA screens only.
 */
export function drawBoxWithPriority(screens, priority, x, y, boxWidth, boxHeight) {
  const { width, height, visual, undithered } = screens;
  const xMax = width - 1, yMax = height - 1;
  const half = boxWidth >> 1;
  const xLeft = x < half ? 0 : x - half;
  const xRight = Math.min(x + half, xMax);
  const yBottom = Math.min(y, yMax);
  const yTop = y < boxHeight ? 0 : y - boxHeight;
  const white = undithered ? 0xff : 0x0f;
  const fill = undithered ? (priority | (priority << 4)) & 0xff : priority;
  for (let py = yTop; py <= yBottom; py++) {
    for (let px = xLeft; px <= xRight; px++) {
      const p = py * width + px;
      if (screens.priority[p] > priority) continue;
      const border = px - xLeft < 2 || xRight - px < 2 || py - yTop < 2 || yBottom - py < 2;
      visual[p] = border ? white : fill;
    }
  }
}
